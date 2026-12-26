import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function sqliteDatabase() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    let writing = false;
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        if (writing) throw new Error("SQLITE_BUSY");
        writing = true;
        try {
          await run(database);
        } finally {
          writing = false;
        }
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("warms small thread records without serving stale or cross-environment data", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "thread", "a", 1, "one");
      yield* database.saveCache(environmentId, "thread", "b", 1, "two");
      yield* database.loadCache(environmentId, "shell", "snapshot");
      yield* Effect.yieldNow;
      sqlite.exec("DELETE FROM client_cache WHERE cache_key = 'a'");
      expect(yield* database.loadCache(otherEnvironment, "thread", "a")).toEqual(Option.none());
      expect(yield* database.loadCache(environmentId, "thread", "a")).toEqual(Option.some("one"));
      yield* database.saveCache(environmentId, "thread", "b", 1, "new");
      expect(yield* database.loadCache(environmentId, "thread", "b")).toEqual(Option.some("new"));
    }),
  );

  it.effect("round trips split Unicode pages and forgets only the removed thread", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      const key = JSON.stringify(["a", "cursor"]);
      const body = "x".repeat(131071) + "🙂中文".repeat(50000);
      yield* Effect.all([
        db.saveCache(environmentId, "history", key, 1, body),
        db.saveCache(otherEnvironment, "history", key, 1, body),
      ], { concurrency: 2 });
      yield* db.saveCache(otherEnvironment, "history", key, 1, "safe");
      const hits = MobileDatabase.cacheStats.hits;
      expect(yield* db.hasHistoryPage!(environmentId, key)).toBe(true);
      expect(MobileDatabase.cacheStats.hits).toBe(hits);
      expect(yield* db.loadCache(environmentId, "history", key)).toEqual(Option.some(body));
      expect(
        (yield* db.inspectCaches).find((r) => r.environmentId === environmentId)?.payloadBytes,
      ).toBe(Buffer.byteLength(body));
      yield* db.saveCache(environmentId, "history", key, 1, "small");
      expect(sqlite.prepare("SELECT * FROM cache_blocks").all()).toHaveLength(0);
      yield* db.saveCache(environmentId, "history", key, 1, body);
      yield* db.removeCache(environmentId, "thread", "a");
      expect(sqlite.prepare("SELECT * FROM cache_blocks").all()).toHaveLength(0);
      expect(yield* db.loadCache(otherEnvironment, "history", key)).toEqual(Option.some("safe"));
    }),
  );

  it.effect(
    "finds offline historical text only within its environment and clears it with the page",
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(sqliteDatabase);
        const db = yield* MobileDatabase.make;
        yield* db.saveCache(environmentId, "thread", "one", 1, "snapshot", {
          threadId: "one",
          projectId: "project",
          messages: [],
        });
        yield* db.saveCache(environmentId, "history", "page", 1, "page", {
          threadId: "one",
          messages: [{ id: "id", role: "user", text: "阿嚏小队 history" }],
        });
        expect(yield* db.searchMessages!(environmentId, "小队")).toMatchObject([
          { messageId: "id", projectId: "project", threadId: "one" },
        ]);
        expect(yield* db.searchMessages!(otherEnvironment, "小队")).toEqual([]);
        yield* db.clearCacheKind(environmentId, "history");
        expect(yield* db.searchMessages!(environmentId, "小队")).toEqual([]);
      }),
  );

  it.effect("evicts expired and over-budget rows without clearing preferences or projects", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      yield* db.saveCache(environmentId, "shell", "snapshot", 1, "projects");
      yield* db.saveCache(environmentId, "history", "a", 1, "older");
      yield* db.saveCache(environmentId, "history", "b", 1, "newer");
      sqlite.exec(
        "UPDATE client_cache SET updated_at=1 WHERE cache_key='a'; UPDATE client_cache SET bytes=500000000 WHERE cache_key='b'",
      );
      yield* db.policy!({ days: 30, limitMiB: 256, preload: false });
      expect(yield* db.loadCache(environmentId, "history", "a")).toEqual(Option.none());
      expect(yield* db.loadCache(environmentId, "history", "b")).toEqual(Option.none());
      expect(yield* db.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some("projects"),
      );
      yield* db.clearAllCaches;
      expect(yield* db.policy!()).toMatchObject({ days: 30, limitMiB: 256, preload: false });
    }),
  );

  it.effect(
    "backfills older snapshots in batches on offline search without renewing their age",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const db = yield* MobileDatabase.make;
        for (let i = 0; i < 10; i++) {
          const threadId = "legacy" + i;
          const payload = JSON.stringify({
            environmentId,
            threadId,
            snapshot: {
              projection: {
                thread: { projectId: "p" },
                visibleTurnItems: [
                  { item: { type: "assistant_message", messageId: "msg", text: "旧消息" } },
                ],
              },
            },
          });
          sqlite
            .prepare(
              "INSERT INTO client_cache(environment_id,kind,cache_key,schema_version,payload,updated_at) VALUES(?,'thread',?,6,?,1)",
            )
            .run(environmentId, threadId, payload);
        }
        expect(yield* db.searchMessages!(environmentId, "旧消息")).toHaveLength(10);
        expect(sqlite.prepare("SELECT * FROM client_cache WHERE updated_at<>1").all()).toHaveLength(
          0,
        );
      }),
  );

  it.effect("filters project scope before the 50-result limit", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      for (let i = 0; i <= 50; i++) {
        const threadId = "thread" + i;
        yield* db.saveCache(environmentId, "thread", threadId, 6, "snapshot", {
          threadId,
          projectId: i ? "other" : "target",
          messages: [{ id: "m", role: "user", text: "test" }],
        });
      }
      expect(yield* db.searchMessages!(environmentId, "test", ["target"])).toMatchObject([
        { threadId: "thread0" },
      ]);
      expect(yield* db.searchMessages!(environmentId, "test", [])).toEqual([]);
      expect(yield* db.searchMessages!(environmentId, "test")).toHaveLength(50);
    }),
  );

  it.effect("keeps a searchable root ahead of a newer oversized history page", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      yield* db.saveCache(environmentId, "thread", "t", 6, "root", {
        threadId: "t",
        projectId: "p",
        messages: [],
      });
      yield* db.saveCache(environmentId, "history", "page", 1, "body", {
        threadId: "t",
        messages: [],
      });
      sqlite.exec(
        "UPDATE client_cache SET bytes=150000000; UPDATE client_cache SET updated_at=updated_at+1 WHERE kind='history'",
      );
      yield* db.policy!({ days: 180, limitMiB: 256, preload: true });
      expect(yield* db.loadCache(environmentId, "thread", "t")).toEqual(Option.some("root"));
      expect(yield* db.loadCache(environmentId, "history", "page")).toEqual(Option.none());
    }),
  );

  it.effect("invalidates reused cursors only in the replaced thread", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      for (const threadId of ["one", "two"])
        yield* db.saveCache(environmentId, "history", threadId, 1, "body", {
          threadId,
          messages: [],
        });
      yield* db.invalidateHistory!(environmentId, "one");
      expect(yield* db.loadCache(environmentId, "history", "one")).toEqual(Option.none());
      expect(yield* db.loadCache(environmentId, "history", "two")).toEqual(Option.some("body"));
    }),
  );

  it.effect("indexes CJK phrases, invalidates edits and clears all indexed content", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const db = yield* MobileDatabase.make;
      const put = (text: string) =>
        db.saveCache(environmentId, "thread", "a", 6, "sample", {
          threadId: "a",
          projectId: "p",
          messages: [{ id: "m", role: "assistant", text }],
        });
      yield* put("同步检查 100%");
      expect(yield* db.searchMessages!(environmentId, "同步检")).toHaveLength(1);
      expect(sqlite.prepare("SELECT count(*) n FROM message_sources").get()).toMatchObject({
        n: 1,
      });
      yield* put("修复完成");
      expect(yield* db.searchMessages!(environmentId, "同步检")).toHaveLength(0);
      expect(yield* db.searchMessages!(environmentId, "复完成")).toHaveLength(1);
      expect(yield* db.searchMessages!(environmentId, "完成")).toHaveLength(1);
      yield* db.clearAllCaches;
      expect(
        sqlite
          .prepare("SELECT count(*) n FROM message_terms WHERE message_terms MATCH '修复完'")
          .get(),
      ).toMatchObject({ n: 0 });
    }),
  );

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );
});
