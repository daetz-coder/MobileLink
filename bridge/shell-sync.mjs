// One active catalog per host. The bounded journal stores metadata changes only.
import { isDeepStrictEqual } from "node:util";

export function createShellSync(load, nextSequence, limit = 512) {
  let current,
    pending,
    refreshedAt = 0,
    floor;
  const events = [];
  const indices = new Map();
  function update(snapshot) {
    if (!current) floor = snapshot.snapshotSequence;
    for (const [collection, entity] of [
      ["projects", "project"],
      ["threads", "thread"],
    ]) {
      const prior = indices.get(collection);
      const next = new Map();
      const location = entity === "thread" ? { location: "active" } : {};
      for (const row of snapshot[collection]) {
        next.set(row.id, row);
        // Catalog rows are immutable snapshots rebuilt on change, so comparing
        // the previous row skips serializing every row on every refresh.
        const old = prior?.get(row.id);
        if (prior && old !== row && !isDeepStrictEqual(old, row))
          events.push({
            kind: entity + ".updated",
            sequence: nextSequence(),
            ...location,
            [entity]: row,
          });
      }
      if (prior)
        for (const id of prior.keys()) {
          if (!next.has(id))
            events.push({
              kind: entity + ".removed",
              sequence: nextSequence(),
              ...location,
              [entity + "Id"]: id,
            });
        }
      indices.set(collection, next);
    }
    if (events.length > limit) floor = events.splice(0, events.length - limit).at(-1).sequence;
    current = { ...snapshot, snapshotSequence: events.at(-1)?.sequence ?? floor };
    refreshedAt = Date.now();
    return current;
  }
  return {
    read() {
      if (current && Date.now() - refreshedAt < 350) return Promise.resolve(current);
      pending ??= load()
        .then(update)
        .finally(() => {
          pending = null;
        });
      return pending;
    },
    invalidate() {
      refreshedAt = 0;
    },
    since(cursor) {
      if (!current || (cursor !== floor && !events.some((e) => e.sequence === cursor))) return null;
      return events.filter((e) => e.sequence > cursor);
    },
  };
}
