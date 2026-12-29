const testCommand = /(?:^|[;&|\n])\s*(?:(?:[A-Za-z_]\w*=\S+|npx|pnpm exec|python3? -m|bunx)\s+)*(?:[.\w/-]+\/)?(?:vp\s+test|pytest|vitest|jest|playwright\s+test|cargo\s+test|go\s+test|node\s+--test|(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?test(?=[:\s;&|]|$)|(?:godot|Godot)\b[^\n]*(?:test|smoke))(?=[:\s;&|]|$)/i;

export function threadResult({ projection }, workspace, branch) {
  const { thread, messages, turnItems } = projection;
  const runId = thread.latestRunId;
  const run = projection.runs?.find((entry) => entry.id === runId);
  const items = runId ? turnItems.filter((item) => item.runId === runId) : [];
  const finalMessage = runId && messages.findLast((message) => message.runId === runId &&
    message.role === "assistant" && message.text?.trim());
  const files = [...new Set(items.flatMap((item) => item.type === "file_change"
    ? (item.changes ?? []).map((change) => change.path)
    : []))].filter((path) => typeof path === "string");
  const commands = items.filter(item => item.type === "command_execution" &&
    typeof item.input === "string" && testCommand.test(item.input));
  const truncated = files.length > 500 || commands.length > 50 || finalMessage?.text?.length > 24000 ||
    commands.some(item => item.input.length > 1000);
  return {
    workspace, branch,
    status: run?.status ?? thread.status,
    completedAt: run?.completedAt ?? thread.latestRunCompletedAt ?? null,
    summary: finalMessage ? finalMessage.text.slice(0, 24_000) : "",
    files: files.slice(0, 500),
    ...(truncated ? { truncated: true, totalFiles: files.length } : {}),
    tests: commands.slice(-50).map((item) => ({
        command: item.input.slice(0, 1000),
        exitCode: Number.isInteger(item.exitCode) && !/[;&|\n]/.test(item.input) ? item.exitCode : null,
      })),
  };
}
