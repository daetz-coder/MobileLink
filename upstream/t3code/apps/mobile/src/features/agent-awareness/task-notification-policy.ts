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
  const request = thread.source.pendingRuntimeRequest;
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
  const observed = new Map<
    string,
    { run: string | undefined; terminal: Terminal | null; attention: string | null }
  >();
  const projects = new Map<
    string,
    {
      kind: Terminal;
      thread: EnvironmentThreadShell;
      quietSince: number | null;
    }
  >();

  return (threads: readonly EnvironmentThreadShell[], now: number) => {
    const notices: TaskNotice[] = [];
    const online = new Set<string>();
    const busy = new Set<string>();
    const activeKeys = new Set<string>();
    for (const thread of threads) {
      if (thread.connectionPhase !== "connected" || thread.archivedAt || thread.deletedAt) continue;
      const project = scopedProjectKey(thread.environmentId, thread.projectId);
      online.add(project);
      const terminal = terminalKind(thread);
      const attention = isListedThreadLineage(thread.lineage) ? attentionFor(thread) : null;
      if (attention || hasUnfinishedWork(thread, terminal)) busy.add(project);
      if (!isListedThreadLineage(thread.lineage)) continue;

      const key = scopedThreadKey(thread.environmentId, thread.id);
      activeKeys.add(key);
      const previous = observed.get(key);
      const run = thread.latestRun;
      observed.set(key, { run: run?.runId, terminal, attention: attention?.key ?? null });
      if (
        attention &&
        attention.key !== previous?.attention &&
        (previous || attention.at > startedAt)
      ) {
        notices.push({ kind: attention.kind, thread });
      }
      const endedAt = Date.parse(run?.completedAt ?? run?.startedAt ?? run?.requestedAt ?? "");
      const observedEnding = previous?.run === run?.runId && previous?.terminal === null;
      if (
        !terminal ||
        !run ||
        (previous?.run === run.runId && previous.terminal !== null) ||
        !(observedEnding || endedAt > startedAt)
      )
        continue;

      const pending = projects.get(project);
      if (!pending || TERMINAL_PRIORITY[terminal] >= TERMINAL_PRIORITY[pending.kind]) {
        projects.set(project, { kind: terminal, thread, quietSince: null });
      } else {
        pending.quietSince = null;
      }
    }

    for (const key of observed.keys()) {
      if (!activeKeys.has(key)) observed.delete(key);
    }

    let nextCheck: number | null = null;
    for (const [key, pending] of projects) {
      if (!online.has(key) || busy.has(key)) {
        pending.quietSince = null;
        continue;
      }
      pending.quietSince ??= now;
      const notifyAt = pending.quietSince + PROJECT_SETTLE_MS;
      if (notifyAt <= now) {
        notices.push({ kind: pending.kind, thread: pending.thread });
        projects.delete(key);
      } else {
        nextCheck = Math.min(nextCheck ?? notifyAt, notifyAt);
      }
    }
    return { notices, nextCheck };
  };
}
