export function threadEngineLabel(instanceId: string): "Codex" | "Claude" | "Antigravity" | null {
  if (instanceId === "codex") return "Codex";
  if (instanceId === "claudeAgent") return "Claude";
  if (instanceId === "antigravity") return "Antigravity";
  return null;
}
