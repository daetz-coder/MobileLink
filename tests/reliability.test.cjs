const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "mobilelink-reliability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a lost turn acknowledgement survives restart, newer turns and concurrent retries", async (t) => {
  const { createTurnReceipts } = await import("../bridge/turn-receipts.mjs");
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const dir = fixture(t);
  const command = {
    type: "message.dispatch",
    threadId: randomUUID(),
    messageId: randomUUID(),
    dispatchMode: { type: "start_immediately" },
    text: "Hello",
  };
  let attempts = 0;
  let visible = false;
  const client = {
    async call(method, args) {
      if (method === "thread/resume") return {};
      if (method === "thread/turns/list") {
        if (!args.cursor) return { data: [{ items: [] }], nextCursor: "older" };
        return {
          data: visible ? [{ items: [{ type: "userMessage", clientId: command.messageId }] }] : [],
        };
      }
      assert.equal(method, "turn/start");
      attempts++;
      throw Error("lost");
    },
  };
  const send = (receipts) => dispatch(client, undefined, command, undefined, receipts);
  await assert.rejects(send(createTurnReceipts(dir)), /lost/);
  await assert.rejects(send(createTurnReceipts(dir)), /unconfirmed/);
  visible = true;
  const restarted = createTurnReceipts(dir);
  await Promise.all([send(restarted), send(restarted)]);
  visible = false;
  await send(createTurnReceipts(dir));
  assert.equal(attempts, 1);
});

test("terminal status beyond the first ten is backfilled, cached rows are marked offline", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({ claude: {}, defaultModel: async () => "model" });
  const now = Math.floor(Date.now() / 1000);
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: randomUUID(),
    cwd: "/project",
    createdAt: now - 100,
    updatedAt: now - i,
    status: { type: "idle" },
  }));
  const client = {
    async call(method) {
      if (method === "thread/list") return { data: rows };
      if (method === "thread/loaded/list") return { data: [] };
      if (method === "thread/turns/list")
        return { data: [{ id: "run", status: "failed", completedAt: now }] };
      throw Error(method);
    },
  };
  const first = await views.readDesktopShell(client, false);
  assert.equal(first.threads[10].status, "failed");
  const second = await views.readDesktopShell(client, false);
  assert.equal(second.threads[24].status, "failed");
  const fallback = await views.readDesktopShell(
    {
      call: async () => {
        throw Error("offline");
      },
    },
    false,
  );
  assert.ok(fallback.threads[0].desktopOfflineSince);
  assert.equal(second.threads[0].desktopOfflineSince, undefined);
  assert.equal(
    (await views.readDesktopShell(client, false)).threads[0].desktopOfflineSince,
    undefined,
  );
});

test("partial searches, long queries and cancellation remain distinct", async () => {
  const { threadSearchReader } = await import("../bridge/thread-search.mjs");
  const reader = threadSearchReader(async (id) => {
    if (id === "bad") throw Error("offline");
    return {
      projection: {
        visibleTurnItems: [
          { item: { messageId: "m", type: "assistant_message", text: "a".repeat(200) + "b" } },
        ],
      },
    };
  });
  const signal = new AbortController().signal;
  const result = await reader.search(
    [{ id: "bad" }, { id: "ok" }],
    { query: "a".repeat(200) + "c" },
    signal,
  );
  assert.deepEqual(result, { matches: [], failedThreads: 1 });
  const controller = new AbortController();
  let pages = 0;
  await threadSearchReader(async () => {
    pages++;
    controller.abort();
    return { historyCursor: "next", projection: { visibleTurnItems: [] } };
  }).search([{ id: "x" }], { query: "text" }, controller.signal);
  assert.equal(pages, 1);
});

test("test command display distinguishes execution, shell exit codes and truncation", async () => {
  const { threadResult } = await import("../bridge/thread-result.mjs");
  const changes = Array.from({ length: 26 }, (_, i) => ({ path: String(i) }));
  const projection = {
    thread: { latestRunId: "r" },
    messages: [],
    turnItems: [
      { type: "file_change", runId: "r", changes },
      ...["echo npm test", "npm test || true", "vp test run"].map((input) => ({
        runId: "r",
        type: "command_execution",
        input,
        exitCode: 0,
      })),
    ],
  };
  const result = threadResult({ projection });
  assert.equal(result.files.length, 26);
  assert.deepEqual(result.tests, [
    { command: "npm test || true", exitCode: null },
    { command: "vp test run", exitCode: 0 },
  ]);
  changes.push(...Array.from({ length: 500 }, (_, i) => ({ path: "more" + i })));
  assert.equal(threadResult({ projection }).totalFiles, 526);
  assert.equal(threadResult({ projection }).truncated, true);
});

test("future visit watermarks cannot hide new replies after clock correction", async (t) => {
  const { threadVisits } = await import("../bridge/thread-visits.mjs");
  const state = fixture(t);
  const now = Date.now();
  const iso = (d) => new Date(now + d).toISOString();
  writeFileSync(
    join(state, "thread-visits.json"),
    JSON.stringify({ baselineAt: iso(-5000), visits: [["old", iso(3600000)]] }),
  );
  const tracker = threadVisits(state, () => now);
  assert.equal(tracker.record("new", iso(3600000)), false);
  assert.equal(tracker.record("new", iso(0)), true);
  assert.equal(tracker.apply({ id: "old", latestRunCompletedAt: iso(1000) }).lastVisitedAt, iso(0));
});

test("new text files count the last line without newline, binary files are excluded", async (t) => {
  const { readGitStatus } = await import("../bridge/thread-git-review.mjs");
  const cwd = fixture(t);
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "note.txt"), "one\ntwo");
  writeFileSync(join(cwd, "blob"), Buffer.from([1, 0, 2]));
  const result = await readGitStatus(cwd);
  assert.equal(result.local.workingTree.insertions, 2);
});

test("hidden child approvals reach the parent catalog without changing the response owner", async () => {
  const { createCatalogSync } = await import("../bridge/native-host/catalog.mjs");
  const request = { id: "child-request", kind: "command", createdAt: new Date().toISOString() };
  const sync = createCatalogSync({
    openDesktop: () => ({ close() {} }),
    requestSources: new Map([[{ summaries: () => [{ threadId: "child", request }] }, {}]]),
    readCatalogShell: async () => ({
      snapshotSequence: 1, projects: [],
      threads: [{ id: "parent", pendingRuntimeRequest: null,
        pendingBackgroundTasks: [{ kind: "subagent", childThreadId: "child" }] }],
    }),
  });
  try {
    const { threads } = await sync.readCatalog();
    assert.deepEqual(threads[0].pendingChildRequest, request);
    assert.equal(threads[0].pendingRuntimeRequest, null);
  } finally { sync.close(); }
});
