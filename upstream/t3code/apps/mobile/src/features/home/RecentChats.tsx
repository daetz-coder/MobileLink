import { useGT, useMessages } from "gt-react-native";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { ThreadEngineBadge, threadEngineLabel } from "../threads/ThreadEngineBadge";
import { QueuedMessageIcon } from "../threads/queued-message-icon";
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

export function RecentChats() {
  const messages = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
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
        <AppText className="px-4 py-3 text-xl font-t3-medium">{gt("Recent")}</AppText>
      )}
      {recent.length === 0 && (
        <AppText className="p-4 text-foreground-muted">{gt("No recently active chats")}</AppText>
      )}
      {recent.map((t) => {
        const project = titles.get(scopedProjectKey(t.environmentId, t.projectId));
        const engineLabel = threadEngineLabel(t.modelSelection.instanceId);
        const queuedCount = t.source?.queuedMessageCount ?? 0;
        const status = resolveThreadListV2RowStatus(t);
        const badge = threadStatusBadge(status, t);
        const label = badge?.label ? messages(badge.label) : badge ? gt("Running") : gt("Chat");
        const running = status === "working";
        const start = Date.parse(t.latestRun?.startedAt ?? "");
        const end = running ? now : Date.parse(t.latestRun?.completedAt ?? "");
        const timing =
          Number.isFinite(start) && Number.isFinite(end) && end >= start
            ? running
              ? gt("Running for {duration}", { duration: formatDuration(end - start, messages) })
              : gt("Last turn took {duration}", { duration: formatDuration(end - start, messages) })
            : null;
        return (
          <Pressable
            key={JSON.stringify([t.environmentId, t.id])}
            accessibilityRole="button"
            accessibilityLabel={[
              t.title, engineLabel, project, label, timing,
              queuedCount > 0 && gt("{count, plural, other {{count} queued}}", { count: queuedCount }),
            ]
              .filter(Boolean)
              .join(", ")}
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
                {engineLabel ? <ThreadEngineBadge label={engineLabel} /> : null}
                {queuedCount > 0 ? <QueuedMessageIcon count={queuedCount} /> : null}
                <AppText className={`text-sm ${badge?.className ?? "text-foreground-muted"}`}>
                  {running ? (timing ?? label) : label}
                </AppText>
              </View>
              <AppText numberOfLines={1} className="text-sm text-foreground-muted">
                {[
                  project,
                  running ? null : timing,
                  gt("Active {time}", {
                    time: new Date(t.updatedAt).toLocaleString(locale, {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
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
