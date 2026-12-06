const assert = require("node:assert/strict");
const { test } = require("node:test");

const at = (second) => `2026-01-01T00:00:0${second}.000Z`;
const snapshot = () => ({
  snapshotSequence: 1,
  projects: [{ id: "a" }],
  threads: [{ id: "t1", updatedAt: at(1) }],
});

test("no supplement keeps the same catalog object", async () => {
  const { mergeShellCatalogs } = await import("../bridge/harness-conversations.mjs");
  const base = snapshot();
  assert.equal(mergeShellCatalogs(base), base);
  assert.equal(mergeShellCatalogs(base, null, undefined), base);
});

test("merges every supplement in one pass", async () => {
  const { mergeShellCatalogs } = await import("../bridge/harness-conversations.mjs");
  const merged = mergeShellCatalogs(
    snapshot(),
    { projects: [{ id: "b" }], threads: [{ id: "t2", updatedAt: at(3) }] },
    { projects: [{ id: "a" }, { id: "c" }], threads: [{ id: "t3", updatedAt: at(2) }] },
  );
  assert.deepEqual(merged.projects.map(({ id }) => id), ["a", "b", "c"]);
  assert.deepEqual(merged.threads.map(({ id }) => id), ["t2", "t3", "t1"]);
});

test("project-only changes reuse the thread array", async () => {
  const { mergeShellCatalogs } = await import("../bridge/harness-conversations.mjs");
  const base = snapshot();
  const merged = mergeShellCatalogs(base, { projects: [{ id: "b" }], threads: [] });
  assert.notEqual(merged, base);
  assert.equal(merged.threads, base.threads);
  assert.deepEqual(merged.projects.map(({ id }) => id), ["a", "b"]);
});
