const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("malformed pin entries are ignored instead of failing at startup", async () => {
  const { codexThreadPins } = await import("../bridge/codex-thread-pins.mjs");
  const state = mkdtempSync(join(tmpdir(), "mc-pins-"));
  try {
    writeFileSync(join(state, "codex-thread-pins.json"), JSON.stringify([
      null,
      1,
      ["thread-1", { pinnedAt: "2026-01-01T00:00:00.000Z", pinOrderKey: "00000001" }],
      ["thread-2", null],
      ["thread-3", ["not-an-object"]],
    ]));
    const pins = codexThreadPins(state);
    assert.deepEqual(pins.apply({ id: "thread-1" }), {
      id: "thread-1",
      pinnedAt: "2026-01-01T00:00:00.000Z",
      pinOrderKey: "00000001",
    });
    assert.deepEqual(pins.apply({ id: "thread-2" }), { id: "thread-2" });
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("pin entries only carry pin metadata and never touch the prototype", async () => {
  const { codexThreadPins } = await import("../bridge/codex-thread-pins.mjs");
  const state = mkdtempSync(join(tmpdir(), "mc-pins-safe-"));
  try {
    writeFileSync(join(state, "codex-thread-pins.json"), "[" + [
      '["thread-1",{"pinnedAt":"2026-01-01T00:00:00.000Z","pinOrderKey":"a","id":"other","status":"failed"}],',
      '["thread-2",{"pinnedAt":"2026-01-01T00:00:00.000Z","__proto__":{"status":"failed"}}],',
      '["thread-3",{"pinnedAt":5}]',
    ].join("") + "]");
    const pins = codexThreadPins(state);
    assert.deepEqual(pins.apply({ id: "thread-1" }), {
      id: "thread-1",
      pinnedAt: "2026-01-01T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const second = pins.apply({ id: "thread-2" });
    assert.deepEqual(second, { id: "thread-2", pinnedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(Object.getPrototypeOf(second), Object.prototype);
    assert.deepEqual(pins.apply({ id: "thread-3" }), { id: "thread-3" });
    pins.change("thread-4", { pinnedAt: "2026-02-01T00:00:00.000Z", id: "other" });
    assert.deepEqual(pins.apply({ id: "thread-4" }), {
      id: "thread-4",
      pinnedAt: "2026-02-01T00:00:00.000Z",
    });
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
