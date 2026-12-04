const testCommand = /(?:^|[\s;&|/])(?:pytest|vitest|jest|playwright\s+test|cargo\s+test|go\s+test|node\s+--test|(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?test(?=[:\s;&|]|$)|(?:godot|Godot)\b[^\n]*(?:test|smoke))/i;

export function threadResult({ projection }, workspace, branch) {
  const { thread, messages, turnItems } = projection;
  const runId = thread.latestRunId;
  const run = projection.runs?.find((entry) => entry.id === runId);
  const items = runId ? turnItems.filter((item) => item.runId === runId) : [];
  const finalMessage = runId && messages.findLast((message) => message.runId === runId &&
    message.role === "assistant" && message.text?.trim());
  const files = [...new Set(items.flatMap((item) => item.type === "file_change"
    ? (item.changes ?? []).map((change) => change.path)
    : []))].filter((path) => typeof path === "string").slice(0, 25);
  return {
    workspace, branch,
    status: run?.status ?? thread.status,
    completedAt: run?.completedAt ?? thread.latestRunCompletedAt ?? null,
    summary: finalMessage ? finalMessage.text.slice(0, 12_000) : "",
    files,
    tests: items.filter((item) => item.type === "command_execution" &&
      typeof item.input === "string" && testCommand.test(item.input)).slice(-12).map((item) => ({
        command: item.input.slice(0, 300), exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
      })),
  };
}
