import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { v2ThreadShell } from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import { createTaskNotificationTracker } from "./task-notification-policy";

const START = 1_800_000_000_000;
const iso = (offset: number) => new Date(START + offset).toISOString();

function shell(
  id: string,
  status: NonNullable<EnvironmentThreadShell["latestRun"]>["status"],
  at = 1,
) {
  const threadId = ThreadId.make(id);
  const date = DateTime.makeUnsafe(START + at);
  return {
    ...presentThreadShell(EnvironmentId.make("mac"), {
      ...v2ThreadShell,
      id: threadId,
      title: id,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: threadId },
      latestRunId: RunId.make(id + ":run"),
      status,
      latestRunStartedAt: date,
      latestRunCompletedAt: status === "running" || status === "queued" ? null : date,
      updatedAt: date,
    }),
    connectionPhase: "connected",
  } satisfies EnvironmentThreadShell;
}

it("waits for the last thread and reports a single project outcome", () => {
  const observe = createTaskNotificationTracker(START);
  expect(observe([shell("A", "completed", -1), shell("B", "running")], START)).toEqual({
    notices: [],
    nextCheck: null,
  });
  const rows = [shell("A", "completed", -1), shell("B", "completed"), shell("C", "queued")];
  expect(observe(rows, START + 10).nextCheck).toBeNull();
  const finished = [rows[0]!, rows[1]!, shell("C", "failed", 100)];
  expect(observe(finished, START + 100).notices).toEqual([]);
  expect(observe(finished, START + 3_100).notices.map(({ kind }) => kind)).toEqual(["failed"]);
  expect(observe(finished, START + 9_000).notices).toEqual([]);
});

it("keeps a new run from producing an intermediate project-completion notice", () => {
  const observe = createTaskNotificationTracker(START);
  const done = shell("A", "completed");
  expect(observe([done], START + 1).nextCheck).toBe(START + 3_001);
  const followUp = { ...shell("follow-up", "running"), latestRun: null, runtime: null };
  expect(observe([done, followUp], START + 2_000).nextCheck).toBeNull();
  const finished = [done, shell("follow-up", "interrupted", 4_000)];
  expect(observe(finished, START + 4_000).notices).toEqual([]);
  expect(observe(finished, START + 7_000).notices.map(({ kind }) => kind)).toEqual(["stopped"]);
});

it("does not replay a completion across a disconnect or an empty reconnect snapshot", () => {
  const observe = createTaskNotificationTracker(START);
  const done = shell("A", "completed");
  observe([done], START + 1);
  expect(observe([done], START + 3_001).notices).toHaveLength(1);
  observe([{ ...done, connectionPhase: "offline" }], START + 4_000);
  observe([], START + 5_000);
  expect(observe([done], START + 6_000)).toEqual({ notices: [], nextCheck: null });
});

it("replaces a failed result when the same chat succeeds on retry before the alert", () => {
  const observe = createTaskNotificationTracker(START);
  observe([shell("A", "failed")], START + 1);
  const retry = (status: "running" | "completed") => {
    const row = shell("A", status, 2_000);
    return { ...row, latestRun: { ...row.latestRun!, runId: RunId.make("retry") } };
  };
  observe([retry("running")], START + 1_000);
  observe([retry("completed")], START + 2_000);
  expect(observe([retry("completed")], START + 5_000).notices.map((n) => n.kind)).toEqual([
    "completed",
  ]);
});

it("drops archived outcomes without losing other results from the same project", () => {
  const observe = createTaskNotificationTracker(START);
  const failed = shell("A", "failed");
  const done = shell("B", "completed");
  observe([failed, done], START + 1);
  const rows = [{ ...failed, archivedAt: iso(2) }, done];
  observe(rows, START + 2);
  expect(observe(rows, START + 3_002).notices).toEqual([{ kind: "completed", thread: done }]);
});

it("holds the project result while awaited background work is still attached", () => {
  const observe = createTaskNotificationTracker(START);
  const done = shell("A", "completed");
  const task = {
    ...done,
    pendingBackgroundTasks: [{ taskId: "command", kind: "command", awaited: true }],
  } satisfies EnvironmentThreadShell;
  expect(observe([task], START + 1).nextCheck).toBeNull();
  expect(observe([task], START + 20_000).notices).toEqual([]);
  expect(observe([done], START + 20_001).nextCheck).toBe(START + 23_001);
  expect(observe([done], START + 23_001).notices.map(({ kind }) => kind)).toEqual(["completed"]);
});

it("alerts once per genuine approval or user choice while the project keeps running", () => {
  const observe = createTaskNotificationTracker(START);
  const working = shell("A", "running");
  const awaiting = (id: string, kind: "command" | "user_input" | "auth_refresh") => ({
    ...working,
    source: {
      ...working.source,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(id),
        kind,
        createdAt: DateTime.makeUnsafe(START + 1),
      },
    },
  });
  const approval = awaiting("approval", "command");
  expect(observe([approval], START + 1).notices.map(({ kind }) => kind)).toEqual(["approval"]);
  expect(observe([{ ...approval, updatedAt: iso(2) }], START + 2).notices).toEqual([]);
  observe([], START + 3);
  expect(observe([approval], START + 4).notices).toEqual([]);
  expect(observe([awaiting("auth", "auth_refresh")], START + 3).notices).toEqual([]);
  expect(
    observe([awaiting("question", "user_input")], START + 4).notices.map(({ kind }) => kind),
  ).toEqual(["input"]);
  expect(
    observe([{ ...working, hasActionableProposedPlan: true }], START + 5).notices.map(
      ({ kind }) => kind,
    ),
  ).toEqual(["review"]);
});

it("alerts on a hidden child approval without assigning its request to the parent", () => {
  const observe = createTaskNotificationTracker(START);
  const working = shell("A", "running");
  const source = {
    ...working.source,
    pendingChildRequest: {
      id: RuntimeRequestId.make("child-approval"),
      kind: "command" as const,
      createdAt: DateTime.makeUnsafe(START + 1),
    },
  };
  const row = { ...presentThreadShell(working.environmentId, source), connectionPhase: "connected" as const };
  expect(row.pendingSubagentRequest).toBe("approval");
  expect(row.hasPendingApprovals).toBe(false);
  expect(observe([row], START + 1).notices.map(n => n.kind)).toEqual(["approval"]);
  expect(observe([row], START + 2).notices).toEqual([]);
});
