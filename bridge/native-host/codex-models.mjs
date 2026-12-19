// Codex model catalog cached across requests, plus model-selection validation.
export function createCodexModels() {
  let modelsPromise;
  async function models(client) {
    if (!modelsPromise)
      modelsPromise = client
        .call("model/list", {})
        .then((r) =>
          r.data.map((m) => ({
            slug: m.model || m.id,
            name: m.displayName || m.id,
            isCustom: false,
            isDefault: m.isDefault,
            capabilities: m.supportedReasoningEfforts?.length ? { optionDescriptors: [{
              id: "reasoningEffort", label: "Reasoning", role: "reasoning", type: "select",
              options: m.supportedReasoningEfforts.map(({ reasoningEffort }) => ({
                id: reasoningEffort, label: reasoningEffort,
                isDefault: reasoningEffort === m.defaultReasoningEffort,
              })),
            }] } : null,
          })),
        )
        .catch((e) => {
          modelsPromise = null;
          throw e;
        });
    return modelsPromise;
  }
  async function defaultModel(client) {
    const list = await models(client);
    return (list.find((m) => m.isDefault) || list[0])?.slug;
  }
  async function withCodexModelSettings(client, command) {
    const selection = command.modelSelection;
    const mode = command.dispatchMode?.type;
    const startsTurn = command.type === "message.dispatch" && !command.explicitQueue &&
      command.deliveryIntent !== "steer" && (mode === "start_immediately" || mode === "restart_active");
    if (command.type !== "thread.model-selection.set" && (!startsTurn || !selection)) return command;
    const catalog = await models(client);
    const model = selection?.model === "default"
      ? (catalog.find((item) => item.isDefault) ?? catalog[0])
      : catalog.find((item) => item.slug === selection?.model);
    const options = model?.capabilities?.optionDescriptors[0]?.options;
    const requested = selection?.options?.find((option) => option.id === "reasoningEffort")?.value;
    if (selection?.instanceId !== "codex" || !model ||
        (requested !== undefined && !options?.some((option) => option.id === requested))) {
      throw Error("The selected Codex model or reasoning effort is unavailable.");
    }
    // A settings change resets to the model's default effort; a message dispatch
    // with no chosen effort keeps the user's native Codex reasoning setting.
    const effort = command.type === "thread.model-selection.set"
      ? requested ?? options?.find((option) => option.isDefault)?.id
      : requested;
    return { ...command, modelSelection: {
      ...selection, model: model.slug,
      options: effort === undefined ? [] : [{ id: "reasoningEffort", value: effort }],
    } };
  }
  return { models, defaultModel, withCodexModelSettings, invalidate: () => { modelsPromise = null; } };
}
