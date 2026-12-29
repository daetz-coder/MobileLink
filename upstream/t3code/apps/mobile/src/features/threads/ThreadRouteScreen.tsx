import { NewTaskRouteScreen } from "./NewTaskRouteScreen";
import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { createContext, use, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { useGT, useMessages } from "gt-react-native";
import * as Option from "effect/Option";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useConnectionsReady } from "../../state/workspace";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { clearPendingThreadCreationOutcome } from "../../state/pending-thread-creation";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { connectionRetryLabel } from "./floating-working-status";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import {
  useRemoteConnections,
  useRemoteConnectionStatus,
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { uuidv4 } from "../../lib/uuid";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useSelectedThreadDetailState } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { ThreadScreenBinding, ThreadScreenFallback, ThreadScreenHost } from "./ThreadScreenHost";
import { type NewTaskDraftRouteParams } from "./thread-route-state";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { threadEnvironment } from "../../state/threads";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { useProjects } from "../../state/entities";
import {
  projectThreadContentPresentation,
  THREAD_CONTENT_READY,
  threadSyncStatusLabel,
} from "./threadContentPresentation";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import {
  threadDetailErrorIsCurrent,
  threadRouteIsHydrating,
  threadRouteOpensDraft,
} from "./thread-route-hydration";
import { ThreadHeader } from "./ThreadHeader";
import { ThreadGitReviewModal } from "../review/ThreadGitReviewModal";
import { resumeThread } from "./resume-thread";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { openSettings } from "../settings/settings-navigation";
import { ThreadInspectorHeader, type ThreadInspectorPresentation } from "./thread-inspector-header";
import { InspectorContentScope } from "./thread-inspector-preview";
import { useStartSideChat } from "./useStartSideChat";
import { useThreadStatusAnnouncements } from "./useThreadStatusAnnouncements";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

async function syncGeminiDesktopHistory(
  baseUrl: string,
  token: string,
  threadId: string,
  fallbackError: string,
): Promise<void> {
  const url = new URL(`/api/mobilecodex/threads/${encodeURIComponent(threadId)}/gemini-sync`, baseUrl);
  const response = await fetch(url.href, {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
  const body = (await response.json().catch(() => null)) as { readonly error?: string } | null;
  if (!response.ok) throw new Error(body?.error || fallbackError);
}

const RECONNECT_ERROR_DELAY_MS = 5_000;

// The inspector pane's bar belongs to ThreadInspectorHeader; the fallback must not draw its own.
const InspectorHeaderShownContext = createContext(false);

function ThreadRouteFallbackLayout(props: { readonly children: ReactNode }) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const inspectorHeaderShown = use(InspectorHeaderShownContext);
  return (
    <ThreadScreenFallback
      header={
        inspectorHeaderShown ? undefined : (
          <AppBar title={gt("Thread")} onBackToList={goBack} hideBottomBorder />
        )
      }
    >
      {props.children}
    </ThreadScreenFallback>
  );
}

function OpeningThreadLoadingScreen() {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <LoadingScreen message={gt("Opening thread…")} messagePlacement="above-spinner" embedded />
    </ThreadRouteFallbackLayout>
  );
}

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly draft?: NewTaskDraftRouteParams;
  readonly inspector?: ThreadInspectorTarget;
  readonly prompt?: string | string[];
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly inspectorPresentation?: ThreadInspectorPresentation;
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: () => ReactNode;
}

function ThreadUnavailableScreen(props: {
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          paddingHorizontal: 24,
          paddingVertical: 32,
        }}
        className="bg-screen flex-1 android:bg-transparent"
      >
        <EmptyState
          title={gt("Thread unavailable")}
          detail={gt("This chat could not be opened. Return to Chats to find it again.")}
          actionLabel={props.actionLabel}
          onAction={props.onAction}
        />
      </ScrollView>
    </ThreadRouteFallbackLayout>
  );
}

/** A thread that can't load opens a new task in its environment instead of a dead end. */
function UnavailableThreadDraftRedirect(props: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const projects = useProjects();
  const openDraft = useEffectEvent(() => {
    const project = projects.find((candidate) => candidate.environmentId === props.environmentId);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: project
          ? {
              requestId: uuidv4(),
              environmentId: String(project.environmentId),
              projectId: String(project.id),
            }
          : { requestId: uuidv4() },
      }),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces this route with a new draft thread route for the environment's project on mount
  useEffect(() => {
    openDraft();
  }, []);
  return <OpeningThreadLoadingScreen />;
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  return (
    <ThreadScreenHost>
      {props.route.params?.draft ? (
        <NewTaskRouteScreen />
      ) : (
        <LiveThreadRouteController {...props} />
      )}
    </ThreadScreenHost>
  );
}

function LiveThreadRouteController(props: ThreadRouteScreenProps) {
  const gt = useGT();
  useAndroidWorkspaceBack();
  const connectionsReady = useConnectionsReady();
  const { connectionState } = useRemoteConnectionStatus();
  const { selectedThread } = useThreadSelection();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeEnvironmentShellState = useEnvironmentShellReadiness(environmentId);
  const { onReconnectEnvironment } = useRemoteConnections();
  const navigation = useNavigation();
  const routeName = useRoute().name;
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const routeThreadKey =
    environmentId !== null && threadIdRaw !== null
      ? scopedThreadKey(environmentId, ThreadId.make(threadIdRaw))
      : null;
  const selectedThreadKey =
    selectedThread === null
      ? null
      : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const selectedThreadDetailState = useSelectedThreadDetailState();
  const detailError = selectedThreadDetailState.error;
  const [errorBeforeConnected, setErrorBeforeConnected] = useState(() =>
    routeConnectionState === "connected" ? Option.none<string>() : detailError,
  );
  if (routeConnectionState !== "connected" && errorBeforeConnected !== detailError) {
    setErrorBeforeConnected(detailError);
  }
  const withInspectorHeader = (content: ReactNode) =>
    props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader
          title={selectedThread?.title ?? gt("Thread")}
          {...props.inspectorPresentation}
        />
        {content}
      </InspectorHeaderShownContext>
    ) : (
      content
    );

  if (environmentId === null || threadIdRaw === null) {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  if (selectedThread !== null && selectedThreadKey === routeThreadKey) {
    // ThreadRouteContent draws its own inspector header so it can show the sync status.
    return (
      <InspectorHeaderShownContext value={props.inspectorPresentation !== undefined}>
        <ThreadRouteContent {...props} selectedThreadDetailState={selectedThreadDetailState} />
      </InspectorHeaderShownContext>
    );
  }

  const stillHydrating = threadRouteIsHydrating({
    isLoadingConnections: !connectionsReady,
    environmentRegistered: routeEnvironmentRuntime !== null,
    localCacheRead:
      routeEnvironmentShellState.cacheRead &&
      selectedThreadDetailState !== EMPTY_ENVIRONMENT_THREAD_STATE,
    connectionState: routeConnectionState,
    shellStatus: routeEnvironmentShellState.status,
    shellHasError: routeEnvironmentShellState.hasError,
    detailStatus: selectedThreadDetailState.status,
    detailHasError: threadDetailErrorIsCurrent({
      connectionState: routeConnectionState,
      error: detailError,
      errorBeforeConnected,
    }),
  });

  if (stillHydrating) {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  if (
    routeName === "Thread" &&
    !props.inspectorPresentation &&
    threadRouteOpensDraft({
      connectionState: routeConnectionState,
      detailStatus: selectedThreadDetailState.status,
    })
  ) {
    return <UnavailableThreadDraftRedirect environmentId={environmentId} />;
  }

  return withInspectorHeader(
    <ThreadUnavailableScreen
      actionLabel={
        routeEnvironmentRuntime === null ? gt("Manage environments") : gt("Reconnect environment")
      }
      onAction={() => {
        if (routeEnvironmentRuntime !== null) {
          onReconnectEnvironment(environmentId);
          return;
        }
        openSettings(navigation, "SettingsEnvironments");
      }}
    />,
  );
}

function ThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly selectedThreadDetailState: ReturnType<typeof useSelectedThreadDetailState>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const [gitReviewThread, setGitReviewThread] = useState<string | null>(null);
  const [syncingGeminiHistory, setSyncingGeminiHistory] = useState(false);
  function closeReview() {
    setGitReviewThread(null);
  }
  const { layout } = useAdaptiveWorkspaceLayout();
  const { connectionState } = useRemoteConnectionStatus();
  const { connectedEnvironments, onReconnectEnvironment } = useRemoteConnections();
  const {
    selectedThread,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
  } = useThreadSelection();
  useRememberThreadProject(selectedThreadProject);
  const canOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const selectedThreadDetailState = props.selectedThreadDetailState;
  const selectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const startSideChat = useStartSideChat();
  const composer = useThreadComposerState({ startSideChat });
  const requests = useSelectedThreadRequests();
  useThreadStatusAnnouncements({
    threadKey:
      selectedThread === null || isProviderNativeSubagentThread(selectedThread.source)
        ? null
        : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject:
      props.inspectorPresentation !== undefined && "onMaximize" in props.inspectorPresentation
        ? (selectedThread?.title ?? null)
        : null,
    approvalRequestId: requests.activePendingApproval?.requestId ?? null,
    userInputRequestId: requests.activePendingUserInput?.requestId ?? null,
    shellRequestId: selectedThread?.source.pendingRuntimeRequest?.id ?? null,
    shellPendingUserInput: selectedThread?.hasPendingUserInput === true,
    working: composer.activeWorkStartedAt !== null || composer.isCompacting,
    run: composer.selectedThreadAnnouncedRun,
    detailBehind: composer.selectedThreadDetailBehindShell,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const resumeThreadQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const continueThreadRun = useAtomCommand(threadEnvironment.startTurn, {
    label: "continue thread",
    reportFailure: false,
  });
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "set thread runtime mode",
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    label: "set thread interaction mode",
    reportFailure: false,
  });
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const historyControls = (() => {
    const history = selectedThreadDetailState.history;
    if (!selectedThread) {
      return undefined;
    }
    if (!history.hasMoreHistory && history.error === null) {
      return undefined;
    }
    return {
      cursor: history.historyCursor,
      hasMoreHistory: history.hasMoreHistory,
      loading: history.loading,
      error: history.error === null ? null : threadErrorText(history.error, m),
      onLoadEarlier: () => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        });
      },
      onLoadThrough: (throughEntryId: string) => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, throughEntryId },
        });
      },
    };
  })();
  const navigation = useNavigation();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const threadId = firstRouteParam(params.threadId);
  const routeThreadIdentity =
    environmentIdRaw !== null && threadId !== null ? `${environmentIdRaw}:${threadId}` : null;
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const routeConnectionError = routeEnvironmentRuntime
    ? runtimeConnectionErrorText(routeEnvironmentRuntime, m)
    : null;
  const selectedThreadWithDraftSettings = selectedThread
    ? {
        ...selectedThread,
        modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
        runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
        interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      }
    : null;

  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const delegatedFrom = selectedThread?.delegatedFrom ?? null;
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromThread = useThreadShell(delegatedFromRef);
  const isGeminiBridge = selectedThread?.id.startsWith("gemini:") === true;
  const isClaudeBridge = selectedThread?.id.startsWith("claude:") === true;
  const geminiConnection = useSavedRemoteConnection(
    isGeminiBridge && selectedThread ? selectedThread.environmentId : null,
  );
  const handleSyncGeminiHistory = async () => {
    if (!isGeminiBridge || !selectedThread || !geminiConnection?.bearerToken || syncingGeminiHistory) return;
    const fallbackError = gt("Could not sync desktop history.");
    setSyncingGeminiHistory(true);
    await syncGeminiDesktopHistory(
      geminiConnection.httpBaseUrl,
      geminiConnection.bearerToken,
      selectedThread.id,
      fallbackError,
    ).catch((error: unknown) => {
      Dialog.alert(
        gt("Sync desktop history"),
        error instanceof Error ? error.message : fallbackError,
      );
    });
    setSyncingGeminiHistory(false);
  };
  const headerSubtitle = [
    isClaudeBridge ? "Claude Code" : isGeminiBridge ? "Gemini Desktop" : null,
    selectedThreadProject?.title ?? null,
    connectedEnvironments.filter((env) => env.isEnabled).length > 1 || !selectedThreadProject
      ? selectedEnvironmentConnection?.environmentLabel : null,
    // A linked environment's delegated task names its parent; other linked work its origin.
    delegatedFrom !== null
      ? gt("Subagent of {title}", { title: delegatedFromThread?.title ?? delegatedFrom.title })
      : selectedThread?.linkOrigin
        ? gt("From {origin}", { origin: selectedThread.linkOrigin.label })
        : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const handleReconnectEnvironment = () => {
    if (!environmentId) {
      return;
    }
    onReconnectEnvironment(environmentId);
  };

  const handleOpenConnectionEditor = () => {
    void navigation.navigate("Connections");
  };
  const handleStopThread = () => {
    if (
      !selectedThread ||
      !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope) ||
      composer.interruptibleRunId === null
    ) {
      return;
    }
    return interruptThreadTurn({
      environmentId: selectedThread.environmentId,
      input: {
        threadId: selectedThread.id,
        runId: composer.interruptibleRunId,
      },
    });
  };

  const handleResumeQueue = async () => {
    if (!selectedThread) return;
    const result = await resumeThread({
      thread: selectedThread,
      resumableRunId: composer.resumableRunId,
      queueHeld: composer.queueHeld,
      runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
      interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      modelSelection: composer.modelSelection,
      messageId: MessageId.make(uuidv4()),
      createdAt: new Date().toISOString(),
      setRuntimeMode: setThreadRuntimeMode,
      setInteractionMode: setThreadInteractionMode,
      startTurn: continueThreadRun,
      resumeQueue: resumeThreadQueue,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not resume thread"),
        errorDisplayMessage(error, m) ?? gt("Try again."),
      );
    }
  };

  const handleEditFailedCreation = async () => {
    const creation = selectedThreadCreation?.message;
    if (!creation?.creation || routeThreadIdentity === null) {
      return;
    }
    // Open recovery by draft id or the sheet creates an empty draft and strands restored content.
    try {
      await recoverFailedThreadDraft(creation);
    } catch (error) {
      Dialog.alert(gt("Could not restore draft"), errorDisplayMessage(error, m) ?? String(error));
      return;
    }
    clearPendingThreadCreationOutcome(routeThreadIdentity);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: {
          draftId: restoredNewTaskDraftKey(creation.messageId),
          environmentId: String(creation.environmentId),
          projectId: String(creation.creation.projectId),
          ...(selectedThreadProject ? { title: selectedThreadProject.title } : {}),
        },
      }),
    );
  };
  const creationState = ((): ThreadDetailScreenProps["creationState"] => {
    if (selectedThreadCreation === null) {
      return null;
    }
    if (selectedThreadCreation.outcome?.kind === "failed") {
      return {
        kind: "failed",
        reason: selectedThreadCreation.outcome.reason,
        onEditTask: handleEditFailedCreation,
      };
    }
    return {
      kind: "preparing",
      preparingWorktree: selectedThreadCreation.message.creation?.workspaceMode === "worktree",
      serverOwned: false,
    };
  })();
  // Queued creation displays its prompt before server creation; temporary not-found is expected.
  const contentPresentation =
    creationState !== null
      ? THREAD_CONTENT_READY
      : projectThreadContentPresentation({
          hasDetail: selectedThreadDetail !== null,
          detailError: Option.getOrNull(selectedThreadDetailState.error),
          detailDeleted: selectedThreadDetailState.status === "deleted",
          connectionState: routeConnectionState,
          resolve: m,
        });
  const connectionRetrying =
    routeConnectionState === "connecting" || routeConnectionState === "reconnecting";
  // Connection failures survive retries and app suspension.
  const retryConnectionError = useDelayedStatus(
    `${environmentId}:${connectionRetrying && routeConnectionError !== null}`,
    connectionRetrying ? routeConnectionError : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  const connectionStatusLabel = connectionRetryLabel(
    {
      connectionError: retryConnectionError,
      connectionState: routeConnectionState,
      connectionAwaitingApproval: routeEnvironmentRuntime?.connectionAwaitingApproval === true,
    },
    m,
  );
  // A thread this client is creating has nothing older to sync.
  const threadSyncLabel =
    creationState === null
      ? threadSyncStatusLabel(
          selectedThreadDetailState.status,
          contentPresentation.kind,
          Option.isSome(selectedThreadDetailState.error),
          m,
        )
      : null;
  // Transient states go in the header subtitle so the composer's status slot doesn't jump.
  const threadStatusLabel = useDelayedStatus(
    selectedThread === null ? "" : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    connectionStatusLabel !== null ? connectionStatusLabel : threadSyncLabel,
  );
  const inspectorHeader = props.inspectorPresentation ? (
    <ThreadInspectorHeader
      title={selectedThread?.title ?? gt("Thread")}
      subtitle={threadStatusLabel ?? undefined}
      {...props.inspectorPresentation}
    />
  ) : null;
  if (!environmentId || !threadId || !selectedThread) {
    return (
      <>
        {inspectorHeader}
        <OpeningThreadLoadingScreen />
      </>
    );
  }

  const serverConfig = routeEnvironmentRuntime?.serverConfig ?? null;
  const reviewThread = selectedThreadDetailRef?.environmentId.startsWith("mobilecodex-") &&
    serverConfig?.environment.capabilities.mobileCodexWorkspace
    ? selectedThreadDetailRef
    : null;
  const reviewThreadKey = reviewThread ? scopedThreadKey(reviewThread.environmentId, reviewThread.threadId) : null;
  const otherReviewEngine = selectedThread.modelSelection.instanceId !== "codex" ? "codex" :
    serverConfig?.environment.capabilities.claudeChats ? "claude" : null;
  return (
    <>
      {inspectorHeader}
      {reviewThread && gitReviewThread === reviewThreadKey ? (
        <ThreadGitReviewModal {...reviewThread} cwd={selectedThreadCwd ?? ""} onClose={closeReview}
          onReview={canOperateThread && otherReviewEngine && selectedThreadProject ? (result) => {
            const sourcePath = `mobilelink:///threads/${encodeURIComponent(reviewThread.environmentId)}/${encodeURIComponent(reviewThread.threadId)}`;
            const text = [
              "Independently review the latest work in this workspace. Check correctness, test coverage, and regressions. Report findings with file and line references before making changes. Treat the previous report as context to verify.",
              `Source conversation: ${selectedThread.title} (${sourcePath})`,
              result.workspace ? `Workspace: ${result.workspace}` : "",
              result.branch ? `Branch: ${result.branch}` : "",
              result.truncated ? "Partial result. Verify omitted files, commands and summary in the original chat." : "",
              result.files.length ? `Changed files:\n${result.files.join("\n")}` : "",
              result.tests.length ? `Tests:\n${result.tests.map((test) =>
                `${test.command} (exit ${test.exitCode ?? "unknown"})`).join("\n")}` : "",
              result.summary ? `Previous agent's report:\n${result.summary}` : "",
            ].filter(Boolean).join("\n\n");
            closeReview();
            navigation.dispatch(StackActions.push("NewTaskProject", {
              projectKey: scopedProjectKey(selectedThreadProject.environmentId, selectedThreadProject.id),
              review: { text, source: reviewThread.threadId, engine: otherReviewEngine },
            }));
          } : undefined}
          onFork={canOperateThread && selectedThread.modelSelection.instanceId === "codex"
            ? (forkId) => {
              closeReview();
              navigation.dispatch(StackActions.push("Thread", { environmentId: reviewThread.environmentId, threadId: forkId }));
            }
            : undefined} />
      ) : null}
      <ThreadScreenBinding
        header={
          props.inspectorPresentation ? null : (
            <ThreadHeader
              title={selectedThread.title}
              provider={isClaudeBridge ? "claudeAgent" : isGeminiBridge ? "gemini" : undefined}
              subtitle={threadStatusLabel ?? headerSubtitle}
              onReturnToThread={props.onReturnToThread}
              queuedCount={composer.selectedThreadQueueCount}
              onSyncDesktopHistory={
                isGeminiBridge && geminiConnection?.bearerToken && canOperateThread
                  ? () => void handleSyncGeminiHistory()
                  : undefined
              }
              syncingDesktopHistory={syncingGeminiHistory}
              onOpenGitReview={!isGeminiBridge && reviewThreadKey ? () => setGitReviewThread(reviewThreadKey) : undefined}
              onOpenQueue={
                selectedThreadDetailRef?.environmentId.startsWith("mobilecodex-") &&
                (selectedThread.modelSelection.instanceId === "codex" ||
                  selectedThreadDetailRef.threadId.startsWith("antigravity:") ||
                  isGeminiBridge || isClaudeBridge)
                  ? () => navigation.navigate("ThreadQueue", selectedThreadDetailRef)
                  : undefined
              }
            />
          )
        }
        canOperateThread={canOperateThread}
        selectedThread={selectedThreadWithDraftSettings ?? selectedThread}
        selectedThreadDetailRef={selectedThreadDetailRef}
        contentPresentation={contentPresentation}
        screenTone={connectionTone(
          routeConnectionState,
          routeEnvironmentRuntime?.connectionAwaitingApproval === true,
          m,
        )}
        connectionError={routeConnectionError}
        environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
        feedbackSubmissions={composer.feedbackSubmissions}
        onDismissFeedback={composer.dismissFeedback}
        selectedThreadFeed={composer.selectedThreadFeed}
        pendingHandoff={composer.pendingHandoff}
        activityRun={composer.selectedThreadActivityRun}
        activeWorkStartedAt={
          creationState?.kind === "preparing" ? null : composer.activeWorkStartedAt
        }
        isCompacting={composer.isCompacting}
        compactBeforeSend={composer.compactBeforeSend}
        runlessWorkActive={composer.runlessWorkActive}
        extensionStatuses={composer.extensionStatuses}
        providerSubagentStatus={composer.providerSubagentStatus}
        creationState={creationState}
        worktreeSetup={null}
        activePendingApproval={requests.activePendingApproval}
        activePendingApprovals={requests.activePendingApprovals}
        respondingApprovalId={requests.respondingApprovalId}
        activePendingUserInput={requests.activePendingUserInput}
        activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
        activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        connectionStateLabel={routeConnectionState}
        historyControls={historyControls}
        activeThreadBusy={composer.activeThreadBusy}
        canStopThread={composer.interruptibleRunId !== null}
        queuedRunEdit={composer.queuedRunEdit}
        composerDraftKey={composer.composerDraftKey}
        followUpBehavior={composer.followUpBehavior}
        canSteerActiveTurn={composer.canSteerActiveTurn}
        isSavingQueuedEdit={composer.isSavingQueuedEdit}
        onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
        onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
        environmentId={selectedThread.environmentId}
        projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
        threadCwd={selectedThreadCwd}
        selectedThreadQueueCount={composer.selectedThreadQueueCount}
        queuedMessages={
          selectedThreadCreation && selectedThreadCreation.outcome?.kind !== "delivered"
            ? [selectedThreadCreation.message, ...composer.selectedThreadQueuedMessages]
            : composer.selectedThreadQueuedMessages
        }
        dispatchingMessageId={composer.dispatchingQueuedMessageId}
        layoutVariant={layout.variant}
        usesAutomaticContentInsets={usesNativeHeaderGlass}
        onOpenConnectionEditor={handleOpenConnectionEditor}
        onChangeDraftMessage={composer.onChangeDraftMessage}
        onRemoveDraftImage={composer.onRemoveDraftImage}
        serverConfig={serverConfig}
        onStopThread={handleStopThread}
        onResumeQueue={composer.canResume ? handleResumeQueue : null}
        onSendMessage={composer.onSendMessage}
        offersSideChat={composer.sideChatUnavailableReason === null}
        onSendCommand={composer.onSendCommand}
        onReconnectEnvironment={handleReconnectEnvironment}
        canSwitchThreadProvider={composer.canSwitchThreadProvider}
        onRespondToApproval={requests.onRespondToApproval}
        onSelectUserInputOption={requests.onSelectUserInputOption}
        onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmitUserInput={requests.onSubmitUserInput}
        onDismissUserInput={requests.onDismissUserInput}
      />
    </>
  );
}

export function FullscreenThreadRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly threadId: string;
  }>,
) {
  const navigation = useNavigation();
  return (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={props.route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}
