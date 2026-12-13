export function threadEngineLabel(instanceId: string): "Codex" | "Claude" | "Antigravity" | "Gemini" | null {
  if (instanceId === "codex") return "Codex";
  if (instanceId === "claudeAgent") return "Claude";
  if (instanceId === "antigravity") return "Antigravity";
  if (instanceId === "gemini") return "Gemini";
  return null;
}
