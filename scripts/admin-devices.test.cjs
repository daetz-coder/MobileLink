const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("corrupt admin settings fall back to defaults and invalid writes preserve saved settings", async (t) => {
  const { adminDeviceStore } = await import("./admin-devices.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-admin-settings-"));
  const store = adminDeviceStore(state);
  t.after(async () => {
    store.close();
    await rm(state, { recursive: true, force: true });
  });
  const db = new DatabaseSync(join(state, "admin-devices.sqlite"));
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('admin', ?)").run("{");
  db.close();
  assert.deepEqual(store.settings(), { terminalIdleMinutes: 20, scheduledPromptsEnabled: true });
  store.updateSettings({ terminalIdleMinutes: 5, scheduledPromptsEnabled: false });
  for (const invalid of [null, { terminalIdleMinutes: 0, scheduledPromptsEnabled: true },
    { terminalIdleMinutes: 20, scheduledPromptsEnabled: "true" }]) {
    assert.throws(() => store.updateSettings(invalid), /Invalid Mac bridge settings/);
  }
  assert.deepEqual(store.settings(), { terminalIdleMinutes: 5, scheduledPromptsEnabled: false });
});
