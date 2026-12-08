import { isListedThreadLineage } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ProjectChatOrder, ProjectChatSort } from "../../persistence/mobile-preferences";
import { threadListV2ThreadKey } from "./threadListV2";

export const recentChatLimit = 4;
export const recentFolderLimit = 5;

/** The folder order re-sorts at each local clock hour, not only when the day changes. */
export function projectChatOrderPeriod(now: string): string {
  const at = new Date(now);
  return `${at.toDateString()} ${at.getHours()}`;
}

export const emptyProjectChatOrder: ProjectChatOrder = {
  folders: [],
  threads: {},
  timestamps: {},
};

type RecentOrder = NonNullable<ProjectChatOrder["recent"]>["threads"][string];
type FolderOrder = NonNullable<ProjectChatOrder["recent"]>["folders"];
type ChatTimestamp = ProjectChatOrder["timestamps"][string];
type Entry = {
  readonly key: string;
  readonly at: string;
  readonly running: boolean;
  readonly pinned?: boolean;
  readonly changed: boolean;
};

export function chatOrderRank(keys: readonly string[]) {
  const indexes = new Map(keys.map((key, index) => [key, index]));
  return (key: string) => indexes.get(key) ?? keys.length;
}

function newestFirst(a: Entry, b: Entry) {
  return b.at.localeCompare(a.at) || a.key.localeCompare(b.key);
}

function sameKeys(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

export function projectFolderSort(order: ProjectChatOrder): ProjectChatSort {
  return order.folderSort ?? (order.folders.length > 0 ? "manual" : "newest");
}

function syncFolders(
  activity: ReadonlyMap<string, string>,
  order: ProjectChatOrder,
  period: string,
): FolderOrder {
  const previous = order.recent?.folders;
  const previousKeys = previous?.keys ?? [];
  const rank = chatOrderRank(previousKeys);
  const sort = projectFolderSort(order);
  if (sort !== "manual" && previous?.period === period) {
    const additions = [...activity.keys()]
      .filter((key) => rank(key) === previousKeys.length)
      .sort((a, b) => (sort === "oldest"
        ? (activity.get(a) ?? "").localeCompare(activity.get(b) ?? "") || a.localeCompare(b)
        : (activity.get(b) ?? "").localeCompare(activity.get(a) ?? "") || a.localeCompare(b)));
    if (additions.length === 0) return previous;
    // Folders already on screen keep their order; new ones join the nearest end
    // for the chosen sort instead of always appearing first until the hour rolls.
    return {
      ...previous,
      keys: sort === "oldest" ? [...previousKeys, ...additions] : [...additions, ...previousKeys],
    };
  }

  const manualRank = chatOrderRank(order.folders);
  const manuallyPlaced = new Set(order.folders);
  const sorted = [...activity].sort(([a, aAt], [b, bAt]) => {
    // A folder missing from the manual order is new to the user; show it first.
    if (sort === "manual") {
      const aNew = !manuallyPlaced.has(a);
      const bNew = !manuallyPlaced.has(b);
      if (aNew !== bNew) return aNew ? -1 : 1;
    }
    return (
      (sort === "manual"
        ? manualRank(a) - manualRank(b)
        : aAt.localeCompare(bAt) * (sort === "oldest" ? 1 : -1)) ||
      rank(a) - rank(b) || bAt.localeCompare(aAt) || a.localeCompare(b)
    );
  });
  // Keep the positions of folders from environments that are temporarily absent.
  const keys = mergeVisibleOrder(previousKeys, sorted.map(([key]) => key));
  const snapshotPeriod = sort === "manual" ? undefined : period;
  return previous && previous.period === snapshotPeriod && previous.waiting.length === 0 &&
    sameKeys(previousKeys, keys)
    ? previous
    : { keys, waiting: [], ...(snapshotPeriod === undefined ? {} : { period: snapshotPeriod }) };
}

export function setProjectChatSort(
  order: ProjectChatOrder,
  projectKey: string | null,
  sort: ProjectChatSort,
): ProjectChatOrder {
  if (projectKey !== null) {
    const sortByProject = { ...order.sortByProject };
    if (sort === "newest") delete sortByProject[projectKey];
    else sortByProject[projectKey] = sort;
    return { ...order, sortByProject };
  }
  if (projectFolderSort(order) === sort) return order;
  const recent = order.recent;
  return {
    ...order,
    folderSort: sort,
    ...(recent ? { recent: { ...recent, folders: { keys: recent.folders.keys, waiting: [] } } } : {}),
  };
}

function syncRecent(
  entries: readonly Entry[],
  manual: readonly string[],
  previous: RecentOrder | undefined,
  limit: number,
): RecentOrder {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const front = previous?.keys.flatMap((key) => byKey.get(key) ?? []).slice(0, limit) ?? [];
  const selected = new Set(front.map((entry) => entry.key));
  const waiting: string[] = [];

  if (previous) {
    const deferred = new Set(previous.waiting);
    const candidates = entries.filter(
      (entry) => !selected.has(entry.key) && (entry.changed || deferred.has(entry.key)),
    );
    const victims = front
      .filter((entry) => !entry.running && !entry.pinned)
      .sort((a, b) => newestFirst(b, a));
    for (const entry of candidates.sort(newestFirst)) {
      if (front.length >= limit) {
        const victim = victims.shift();
        if (!victim) {
          if (front.every((item) => item.running || item.pinned)) waiting.push(entry.key);
          continue;
        }
        front.splice(front.indexOf(victim), 1);
        selected.delete(victim.key);
      }
      front.push(entry);
      selected.add(entry.key);
    }
  }

  if (front.length < limit && front.length < entries.length) {
    const rank = chatOrderRank(manual);
    const rest = entries.filter((entry) => !selected.has(entry.key));
    rest.sort(
      (a, b) =>
        rank(a.key) - rank(b.key) ||
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        Number(b.running) - Number(a.running) ||
        newestFirst(a, b),
    );
    const available = limit - front.length;
    front.push(...rest.slice(0, available));
    if (!previous)
      waiting.push(
        ...rest
          .slice(available)
          .filter((entry) => entry.running)
          .map((entry) => entry.key),
      );
  }

  const keys = front.map((entry) => entry.key);
  return previous && sameKeys(previous.keys, keys) && sameKeys(previous.waiting, waiting)
    ? previous
    : { keys, waiting };
}

function observeActivity(thread: EnvironmentThreadShell, saved: ChatTimestamp | undefined) {
  const run = thread.latestRun;
  const status = run?.status ?? thread.runtime?.status;
  const running = status === "running" || status === "waiting";
  const ended =
    run?.status === "completed" ||
    run?.status === "failed" ||
    run?.status === "interrupted" ||
    run?.status === "cancelled" ||
    run?.status === "rolled_back";
  const previous = saved?.activity;
  const phase = ended ? "ended" : "started";
  let activity = previous;
  if (
    run &&
    (ended || running) &&
    (previous?.runId !== run.runId || (previous.phase === "started" && ended))
  ) {
    const at = ended ? (run.completedAt ?? thread.updatedAt) : (run.startedAt ?? thread.updatedAt);
    if (!previous || at >= previous.at) {
      activity = { runId: run.runId, phase, at };
    } else if (previous.runId === run.runId) {
      activity = { ...previous, phase };
    }
  }
  return { activity, running };
}

export function chatProcessingStartedAt(thread: EnvironmentThreadShell, saved?: ChatTimestamp) {
  return thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? saved?.startedAt ??
    (saved?.activity?.phase === "started" ? saved.activity.at : undefined) ??
    saved?.createdAt ?? thread.createdAt;
}

export function refreshProjectChatOrder(
  order: ProjectChatOrder,
  threads: readonly EnvironmentThreadShell[],
  period: string,
): ProjectChatOrder {
  let timestamps: Record<string, ChatTimestamp> | undefined;
  const groups = new Map<string, Entry[]>();
  const latestFolderActivity = new Map<string, string>();
  for (const thread of threads) {
    if (
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      !isListedThreadLineage(thread.lineage)
    )
      continue;
    const key = threadListV2ThreadKey(thread);
    const saved = order.timestamps[key];
    const { activity, running } = observeActivity(thread, saved);
    // Some providers republish the last activity in createdAt.
    const createdAt = saved?.createdAt ?? thread.createdAt;
    const run = thread.latestRun;
    const startedAt = chatProcessingStartedAt(thread, saved);
    const runCompletedAt = run?.status === "completed" ? run.completedAt : null;
    const completedAt =
      runCompletedAt &&
      (!saved?.completedAt || (activity !== saved.activity && runCompletedAt > saved.completedAt))
        ? runCompletedAt
        : saved?.completedAt;
    if (!saved || startedAt !== saved.startedAt || activity !== saved.activity || completedAt !== saved.completedAt) {
      timestamps ??= { ...order.timestamps };
      timestamps[key] = {
        ...saved,
        createdAt,
        startedAt,
        ...(activity ? { activity } : {}),
        ...(completedAt ? { completedAt } : {}),
      };
    }
    const projectKey = scopedProjectKey(thread.environmentId, thread.projectId);
    const at = activity?.at ?? saved?.completedAt ?? createdAt;
    const lastMessage = thread.latestUserMessageAt ?? "";
    const folderAt = lastMessage > at ? lastMessage : at;
    if (folderAt > (latestFolderActivity.get(projectKey) ?? "")) {
      latestFolderActivity.set(projectKey, folderAt);
    }
    const entry = {
      key,
      at,
      running,
      pinned: Boolean(thread.pinnedAt),
      changed: activity !== saved?.activity,
    };
    const group = groups.get(projectKey);
    if (group) group.push(entry);
    else groups.set(projectKey, [entry]);
  }
  if (groups.size === 0) return order;

  const previous = order.recent;
  let recentThreads: Record<string, RecentOrder> | undefined;
  for (const [key, entries] of groups) {
    const old = previous?.threads[key];
    const next = syncRecent(entries, order.threads[key] ?? [], old, recentChatLimit);
    if (old !== next) {
      recentThreads ??= { ...previous?.threads };
      recentThreads[key] = next;
    }
  }
  const recentFolders = syncFolders(latestFolderActivity, order, period);
  if (!timestamps && !recentThreads && recentFolders === previous?.folders) return order;
  return {
    ...order,
    timestamps: timestamps ?? order.timestamps,
    recent: { folders: recentFolders, threads: recentThreads ?? previous?.threads ?? {} },
  };
}

function mergeVisibleOrder(previous: readonly string[], next: readonly string[]) {
  const visible = new Set(next);
  let index = 0;
  return [
    ...previous.map((key) => (visible.has(key) ? next[index++]! : key)),
    ...next.slice(index),
  ];
}

export function reorderProjectChats(
  order: ProjectChatOrder,
  projectKey: string | null,
  keys: readonly string[],
): ProjectChatOrder {
  const recent = order.recent ?? { folders: { keys: [], waiting: [] }, threads: {} };
  if (projectKey === null) {
    const folders = mergeVisibleOrder(order.recent?.folders.keys ?? order.folders, keys);
    return {
      ...order,
      folderSort: "manual",
      folders,
      recent: { ...recent, folders: { keys: folders, waiting: [] } },
    };
  }
  const nextManual = mergeVisibleOrder(order.threads[projectKey] ?? [], keys);
  const front = recent.threads[projectKey];
  const nextFront = {
    keys: mergeVisibleOrder(front?.keys ?? [], keys).slice(0, recentChatLimit),
    waiting: [],
  };
  return {
    ...order,
    threads: { ...order.threads, [projectKey]: nextManual },
    recent: { ...recent, threads: { ...recent.threads, [projectKey]: nextFront } },
  };
}
