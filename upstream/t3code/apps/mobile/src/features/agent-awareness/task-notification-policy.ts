import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isListedThreadLineage } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";

const PROJECT_SETTLE_MS = 3_000;
const TERMINAL_PRIORITY = { completed: 0, stopped: 1, failed: 2 } as const;
type Terminal = keyof typeof TERMINAL_PRIORITY;
type Attention = "approval" | "input" | "review";

export interface TaskNotice {
  readonly kind: Terminal | Attention;
  readonly thread: EnvironmentThreadShell;
}

function terminalKind(thread: EnvironmentThreadShell): Terminal | null {
  switch (thread.latestRun?.status) {
    case "completed":
      return thread.source.latestRunStopRequested ? "stopped" : "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
    default:
      return null;
  }
}

function attentionFor(thread: EnvironmentThreadShell) {
  const request = thread.source.pendingRuntimeRequest ?? thread.source.pendingChildRequest;
  if (request && request.kind !== "auth_refresh") {
    const kind: Attention = request.kind === "user_input" ? "input" : "approval";
    return { kind, key: request.id, at: DateTime.toEpochMillis(request.createdAt) };
  }
  const kind: Attention | null =
    thread.pendingSubagentRequest === "user_input"
      ? "input"
      : thread.pendingSubagentRequest === "approval"
        ? "approval"
        : thread.hasActionableProposedPlan
          ? "review"
          : null;
  return kind === null ? null : { kind, key: kind, at: Date.parse(thread.updatedAt) };
}

function hasUnfinishedWork(thread: EnvironmentThreadShell, outcome: Terminal | null): boolean {
  const status =
    thread.source.activityRunStatus ??
    thread.runtime?.status ??
    thread.latestRun?.status ??
    thread.source.status;
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting" ||
    ((outcome === null || outcome === "completed") &&
      (thread.source.queuedMessageCount ?? 0) > 0) ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks) ||
    monitorHoldsWakeCompletion(thread.source)
  );
}

export function createTaskNotificationTracker(startedAt: number) {
  type Observation = {
    run: string | undefined;
    terminal: Terminal | null;
    attention: string | null;
    pending: boolean;
  };
  const observed = new Map<string, Observation>();
  const quietSince = new Map<string, number>();
  let largestCatalog = 0;

  return (threads: readonly EnvironmentThreadShell[], now: number) => {
    const notices: TaskNotice[] = [];
    const busy = new Set<string>();
    const projects = new Map<string, { notice: TaskNotice & { kind: Terminal }; rows: Observation[] }>();
    for (const thread of threads) {
      const key = scopedThreadKey(thread.environmentId, thread.id);
      if (thread.archivedAt || thread.deletedAt) {
        observed.delete(key);
        continue;
      }
      if (thread.connectionPhase !== "connected" || thread.source.desktopOfflineSince) continue;
      const project = scopedProjectKey(thread.environmentId, thread.projectId);
      const terminal = terminalKind(thread);
      const listed = isListedThreadLineage(thread.lineage);
      const attention = listed ? attentionFor(thread) : null;
      if (attention || hasUnfinishedWork(thread, terminal)) busy.add(project);
      if (!listed) continue;

      const previous = observed.get(key);
      const run = thread.latestRun;
      const sameRun = previous !== undefined && previous.run === run?.runId;
      const row: Observation = {
        run: run?.runId,
        terminal,
        attention: attention?.key ?? null,
        pending: false,
      };
      observed.set(key, row);
      if (
        attention &&
        (attention.key !== previous?.attention || !sameRun) &&
        (previous || attention.at > startedAt)
      ) {
        notices.push({ kind: attention.kind, thread });
      }
      if (!terminal || !run) continue;
      if (sameRun && previous.terminal === terminal) {
        if (!previous.pending) continue;
      } else {
        const endedAt = Date.parse(run.completedAt ?? run.startedAt ?? run.requestedAt ?? "");
        if (!sameRun && !(endedAt > startedAt)) continue;
        quietSince.delete(project);
      }

      // Recompute the winner from current runs: a retry can replace a failure before delivery.
      row.pending = true;
      const pending = projects.get(project);
      if (!pending) {
        projects.set(project, { notice: { kind: terminal, thread }, rows: [row] });
      } else {
        pending.rows.push(row);
        if (TERMINAL_PRIORITY[terminal] >= TERMINAL_PRIORITY[pending.notice.kind]) {
          pending.notice = { kind: terminal, thread };
        }
      }
    }

    // A reconnect can temporarily remove every shell. Retain recent identities across that gap.
    largestCatalog = Math.max(largestCatalog, threads.length);
    if (observed.size > largestCatalog + 512) {
      const present = new Set(threads.map((thread) => scopedThreadKey(thread.environmentId, thread.id)));
      for (const key of observed.keys()) {
        if (!present.has(key)) observed.delete(key);
        if (observed.size <= largestCatalog) break;
      }
    }
    for (const project of quietSince.keys()) {
      if (!projects.has(project) || busy.has(project)) quietSince.delete(project);
    }
    let nextCheck: number | null = null;
    for (const [project, pending] of projects) {
      if (busy.has(project)) continue;
      const since = quietSince.get(project) ?? now;
      const notifyAt = since + PROJECT_SETTLE_MS;
      if (notifyAt <= now) {
        notices.push(pending.notice);
        for (const row of pending.rows) row.pending = false;
        quietSince.delete(project);
      } else {
        quietSince.set(project, since);
        nextCheck = Math.min(nextCheck ?? notifyAt, notifyAt);
      }
    }
    return { notices, nextCheck };
  };
}
