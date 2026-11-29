import { useMessages } from "gt-react-native";
import { threadStatusBadge } from "../threads/threadStatusBadge";
import { resolveThreadListV2RowStatus } from "../threads/threadListV2";
import { useMemo } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "./home-route-visibility";

import { useVisibleSecondClock } from "../threads/use-visible-second-clock";

function elapsedLabel(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const mins = Math.floor(seconds / 60);
  return mins >= 60
    ? `${Math.floor(mins / 60)}小时${mins % 60}分`
    : mins > 0
      ? `${mins}分${seconds % 60}秒`
      : `${seconds}秒`;
}

export function RecentChats() {
  const messages = useMessages();
  const visible = useHomeRouteVisible();
  const threads = useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible);
  const projects = useProjects();
  const titles = useMemo(
    () => new Map(projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p.title])),
    [projects],
  );
  const recent = useMemo(
    () =>
      threads
        .filter((t) => !t.archivedAt && !t.deletedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 10),
    [threads],
  );
  const now = useVisibleSecondClock(visible && recent.some((t) => t.runtime?.status === "running"));
  const open = useSelectWorkspaceDetail();
  const insets = useSafeAreaInsets();
  const bottom = useWorkspaceTabs()?.bottomClearance ?? 0;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1 bg-screen"
      contentContainerStyle={{
        paddingBottom: bottom + 16,
        paddingTop: Platform.OS === "android" ? insets.top + 12 : 8,
      }}
    >
      {Platform.OS === "android" && (
        <AppText className="px-4 py-3 text-xl font-t3-medium">最近</AppText>
      )}
      {recent.length === 0 && (
        <AppText className="p-4 text-foreground-muted">暂无最近活跃的对话</AppText>
      )}
      {recent.map((t) => {
        const project = titles.get(scopedProjectKey(t.environmentId, t.projectId));
        const badge = threadStatusBadge(resolveThreadListV2RowStatus(t), t);
        const label = badge?.label ? messages(badge.label) : badge ? "运行中" : "会话";
        const running = t.runtime?.status === "running";
        const start = Date.parse(t.latestRun?.startedAt ?? "");
        const end = running ? now : Date.parse(t.latestRun?.completedAt ?? "");
        const timing =
          Number.isFinite(start) && Number.isFinite(end) && end >= start
            ? (running ? "已运行 " : "上轮用时 ") + elapsedLabel(end - start)
            : label === "会话"
              ? "暂无用时"
              : label;
        return (
          <Pressable
            key={JSON.stringify([t.environmentId, t.id])}
            accessibilityRole="button"
            accessibilityLabel={[t.title, project, label, timing].filter(Boolean).join("，")}
            onPress={() =>
              open({ name: "Thread", params: { environmentId: t.environmentId, threadId: t.id } })
            }
            className="flex-row items-center gap-3 px-4 py-3"
          >
            <SymbolView
              name={badge?.icon ?? "text.bubble"}
              size={20}
              tintColorClassName={badge?.iconTintClassName ?? "accent-icon-muted"}
            />
            <View className="flex-1">
              <View className="flex-row items-center gap-2">
                <AppText numberOfLines={1} className="flex-1 text-base">
                  {t.title}
                </AppText>
                <AppText className={`text-sm ${badge?.className ?? "text-foreground-muted"}`}>{timing}</AppText>
              </View>
              <AppText numberOfLines={1} className="text-sm text-foreground-muted">
                {[
                  project,
                  "活跃于 " +
                    new Date(t.updatedAt).toLocaleString(undefined, {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </AppText>
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
