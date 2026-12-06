import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function codexThreadPins(state) {
  const path = join(state, "codex-thread-pins.json");
  let saved = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) {
      saved = parsed.filter(entry => Array.isArray(entry) && typeof entry[0] === "string" &&
        entry[1] && typeof entry[1] === "object" && !Array.isArray(entry[1]));
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Failed to parse codex-thread-pins state, resetting:", error.message);
    }
  }
  const pins = new Map(saved);
  return {
    apply(thread) {
      if (pins.has(thread.id)) Object.assign(thread, pins.get(thread.id));
      return thread;
    },
    change(threadId, pin) {
      if (!pin && !pins.has(threadId)) return;
      const next = new Map(pins);
      if (pin) next.set(threadId, pin);
      else next.delete(threadId);
      writeFileSync(path + ".tmp", JSON.stringify([...next]), { mode: 0o600 });
      renameSync(path + ".tmp", path);
      if (pin) pins.set(threadId, pin);
      else pins.delete(threadId);
    },
  };
}
