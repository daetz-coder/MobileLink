import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  type ThreadListV2Status,
} from "../threads/threadListV2";

type RecentRunThread = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "deletedAt" | "latestRun" | "lastVisitedAt"
> &
  Partial<Pick<EnvironmentThreadShell, "runtime" | "source" | "pendingBackgroundTasks">>;

function isActiveRunStatus(status: string | null | undefined): boolean {
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

function hasUnfinishedQueuedWork(thread: RecentRunThread): boolean {
  if (
    isActiveRunStatus(thread.source?.activityRunStatus) ||
    isActiveRunStatus(thread.runtime?.status)
  ) {
    return true;
  }
  if (thread.latestRun?.status === "completed") {
    if ((thread.source?.queuedMessageCount ?? 0) > 0) return true;
    if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return true;
    if (thread.source != null && monitorHoldsWakeCompletion(thread.source)) return true;
  }
  return false;
}

export function threadRunResultAt(thread: Pick<RecentRunThread, "latestRun">): number {
  const run = thread.latestRun;
  if (run?.status !== "completed" && run?.status !== "failed") return 0;
  return (
    Date.parse(
      run.completedAt ?? (run.status === "failed" ? (run.startedAt ?? run.requestedAt ?? "") : ""),
    ) || 0
  );
}

export function unseenThreadRunResultAt(thread: RecentRunThread, localReadThrough = 0): number {
  if (thread.archivedAt || thread.deletedAt) return 0;
  if (hasUnfinishedQueuedWork(thread)) return 0;
  const endedAt = threadRunResultAt(thread);
  const readThrough =
    thread.lastVisitedAt === undefined
      ? localReadThrough
      : Date.parse(thread.lastVisitedAt ?? "") || 0;
  return endedAt > readThrough ? endedAt : 0;
}

export function recentChatAttentionStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] & Pick<RecentRunThread, "latestRun">,
): ThreadListV2Status | null {
  const status = resolveThreadListV2Status(thread);
  if (status === "approval" || status === "input" || status === "failed" || status === "limited") {
    return status;
  }
  return status === "ready" && thread.latestRun?.status === "failed" ? "failed" : null;
}

export function buildRecentChatSections(
  threads: readonly EnvironmentThreadShell[],
  localReads: Readonly<Record<string, number>>,
  reviewed: Readonly<Record<string, number>> = {},
) {
  const recentRows = threads
    .filter((thread) => !thread.archivedAt && !thread.deletedAt)
    .map((thread) => ({
      thread,
      key: scopedThreadKey(thread.environmentId, thread.id),
      activityAt: Date.parse(resolveThreadActivityTimestamp(thread) ?? thread.createdAt) || 0,
    }))
    .sort((a, b) => b.activityAt - a.activityAt || a.key.localeCompare(b.key))
    .slice(0, 15)
    .map(({ thread, key }) => {
      const unread = unseenThreadRunResultAt(thread, localReads[key]) > 0;
      const status = resolveThreadListV2RowStatus(thread);
      const attention = recentChatAttentionStatus(thread);
      const completedAt = threadRunResultAt(thread);
      const needsReview = thread.latestRun?.status === "completed" && completedAt > (reviewed[key] ?? 0);
      const inProgress =
        status === "working" || status === "waiting" || status === "queued" ||
        status === "request" || hasUnfinishedQueuedWork(thread);
      const group = inProgress ? 0 : needsReview ? 1 : 2;
      return { key, thread, unread, attention, group };
    });
  const needsAttention = recentRows.filter((row) => row.attention !== null);
  const ordinary = recentRows.filter((row) => row.attention === null);
  return {
    groups: [
      needsAttention.filter((row) => row.attention === "approval" || row.attention === "input")
        .concat(needsAttention.filter((row) => row.attention === "failed" || row.attention === "limited")),
      ordinary.filter((row) => row.group === 0),
      ordinary.filter((row) => row.group === 1),
      ordinary.filter((row) => row.group === 2),
    ],
  };
}

export function latestUnseenRecentRunResultAt<T extends RecentRunThread>(
  threads: readonly T[],
  localReadThrough?: (thread: T) => number | undefined,
): number {
  let latest = 0;
  for (const thread of threads) {
    latest = Math.max(latest, unseenThreadRunResultAt(thread, localReadThrough?.(thread)));
  }
  return latest;
}
