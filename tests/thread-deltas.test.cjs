const assert = require("node:assert/strict");
const { test } = require("node:test");

const thread = (overrides = {}) => ({
  id: "thread-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const projection = (overrides = {}) => ({
  thread: thread(),
  updatedAt: "2026-01-01T00:00:00.000Z",
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  ...overrides,
});

const run = { id: "run-1", ordinal: 1, status: "running" };
const item = {
  id: "item-1",
  ordinal: 0,
  runId: "run-1",
  type: "assistant_message",
  text: "hello",
  status: "running",
};
const visible = (value) => [
  {
    position: value.ordinal,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: value.id,
    item: value,
  },
];

test("only a timestamp bump needs no stream item", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const result = diffThreadProjection(
    projection(),
    projection({ updatedAt: "2026-01-01T00:00:01.000Z" }),
  );
  assert.deepEqual(result, { kind: "none" });
});

test("streaming text and a new run become domain events", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const result = diffThreadProjection(
    projection(),
    projection({ runs: [run], turnItems: [item], visibleTurnItems: visible(item) }),
  );
  assert.equal(result.kind, "events");
  assert.deepEqual(result.events.map(({ type }) => type), [
    "run.created",
    "turn-item.updated",
  ]);
  assert.equal(result.events[1].payload.text, "hello");
});

test("a changed item updates in place without resending the snapshot", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const before = projection({ runs: [run], turnItems: [item], visibleTurnItems: visible(item) });
  const updated = { ...item, text: "hello world" };
  const result = diffThreadProjection(
    before,
    projection({ runs: [run], turnItems: [updated], visibleTurnItems: visible(updated) }),
  );
  assert.equal(result.kind, "events");
  assert.deepEqual(result.events.map(({ type }) => type), ["turn-item.updated"]);
  assert.equal(result.events[0].payload.text, "hello world");
});

test("a removed or reordered turn needs a snapshot", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const first = projection({ turnItems: [item], visibleTurnItems: visible(item) });
  assert.equal(diffThreadProjection(first, projection()).kind, "snapshot");

  const second = { ...item, id: "item-2", ordinal: 1 };
  const reordered = projection({
    turnItems: [second, item],
    visibleTurnItems: [...visible(second), ...visible(item)],
  });
  assert.equal(diffThreadProjection(first, reordered).kind, "snapshot");
});

test("a new item must append after the current ordinals", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const before = projection({ turnItems: [item], visibleTurnItems: visible(item) });
  const inserted = { ...item, id: "item-2", ordinal: 0 };
  const result = diffThreadProjection(
    before,
    projection({ turnItems: [item, inserted], visibleTurnItems: visible(item) }),
  );
  assert.equal(result.kind, "snapshot");
});

test("thread metadata and unknown fields keep or fall back as expected", async () => {
  const { diffThreadProjection } = await import("../bridge/native-host/thread-deltas.mjs");
  const renamed = diffThreadProjection(
    projection(),
    projection({ thread: thread({ title: "Renamed" }) }),
  );
  assert.equal(renamed.kind, "events");
  assert.deepEqual(renamed.events.map(({ type }) => type), ["thread.metadata-updated"]);

  const unknown = diffThreadProjection(
    projection(),
    projection({ futureField: { value: 1 } }),
  );
  assert.equal(unknown.kind, "snapshot");
});
