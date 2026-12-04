import type { EnvironmentId, OrchestrationV2ThreadDetailSnapshot, RunId, ThreadId } from "@t3tools/contracts";
import { scopedThreadKey } from "../lib/scopedEntities";

export function isSyncingRun(status: string | undefined) {
  return status === "queued" || status === "preparing" || status === "starting" ||
    status === "running" || status === "waiting";
}

// Only opted-in mobile threads checkpoint streaming snapshots. The normal cache writer
// still owns ordering, compaction, rate limiting and clearing on environment removal.
export const backgroundSyncRuns = new Map<string, { runId: RunId; savedTerminal: boolean; onSaved: (terminal: boolean) => void }>();

export function tracksBackgroundThread(environmentId: EnvironmentId, threadId: ThreadId) {
  return backgroundSyncRuns.has(scopedThreadKey(environmentId, threadId));
}

export function noteBackgroundSnapshotSaved(environmentId: EnvironmentId, snapshot: OrchestrationV2ThreadDetailSnapshot) {
  const tracked = backgroundSyncRuns.get(scopedThreadKey(environmentId, snapshot.projection.thread.id));
  if (!tracked) return;
  const run = snapshot.projection.runs.find((item) => item.id === tracked.runId);
  if (!run) return;
  const terminal = !isSyncingRun(run.status);
  tracked.onSaved(terminal);
  tracked.savedTerminal = terminal;
}
