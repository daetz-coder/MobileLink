const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("queuePrompt deduplicates a delivered message and holds a busy queue", async () => {
  const { queuePrompt } = await import("../bridge/chat-bridge-core.mjs");
  const data = { queue: [], accepted: [], last: null, held: false };
  const row = { cwd: "/workspace", data };
  const update = (_id, _row, changes) => Object.assign(data, changes);
  const deliver = (requestId, text) => queuePrompt(
    { lookup: async () => row, session: () => row, update, kick: () => {} },
    "thread", requestId, text,
  );

  await deliver("message-1", "hello");
  await deliver("message-1", "hello");
  assert.equal(data.queue.length, 1);
  assert.deepEqual(data.accepted, ["message-1"]);

  data.last = { id: "older", status: "running" };
  await deliver("message-2", "again");
  assert.equal(data.held, true);
  assert.equal(data.queue.length, 2);
});

test("createSessionStore ignores unusable files and persists new sessions atomically", async (t) => {
  const { createSessionStore } = await import("../bridge/chat-bridge-core.mjs");
  const directory = mkdtempSync(join(tmpdir(), "mc-bridge-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const kept = randomUUID();
  const broken = randomUUID();
  const at = new Date().toISOString();
  writeFileSync(join(directory, kept + ".json"), JSON.stringify({
    cwd: "/workspace", queue: [], createdAt: at, updatedAt: at,
  }));
  writeFileSync(join(directory, broken + ".json"), "null");
  const options = { directory, prefix: "test:", isId: (id) => /^[0-9a-f-]{36}$/i.test(id) };
  const store = createSessionStore(options);
  assert.equal(store.overrides.has("test:" + kept), true);
  assert.equal(store.overrides.has("test:" + broken), false);

  store.save("test:" + broken, { cwd: "/workspace", queue: [], createdAt: at, updatedAt: at });
  const reloaded = createSessionStore(options);
  assert.equal(reloaded.overrides.get("test:" + broken).cwd, "/workspace");

  const turns = [{ id: "turn-1", items: [{ type: "userMessage", content: [{ type: "text", text: "hi" }] }] }];
  store.save("test:" + broken, { cwd: "/workspace", queue: [], createdAt: at, updatedAt: at, turns });
  const reloadedWithTurns = createSessionStore(options);
  assert.deepEqual(reloadedWithTurns.overrides.get("test:" + broken).turns, turns);
});

test("bounded detail pages keep only the requested turns and page back by cursor", async () => {
  const { paginateDetail } = await import("../bridge/chat-bridge-core.mjs");
  const turns = Array.from({ length: 10 }, (_, index) => ({
    id: `thread:run:${index}`,
    startedAt: index,
    completedAt: index,
    status: "completed",
    items: [{ type: "userMessage", id: `m${index}`, content: [{ type: "text", text: `turn ${index}` }] }],
  }));
  const row = { id: "thread", data: {}, cwd: "/workspace" };
  const page = (options) => paginateDetail({
    id: "thread", row, turns, running: null, job: null, modelSlug: "default",
    label: "Test", applySummary: () => {}, ...options,
  });

  const first = page({ bounded: true, boundedTurns: 4 });
  assert.equal(first.projection.runs.length, 4);
  assert.equal(first.projection.runs[0].id, "thread:run:6");
  assert.equal(first.historyCursor, "thread:run:6");
  assert.equal(first.hasMoreHistory, true);

  const older = page({ bounded: true, boundedTurns: 4, cursor: first.historyCursor });
  assert.equal(older.projection.runs.length, 4);
  assert.equal(older.projection.runs[0].id, "thread:run:2");

  assert.equal(page({ bounded: false }).projection.runs.length, 10);
  assert.equal(page({ bounded: true }).projection.runs.length, 10);
});

test("dispatchBridgeCommand promotes queued messages to steer immediately", async () => {
  const { dispatchBridgeCommand } = await import("../bridge/chat-bridge-core.mjs");
  const { queueRunId } = await import("../bridge/t3-desktop.mjs");
  const first = { id: "q-1", requestId: "req-1", text: "first" };
  const second = { id: "q-2", requestId: "req-2", text: "second" };
  let terminated = false;
  let kicked = 0;
  const row = {
    running: {
      turn: { id: "turn-1" },
      stopping: false,
      promoteQueued: false,
      terminate: () => {
        terminated = true;
      },
    },
    data: { held: true, queue: [first, second] },
  };
  const update = (_id, target, patch) => {
    target.data = { ...target.data, ...patch };
  };
  const handled = dispatchBridgeCommand(
    {
      type: "queued-message.promote-to-steer",
      queuedRunId: queueRunId(second),
      targetRunId: "turn-1",
    },
    { id: "thread", row, update, kick: () => { kicked++; }, touch: () => {}, label: "Test" },
  );
  assert.equal(handled, true);
  assert.equal(row.data.held, false);
  assert.deepEqual(row.data.queue, [second, first]);
  assert.equal(row.running.promoteQueued, true);
  assert.equal(row.running.stopping, true);
  assert.equal(terminated, true);
  assert.equal(kicked, 0);

  row.running = null;
  assert.throws(() => dispatchBridgeCommand(
    { type: "queued-message.promote-to-steer", queuedRunId: queueRunId(first), targetRunId: "turn-1" },
    { id: "thread", row, update, kick: () => { kicked++; }, label: "Test" },
  ), /turn changed/);
  const handledIdle = dispatchBridgeCommand(
    {
      type: "queued-run.start",
      runId: queueRunId(first),
    },
    { id: "thread", row, update, kick: () => { kicked++; }, touch: () => {}, label: "Test" },
  );
  assert.equal(handledIdle, true);
  assert.deepEqual(row.data.queue, [first, second]);
  assert.equal(kicked, 1);
});

test("queuePrompt starts immediately via startNow when idle without flashing into queue", async () => {
  const { queuePrompt } = await import("../bridge/chat-bridge-core.mjs");
  const data = { queue: [], accepted: [], last: null, held: false };
  const row = { cwd: "/workspace", data, running: null };
  let updates = 0;
  let kicks = 0;
  const started = [];
  const update = (_id, _row, changes) => {
    updates++;
    Object.assign(data, changes);
  };
  const startNow = async (_id, target, entry, accepted) => {
    started.push(entry.text);
    target.running = { turn: { id: "turn-1" } };
    data.accepted = accepted;
    data.last = { id: "turn-1", status: "running" };
    return true;
  };
  const deliver = (requestId, text) => queuePrompt(
    { lookup: async () => row, session: () => row, update, kick: () => { kicks++; }, startNow },
    "thread", requestId, text,
  );

  await deliver("msg-1", "first idle");
  assert.deepEqual(started, ["first idle"]);
  assert.equal(updates, 0);
  assert.equal(kicks, 0);
  assert.equal(data.queue.length, 0);
  assert.deepEqual(data.accepted, ["msg-1"]);

  // Duplicate requestId after direct start is ignored
  await deliver("msg-1", "first idle");
  assert.equal(started.length, 1);
  assert.equal(data.queue.length, 0);

  // While running, a second message queues normally
  await deliver("msg-2", "second while busy");
  assert.equal(started.length, 1);
  assert.equal(updates, 1);
  assert.equal(kicks, 1);
  assert.equal(data.queue.length, 1);
  assert.equal(data.queue[0].text, "second while busy");
});

test("a metadata-only write migrates legacy inline turns before removing them", async (t) => {
  const { createSessionStore } = await import("../bridge/chat-bridge-core.mjs");
  const directory = mkdtempSync(join(tmpdir(), "mc-legacy-turns-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = randomUUID();
  const id = "antigravity:" + key;
  const turns = [{ id: "mobile-only", items: [] }];
  writeFileSync(join(directory, key + ".json"), JSON.stringify({ cwd: directory, queue: [], turns }));
  const open = () => createSessionStore({ directory, prefix: "antigravity:", isId: k => k === key });
  const store = open();
  store.save(id, { ...store.overrides.get(id), pinnedAt: new Date().toISOString() });
  assert.deepEqual(open().overrides.get(id).turns, turns);
});
