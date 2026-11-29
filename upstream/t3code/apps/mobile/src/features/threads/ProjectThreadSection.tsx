import { Pressable } from "react-native";
import { useMemo, useState } from "react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ProjectSectionItem, ThreadListV2ListItem } from "./threadListV2";

const previewCount = 5;
type Visibility = "closed" | "preview" | "all";

function projectRows(
  rows: readonly ThreadListV2ListItem[],
  projects: readonly EnvironmentProject[],
  modes: Readonly<Record<string, Visibility>>,
  searching: boolean,
) {
  const titles = new Map(projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p.title]));
  const result: ThreadListV2ListItem[] = [];
  const groups = new Map<
    string,
    { title: string; rows: { row: ThreadListV2ListItem; timestamp: number }[] }
  >();
  for (const row of rows) {
    if (row.type !== "v2-thread" && row.type !== "v2-pending") {
      continue;
    }
    const thread = row.type === "v2-thread" ? row.item.thread : row.pendingTask;
    const id = scopedProjectKey(thread.environmentId, thread.projectId);
    let group = groups.get(id);
    if (!group) {
      group = { title: titles.get(id) ?? "未命名项目", rows: [] };
      groups.set(id, group);
    }
    const date = row.type === "v2-thread" ? row.item.thread.updatedAt : row.pendingTask.createdAt;
    group.rows.push({ row, timestamp: Date.parse(date) || 0 });
  }
  for (const group of groups.values()) group.rows.sort((a, b) => b.timestamp - a.timestamp);
  for (const [id, group] of [...groups].sort(
    (a, b) => b[1].rows[0]!.timestamp - a[1].rows[0]!.timestamp,
  )) {
    const groupKey = id;
    const mode = modes[groupKey] ?? (searching ? "all" : "preview");
    const base = {
      type: "project-section" as const,
      groupKey,
      title: group.title,
      mode,
      count: group.rows.length,
    };
    result.push({ ...base, key: "folder:" + groupKey, more: false });
    if (mode === "closed") continue;
    for (const entry of mode === "all" ? group.rows : group.rows.slice(0, previewCount))
      result.push(entry.row);
    if (group.rows.length > previewCount)
      result.push({ ...base, key: "more:" + groupKey, more: true });
  }
  return result;
}

export function useProjectThreadSections(
  rows: readonly ThreadListV2ListItem[],
  projects: readonly EnvironmentProject[],
  searching: boolean,
) {
  const [visibility, setVisibility] = useState<Record<string, Visibility>>({});
  const [searchVisibility, setSearchVisibility] = useState<Record<string, Visibility>>({});
  const modes = searching ? searchVisibility : visibility;
  const items = useMemo(
    () => projectRows(rows, projects, modes, searching),
    [rows, projects, modes, searching],
  );
  function toggle(item: ProjectSectionItem) {
    const set = searching ? setSearchVisibility : setVisibility;
    set((prev) => ({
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
  return { items, toggle };
}

export function ProjectThreadSection({
  item,
  onPress,
}: {
  item: ProjectSectionItem;
  onPress: (item: ProjectSectionItem) => void;
}) {
  const open = item.mode !== "closed";
  const label = item.more ? (item.mode === "all" ? "收起显示" : "展开显示") : item.title;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        item.more ? item.title + "，" + label : item.title + "，" + item.count + " 条会话"
      }
      accessibilityState={{ expanded: item.more ? item.mode === "all" : open }}
      onPress={() => onPress(item)}
      className={
        item.more
          ? "min-h-10 flex-row items-center gap-2 pl-12"
          : "mt-2 min-h-11 flex-row items-center gap-2 px-4"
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
  );
}
