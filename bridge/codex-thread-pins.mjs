import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Pins are copied onto catalog rows, so only the fields this module owns may survive.
function sanitizePin(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.pinnedAt !== "string" || !value.pinnedAt) return null;
  return {
    pinnedAt: value.pinnedAt,
    ...(typeof value.pinOrderKey === "string" ? { pinOrderKey: value.pinOrderKey } : {}),
  };
}

export function codexThreadPins(state) {
  const path = join(state, "codex-thread-pins.json");
  let saved = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) {
      saved = parsed
        .filter(entry => Array.isArray(entry) && typeof entry[0] === "string")
        .map(entry => [entry[0], sanitizePin(entry[1])])
        .filter(entry => entry[1] !== null);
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
      const sanitized = pin ? sanitizePin(pin) : null;
      if (pin && !sanitized) throw Error("Invalid thread pin");
      const next = new Map(pins);
      if (sanitized) next.set(threadId, sanitized);
      else next.delete(threadId);
      writeFileSync(path + ".tmp", JSON.stringify([...next]), { mode: 0o600 });
      renameSync(path + ".tmp", path);
      if (sanitized) pins.set(threadId, sanitized);
      else pins.delete(threadId);
    },
  };
}
