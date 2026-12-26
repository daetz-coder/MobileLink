import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  CommandId,
  MessageId,
  type ChatAttachment,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { DateTime, Option } from "effect";
import { Atom } from "effect/reactivity";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAssetUrl } from "../../state/assets";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { acknowledgedThreadMessagesAtom } from "../../state/acknowledged-thread-messages";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { dispatchingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { pendingQueueRows } from "./pending-thread-feed";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import { beginQueuedRunEdit, useQueuedRunEdit } from "../../state/queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  pendingQueueDelivery,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";

const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "edit" | "remove";

function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}

function usePendingQueue(target: QueueTarget | null) {
  const environmentId = target?.environmentId;
  const threadId = target?.threadId;
  const pending = useMemo(
    () =>
      Atom.make((get) => {
        if (!environmentId?.startsWith("mobilecodex-") || !threadId) return [];
        const key = scopedThreadKey(environmentId, threadId);
        const local = get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[key] ?? [];
        const receipts = get(acknowledgedThreadMessagesAtom);
        if (!local.length && !receipts.length) return [];
        const state = get(environmentThreadDetails.stateAtom({ environmentId, threadId }));
        const messages = pendingQueueRows(key, local, receipts, {
          sequence: state.sequence,
          messages: Option.getOrUndefined(state.data)?.messages,
        });
        if (!messages.length) return [];
        const dispatching = get(dispatchingQueuedMessageIdsAtom);
        const received = new Set(receipts);
        return messages.map((message) => ({
          message,
          acknowledged: received.has(message),
          dispatching: dispatching[message.messageId] === true,
        }));
      }),
    [environmentId, threadId],
  );
  return useAtomValue(pending);
}

export function useThreadQueuedCount(target: QueueTarget | null) {
  const pending = usePendingQueue(target);
  return (
    pending.length +
    useAtomValue(
      target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
    )
  );
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof useThreadQueueWorkflow>>["queuedRuns"][number]["message"]
>;

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution, scheduledTaskId } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const tasks = useEnvironmentQuery(
    scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label:
            tasks.data?.tasks.find((task) => task.id === scheduledTaskId)?.title ??
            gt("Automation"),
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt("Agent"),
          }
        : attribution === "t3code"
          ? { icon: null, label: gt("Sent by T3 Code") }
          : null;
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  return <ThreadQueueControl target={route.params} />;
}

export function ThreadQueueControl({
  target,
  inline = false,
  canOperate = true,
  onOpenQueue,
  onEditPending,
}: {
  readonly target: QueueTarget;
  readonly inline?: boolean;
  readonly canOperate?: boolean;
  readonly onOpenQueue?: () => void;
  readonly onEditPending?: (message: QueuedThreadMessage) => void;
}) {
  const theme = useUniwindTheme();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const workflow = useThreadQueueWorkflow(target);
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingRequests?.userInputs.length ?? 0,
    },
    m,
  );
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, "promote queued message");
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const resumeHeldQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const macQueue = target.environmentId.startsWith("mobilecodex-");
  const claudeQueue = macQueue && target.threadId.startsWith("claude:");
  const pending = usePendingQueue(target);
  const formatTime = useMessageTimeFormatter();
  const shell = useQuietThreadShell(macQueue ? target : null);
  const [queueText, setQueueText] = useState("");
  const [adding, setAdding] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const busyRef = useRef(false);
  const queuedRuns = workflow?.queuedRuns ?? [];
  const locale = useLocale();
  const waitingForUnlock = shell?.source.waitingForMacUnlock === true && queuedRuns.length > 0;
  const canSendNow = !waitingForUnlock && (workflow?.canSendNow ?? false);
  const canSteer =
    (workflow?.canPromoteToSteer ?? false) ||
    (macQueue && workflow?.activeRun?.status === "running");
  const canChange = canOperate && (!macQueue || shell?.archivedAt == null);

  const canAppend = canChange && shell != null;
  const count = queuedRuns.length + pending.length;

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had runs
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current && !macQueue && !inline) navigation.goBack();
  }, [inline, macQueue, navigation, queuedRuns.length]);

  async function appendToQueue() {
    const text = queueText.trim();
    if (!text || busyRef.current || !canAppend) return;
    const metadata = makeQueuedMessageMetadata();
    busyRef.current = true;
    setAdding(true);
    setQueueText("");
    try {
      await enqueueThreadOutboxMessage({
        ...target,
        messageId: MessageId.make(metadata.messageId),
        commandId: CommandId.make(metadata.commandId),
        createdAt: metadata.createdAt,
        text,
        attachments: [],
        dispatchMode: "queue",
      });
    } catch {
      setQueueText(queueText);
      Dialog.alert(gt("Could not queue task"), gt("Try again."));
    }
    busyRef.current = false;
    setAdding(false);
  }

  const act = async (runId: RunId, action: QueueAction) => {
    if (busyRef.current || !canChange) return;
    if (runId.startsWith("queue:") && runId.endsWith(":legacy")) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "edit") {
      if (
        editing !== null ||
        editBlockedReason !== null ||
        queuedRuns[index]?.run.queueCanEdit === false
      )
        return;
      const entry = queuedRuns[index]!;
      void Haptics.selectionAsync();
      beginQueuedRunEdit(
        threadKey,
        {
          runId,
          messageId: entry.messageId,
          originalText: entry.text,
          modelSelection: entry.message?.followsThreadSelection
            ? (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection
                .thread.modelSelection ?? entry.run.modelSelection)
            : entry.run.modelSelection,
          followsThreadSelection: entry.message?.followsThreadSelection === true,
          existingAttachments: entry.attachments,
          ...(entry.context ? { context: entry.context } : {}),
        },
        makeQueuedRunsAtom({
          threadId: target.threadId,
          snapshot: threadEnvironment.snapshotAtom(target.environmentId),
          detailStatus: environmentThreadDetails.statusAtom(target),
          runs: Atom.make(
            (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
          ),
        }),
      );
      if (!inline) navigation.goBack();
      return;
    }
    if (action !== "steer" && action !== "remove") return;
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    const result =
      action === "remove"
        ? await cancel(buildCancelQueuedRunCommand({ ...target, runId }))
        : canSendNow
          ? await resume({ ...target, input: { threadId: target.threadId, runId } })
          : workflow?.activeRun && canSteer && queuedRuns[index]?.run.queueCanSteer !== false
            ? await promote({
                ...target,
                input: {
                  threadId: target.threadId,
                  queuedRunId: runId,
                  targetRunId: workflow.activeRun.id,
                },
              })
            : null;
    busyRef.current = false;
    setBusyRunId(null);
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(action === "steer" ? msg("Could not send queued message") : msg("Remove queued message")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      );
    }
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      className={inline ? "max-h-32" : "flex-1"}
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior={inline ? "never" : "automatic"}
      contentContainerClassName={inline ? "px-3" : "px-5 pb-6"}
      contentContainerStyle={
        inline ? undefined : { paddingBottom: Math.max(insets.bottom, 16) + 8 }
      }
    >
      {waitingForUnlock ? (
        <Text className="py-2 text-sm text-foreground-muted" accessibilityLiveRegion="polite">
          {locale.startsWith("zh")
            ? "Mac 已锁屏。解锁后会按顺序自动发送，你仍可编辑或取消消息。"
            : "Mac locked. Messages will send in order after unlock. You can still edit or remove them."}
        </Text>
      ) : null}
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View
          className={
            claudeQueue && inline
              ? "min-h-10 flex-row flex-wrap items-center justify-between gap-x-2"
              : "gap-2 py-3"
          }
        >
          <Text className="text-sm text-foreground-muted">
            <T>Queue paused</T>
          </Text>
          <Button
            tone={claudeQueue && inline ? "text" : undefined}
            size={claudeQueue && inline ? "compact" : undefined}
            label={gt("Resume queue")}
            disabled={!canChange || resuming || busyRunId !== null}
            onPress={async () => {
              if (busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const result = await resumeHeldQueue({
                ...target,
                input: { threadId: target.threadId },
              });
              busyRef.current = false;
              setResuming(false);
              // A usage limit holds the queue until the composer's Resume thread continues the run.
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const error = squashAtomCommandFailure(result);
                Dialog.alert(
                  gt("Could not resume queue"),
                  errorDisplayMessage(error, m) ?? gt("Try again."),
                );
              }
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text className="py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {count === 0 ? (
        <Text className="pt-3 text-center text-sm text-foreground-muted">
          <T>No messages waiting in this queue.</T>
        </Text>
      ) : null}
      {macQueue && !inline && (
        <View className="gap-2 py-3">
          <AppTextInput
            accessibilityLabel={gt("Add a message")}
            placeholder={gt("Add a message")}
            value={queueText}
            onChangeText={setQueueText}
            editable={!adding}
            multiline
            maxLength={100000}
          />
          <Button
            label={gt("Queue")}
            disabled={adding || !canAppend || busyRunId !== null || !queueText.trim()}
            onPress={() => void appendToQueue()}
          />
        </View>
      )}
      {queuedRuns.map(({ run, text, attachments, context, message }, index) => {
        const readOnly = run.id.startsWith("queue:") && run.id.endsWith(":legacy");
        const controls = resolveThreadQueueRowControls({
          busy: adding || resuming || busyRunId !== null || readOnly || !canChange,
          // A fresh message starts its own turn: it may skip compaction, but not steer into a turn.
          canPromoteToSteer:
            canSteer &&
            run.queueCanSteer !== false &&
            (run.freshContext !== true || workflow?.promoteSkipsCompaction === true),
          canSendNow,
          editBlocked: editing !== null || editBlockedReason !== null || run.queueCanEdit === false,
          isEditing: editing?.runId === run.id,
          isGuestMessage: context?.guest !== undefined,
          text,
        });
        const title =
          controls.displayText ||
          (attachments.length > 0 ? gt("Attachments") : gt("Queued message"));
        const requestedTime = claudeQueue ? formatTime(DateTime.formatIso(run.requestedAt)) : "";
        const row = (
          <View className="flex-1 flex-row items-center">
            <Menu
              accessibilityLabel={gt("Actions for queued message {number}", {
                number: index + 1,
              })}
              shouldOpenOnLongPress
              style={{ flex: 1 }}
              actions={[
                ...(canSteer || canSendNow
                  ? [
                      {
                        id: "steer",
                        title: gt("Send now"),
                        attributes: { disabled: !controls.canSend },
                        image: "arrow.up",
                      },
                    ]
                  : []),
                {
                  id: "edit",
                  title: gt("Edit", { $context: "verb, menu action" }),
                  attributes: { disabled: !controls.canEdit },
                  image: "pencil",
                },
                {
                  id: "remove",
                  title: gt("Remove", { $context: "verb, menu action" }),
                  attributes: { disabled: !controls.canDismiss, destructive: true },
                },
              ]}
              onPressAction={({ nativeEvent }) =>
                void act(run.id, nativeEvent.event as QueueAction)
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  requestedTime
                    ? [`${gt("Queued message")} ${index + 1}`, title, requestedTime].join(", ")
                    : title
                }
                accessibilityHint={
                  controls.canEdit
                    ? gt("Opens this message in the composer for editing")
                    : (editBlockedReason ?? undefined)
                }
                disabled={!controls.canEdit}
                onPress={() => void act(run.id, "edit")}
                className="min-h-14 flex-row items-center gap-2.5 py-2.5 active:opacity-70"
              >
                <QueueAttachmentThumbnails
                  environmentId={target.environmentId}
                  attachments={attachments}
                  onPressPreview={setPreviewFile}
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  {requestedTime ? (
                    <View className="flex-row items-center gap-1.5">
                      <Text className="text-2xs font-t3-medium tabular-nums text-foreground-secondary">
                        {index + 1}
                      </Text>
                      <SymbolView
                        name="clock"
                        size={11}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text className="text-2xs tabular-nums text-foreground-muted">
                        {requestedTime}
                      </Text>
                    </View>
                  ) : null}
                  {macQueue ? (
                    <Text className="text-2xs text-foreground-muted">{gt("In agent queue")}</Text>
                  ) : null}
                  {message ? (
                    <QueuedRunSender environmentId={target.environmentId} message={message} />
                  ) : null}
                  <Text
                    className={
                      controls.isEditing
                        ? "text-sm text-foreground-muted"
                        : "text-sm text-foreground"
                    }
                    numberOfLines={readOnly && !inline ? undefined : 2}
                  >
                    {context?.guest === undefined ? null : (
                      <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                        {`${context.guest.name}  `}
                      </Text>
                    )}
                    {title}
                  </Text>
                </View>
                {controls.isEditing ? (
                  <Text className="shrink-0 text-2xs uppercase tracking-wide text-primary">
                    {gt("Editing", {
                      $context: "status badge on the queued message being edited",
                    })}
                  </Text>
                ) : null}
              </Pressable>
            </Menu>
            {readOnly ? (
              <Text className="px-2 text-xs text-foreground-muted">{gt("Read-only")}</Text>
            ) : null}
            {readOnly ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Edit", { $context: "verb, menu action" })}
                disabled={!controls.canEdit}
                onPress={() => void act(run.id, "edit")}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-border disabled:opacity-40"
              >
                <SymbolView name="pencil" size={16} tintColorClassName="accent-foreground" />
              </Pressable>
            )}
            {claudeQueue && !readOnly ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
                disabled={!controls.canDismiss}
                onPress={() => void act(run.id, "remove")}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-border disabled:opacity-40"
              >
                <SymbolView name="trash" size={16} tintColorClassName="accent-foreground-muted" />
              </Pressable>
            ) : null}
            {readOnly ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Send now, queued message {number}", {
                  number: index + 1,
                })}
                disabled={!controls.canSend}
                onPress={() => void act(run.id, "steer")}
                className="h-11 w-11 items-center justify-center self-center rounded-full active:bg-border disabled:opacity-40"
              >
                <SymbolView name="arrow.up" size={17} tintColorClassName="accent-primary" />
              </Pressable>
            )}
          </View>
        );
        return (
          <View key={run.id} className="flex-row items-center border-b border-border bg-sheet">
            {inline || claudeQueue ? (
              row
            ) : (
              <QueueRowSwipeable
                enabled={controls.canDismiss}
                background={theme["--color-sheet"]}
                onRemove={() => void act(run.id, "remove")}
              >
                {row}
              </QueueRowSwipeable>
            )}
          </View>
        );
      })}
      {pending.map(({ message, acknowledged, dispatching }) => {
        const delivery = pendingQueueDelivery({
          connected: shell?.connectionPhase === "connected", acknowledged, dispatching,
        });
        return (
          <View key={message.messageId} className="flex-row items-center border-b border-border py-2">
            <View className="min-w-0 flex-1 gap-1">
              <Text numberOfLines={2} className="text-sm text-foreground">
                {message.text || message.attachments.map((file) => file.name).join(", ")}
              </Text>
              <Text className="text-xs text-foreground-muted">{m(delivery.label)}</Text>
            </View>
            {delivery.editable && onEditPending && canChange && !editing && !editBlockedReason ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Edit pending message")}
                onPress={() => onEditPending(message)}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-border"
              >
                <SymbolView name="pencil" size={16} tintColorClassName="accent-foreground" />
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );

  const countLabel = gt("{count, plural, other {{count} queued}}", { count });
  if (inline) {
    if (!count) return null;
    return (
      <View className="mx-3 mb-1 overflow-hidden rounded-2xl border border-border bg-sheet">
        {claudeQueue && onOpenQueue ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={countLabel}
            onPress={onOpenQueue}
            className="min-h-10 flex-row items-center gap-2 border-b border-border px-3"
          >
            <ProviderIcon provider="claudeAgent" size={14} />
            <Text className="flex-1 font-t3-medium text-sm text-foreground">{countLabel}</Text>
            <SymbolView
              name="chevron.right"
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        ) : null}
        {content}
        <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          title={
            claudeQueue
              ? `Claude Code · ${countLabel}`
              : gt("Queued", { $context: "title of the queued messages sheet" })
          }
          onClose={() => navigation.goBack()}
        />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableOpen={(direction) => {
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">
            {gt("Remove", { $context: "verb, menu action" })}
          </Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}

function QueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.filter((attachment) => attachment.mimeType.startsWith("image/"));
  const gallery = images.map((attachment) => queueImagePreview(props.environmentId, attachment));
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((attachment) => (
        <QueueAttachmentThumbnail
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          onPress={() =>
            props.onPressPreview({
              ...queueImagePreview(props.environmentId, attachment),
              gallery,
            })
          }
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function queueAttachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

function queueImagePreview(environmentId: EnvironmentId, attachment: ChatAttachment) {
  const resource = queueAttachmentResource(attachment);
  return {
    kind: "image",
    environmentId,
    resource,
    name: attachment.name,
    mimeType: attachment.mimeType,
    actionsSource: {
      name: attachment.name,
      mimeType: attachment.mimeType,
      environmentId,
      resource,
    },
  } as const;
}

function QueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly onPress: () => void;
}) {
  const resource = queueAttachmentResource(props.attachment);
  const url = useAssetUrl(props.environmentId, resource);
  const gt = useGT();
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={gt("Open {name}", { name: props.attachment.name })}
      hitSlop={6}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      {url === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 4 }}
          accessibilityIgnoresInvertColors
        />
      )}
    </Pressable>
  );
}
