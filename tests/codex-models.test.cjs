const assert = require("node:assert/strict");
const { test } = require("node:test");

const catalog = {
  data: [{
    model: "gpt-test",
    displayName: "GPT Test",
    isDefault: true,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
  }],
};
const client = {
  call: async (method) => {
    assert.equal(method, "model/list");
    return catalog;
  },
};

function message(overrides = {}) {
  return {
    type: "message.dispatch",
    dispatchMode: { type: "start_immediately" },
    modelSelection: { instanceId: "codex", model: "gpt-test" },
    ...overrides,
  };
}

test("codish dispatch keeps native reasoning effort when mobile sent none", async () => {
  const { createCodexModels } = await import("../bridge/native-host/codex-models.mjs");
  const models = createCodexModels();
  const result = await models.withCodexModelSettings(client, message());
  assert.equal(result.modelSelection.model, "gpt-test");
  assert.deepEqual(result.modelSelection.options, []);
});

test("codish dispatch resolves the default model without forcing its default effort", async () => {
  const { createCodexModels } = await import("../bridge/native-host/codex-models.mjs");
  const models = createCodexModels();
  const result = await models.withCodexModelSettings(client, message({
    modelSelection: { instanceId: "codex", model: "default" },
  }));
  assert.equal(result.modelSelection.model, "gpt-test");
  assert.deepEqual(result.modelSelection.options, []);
});

test("an explicit reasoning effort is kept and invalid efforts are rejected", async () => {
  const { createCodexModels } = await import("../bridge/native-host/codex-models.mjs");
  const models = createCodexModels();
  const explicit = await models.withCodexModelSettings(client, message({
    modelSelection: { instanceId: "codex", model: "gpt-test", options: [{ id: "reasoningEffort", value: "high" }] },
  }));
  assert.deepEqual(explicit.modelSelection.options, [{ id: "reasoningEffort", value: "high" }]);
  await assert.rejects(
    models.withCodexModelSettings(client, message({
      modelSelection: { instanceId: "codex", model: "gpt-test", options: [{ id: "reasoningEffort", value: "ultra" }] },
    })),
    /reasoning effort is unavailable/,
  );
});

test("queued dispatches are left untouched", async () => {
  const { createCodexModels } = await import("../bridge/native-host/codex-models.mjs");
  const models = createCodexModels();
  const command = message({
    dispatchMode: { type: "queue_after_active" },
    modelSelection: { instanceId: "codex", model: "default" },
  });
  assert.equal(await models.withCodexModelSettings(client, command), command);
});

test("Codex follows model pagination and refreshes a stale catalog before rejecting a new model", async () => {
  const { createCodexModels } = await import("../bridge/native-host/codex-models.mjs");
  const models = createCodexModels();
  let refreshed = false;
  const desktop = { async call(_, { cursor }) {
    if (!cursor) return { ...catalog, nextCursor: "next" };
    return { data: [{ id: refreshed ? "new" : "older" }] };
  } };
  assert.deepEqual((await models.models(desktop)).map(m => m.slug), ["gpt-test", "older"]);
  refreshed = true;
  const result = await models.withCodexModelSettings(desktop, message({
    modelSelection: { instanceId: "codex", model: "new" },
  }));
  assert.equal(result.modelSelection.model, "new");
});
