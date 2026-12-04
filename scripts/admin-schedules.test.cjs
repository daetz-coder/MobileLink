const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Hono } = require("hono");

test("scheduled prompt history is pruned after thirty days", async (t) => {
  const { installAdminSchedules } = await import("./admin-schedules.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-schedules-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const now = Date.now();
  const options = {
    state,
    sendPrompt: async () => {},
    workspaceForThread: async () => state,
    hasDevice: () => false,
    clock: () => now,
  };
  installAdminSchedules(new Hono(), options).close();

  const db = new DatabaseSync(join(state, "scheduled-prompts.sqlite"));
  db.prepare("INSERT INTO prompts (id, thread_id, device_id, text, due_at, status) VALUES (?, ?, ?, ?, ?, 'sent')")
    .run("old", "thread", "device", "old prompt", now - 40 * 24 * 60 * 60_000);
  db.prepare("INSERT INTO prompts (id, thread_id, device_id, text, due_at, status) VALUES (?, ?, ?, ?, ?, 'sent')")
    .run("recent", "thread", "device", "recent prompt", now - 60_000);
  db.close();

  installAdminSchedules(new Hono(), options).close();
  const check = new DatabaseSync(join(state, "scheduled-prompts.sqlite"));
  const ids = check.prepare("SELECT id FROM prompts ORDER BY id").all().map((row) => row.id);
  check.close();
  assert.deepEqual(ids, ["recent"]);
});
