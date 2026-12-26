import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { buildRecentChatSections, latestUnseenRecentRunResultAt, recentChatAttentionStatus, unseenThreadRunResultAt } from "./recent-run-results";

const startedAt = "2026-11-29T02:00:00.000Z";
const completedAt = "2026-11-29T02:01:00.000Z";
const thread = {
  archivedAt: null,
  deletedAt: null,
  lastVisitedAt: null,
  latestRun: {
    runId: RunId.make("run"),
    status: "completed" as const,
    requestedAt: null,
    startedAt,
    completedAt,
    assistantMessageId: null,
  },
};

it("finds new completions and failures, including an older failure without an end time", () => {
  const failure = {
    ...thread,
    latestRun: { ...thread.latestRun, status: "failed" as const, completedAt: null },
  };
  expect(latestUnseenRecentRunResultAt([failure])).toBe(Date.parse(startedAt));
  expect(latestUnseenRecentRunResultAt([failure, thread])).toBe(Date.parse(completedAt));
});

it("ignores viewed results, archived chats and runs without a completion or failure", () => {
  expect(
    latestUnseenRecentRunResultAt([
      { ...thread, lastVisitedAt: completedAt },
      { ...thread, archivedAt: completedAt },
      { ...thread, deletedAt: completedAt },
      ...(["running", "queued", "interrupted", "cancelled"] as const).map((status) => ({
        ...thread,
        latestRun: { ...thread.latestRun, status },
      })),
    ]),
  ).toBe(0);
});

it("uses the local read timestamp for older bridges and shows newer results again", () => {
  const legacy = { ...thread, lastVisitedAt: undefined };
  const resultAt = Date.parse(completedAt);
  expect(latestUnseenRecentRunResultAt([legacy], () => resultAt)).toBe(0);
  expect(latestUnseenRecentRunResultAt([legacy], () => resultAt - 1)).toBe(resultAt);
  expect(unseenThreadRunResultAt(legacy)).toBe(resultAt);
  expect(unseenThreadRunResultAt(legacy, resultAt)).toBe(0);
  expect(unseenThreadRunResultAt(legacy, resultAt - 1)).toBe(resultAt);
  expect(unseenThreadRunResultAt(thread, resultAt)).toBe(resultAt);
});

it("prioritizes tasks that need approval, an answer, or a failed run", () => {
  const row = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null,
    latestRun: thread.latestRun, pendingBackgroundTasks: [] };
  expect(recentChatAttentionStatus(row)).toBeNull();
  const failed = { ...row, latestRun: { ...row.latestRun, status: "failed" as const } };
  expect(recentChatAttentionStatus(failed)).toBe("failed");
  expect(recentChatAttentionStatus({ ...failed, hasPendingUserInput: true })).toBe("input");
  expect(recentChatAttentionStatus({ ...failed, hasPendingApprovals: true })).toBe("approval");
});

it("selects the 15 most recently active chats before grouping attention, running and review rows", () => {
  const base = {
    ...thread, environmentId: EnvironmentId.make("mac"), createdAt: startedAt, updatedAt: completedAt,
    runtime: null, hasPendingApprovals: false, hasPendingUserInput: false,
  } as EnvironmentThreadShell;
  const chats = Array.from({ length: 19 }, (_, index) => ({
    ...base,
    id: ThreadId.make(`chat-${index}`),
    latestRun: {
      ...thread.latestRun,
      status: index === 2 || index === 11 ? "failed" as const : "completed" as const,
      completedAt: new Date(Date.parse(completedAt) + index * 60_000).toISOString(),
    },
    hasPendingApprovals: index === 1 || index === 12,
    archivedAt: index === 18 ? completedAt : null,
  }));
  const staleRunning = {
    ...base, id: ThreadId.make("stale-running"),
    latestRun: { ...thread.latestRun, status: "running" as const, completedAt: null },
  };
  const { groups } = buildRecentChatSections([staleRunning, ...chats], {});
  expect(groups[0]?.map((row) => row.key)).toEqual(["mac:chat-12", "mac:chat-11"]);
  expect(groups.flat().map((row) => row.key).sort()).toEqual(
    chats.slice(3, 18).map((chat) => `mac:${chat.id}`).sort(),
  );
});

it("keeps a read result in review until that run is explicitly accepted", () => {
  const opened = {
    ...thread, environmentId: EnvironmentId.make("mac"), id: ThreadId.make("opened"),
    createdAt: startedAt, updatedAt: completedAt, lastVisitedAt: completedAt, runtime: null,
    hasPendingApprovals: false, hasPendingUserInput: false,
  } as EnvironmentThreadShell;
  expect(buildRecentChatSections([opened], {}).groups[2])
    .toContainEqual(expect.objectContaining({ unread: false, thread: opened }));
  const reviewed = { "mac:opened": Date.parse(completedAt) };
  expect(buildRecentChatSections([opened], {}, reviewed).groups[2]).toHaveLength(0);
  const rerun = { ...opened, latestRun: { ...opened.latestRun!, completedAt: "2026-11-29T02:02:00.000Z" } };
  expect(buildRecentChatSections([rerun], {}, reviewed).groups[2]).toHaveLength(1);
});

it("keeps a queued follow-up out of review until the queue drains", () => {
  const queued = {
    ...thread, environmentId: EnvironmentId.make("mac"), id: ThreadId.make("queued"),
    createdAt: startedAt, updatedAt: completedAt, runtime: null,
    source: { queuedMessageCount: 1 },
  } as EnvironmentThreadShell;
  const { groups } = buildRecentChatSections([queued], {});
  expect(groups[2]).toHaveLength(0);
  expect(groups[1]).toContainEqual(expect.objectContaining({ thread: queued, unread: false }));
});

it("suppresses unread results while queued messages or a follow-up run are still processing", () => {
  expect(
    unseenThreadRunResultAt({
      ...thread,
      runtime: { status: "running" } as unknown as EnvironmentThreadShell["runtime"],
    }),
  ).toBe(0);
  expect(
    unseenThreadRunResultAt({
      ...thread,
      source: {
        queuedMessageCount: 1,
        activityRunStatus: null,
      } as unknown as EnvironmentThreadShell["source"],
    }),
  ).toBe(0);
  expect(
    unseenThreadRunResultAt({
      ...thread,
      source: {
        queuedMessageCount: 0,
        activityRunStatus: "queued",
      } as unknown as EnvironmentThreadShell["source"],
    }),
  ).toBe(0);
  expect(
    unseenThreadRunResultAt({
      ...thread,
      latestRun: { ...thread.latestRun, status: "failed" as const },
      runtime: { status: "failed" } as unknown as EnvironmentThreadShell["runtime"],
      source: {
        queuedMessageCount: 1,
        activityRunStatus: null,
      } as unknown as EnvironmentThreadShell["source"],
    }),
  ).toBe(Date.parse(completedAt));
  expect(
    unseenThreadRunResultAt({
      ...thread,
      runtime: { status: "completed" } as unknown as EnvironmentThreadShell["runtime"],
      source: {
        queuedMessageCount: 0,
        activityRunStatus: null,
      } as unknown as EnvironmentThreadShell["source"],
    }),
  ).toBe(Date.parse(completedAt));
});
