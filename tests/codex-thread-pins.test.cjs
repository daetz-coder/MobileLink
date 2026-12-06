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
