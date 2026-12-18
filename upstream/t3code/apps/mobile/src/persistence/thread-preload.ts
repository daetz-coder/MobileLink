import { decodeStoredThreadSnapshot } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

type Snapshot = Effect.Success<ReturnType<typeof decodeStoredThreadSnapshot>>;
type Entry = { raw: string; decoded?: Snapshot };

// The SQLite row remains authoritative. Idle work may finish after a save, clear or tap.
export function createThreadPreload(idle: (fn: () => Promise<void>) => void) {
  const entries = new Map<string, Entry>();
  let scheduled = false;
  const pending = new Set<string>();
  const schedule = () => {
    if (scheduled || !pending.size) return;
    scheduled = true;
    idle(async () => {
      try {
        const key = pending.values().next().value;
        if (key === undefined) return;
        pending.delete(key);
        const entry = entries.get(key);
        if (!entry) return;
        const result = await Effect.runPromise(
          Effect.option(decodeStoredThreadSnapshot(entry.raw)),
        );
        if (Option.isSome(result) && entries.get(key) === entry) entry.decoded = result.value;
      } catch {
        // The foreground decoder reports invalid records and removes them.
      } finally {
        scheduled = false;
        schedule();
      }
    });
  };
  return {
    enqueue(key: string, raw: string) {
      if (!entries.has(key) && entries.size >= 6) return;
      entries.set(key, { raw });
      pending.add(key);
      schedule();
    },
    take(key: string, raw: string) {
      const entry = entries.get(key);
      if (!entry || entry.raw !== raw) return undefined;
      entries.delete(key);
      pending.delete(key);
      return entry.decoded;
    },
    invalidate(key?: string) {
      if (key === undefined) {
        entries.clear();
        pending.clear();
      } else {
        entries.delete(key);
        pending.delete(key);
      }
    },
  };
}
