import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Projection arrays that the mobile reducer can upsert from a single event.
// Order matters: runs must exist before their turn items become visible.
const arrayEvents = {
  runs: (entity, added) => ({ type: added ? "run.created" : "run.updated", payload: entity }),
  attempts: (entity, added) => ({
    type: added ? "run-attempt.created" : "run-attempt.updated",
    payload: entity,
  }),
  nodes: (entity) => ({ type: "node.updated", payload: entity }),
  subagents: (entity) => ({ type: "subagent.updated", payload: entity }),
  providerSessions: (entity) => ({ type: "provider-session.updated", payload: entity }),
  providerThreads: (entity) => ({ type: "provider-thread.updated", payload: entity }),
  providerTurns: (entity) => ({ type: "provider-turn.updated", payload: entity }),
  runtimeRequests: (entity) => ({ type: "runtime-request.updated", payload: entity }),
  messages: (entity) => ({ type: "message.updated", payload: entity }),
  plans: (entity) => ({ type: "plan.updated", payload: entity }),
  checkpointScopes: (entity) => ({ type: "checkpoint-scope.created", payload: entity }),
  checkpoints: (entity) => ({ type: "checkpoint.captured", payload: entity }),
  contextHandoffs: (entity) => ({ type: "context-handoff.updated", payload: entity }),
  contextTransfers: (entity) => ({ type: "context-transfer.updated", payload: entity }),
  turnItems: (entity) => ({ type: "turn-item.updated", payload: entity }),
};
const arrayOrder = Object.keys(arrayEvents);
const handledKeys = new Set(["thread", "updatedAt", "visibleTurnItems", ...arrayOrder]);
const maxEvents = 64;

function samePrefix(previous, next) {
  if (previous.length > next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index]?.id !== next[index]?.id) return false;
  }
  return true;
}

function nextOrdinal(items) {
  let ordinal = -1;
  for (const item of items) {
    if (Number.isInteger(item.ordinal) && item.ordinal > ordinal) ordinal = item.ordinal;
  }
  return ordinal;
}

/**
 * Compares two thread projections and describes the smaller update the mobile
 * stream can carry.
 *
 * - `none`: only `updatedAt` moved; nothing for the client to apply.
 * - `events`: same entities, or appended ones, so domain events reproduce the
 *   new projection through the client's reducer.
 * - `snapshot`: a turn window shifted, an entity disappeared or reordered, or
 *   an unknown field changed. Send the full snapshot instead.
 */
export function diffThreadProjection(previous, next) {
  if (!previous || !next || previous.thread?.id !== next.thread?.id) {
    return { kind: "snapshot" };
  }

  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (handledKeys.has(key)) continue;
    if (!isDeepStrictEqual(previous[key], next[key])) return { kind: "snapshot" };
  }

  const previousItems = previous.turnItems ?? [];
  const nextItems = next.turnItems ?? [];
  if (!samePrefix(previousItems, nextItems)) return { kind: "snapshot" };
  const previousOrdinal = nextOrdinal(previousItems);
  for (let index = previousItems.length; index < nextItems.length; index += 1) {
    if (!(nextItems[index].ordinal > previousOrdinal)) return { kind: "snapshot" };
  }

  const events = [];
  if (!isDeepStrictEqual(previous.thread, next.thread)) {
    events.push({ type: "thread.metadata-updated", payload: next.thread });
  }

  for (const key of arrayOrder) {
    const previousRows = previous[key] ?? [];
    const nextRows = next[key] ?? [];
    const previousById = new Map(previousRows.map((row) => [row.id, row]));
    const nextById = new Map(nextRows.map((row) => [row.id, row]));
    for (const id of previousById.keys()) {
      if (!nextById.has(id)) return { kind: "snapshot" };
    }
    for (const row of nextRows) {
      const old = previousById.get(row.id);
      if (!old) events.push(arrayEvents[key](row, true));
      else if (!isDeepStrictEqual(old, row)) events.push(arrayEvents[key](row, false));
    }
  }

  if (events.length === 0) {
    return isDeepStrictEqual(previous.visibleTurnItems, next.visibleTurnItems)
      ? { kind: "none" }
      : { kind: "snapshot" };
  }
  if (events.length > maxEvents) return { kind: "snapshot" };
  return { kind: "events", events };
}

export function threadEvent(threadId, event, occurredAt) {
  return {
    id: randomUUID(),
    threadId,
    occurredAt,
    type: event.type,
    payload: event.payload,
  };
}
