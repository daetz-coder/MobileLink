// Codex model catalog cached across requests, plus model-selection validation.
export function createCodexModels() {
  let modelsPromise;
  async function readCatalog(client) {
    const entries = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await client.call("model/list", cursor ? { cursor } : {});
      entries.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw Error("Codex repeated a model list cursor.");
      cursors.add(cursor);
    } while (cursor);
    return entries.map((m) => ({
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
    }));
  }
  function models(client, refresh = false) {
    if (!modelsPromise || refresh) {
      const pending = readCatalog(client);
      modelsPromise = pending;
      pending.catch(() => { if (modelsPromise === pending) modelsPromise = null; });
    }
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
    const cached = modelsPromise;
    const findModel = catalog => selection?.model === "default"
      ? (catalog.find((item) => item.isDefault) ?? catalog[0])
      : catalog.find((item) => item.slug === selection?.model);
    const requested = selection?.options?.find((option) => option.id === "reasoningEffort")?.value;
    let model = findModel(await models(client));
    let options = model?.capabilities?.optionDescriptors[0]?.options;
    if (cached && (!model || (requested !== undefined && !options?.some(option => option.id === requested)))) {
      model = findModel(await models(client, modelsPromise === cached));
      options = model?.capabilities?.optionDescriptors[0]?.options;
    }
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
