import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function parseTimestampMs(value) {
  if (typeof value !== "string" || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Persists per-thread read watermarks on the Mac bridge and advances them when
 * a user continues a conversation on the desktop/CLI/IDE.
 */
export function threadVisits(state) {
  const path = join(state, "thread-visits.json");
  let baselineMs = Date.now();
  const visits = new Map();

  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const savedBaseline = parseTimestampMs(parsed.baselineAt);
      if (savedBaseline > 0) baselineMs = savedBaseline;
      if (Array.isArray(parsed.visits)) {
        for (const entry of parsed.visits) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
          const ms = parseTimestampMs(entry[1]);
          if (ms > 0) visits.set(entry[0], ms);
        }
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Failed to parse thread-visits state, resetting:", error.message);
    }
  }

  function persist() {
    const payload = {
      baselineAt: new Date(baselineMs).toISOString(),
      visits: [...visits.entries()].map(([id, ms]) => [id, new Date(ms).toISOString()]),
    };
    writeFileSync(path + ".tmp", JSON.stringify(payload), { mode: 0o600 });
    renameSync(path + ".tmp", path);
  }

  function record(threadId, visitedAt) {
    if (typeof threadId !== "string" || !threadId) return false;
    const ms = parseTimestampMs(visitedAt) || Date.now();
    const previous = visits.get(threadId) ?? 0;
    if (ms <= previous) return false;
    visits.set(threadId, ms);
    persist();
    return true;
  }

  function clear(threadId) {
    if (!visits.has(threadId)) return;
    visits.delete(threadId);
    persist();
  }

  function apply(thread) {
    if (!thread || typeof thread.id !== "string") return thread;
    const savedMs = visits.get(thread.id) ?? 0;
    // Codex threadShell sets latestUserMessageAt to t.updatedAt, so use latestRunStartedAt for Codex.
    const isBridge = thread.id.startsWith("claude:") || thread.id.startsWith("antigravity:") || thread.id.startsWith("gemini:");
    const userContinuationMs = isBridge
      ? parseTimestampMs(thread.latestUserMessageAt)
      : parseTimestampMs(thread.latestRunStartedAt);
    const completedMs = parseTimestampMs(thread.latestRunCompletedAt);

    let effectiveMs = Math.max(savedMs, userContinuationMs);
    if (userContinuationMs > savedMs) {
      visits.set(thread.id, userContinuationMs);
      persist();
    }
    if (completedMs > 0 && completedMs <= baselineMs && effectiveMs < baselineMs) {
      effectiveMs = baselineMs;
    }
    const nextLastVisitedAt = effectiveMs > 0 ? new Date(effectiveMs).toISOString() : null;
    if (thread.lastVisitedAt === nextLastVisitedAt) return thread;
    return { ...thread, lastVisitedAt: nextLastVisitedAt };
  }

  return { apply, record, clear };
}
