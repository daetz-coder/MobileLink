import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { SQLiteDatabase } from "expo-sqlite";

import { createSearchIndex } from "./search-index";
import { afterLaunch } from "../lib/launchTiming";
import { createThreadPreload } from "./thread-preload";
const DATABASE_NAME = "t3code-client.db";
const DATABASE_SCHEMA_VERSION = 3;
export type CachePolicy = { limitMiB: number; days: number; preload: boolean };
export const defaultCachePolicy: CachePolicy = { limitMiB: 2048, days: 180, preload: true };
type MessageIndex = {
  threadId: string;
  projectId?: string;
  messages: readonly { id: string; role: string; text: string }[];
};
const scopeJson = (projects?: readonly string[] | null) =>
  projects ? JSON.stringify(projects) : null;
const indexJson = (index?: MessageIndex) => JSON.stringify(index?.messages ?? []);

const historyPrefix = (id: string) => JSON.stringify([id]).slice(0, -1) + ",";
const timestamp = () => Date.now();
const BLOCK = 128 * 1024;
const CHUNKED = "@mobilelink/blocks/1";
export const cacheStats = {
  firstPaintMs: 0,
  decodeMs: 0,
  renderMs: 0,
  decodedHit: false,
  hits: 0,
  misses: 0,
  readMs: 0,
  savedBytes: 0,
  failures: 0,
  lastWrite: 0,
};

export const ClientCacheKind = Schema.Literals([
  "shell",
  "thread",
  "history",
  "reading",
  "server-config",
  "vcs-refs",
  "project-favicon",
  "pull-request",
]);
export type ClientCacheKind = typeof ClientCacheKind.Type;

export interface ClientCacheSummaryRow {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly recordCount: number;
  readonly payloadBytes: number;
}

export interface StoredPreferencesJson {
  readonly payload: string;
  readonly updatedAt: number;
}

const ClientCacheSummaryRows = Schema.Array(
  Schema.Struct({
    environmentId: Schema.String,
    kind: ClientCacheKind,
    recordCount: Schema.Number,
    payloadBytes: Schema.Number,
  }),
);

const MobileDatabaseOperation = Schema.Literals([
  "open",
  "close",
  "migrate",
  "load-cache",
  "list-cache",
  "save-cache",
  "remove-cache",
  "clear-cache-kind",
  "clear-environment-cache",
  "clear-all-caches",
  "inspect-caches",
  "load-preferences",
  "save-preferences",
]);

export class MobileDatabaseError extends Schema.TaggedError<MobileDatabaseError>()(
  "MobileDatabaseError",
  {
    operation: MobileDatabaseOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile database operation failed: ${this.operation}.`;
  }
}

function databaseError(operation: typeof MobileDatabaseOperation.Type) {
  return (cause: unknown) => new MobileDatabaseError({ operation, cause });
}

export class MobileDatabase extends Context.Service<
  MobileDatabase,
  {
    readonly writeEpoch?: (kind: "thread" | "history" | "shell") => number;
    readonly takePreloadedThread?: (
      id: EnvironmentId,
      threadId: string,
      raw: string,
    ) => ReturnType<ReturnType<typeof createThreadPreload>["take"]>;
    readonly loadCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<Option.Option<string>, MobileDatabaseError>;
    readonly hasHistoryPage?: (
      id: EnvironmentId,
      key: string,
    ) => Effect.Effect<boolean, MobileDatabaseError>;
    readonly listCache: (
      kind: ClientCacheKind,
    ) => Effect.Effect<ReadonlyArray<string>, MobileDatabaseError>;
    readonly saveCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
      schemaVersion: number,
      payload: string,
      index?: MessageIndex,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly policy?: (change?: CachePolicy) => Effect.Effect<CachePolicy, MobileDatabaseError>;
    readonly searchMessages?: (
      environmentId: EnvironmentId,
      query: string,
      projects?: readonly string[] | null,
    ) => Effect.Effect<EnvironmentThreadSearchMatch[], MobileDatabaseError>;
    readonly invalidateHistory?: (
      environmentId: EnvironmentId,
      threadId: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearCacheKind: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearEnvironmentCache: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearAllCaches: Effect.Effect<void, MobileDatabaseError>;
    readonly inspectCaches: Effect.Effect<
      ReadonlyArray<ClientCacheSummaryRow>,
      MobileDatabaseError
    >;
    readonly loadPreferencesJson: Effect.Effect<
      Option.Option<StoredPreferencesJson>,
      MobileDatabaseError
    >;
    readonly savePreferencesJson: (
      payload: string,
      updatedAt: number,
    ) => Effect.Effect<void, MobileDatabaseError>;
  }
>()("@t3tools/mobile/persistence/mobile-database/MobileDatabase") {}

const makeAvailable = Effect.gen(function* () {
  const cacheWriter = yield* Semaphore.make(1);
  const database = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const SQLite = await import("expo-sqlite");
        return SQLite.openDatabaseAsync(DATABASE_NAME);
      },
      catch: databaseError("open"),
    }),
    (openDatabase) =>
      Effect.tryPromise({
        try: () => openDatabase.closeAsync(),
        catch: databaseError("close"),
      }).pipe(Effect.ignore),
  );

  yield* Effect.tryPromise({
    try: async () => {
      await database.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");
      const schema = await database.getFirstAsync<{ readonly user_version: number }>(
        "PRAGMA user_version",
      );
      await database.withExclusiveTransactionAsync(async (transaction) => {
        await transaction.execAsync(`
              CREATE TABLE IF NOT EXISTS client_cache (
                environment_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                cache_key TEXT NOT NULL,
                schema_version INTEGER NOT NULL,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (environment_id, kind, cache_key)
              ) WITHOUT ROWID;

              CREATE TABLE IF NOT EXISTS cache_policy (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), limitMiB INTEGER, days INTEGER, preload INTEGER
              );
              CREATE TABLE IF NOT EXISTS cache_blocks (
                environment_id TEXT NOT NULL, kind TEXT NOT NULL, cache_key TEXT NOT NULL,
                part INTEGER NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY (environment_id, kind, cache_key, part),
                FOREIGN KEY (environment_id, kind, cache_key) REFERENCES client_cache
                  ON DELETE CASCADE
              ) WITHOUT ROWID;
              CREATE TRIGGER IF NOT EXISTS drop_old_blocks AFTER UPDATE ON client_cache
                WHEN OLD.payload = '@mobilelink/blocks/1'
                BEGIN DELETE FROM cache_blocks WHERE environment_id=OLD.environment_id
                  AND kind=OLD.kind AND cache_key=OLD.cache_key; END;
              CREATE INDEX IF NOT EXISTS client_cache_environment_updated
                ON client_cache (environment_id, updated_at DESC);

              CREATE TABLE IF NOT EXISTS client_preferences (
                singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
              );
            `);
        if ((schema?.user_version ?? 0) < DATABASE_SCHEMA_VERSION) {
          await transaction.execAsync(`
            ALTER TABLE client_cache ADD COLUMN thread_id TEXT;
            ALTER TABLE client_cache ADD COLUMN project_id TEXT;
            ALTER TABLE client_cache ADD COLUMN messages TEXT NOT NULL DEFAULT '[]';
            ALTER TABLE client_cache ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;
            UPDATE client_cache SET bytes=length(CAST(payload AS BLOB)) WHERE kind IN ('thread','history');
            PRAGMA user_version = 3;
          `);
        }
      });
    },
    catch: databaseError("migrate"),
  });

  // Warm only six small local records after shell startup. A write invalidates
  // both cached and in-flight reads, including clears from the settings screen.
  const warmKey = (id: string, key: string) => `${id.length}:${id}${key}`;
  let epoch = 0,
    pageEpoch = 0;
  const warm = new Map<string, string>();
  const decoded = createThreadPreload((task) => {
    afterLaunch(() => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(task);
      else setTimeout(task, 20);
    });
  });
  let generation = 0;
  const started = new Set<string>();
  let policy = yield* Effect.tryPromise({
    try: async () => {
      const row = await database.getFirstAsync<{ limitMiB: number; days: number; preload: number }>(
        "SELECT * FROM cache_policy WHERE singleton=1",
      );
      return row ? { ...row, preload: !!row.preload } : defaultCachePolicy;
    },
    catch: databaseError("load-preferences"),
  });
  let nextTrim = 0;
  const trim = async () => {
    const now = timestamp();
    const removed = await database.runAsync(
      `DELETE FROM client_cache WHERE (environment_id,kind,cache_key) IN (
      SELECT environment_id,kind,cache_key FROM (
        SELECT environment_id,kind,cache_key,updated_at,
          SUM(CASE WHEN updated_at >= ? THEN bytes ELSE 0 END)
            OVER (ORDER BY (kind='thread') DESC,updated_at DESC,environment_id,kind,cache_key) AS total
        FROM client_cache WHERE kind IN ('history','thread','reading')
      ) WHERE total > ? OR updated_at < ?
    )`,
      now - policy.days * 86400000,
      policy.limitMiB * 1048576,
      now - policy.days * 86400000,
    );
    if (removed.changes) {
      invalidate();
      // A history page without its root cannot be reached through the catalog.
      await database.runAsync(`DELETE FROM client_cache AS c
        WHERE kind IN ('history','reading') AND NOT EXISTS (
          SELECT 1 FROM client_cache t WHERE t.environment_id=c.environment_id
          AND t.kind='thread' AND t.cache_key=CASE WHEN c.kind='reading' THEN c.cache_key ELSE c.thread_id END
        )`);
    }
    nextTrim = now + 60000;
  };
  const invalidate = (key?: string) => {
    generation++;
    decoded.invalidate(key);
    if (key === undefined) warm.clear();
    else warm.delete(key);
  };
  // Do not scan every cached conversation before loading preferences or the first catalog.
  nextTrim = timestamp() + 5000;
  yield* Effect.sleep("5 seconds").pipe(
    Effect.andThen(Effect.tryPromise({ try: trim, catch: databaseError("clear-cache-kind") })),
    Effect.ignore,
    Effect.forkScoped,
  );
  const preload = (environmentId: EnvironmentId) => {
    if (!policy.preload || started.has(environmentId)) return;
    started.add(environmentId);
    const ticket = generation;
    void database
      .getAllAsync<{ cache_key: string; payload: string }>(
        `SELECT cache_key, payload FROM (
         SELECT cache_key, payload FROM client_cache
         WHERE environment_id = ? AND kind = 'thread' ORDER BY updated_at DESC LIMIT 6
       ) WHERE payload != '@mobilelink/blocks/1' AND length(CAST(payload AS BLOB)) <= 262144`,
        environmentId,
      )
      .then((rows) => {
        if (ticket !== generation) return;
        for (const row of rows) {
          const key = warmKey(environmentId, row.cache_key);
          warm.set(key, row.payload);
          decoded.enqueue(key, row.payload);
        }
      })
      .catch(() => {});
  };

  // Migrate on first search, never on the path to displaying the cached catalog.
  const indexedPhrase = createSearchIndex(database);
  const indexing = new Map<string, Promise<void>>();
  const indexLegacy = async (id: string) => {
    let changed;
    do {
      const batch = await database.runAsync(
        `
        WITH legacy AS MATERIALIZED (
          SELECT cache_key, json_extract(payload,'$.snapshot.projection.thread.projectId') project,
            (SELECT json_group_array(json_object('id',value->>'$.item.messageId',
              'role',CASE value->>'$.item.type' WHEN 'user_message' THEN 'user' ELSE 'assistant' END,
              'text',value->>'$.item.text'))
             FROM json_each(payload,'$.snapshot.projection.visibleTurnItems')
             WHERE value->>'$.item.type' IN ('user_message','assistant_message')) AS body
          FROM client_cache WHERE environment_id=? AND kind='thread' AND thread_id IS NULL
            AND payload!='@mobilelink/blocks/1' AND json_valid(payload)
            AND json_extract(payload,'$.environmentId')=environment_id
            AND json_extract(payload,'$.threadId')=cache_key
          LIMIT 8
        )
        UPDATE client_cache SET thread_id=client_cache.cache_key, project_id=legacy.project,
          messages=legacy.body, bytes=length(CAST(payload AS BLOB))+length(CAST(legacy.body AS BLOB))
        FROM legacy WHERE environment_id=? AND kind='thread' AND client_cache.cache_key=legacy.cache_key
      `,
        id,
        id,
      );
      changed = batch.changes;
    } while (changed === 8);
  };
  return MobileDatabase.of({
    writeEpoch: (kind) => (kind === "history" ? pageEpoch : epoch),
    takePreloadedThread: (id, threadId, raw) => decoded.take(warmKey(id, threadId), raw),
    policy: Effect.fn("MobileDatabase.policy")((change) =>
      Effect.tryPromise({
        try: async () => {
          if (change) {
            await database.runAsync(
              "INSERT OR REPLACE INTO cache_policy VALUES(1,?,?,?)",
              change.limitMiB,
              change.days,
              Number(change.preload),
            );
            policy = change;
            invalidate();
            started.clear();
            await trim();
          }
          return policy;
        },
        catch: databaseError("save-preferences"),
      }),
    ),
    searchMessages: Effect.fn("MobileDatabase.searchMessages")((environmentId, query, projects) =>
      Effect.tryPromise({
        try: async () => {
          let job = indexing.get(environmentId);
          if (!job) {
            job = indexLegacy(environmentId).finally(() => indexing.delete(environmentId));
            indexing.set(environmentId, job);
          }
          await job;
          const phrase = await indexedPhrase(environmentId, query);
          const filter =
            phrase === null
              ? ""
              : `AND (c.kind,c.cache_key) IN (
              SELECT s.kind,s.cache_key FROM message_terms
              JOIN message_sources s ON s.id=message_terms.rowid
              WHERE message_terms MATCH ? AND s.environment_id=?
          )`;
          return database.getAllAsync<EnvironmentThreadSearchMatch>(
            `
        WITH hits AS (
          SELECT c.environment_id AS environmentId,c.thread_id AS threadId,t.project_id AS projectId,
          j.value->>'role' AS source,j.value->>'id' AS messageId,j.value->>'text' AS body,
          instr(lower(j.value->>'text'),lower(?)) AS pos,c.updated_at AS stamp,
          row_number() OVER (PARTITION BY c.thread_id ORDER BY c.updated_at DESC,j.key DESC) AS n
          FROM client_cache c JOIN client_cache t ON t.environment_id=c.environment_id
          AND t.kind='thread' AND t.cache_key=c.thread_id,json_each(c.messages) j
          WHERE c.environment_id=? AND t.project_id IS NOT NULL AND c.kind IN ('thread','history')
          AND (? IS NULL OR t.project_id IN (SELECT value FROM json_each(?)))
          ${filter}
          AND instr(lower(j.value->>'text'),lower(?))>0
        ) SELECT environmentId,threadId,projectId,source,messageId,NULL AS messageCreatedAt,
          substr(body,max(1,pos-48),220) AS snippet FROM hits WHERE n=1 ORDER BY stamp DESC LIMIT 50
        `,
            query,
            environmentId,
            scopeJson(projects),
            scopeJson(projects),
            ...(phrase === null ? [] : [phrase, environmentId]),
            query,
          );
        },
        catch: databaseError("load-cache"),
      }),
    ),
    loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
      if (kind === "thread") {
        const key = warmKey(environmentId, cacheKey);
        const hit = warm.get(key);
        if (hit !== undefined) {
          warm.delete(key);
          cacheStats.hits++;
          cacheStats.readMs = 0;
          cacheStats.savedBytes += new TextEncoder().encode(hit).length;
          return Option.some(hit);
        }
      }
      const now = yield* Clock.currentTimeMillis;
      const row = yield* Effect.tryPromise({
        try: () =>
          database.getFirstAsync<{ readonly payload: string }>(
            `SELECT payload
                     FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?
                       AND (kind != 'pull-request' OR updated_at >= ?)`,
            environmentId,
            kind,
            cacheKey,
            now - 30 * 24 * 60 * 60_000,
          ),
        catch: databaseError("load-cache"),
      });
      if (kind === "shell") preload(environmentId);
      let raw = row?.payload;
      if (raw === CHUNKED) {
        const blocks = yield* Effect.tryPromise({
          try: () =>
            database.getAllAsync<{ body: string }>(
              `SELECT body FROM cache_blocks WHERE environment_id=? AND kind=? AND cache_key=? ORDER BY part`,
              environmentId,
              kind,
              cacheKey,
            ),
          catch: databaseError("load-cache"),
        });
        raw = blocks.length ? blocks.map((b) => b.body).join("") : undefined;
      }
      if (kind === "thread" || kind === "history") {
        cacheStats.readMs = (yield* Clock.currentTimeMillis) - now;
        if (raw === undefined) cacheStats.misses++;
        else {
          cacheStats.hits++;
          cacheStats.savedBytes += new TextEncoder().encode(raw).length;
        }
      }
      return Option.fromNullishOr(raw);
    }),
    hasHistoryPage: Effect.fn("MobileDatabase.hasHistoryPage")((id, key) =>
      Effect.tryPromise({
        try: async () =>
          !!(await database.getFirstAsync(
            "SELECT 1 FROM client_cache WHERE environment_id=? AND kind='history' AND cache_key=?",
            id,
            key,
          )),
        catch: databaseError("load-cache"),
      }),
    ),
    listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
      Effect.tryPromise({
        try: () =>
          database.getAllAsync<{ readonly payload: string }>(
            "SELECT payload FROM client_cache WHERE kind = ? ORDER BY updated_at",
            kind,
          ),
        catch: databaseError("list-cache"),
      }).pipe(Effect.map((rows) => rows.map((row) => row.payload))),
    ),
    saveCache: Effect.fn("MobileDatabase.saveCache")(
      (environmentId, kind, cacheKey, schemaVersion, payload, index) =>
        Effect.tryPromise({
          try: async () => {
            if (kind === "thread") invalidate(warmKey(environmentId, cacheKey));
            // Bound offline PR caches to 32 MiB and 256 responses per environment; reject huge diffs that would evict everything.
            if (
              kind === "pull-request" &&
              new TextEncoder().encode(payload).length > 4 * 1024 * 1024
            )
              return;
            const messages = indexJson(index);
            const split = (kind === "history" || kind === "thread") && payload.length > BLOCK;
            const save = async (transaction: SQLiteDatabase) => {
              if (split) await transaction.execAsync("PRAGMA busy_timeout = 3000;");
              await transaction.runAsync(
                `INSERT INTO client_cache
                  (environment_id, kind, cache_key, schema_version, payload, updated_at,thread_id,project_id,messages,bytes)
                 VALUES (?, ?, ?, ?, ?, ?,?,?,?,?)
                 ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
                   schema_version = excluded.schema_version,
                   payload = excluded.payload,
                   updated_at = excluded.updated_at,thread_id=excluded.thread_id, project_id=excluded.project_id,
                   messages=excluded.messages,bytes=excluded.bytes`,
                environmentId,
                kind,
                cacheKey,
                schemaVersion,
                split ? CHUNKED : payload,
                Date.now(),
                index?.threadId ?? null,
                index?.projectId ?? null,
                messages,
                new TextEncoder().encode(payload).length +
                  (index ? new TextEncoder().encode(messages).length : 0),
              );
              if (split) {
                for (let start = 0, part = 0; start < payload.length; part++) {
                  let end = Math.min(payload.length, start + BLOCK);
                  const last = payload.charCodeAt(end - 1);
                  if (end < payload.length && last >= 0xd800 && last <= 0xdbff) end--;
                  await transaction.runAsync(
                    "INSERT INTO cache_blocks VALUES (?,?,?,?,?)",
                    environmentId,
                    kind,
                    cacheKey,
                    part,
                    payload.slice(start, end),
                  );
                  start = end;
                }
              }
              if (kind === "pull-request") {
                await transaction.runAsync(
                  `DELETE FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                   AND cache_key IN (
                     SELECT cache_key FROM (
                       SELECT cache_key, updated_at,
                         ROW_NUMBER() OVER (ORDER BY updated_at DESC, cache_key) AS position,
                         SUM(LENGTH(CAST(payload AS BLOB))) OVER (
                           ORDER BY updated_at DESC, cache_key
                         ) AS total_bytes
                       FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                     ) WHERE position > 256 OR total_bytes > 33554432 OR updated_at < ?
                   )`,
                  environmentId,
                  environmentId,
                  Date.now() - 30 * 24 * 60 * 60_000,
                );
              }
            };
            if (split) await database.withExclusiveTransactionAsync(save);
            else await save(database);
            if (kind === "thread" || kind === "history") {
              cacheStats.lastWrite = timestamp();
              if (cacheStats.lastWrite >= nextTrim) await trim();
            }
          },
          catch: (cause) => {
            cacheStats.failures++;
            return databaseError("save-cache")(cause);
          },
        }).pipe(Effect.asVoid, cacheWriter.withPermits(1)),
    ),
    invalidateHistory: Effect.fn("MobileDatabase.invalidateHistory")((environmentId, threadId) =>
      Effect.tryPromise({
        try: () => {
          pageEpoch++;
          return database.runAsync(
            "DELETE FROM client_cache WHERE environment_id=? AND kind='history' AND thread_id=?",
            environmentId,
            threadId,
          );
        },
        catch: databaseError("remove-cache"),
      }).pipe(Effect.asVoid),
    ),
    removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
      Effect.tryPromise({
        try: () => {
          if (kind === "thread") {
            invalidate(warmKey(environmentId, cacheKey));
            const prefix = historyPrefix(cacheKey);
            return database.runAsync(
              `DELETE FROM client_cache WHERE environment_id = ? AND (
                (kind IN ('thread','reading') AND cache_key = ?) OR
                (kind = 'history' AND substr(cache_key, 1, length(?)) = ?))`,
              environmentId,
              cacheKey,
              prefix,
              prefix,
            );
          }
          return database.runAsync(
            `DELETE FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          );
        },
        catch: databaseError("remove-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
      Effect.tryPromise({
        try: () => {
          if (kind === "history") pageEpoch++;
          if (kind === "thread") invalidate();
          return database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          );
        },
        catch: databaseError("clear-cache-kind"),
      }).pipe(Effect.asVoid),
    ),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
      Effect.tryPromise({
        try: () => {
          epoch++;
          pageEpoch++;
          invalidate();
          return database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ?",
            environmentId,
          );
        },
        catch: databaseError("clear-environment-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearAllCaches: Effect.tryPromise({
      try: () => {
        epoch++;
        pageEpoch++;
        invalidate();
        return database.runAsync("DELETE FROM client_cache");
      },
      catch: databaseError("clear-all-caches"),
    }).pipe(Effect.asVoid),
    inspectCaches: Effect.tryPromise({
      try: () =>
        database.getAllAsync<unknown>(`
                SELECT
                  environment_id AS environmentId,
                  kind,
                  COUNT(*) AS recordCount,
                  SUM(CASE WHEN bytes>0 THEN bytes WHEN payload='@mobilelink/blocks/1' THEN
                     (SELECT SUM(length(CAST(body AS BLOB))) FROM cache_blocks b
                      WHERE b.environment_id=client_cache.environment_id AND b.kind=client_cache.kind
                        AND b.cache_key=client_cache.cache_key)
                  ELSE length(CAST(payload AS BLOB)) END) AS payloadBytes
                FROM client_cache
                GROUP BY environment_id, kind
                ORDER BY environment_id, kind
              `),
      catch: databaseError("inspect-caches"),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ClientCacheSummaryRows)),
      Effect.mapError(databaseError("inspect-caches")),
      Effect.map((rows): ReadonlyArray<ClientCacheSummaryRow> =>
        rows.map((row) => ({
          environmentId: row.environmentId as EnvironmentId,
          kind: row.kind,
          recordCount: row.recordCount,
          payloadBytes: row.payloadBytes,
        })),
      ),
    ),
    loadPreferencesJson: Effect.tryPromise({
      try: () =>
        database.getFirstAsync<StoredPreferencesJson>(
          `SELECT payload, updated_at AS updatedAt
                 FROM client_preferences
                 WHERE singleton = 1`,
        ),
      catch: databaseError("load-preferences"),
    }).pipe(Effect.map(Option.fromNullishOr)),
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            `INSERT INTO client_preferences (singleton, payload, updated_at)
                   VALUES (1, ?, ?)
                   ON CONFLICT (singleton) DO UPDATE SET
                     payload = excluded.payload,
                     updated_at = excluded.updated_at`,
            payload,
            updatedAt,
          ),
        catch: databaseError("save-preferences"),
      }).pipe(Effect.asVoid),
    ),
  });
});

function makeUnavailable(error: MobileDatabaseError): MobileDatabase["Service"] {
  const fail = Effect.fail(error);
  return MobileDatabase.of({
    loadCache: Effect.fn("MobileDatabase.loadCache")(() => fail),
    listCache: Effect.fn("MobileDatabase.listCache")(() => fail),
    saveCache: Effect.fn("MobileDatabase.saveCache")(() => fail),
    removeCache: Effect.fn("MobileDatabase.removeCache")(() => fail),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")(() => fail),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")(() => fail),
    clearAllCaches: fail,
    inspectCaches: fail,
    loadPreferencesJson: fail,
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")(() => fail),
  });
}

export const make = Effect.result(makeAvailable).pipe(
  Effect.map((result) =>
    result._tag === "Success" ? result.success : makeUnavailable(result.failure),
  ),
);

export const layer = Layer.effect(MobileDatabase, make);
