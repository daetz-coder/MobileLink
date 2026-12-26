import { useAtom, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useEffect, useMemo } from "react";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ProjectChatOrder, ProjectChatSort } from "../../persistence/mobile-preferences";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import {
  threadListV2ThreadKey,
  type ProjectSectionItem,
  type ThreadListV2ListItem,
} from "./threadListV2";

import {
  chatOrderRank,
  chatProcessingStartedAt,
  recentFolderLimit,
  emptyProjectChatOrder,
  recentChatLimit,
  projectFolderSort,
  projectChatOrderPeriod,
  refreshProjectChatOrder,
  reorderProjectChats,
  setProjectChatSort,
} from "./projectChatOrder";
type Visibility = "closed" | "preview" | "all";
// Recent unmounts the Chats list. Keep its folder choices in the app registry for the next mount.
const projectSectionModes = Atom.make<Record<string, Visibility>>({}).pipe(Atom.keepAlive);
const searchProjectSectionModes = Atom.make<Record<string, Visibility>>({}).pipe(Atom.keepAlive);

type ChatRow = Extract<ThreadListV2ListItem, { type: "v2-thread" | "v2-pending" }>;
function chatCreatedAt(order: ProjectChatOrder, row: ChatRow) {
  return row.type === "v2-pending"
    ? row.pendingTask.createdAt
    : (order.timestamps[row.key]?.createdAt ?? row.item.thread.createdAt);
}

export function arrangeProjectChats(
  rows: readonly ThreadListV2ListItem[],
  projects: readonly EnvironmentProject[],
  order: ProjectChatOrder,
  unnamedProject: string,
) {
  const byKey = new Map(
    projects.map((project) => [scopedProjectKey(project.environmentId, project.id), project]),
  );
  const groups = new Map<string, ChatRow[]>();
  for (const row of rows) {
    if (row.type !== "v2-thread" && row.type !== "v2-pending") continue;
    const thread = row.type === "v2-thread" ? row.item.thread : row.pendingTask;
    const key = scopedProjectKey(thread.environmentId, thread.projectId);
    const existing = groups.get(key);
    if (existing) existing.push(row);
    else groups.set(key, [row]);
  }
  const recentFolderRank = chatOrderRank(order.recent?.folders.keys ?? []);
  const folderRank = chatOrderRank(order.folders);
  return [...groups]
    .map(([key, group]) => {
      const project = byKey.get(key);
      const sort = order.sortByProject?.[key] ?? "newest";
      const recentRowRank = chatOrderRank(order.recent?.threads[key]?.keys ?? []);
      const rowRank = chatOrderRank(order.threads[key] ?? []);
      const startTimes = new Map<ChatRow, number>();
      if (sort !== "manual" && group.length > 1) {
        for (const row of group) {
          const at = row.type === "v2-pending" ? row.pendingTask.createdAt :
            chatProcessingStartedAt(row.item.thread, order.timestamps[row.key]);
          startTimes.set(row, Date.parse(at));
        }
      }
      group.sort((a, b) => {
        const pending = Number(b.type === "v2-pending") - Number(a.type === "v2-pending");
        if (pending !== 0) return pending;
        const pinA = a.type === "v2-thread" && a.item.thread.pinnedAt ? a.item.thread : null;
        const pinB = b.type === "v2-thread" && b.item.thread.pinnedAt ? b.item.thread : null;
        if (sort !== "manual") {
          // Pinning keeps a chat at the top of its folder under the time sorts too.
          if (pinA || pinB) {
            if (pinA && pinB) {
              const pinOrder = (pinA.pinOrderKey ?? "").localeCompare(pinB.pinOrderKey ?? "");
              if (pinOrder !== 0) return pinOrder;
            }
            return Number(Boolean(pinB)) - Number(Boolean(pinA));
          }
          const byTime = startTimes.get(a)! - startTimes.get(b)!;
          return (sort === "oldest" ? byTime : -byTime) || a.key.localeCompare(b.key);
        }
        const front = recentRowRank(a.key) - recentRowRank(b.key);
        if (front !== 0) return front;
        const manual = rowRank(a.key) - rowRank(b.key);
        if (manual !== 0) return manual;
        if (pinA && pinB) {
          const pinOrder = (pinA.pinOrderKey ?? "").localeCompare(pinB.pinOrderKey ?? "");
          if (pinOrder !== 0) return pinOrder;
        }
        return (
          Number(Boolean(pinB)) - Number(Boolean(pinA)) ||
          chatCreatedAt(order, b).localeCompare(chatCreatedAt(order, a)) ||
          a.key.localeCompare(b.key)
        );
      });
      return {
        key,
        title: project?.title ?? unnamedProject,
        canCompose: project !== undefined,
        sort,
        rows: group,
      };
    })
    .sort(
      (a, b) =>
        recentFolderRank(a.key) - recentFolderRank(b.key) ||
        folderRank(a.key) - folderRank(b.key) ||
        a.title.localeCompare(b.title) ||
        a.key.localeCompare(b.key),
    );
}

export function useProjectChatOrder(
  threads: readonly EnvironmentThreadShell[],
  visible: boolean,
  now: string,
) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferences);
  const savedOrder = loaded
    ? (preferences.value.projectChatOrder ?? emptyProjectChatOrder)
    : emptyProjectChatOrder;
  const period = projectChatOrderPeriod(now);
  const order = useMemo(
    () => refreshProjectChatOrder(savedOrder, threads, period),
    [savedOrder, threads, period],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists front membership and run transitions across app restarts.
  useEffect(() => {
    if (!visible || !loaded || order === savedOrder) return;
    void savePreferences({
      transform: (current) => ({
        projectChatOrder: (current.projectChatOrder ?? emptyProjectChatOrder) === savedOrder
          ? order
          : refreshProjectChatOrder(current.projectChatOrder ?? emptyProjectChatOrder, threads, period),
      }),
    });
  }, [visible, loaded, order, savedOrder, threads, period, savePreferences]);
  const recentThreads = order.recent?.threads;
  const sortByProject = order.sortByProject;
  const recentThreadKeys = useMemo(() => {
    const keys = new Set(Object.values(recentThreads ?? {}).flatMap((front) => front.keys));
    for (const thread of threads) {
      if (sortByProject?.[scopedProjectKey(thread.environmentId, thread.projectId)] !== "manual") {
        keys.add(threadListV2ThreadKey(thread));
      }
    }
    return keys;
  }, [recentThreads, sortByProject, threads]);
  function reorder(projectKey: string | null, keys: readonly string[]) {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        projectChatOrder: reorderProjectChats(
          refreshProjectChatOrder(current.projectChatOrder ?? emptyProjectChatOrder, threads, period),
          projectKey,
          keys,
        ),
      }),
    });
  }
  function setSort(projectKey: string | null, sort: ProjectChatSort) {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        projectChatOrder: setProjectChatSort(
          current.projectChatOrder ?? emptyProjectChatOrder,
          projectKey,
          sort,
        ),
      }),
    });
  }
  return { order, recentThreadKeys, reorder, setSort, folderSort: projectFolderSort(order), loaded };
}

export function useProjectThreadSections(
  rows: readonly ThreadListV2ListItem[],
  projects: readonly EnvironmentProject[],
  searching: boolean,
  order: ProjectChatOrder,
) {
  const gt = useGT();
  const unnamedProject = gt("Unnamed project");
  const [modes, setModes] = useAtom(searching ? searchProjectSectionModes : projectSectionModes);
  const groups = useMemo(
    () => arrangeProjectChats(rows, projects, order, unnamedProject),
    [rows, projects, order, unnamedProject],
  );
  const items = useMemo(
    () =>
      groups.flatMap((group, index): ThreadListV2ListItem[] => {
        const mode = modes[group.key] ?? (searching ? "all" : index < recentFolderLimit ? "preview" : "closed");
        const base = {
          type: "project-section" as const,
          groupKey: group.key,
          title: group.title,
          canCompose: group.canCompose,
          mode,
          count: group.rows.length,
        };
        const result: ThreadListV2ListItem[] = [
          { ...base, key: "folder:" + group.key, more: false },
        ];
        if (mode === "closed") return result;
        let chatCount = 0;
        let hasMore = false;
        for (const row of group.rows) {
          const showInPreview = row.type === "v2-pending" || chatCount++ < recentChatLimit;
          if (!showInPreview) hasMore = true;
          if (showInPreview || mode === "all") result.push(row);
        }
        if (hasMore) result.push({ ...base, key: "more:" + group.key, more: true });
        return result;
      }),
    [groups, modes, searching],
  );
  function toggle(item: ProjectSectionItem) {
    setModes((prev) => ({
      ...prev,
      [item.groupKey]: item.more
        ? item.mode === "all"
          ? "preview"
          : "all"
        : item.mode === "closed"
          ? searching
            ? "all"
            : "preview"
          : "closed",
    }));
  }

  function revealThread(key: string) {
    const group = groups.find((entry) => entry.rows.some((row) => row.key === key));
    if (!group || items.some((row) => row.key === key)) return;
    setModes((prev) => ({ ...prev, [group.key]: "all" }));
  }

  return { items, toggle, groups, revealThread };
}

export function ProjectThreadSection({
  item,
  onPress,
}: {
  item: ProjectSectionItem;
  onPress: (item: ProjectSectionItem) => void;
}) {
  const gt = useGT();
  const { startProjectChat } = useAdaptiveWorkspaceLayout();
  const open = item.mode !== "closed";
  const label = item.more ? (item.mode === "all" ? gt("Show less") : gt("Show more")) : item.title;
  return (
    <View className={item.more ? "flex-row" : "mt-2 flex-row items-center px-4"}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          item.more
            ? gt("{project}, {action}", { project: item.title, action: label })
            : gt("{project}, {count, plural, one {# chat} other {# chats}}", {
                project: item.title,
                count: item.count,
              })
        }
        accessibilityState={{ expanded: item.more ? item.mode === "all" : open }}
        onPress={() => onPress(item)}
        className={
          item.more
            ? "min-h-10 flex-1 flex-row items-center gap-2 rounded-xl pl-9 active:bg-foreground/10"
            : "-ml-2 min-h-11 flex-1 flex-row items-center gap-2 rounded-xl px-2 active:bg-foreground/10"
        }
      >
        <SymbolView
          name={item.more ? (item.mode === "all" ? "chevron.up" : "chevron.down") : "folder"}
          size={item.more ? 11 : 17}
          tintColorClassName="accent-icon-muted"
        />
        <AppText
          numberOfLines={1}
          className={
            item.more
              ? "text-sm text-foreground-muted"
              : "flex-1 text-base font-t3-medium text-foreground"
          }
        >
          {label}
        </AppText>
        {!item.more && (
          <SymbolView
            name={open ? "chevron.down" : "chevron.right"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
        )}
      </Pressable>
      {!item.more && item.canCompose && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("New chat in {project}", { project: item.title })}
          className="size-11 items-center justify-center rounded-lg active:bg-subtle-strong"
          onPress={() => {
            if (!open) onPress(item);
            startProjectChat(item.groupKey);
          }}
        >
          <SymbolView name="plus.bubble" size={18} tintColorClassName="accent-icon" />
        </Pressable>
      )}
    </View>
  );
}
