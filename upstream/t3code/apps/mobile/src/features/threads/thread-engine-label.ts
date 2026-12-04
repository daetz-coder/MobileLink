export function threadEngineLabel(instanceId: string): "DSH" | "Codex" | "Claude" | "Antigravity" | null {
  if (instanceId === "dsh") return "DSH";
  if (instanceId === "codex") return "Codex";
  if (instanceId === "claudeAgent") return "Claude";
  if (instanceId === "antigravity") return "Antigravity";
  return null;
}
