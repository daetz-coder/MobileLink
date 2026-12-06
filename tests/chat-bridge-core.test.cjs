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
