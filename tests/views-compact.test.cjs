const { test } = require("node:test");
const assert = require("node:assert/strict");

function snapshot(threadId, status) {
  const item = { id: threadId + ":item:1", threadId, status, type: "assistant_message" };
  return {
    snapshotSequence: 1,
    projection: {
      thread: { id: threadId },
      turnItems: [item],
      visibleTurnItems: [{ position: 0, visibility: "local", sourceThreadId: threadId, sourceItemId: item.id, item }],
    },
  };
}

test("bridge threads keep their turn items in compacted snapshots", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, harness: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: (id) => ["antigravity:", "claude:", "dsh:"].some((prefix) => id?.startsWith(prefix)),
    defaultModel: async () => "default",
  });
  for (const id of ["antigravity:203220a5-08ab-41e9-b3bf-cc202e3931c9", "claude:abc", "dsh:abc"]) {
    const input = snapshot(id, "completed");
    const output = views.compactSnapshot(input, true);
    assert.equal(output, input, id + " should not be compacted");
    assert.equal(views.compactSnapshot(input, false), input);
  }
});

test("desktop threads still drop locally visible turn items", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, harness: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: () => false,
    defaultModel: async () => "default",
  });
  const output = views.compactSnapshot(snapshot("11111111-1111-4111-8111-111111111111"), true);
  assert.equal(output.turnItemsOmitLocalVisible, true);
  assert.deepEqual(output.projection.turnItems, []);
  assert.equal(output.projection.visibleTurnItems.length, 1);
});

test("snapshots are left alone when the client did not ask for compaction", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, harness: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: () => false,
    defaultModel: async () => "default",
  });
  const input = snapshot("11111111-1111-4111-8111-111111111111");
  assert.equal(views.compactSnapshot(input, false), input);
});
