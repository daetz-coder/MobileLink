// Offline observations. No user data, running bridge, network or provider required.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { dispatch, shellSnapshot } from "../../bridge/t3-desktop.mjs";
import { threadSearchReader } from "../../bridge/thread-search.mjs";
import { threadResult } from "../../bridge/thread-result.mjs";
import { threadVisits } from "../../bridge/thread-visits.mjs";
import { readGitStatus } from "../../bridge/thread-git-review.mjs";
import { createThreadViews } from "../../bridge/native-host/views.mjs";
import { installTaskPush } from "../../bridge/task-push.mjs";

const state = mkdtempSync(join(tmpdir(), "mobilelink-check-"));
try {
  const now = Math.floor(Date.now() / 1000);
  const rows = Array.from({ length: 11 }, (_, i) => ({
    id: "chat" + i,
    cwd: state,
    createdAt: now - 20,
    updatedAt: now - i,
    status: { type: "idle" },
  }));
  const desktop = {
    async call(method, args) {
      if (method === "thread/list") return { data: rows };
      if (method === "thread/loaded/list") return { data: [] };
      if (method === "thread/turns/list")
        return {
          data: [
            {
              id: "run" + args.threadId,
              status: "failed",
              startedAt: now - 15,
              completedAt: now - Number(args.threadId.slice(4)),
            },
          ],
        };
      throw Error(method);
    },
  };
  const command = {
    type: "message.dispatch",
    threadId: "12345678-1234-1234-1234-123456789012",
    messageId: "mobile-message",
    text: "fixture",
    dispatchMode: { type: "start_immediately" },
  };
  const history = [];
  let starts = 0;
  const sender = {
    async call(method, args) {
      if (method === "thread/resume") return {};
      if (method === "thread/turns/list") return { data: history.slice(0, args.limit) };
      if (method === "turn/start") {
        starts++;
        history.unshift({ items: [{ type: "userMessage", clientId: args.clientUserMessageId }] });
        if (starts === 1) throw Error("ack lost");
        return {};
      }
      throw Error(method);
    },
  };
  try {
    await dispatch(sender, null, command);
  } catch (error) {
    if (error.message !== "ack lost") throw error;
  }
  history.unshift({ items: [{ type: "userMessage", clientId: "other-device" }] });
  await dispatch(sender, null, command);
  console.log("turn/start calls with lost reply and intervening turn:", starts);
  const snapshot = await shellSnapshot(desktop);
  console.log(
    "11 failed runs, failed shells:",
    snapshot.threads.filter((t) => t.status === "failed").length,
    "last:",
    snapshot.threads.at(-1).status,
  );
  const views = createThreadViews({ claude: {}, defaultModel: async () => "default" });
  await views.readDesktopShell(desktop, false);
  const stale = await views.readDesktopShell(
    {
      async call() {
        throw Error("offline");
      },
    },
    false,
  );
  console.log(
    "offline fallback returns same snapshot:",
    stale ===
      (await views.readDesktopShell(
        {
          async call() {
            throw Error("offline");
          },
        },
        false,
      )),
    "threads:",
    stale.threads.length,
  );
  const search = threadSearchReader(async (id) => {
    if (id === "bad") throw Error("unavailable");
    return {
      projection: {
        visibleTurnItems: [
          { item: { type: "user_message", messageId: "m", text: "a".repeat(200) + "b" } },
        ],
      },
    };
  });
  const find = (ids, query) =>
    search.search(
      ids.map((id) => ({ id })),
      { query },
      new AbortController().signal,
    );
  console.log("one unavailable + one no hit:", await find(["bad", "good"], "needle"));
  console.log(
    "201st character differs, hits:",
    (await find(["good"], "a".repeat(200) + "c")).matches.length,
  );
  const abort = new AbortController();
  let pages = 0;
  await threadSearchReader(async () => {
    abort.abort();
    return {
      projection: { visibleTurnItems: [] },
      historyCursor: ++pages < 8 ? String(pages) : null,
    };
  }).search([{ id: "x" }], { query: "x" }, abort.signal);
  console.log("pages read after abort:", pages - 1);
  const result = threadResult({
    projection: {
      thread: { latestRunId: "r" },
      messages: [],
      turnItems: [
        {
          runId: "r",
          type: "file_change",
          changes: Array.from({ length: 26 }, (_, i) => ({ path: String(i) })),
        },
        ...[
          "echo npm test",
          "npm test || true",
          "npx vitest run",
          "pnpm exec playwright test",
          "vp test run",
        ].map((input) => ({ runId: "r", type: "command_execution", input, exitCode: 0 })),
      ],
    },
  });
  console.log(
    "26 files returned:",
    result.files.length,
    "truncated flag:",
    result.truncated,
    "tests:",
    result.tests,
  );
  const visits = threadVisits(state);
  const iso = (delta) => new Date(Date.now() + delta).toISOString();
  visits.record("x", iso(3600000));
  console.log("normal visit accepted after clock correction:", visits.record("x", iso(0)));
  const git = (...args) => execFileSync("git", args, { cwd: state, stdio: "pipe" });
  git("init", "-q");

  writeFileSync(join(state, "new.txt"), "one\ntwo\n");
  console.log(
    "new 2-line file:",
    (await readGitStatus(state)).local.workingTree.files.find((f) => f.path === "new.txt"),
  );
  let register,
    catalog = [],
    sent = [];
  const push = installTaskPush(
    {
      post(_, fn) {
        register = fn;
      },
    },
    {
      state,
      environmentId: "demo",
      accessToken: "fixture",
      watchRequests() {},
      readCatalog: async () => ({ threads: catalog }),
      fetchPush: async (_, req) => {
        const batch = JSON.parse(req.body);
        sent.push(...batch);
        return { ok: true, json: async () => ({ data: batch.map(() => ({ status: "ok" })) }) };
      },
    },
  );
  try {
    const token = "ExpoPushToken[abcdefghijk]";
    await register({ req: { json: async () => ({ token }) }, json: (body) => body });
    await new Promise((resolve) => setImmediate(resolve));
    catalog = [{ id: "x", status: "failed", latestRunId: "r", updatedAt: iso(0) }];
    await push.tick();
    console.log("push after client stops refreshing without remove:", sent.length);
    const before = sent.length;
    catalog = [
      { id: "parent", pendingSubagentRequest: "approval" },
      {
        id: "child",
        lineage: { relationshipToParent: "subagent" },
        pendingRuntimeRequest: { kind: "approval", id: "approval1", createdAt: iso(0) },
      },
    ];
    await push.tick();
    console.log("push count for child-only approval:", sent.length - before);
    await register({ req: { json: async () => ({ token, remove: true }) }, json: (body) => body });
  } finally {
    push.close();
  }
} finally {
  rmSync(state, { recursive: true, force: true });
}
