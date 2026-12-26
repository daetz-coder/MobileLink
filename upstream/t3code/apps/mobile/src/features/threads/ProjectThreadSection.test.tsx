import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { arrangeProjectChats, useProjectThreadSections } from "./ProjectThreadSection";
import {
  emptyProjectChatOrder,
  projectChatOrderPeriod,
  refreshProjectChatOrder as refreshOrder,
  reorderProjectChats,
  setProjectChatSort,
} from "./projectChatOrder";
import {
  buildThreadListV2Items,
  threadListV2ThreadKey,
  type ThreadListV2ThreadListItem,
  type ThreadListV2ListItem,
} from "./threadListV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})), saveMobilePreferences: null };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

vi.mock("react-native", () => ({ Pressable: "button" }));
vi.mock("../../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));

const refreshProjectChatOrder = (
  order: Parameters<typeof refreshOrder>[0],
  threads: readonly EnvironmentThreadShell[],
  period = projectChatOrderPeriod(new Date(2026, 10, 29, 10).toISOString()),
) => refreshOrder(order, threads, period);

const rows: readonly ThreadListV2ListItem[] = ["first", "second", "third"].map((key) => ({
  type: "v2-pending",
  key,
  showPendingDivider: false,
  showTrailingDivider: false,
  pendingTask: {
    kind: "draft",
    key,
    environmentId: EnvironmentId.make("mac"),
    projectId: ProjectId.make(key),
    projectTitle: undefined,
    projectCwd: undefined,
    title: key,
    createdAt: "2026-11-29T00:00:00Z",
    draftKey: key,
    draft: { text: "", attachments: [] },
  },
}));

it("restores folded Chats groups after switching to Recent and back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const threads = ["A", "B", "C", "D", "E"].map((key) => ({
    ...chat(key, "third"),
    pinnedAt: at(1),
  }));
  const keys = threads.map(threadListV2ThreadKey);
  const order = refreshProjectChatOrder(
    {
      ...emptyProjectChatOrder,
      recent: { folders: { keys: [], waiting: [] }, threads: { "mac:third": { keys, waiting: [] } } },
    },
    threads,
  );
  const listRows = [...rows, ...threads.map(row), ...["x", "y", "z"].map(name => row(chat(name)))];
  let latest: ReturnType<typeof useProjectThreadSections>;

  function Chats({ searching }: { searching: boolean }) {
    const sections = useProjectThreadSections(listRows, [], searching, order);
    useLayoutEffect(() => {
      latest = sections;
    });
    return null;
  }

  const showChats = (searching = false) =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Chats searching={searching} />
        </RegistryContext.Provider>,
      ),
    );
  const modes = () =>
    latest.items.flatMap((item) => (item.type === "project-section" && !item.more ? [item.mode] : []));
  const visibleChats = () =>
    latest.items.flatMap((item) => (item.type === "v2-thread" && item.item.thread.projectId === "third" ? [item.key] : []));
  const toggleMore = () => {
    const more = latest.items.find((item) => item.type === "project-section" && item.more);
    if (!more || more.type !== "project-section") throw Error("Expected a project expansion row");
    act(() => latest.toggle(more));
  };

  try {
    await showChats();
    expect(modes()).toEqual(["preview", "preview", "preview", "preview", "preview", "closed"]);
    expect(order.recent?.threads["mac:third"]?.keys).toEqual(keys.slice(0, 4));
    expect(visibleChats()).toEqual(keys.slice(0, 4));
    toggleMore();
    expect(visibleChats()).toEqual(keys);
    toggleMore();
    expect(visibleChats()).toEqual(keys.slice(0, 4));

    const folders = latest!.items
      .filter((item) => item.type === "project-section")
      .filter((item) => !item.more);
    const [, first, second] = folders;
    if (!first || !second) throw Error("Expected two project folders");
    act(() => {
      latest.toggle(first);
      latest.toggle(second);
    });
    expect(modes()).toEqual(["preview", "closed", "closed", "preview", "preview", "closed"]);

    await act(() => root.render(<div>Recent</div>));
    await showChats();
    expect(modes()).toEqual(["preview", "closed", "closed", "preview", "preview", "closed"]);
    expect(
      latest!.items.filter((item) => item.type === "v2-pending").map((item) => item.key),
    ).toEqual(["third"]);

    await showChats(true);
    expect(modes()).toEqual(Array(6).fill("all"));
    expect(visibleChats()).toEqual(keys);
    await showChats();
    expect(modes()).toEqual(["preview", "closed", "closed", "preview", "preview", "closed"]);
    act(() => latest.revealThread(keys[4]!));
    expect(visibleChats()).toEqual(keys);
    expect(modes()).toEqual(["all", "closed", "closed", "preview", "preview", "closed"]);
    act(() => latest.revealThread(threadListV2ThreadKey(chat("z"))));
    expect(latest!.items.some((item) => item.key === threadListV2ThreadKey(chat("z")))).toBe(true);
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

const at = (hour: number) => `2026-11-29T${String(hour).padStart(2, "0")}:00:00.000Z`;

it("holds the full folder order until the next local hour, including after a restart", () => {
  const hour = projectChatOrderPeriod(new Date(2026, 10, 29, 10).toISOString());
  const nextHour = projectChatOrderPeriod(new Date(2026, 10, 29, 11).toISOString());
  const folders = ["A", "B", "C", "D", "E", "F", "G"];
  const threads = folders.map((key) => chat(key, key, at(10)));
  const initial = refreshProjectChatOrder(emptyProjectChatOrder, threads, hour);
  const changed = threads.map((thread) =>
    thread.id === "G" ? run(thread, "new-run", 12, "completed") : thread,
  );
  const current = refreshProjectChatOrder(initial, changed, hour);
  const orderOf = (order: typeof current) => arrangeProjectChats(changed.map(row), [], order, "")
    .map((folder) => folder.key);
  expect(orderOf(current)).toEqual(folders.map((key) => `mac:${key}`));
  const persisted = JSON.parse(JSON.stringify(current)) as typeof current;
  expect(refreshProjectChatOrder(persisted, changed, hour)).toBe(persisted);
  const newFolder = refreshProjectChatOrder(persisted, [...changed, chat("H", "H", at(20))], hour);
  expect(newFolder.recent?.folders.keys).toEqual(["H", ...folders].map((key) => `mac:${key}`));

  const refreshed = refreshProjectChatOrder(persisted, changed, nextHour);
  expect(orderOf(refreshed)).toEqual(["G", "A", "B", "C", "D", "E", "F"].map((key) => `mac:${key}`));
  const oldest = refreshProjectChatOrder(setProjectChatSort(refreshed, null, "oldest"), changed, nextHour);
  expect(orderOf(oldest)).toEqual(folders.map((key) => `mac:${key}`));
});

it("shows a new folder before manually ordered folders", () => {
  const hour = projectChatOrderPeriod(new Date(2026, 10, 29, 10).toISOString());
  const base = ["A", "B"].map((key) => chat(key, key, at(1)));
  const ordered = reorderProjectChats(
    refreshProjectChatOrder(emptyProjectChatOrder, base, hour),
    null,
    ["mac:B", "mac:A"],
  );
  expect(ordered.folderSort).toBe("manual");
  const withNew = [...base, chat("H", "H", at(9))];
  const next = refreshProjectChatOrder(ordered, withNew, hour);
  expect(arrangeProjectChats(withNew.map(row), [], next, "").map((folder) => folder.key)).toEqual([
    "mac:H",
    "mac:B",
    "mac:A",
  ]);
});

function chat(name: string, project = name, createdAt = at(0)): EnvironmentThreadShell {
  const id = ThreadId.make(name);
  return {
    id,
    environmentId: EnvironmentId.make("mac"),
    projectId: ProjectId.make(project),
    lineage: { parentThreadId: null, rootThreadId: id, relationshipToParent: null },
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    latestRun: null,
  } as EnvironmentThreadShell;
}

function run(
  thread: EnvironmentThreadShell,
  id: string,
  hour: number,
  status: "queued" | "running" | "completed" = "running",
): EnvironmentThreadShell {
  return {
    ...thread,
    updatedAt: at(hour),
    latestRun: {
      runId: RunId.make(id),
      status,
      requestedAt: null,
      startedAt: status === "queued" ? null : at(hour),
      completedAt: status === "completed" ? at(hour) : null,
      assistantMessageId: null,
    },
  };
}

function row(thread: EnvironmentThreadShell): ThreadListV2ThreadListItem {
  return {
    type: "v2-thread",
    key: threadListV2ThreadKey(thread),
    item: { thread, variant: "card", pinned: false, snoozed: false, wokeAt: null, isLast: false },
    timeLabel: "",
    snoozeWakeLabelText: undefined,
    snoozePresetMinute: undefined,
    showTrailingDivider: false,
    hasQueuedMessages: false,
    canMoveUp: false,
    canMoveDown: false,
  };
}

it.each([
  { level: "folders", limit: 5 },
  { level: "chats", limit: 4 },
] as const)(
  "keeps the first $limit $level stable across repeated starts and completions",
  ({ level, limit }) => {
    let threads = ["A", "B", "C", "D", "E", "F", "G"].map((name, index) =>
      chat(name, level === "folders" ? name : "project", at(7 - index)),
    );
    let order = refreshProjectChatOrder(
      level === "chats"
        ? { ...emptyProjectChatOrder, sortByProject: { "mac:project": "manual" } }
        : emptyProjectChatOrder,
      threads,
    );
    const front = () => {
      const rendered = arrangeProjectChats(threads.map(row).reverse(), [], order, "").slice(0, limit);
      return level === "folders"
        ? rendered.map((group) => group.key.slice(4))
        : rendered[0]?.rows.slice(0, limit).map((item) => item.key.split(":").at(-1));
    };
    const event = (
      index: number,
      id: string,
      hour: number,
      status?: "queued" | "running" | "completed",
    ) => {
      threads = threads.map((thread, i) => (i === index ? run(thread, id, hour, status) : thread));
      order = refreshProjectChatOrder(order, threads);
    };
    const initial = ["A", "B", "C", "D", "E"].slice(0, limit);
    expect(front()).toEqual(initial);
    event(0, "a1", 8);
    event(1, "b1", 9);
    event(0, "a1", 10, "completed");
    event(1, "b1", 11, "completed");
    event(0, "a2", 12);
    expect(front()).toEqual(initial);
    const beforeQueue = order;
    event(5, "f1", 13, "queued");
    expect(order).toBe(beforeQueue);
    event(5, "f1", 14);
    expect(front()).toEqual(level === "folders" ? initial : [...initial.slice(0, -1), "F"]);
    event(5, "f1", 15, "completed");
    event(6, "g1", 16, "completed");
    expect(front()).toEqual(level === "folders" ? initial : [...initial.slice(0, -2), "F", "G"]);
    const persisted = JSON.parse(JSON.stringify(order)) as typeof order;
    const republished = threads.map((item) =>
      item.latestRun?.status === "completed"
        ? {
            ...item,
            createdAt: at(19),
            updatedAt: at(19),
            latestRun: { ...item.latestRun, completedAt: at(19) },
          }
        : item,
    );
    expect(refreshProjectChatOrder(persisted, republished)).toBe(persisted);
  },
);

it("defers a running chat until a front chat finishes", () => {
  const keys = ["A", "B", "C", "D", "E", "F"];
  let threads = keys.map((key, index) =>
    index < 4 ? run(chat(key, "project"), key, 6 - index) : chat(key, "project"),
  );
  let order = refreshProjectChatOrder(emptyProjectChatOrder, threads);
  threads = threads.map((thread) => (thread.id === "F" ? run(thread, "F", 8) : thread));
  order = refreshProjectChatOrder(order, threads);
  expect(order.recent?.threads["mac:project"]?.waiting).toEqual(["v2-thread:mac:F"]);
  threads = threads.map((thread) =>
    thread.id === "B" ? run(thread, "B", 9, "completed") : thread,
  );
  order = refreshProjectChatOrder(order, threads);
  expect(order.recent?.threads["mac:project"]?.keys).toEqual(
    ["A", "C", "D", "F"].map((key) => `v2-thread:mac:${key}`),
  );
  expect(refreshProjectChatOrder(order, threads)).toBe(order);
});

it("sorts by the latest turn start even when the earlier turn finishes last", () => {
  let threads = [
    run(chat("finished-last", "project", at(1)), "last", 7, "completed"),
    run(chat("finished-first", "project", at(3)), "first", 5, "completed"),
    chat("elsewhere", "other", at(2)),
  ];
  const [last, first] = threads.map(threadListV2ThreadKey);
  let order = reorderProjectChats(
    refreshProjectChatOrder(
      { ...emptyProjectChatOrder, folders: ["mac:other", "mac:project"] },
      threads,
    ),
    "mac:project",
    [first!, last!],
  );
  const render = (sort?: "oldest" | "newest" | "manual") =>
    arrangeProjectChats(
      threads.map(row),
      [],
      sort ? { ...order, sortByProject: { "mac:project": sort } } : order,
      "",
    ).map((group) => [group.key, group.rows.map((item) => item.key)]);

  const firstFolder = ["mac:other", [threadListV2ThreadKey(threads[2]!)]];
  const newestFirst = [firstFolder, ["mac:project", [last, first]]];
  const oldestFirst = [firstFolder, ["mac:project", [first, last]]];
  expect(render()).toEqual(newestFirst);
  expect(render("newest")).toEqual(newestFirst);
  expect(render("oldest")).toEqual(oldestFirst);
  expect(render("manual")).toEqual(oldestFirst);

  threads = [threads[0]!, run(threads[1]!, "next", 8), threads[2]!];
  order = refreshProjectChatOrder(order, threads);
  expect(render()).toEqual(oldestFirst);
  // The 07:00 turn finishes after the 08:00 turn.
  threads = threads.map((thread, index) => thread.latestRun ? {
    ...thread, latestRun: { ...thread.latestRun, status: "completed", completedAt: at(index === 0 ? 10 : 9) },
  } : thread);
  order = refreshProjectChatOrder(order, threads);
  expect(render()).toEqual(oldestFirst);
});

it("keeps pinned chats ahead of newer chats when a folder is sorted by time", () => {
  const threads = [
    chat("newest", "project", at(3)),
    chat("middle", "project", at(2)),
    { ...chat("pinned", "project", at(1)), pinnedAt: at(1), pinOrderKey: "a" },
  ];
  const order = refreshProjectChatOrder(emptyProjectChatOrder, threads);
  const keys = (sort?: "newest" | "oldest") =>
    arrangeProjectChats(
      threads.map(row),
      [],
      sort ? { ...order, sortByProject: { "mac:project": sort } } : order,
      "",
    )[0]?.rows.map((item) => item.key.split(":").at(-1));
  expect(keys()).toEqual(["pinned", "newest", "middle"]);
  expect(keys("oldest")).toEqual(["pinned", "middle", "newest"]);
});

it("keeps the oldest folder sort when a new folder appears within the same hour", () => {
  const period = projectChatOrderPeriod(new Date(2026, 10, 29, 10).toISOString());
  let threads = [chat("A", "alpha", at(1)), chat("B", "beta", at(2))];
  let order = refreshProjectChatOrder(
    setProjectChatSort(emptyProjectChatOrder, null, "oldest"),
    threads,
    period,
  );
  expect(order.recent?.folders.keys).toEqual(["mac:alpha", "mac:beta"]);
  threads = [...threads, chat("C", "gamma", at(3))];
  order = refreshProjectChatOrder(order, threads, period);
  expect(order.recent?.folders.keys).toEqual(["mac:alpha", "mac:beta", "mac:gamma"]);
});

it("honors old drag order and keeps filtered drags from moving hidden slots", () => {
  const threads = ["A", "B", "C", "D", "E", "F"].map((key) => chat(key));
  const migrated = refreshProjectChatOrder(
    { ...emptyProjectChatOrder, folders: ["mac:E", "mac:D", "mac:C", "mac:B", "mac:A", "mac:F"] },
    threads,
  );
  expect(migrated.recent?.folders.keys).toEqual(["mac:E", "mac:D", "mac:C", "mac:B", "mac:A", "mac:F"]);
  const moved = reorderProjectChats(migrated, null, ["mac:A", "mac:D"]);
  expect(moved.recent?.folders.keys).toEqual(["mac:E", "mac:A", "mac:C", "mac:B", "mac:D", "mac:F"]);
  expect(refreshProjectChatOrder(moved, threads, new Date(2026, 10, 30).toDateString())).toBe(moved);
});

it("retains a front chat when it settles beyond the ordinary shelf page", () => {
  const front = { ...chat("front"), settledOverride: "settled" as const, settledAt: at(1) };
  const other = { ...chat("other"), settledOverride: "settled" as const, settledAt: at(2) };
  const layout = buildThreadListV2Items({
    threads: [front, other],
    environmentId: null,
    projectRefs: null,
    searchQuery: "",
    settledLimit: 1,
    now: at(3),
    recentThreadKeys: new Set([threadListV2ThreadKey(front)]),
  });
  expect(layout.items.map((item) => item.thread.id)).toEqual(["other", "front"]);
});
