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
