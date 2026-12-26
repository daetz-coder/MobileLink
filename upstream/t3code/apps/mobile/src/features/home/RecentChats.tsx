import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { secondTick } from "@t3tools/client-runtime/clock";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { threadEngineLabel } from "../threads/thread-engine-label";
import { ThreadWorkingSpinner } from "../threads/ThreadWorkingSpinner";
import { ActiveSubagentCount, QueuedMessageIcon } from "../threads/queued-message-icon";
import { threadStatusBadge, threadStatusDotClassName } from "../threads/threadStatusBadge";
import {
  formatThreadListRunDuration,
  lastTurnDurationMs,
  resolveThreadListV2RowStatus,
  threadListV2Title,
  type ThreadListV2Status,
} from "../threads/threadListV2";
import { mobilePreferencesAtom } from "../../state/preferences";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useReducedMotion } from "react-native-reanimated";
import { Animated, Pressable, StyleSheet, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { localThreadResultReadsAtom } from "../../state/thread-result-reads";
import { startOpeningDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "./home-route-visibility";
import { buildRecentChatSections } from "./recent-run-results";

import { useVisibleThreadRunElapsed } from "../threads/use-visible-second-clock";

export function RecentChats() {
  const gt = useGT();
  const navigation = useNavigation();
  const openingThread = useRef<string | null>(null);
  const [returningKey, setReturningKey] = useState<string | null>(null);
  const [highlightOpacity] = useState(() => new Animated.Value(1));
  const reduceMotion = useReducedMotion();
  useFocusEffect(useCallback(() => {
    const key = openingThread.current;
    openingThread.current = null;
    setReturningKey(key);
    if (!key) return;

    highlightOpacity.setValue(1);
    const fade = Animated.timing(highlightOpacity, {
      toValue: 0,
      delay: 500,
      duration: reduceMotion ? 0 : 650,
      useNativeDriver: true,
      isInteraction: false,
    });
    fade.start(({ finished }) => {
      if (finished) setReturningKey(null);
    });
    return () => fade.stop();
  }, [highlightOpacity, reduceMotion]));
  const workspace = useWorkspaceTabs();
  const visible = useHomeRouteVisible();
  const threads = useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible);
  const localReads = useAtomValue(localThreadResultReadsAtom);
  const projects = useProjects();
  const titles = useMemo(
    () => new Map(projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p.title])),
    [projects],
  );
  const prefs = useAtomValue(mobilePreferencesAtom);
  const reviewed = AsyncResult.isSuccess(prefs) ? prefs.value.threadResultsReviewedThrough : undefined;
  const { groups } = useMemo(
    () => buildRecentChatSections(threads, localReads, reviewed),
    [threads, localReads, reviewed],
  );
  const sectionLabels = [gt("Needs my attention"), gt("In progress"), gt("Ready for review"), gt("Recently active")];
  const bottom = workspace?.bottomClearance ?? 0;
  function openThread(thread: EnvironmentThreadShell) {
    if (openingThread.current !== null) return;
    const key = scopedThreadKey(thread.environmentId, thread.id);
    openingThread.current = key;
    const params = { environmentId: thread.environmentId, threadId: thread.id };
    startOpeningDetail({ name: "Thread", params });
    // This is a page above Recent. Selecting a workspace detail would switch the tab to Chats.
    navigation.dispatch(StackActions.push("Thread", params));
  }

  function renderRow(
    { key, thread, unread, attention }: (typeof groups)[number][number],
  ) {
    return (
      <RecentChatRow
        key={key}
        thread={thread}
        project={titles.get(scopedProjectKey(thread.environmentId, thread.projectId))}
        unread={unread}
        attention={attention}
        visible={visible}
        highlightOpacity={key === returningKey ? highlightOpacity : undefined}
        onOpen={openThread}
      />
    );
  }
  return (
    <>
      <AppBar title={gt("Recent")} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1 bg-screen"
          contentContainerClassName="pt-2"
          contentContainerStyle={{ paddingBottom: bottom + 16 }}
        >
          {groups.every((group) => group.length === 0) && (
            <AppText className="p-4 text-foreground-muted">
              {gt("No recently active chats")}
            </AppText>
          )}
          {groups.map(
            (group, index) =>
              group.length > 0 && (
                <View key={index} className="pb-2">
                  <AppText
                    accessibilityRole="header"
                    textRole="footnote"
                    className="px-4 pb-1 pt-3 text-foreground-muted"
                  >
                    {sectionLabels[index]}
                  </AppText>
                  {group.map((row) => renderRow(row))}
                </View>
              ),
          )}
        </ScreenScrollView>
      </ScreenContent>
    </>
  );
}

function RecentChatRow({
  thread: t,
  project,
  unread,
  attention,
  visible,
  highlightOpacity,
  onOpen,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly project: string | undefined;
  readonly unread: boolean;
  readonly attention: ThreadListV2Status | null;
  readonly visible: boolean;
  readonly highlightOpacity?: Animated.Value;
  readonly onOpen: (thread: EnvironmentThreadShell) => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
  const listTitle = threadListV2Title(t.title);
  const engineLabel = threadEngineLabel(t.modelSelection.instanceId);
  const queuedCount = t.source?.queuedMessageCount ?? 0;
  const activeSubagents = t.source?.activeSubagentCount ?? 0;
  const status = attention ?? resolveThreadListV2RowStatus(t);

  const badge = threadStatusBadge(status, t, unread || attention !== null);
  const label = badge?.label ? messages(badge.label) : badge ? gt("Running") : null;
  const running = status === "working";
  const start = running ? Date.parse(resolveThreadWorkingStartedAt(t) ?? "") : NaN;
  const liveElapsed = useVisibleThreadRunElapsed(t.environmentId, start, visible);
  const elapsedMs = running ? liveElapsed : status === "queued" ? null : lastTurnDurationMs(t.latestRun);
  const duration = formatThreadListRunDuration(elapsedMs, running ? "running" : "finished", messages);
  const updated = new Date(t.updatedAt);
  const today = updated.toDateString() === new Date(secondTick.getSnapshot()).toDateString();
  const activityTime = updated.toLocaleString(locale, {
    ...(today ? {} : ({ month: "numeric", day: "numeric" } as const)),
    hour: "numeric",
    minute: "2-digit",
  });
  const timing =
    duration === null
      ? null
      : running
        ? gt("Running for {duration}", { duration })
        : gt("Last turn took {duration}", { duration });
  const metadata = (
    <>
      {project ? (
        <AppText numberOfLines={1} className="max-w-[25%] shrink text-xs text-foreground-muted">
          {project}
        </AppText>
      ) : null}
      <View className="max-w-[53%] flex-row items-center gap-1.5">
        {queuedCount > 0 ? <QueuedMessageIcon count={queuedCount} /> : null}
        <ActiveSubagentCount count={activeSubagents} />
        {running ? <ThreadWorkingSpinner /> : null}
        <AppText
          numberOfLines={1}
          className={`shrink text-xs tabular-nums ${badge?.className ?? "text-foreground-muted"}`}
        >
          {[label, duration].filter(Boolean).join(" ") || activityTime}
        </AppText>
      </View>
    </>
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        listTitle,
        unread ? gt("Unread") : null,
        engineLabel,
        project,
        label,
        timing,
        gt("Last active {time}", { time: activityTime }),
        queuedCount > 0 && gt("{count, plural, other {{count} queued}}", { count: queuedCount }),
        activeSubagents > 0 && gt(
          "{count, plural, one {{count} active subagent} other {{count} active subagents}}",
          { count: activeSubagents },
        ),
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={() => onOpen(t)}
      className="flex-row items-center gap-3 px-4 py-3"
    >
      {highlightOpacity ? (
        <Animated.View
          pointerEvents="none"
          accessible={false}
          style={[StyleSheet.absoluteFill, { opacity: highlightOpacity }]}
        >
          <View className="mx-2 flex-1 rounded-xl bg-thread-selected" />
        </Animated.View>
      ) : null}
      {unread || running ? (
        <View
          pointerEvents="none"
          className={`absolute left-1 size-1.5 self-center rounded-full ${threadStatusDotClassName(status, t)}`}
        />
      ) : null}
      {engineLabel ? (
        <ProviderIcon provider={t.modelSelection.instanceId} size={18} />
      ) : (
        <SymbolView
          name={running ? "text.bubble" : (badge?.icon ?? "text.bubble")}
          size={18}
          tintColorClassName={
            running ? "accent-icon-muted" : (badge?.iconTintClassName ?? "accent-icon-muted")
          }
        />
      )}
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <AppText
          numberOfLines={1}
          ellipsizeMode="tail"
          className="min-w-0 flex-1 text-base"
        >
          {listTitle}
        </AppText>
        {metadata}
      </View>
    </Pressable>
  );
}
