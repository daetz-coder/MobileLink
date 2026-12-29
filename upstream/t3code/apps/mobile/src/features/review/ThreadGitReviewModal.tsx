import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { FlatList, Modal, Pressable, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { FilePreviewLoading } from "../files/FilePreviewFeedback";
import { ThreadFilePreviewModal, type ThreadFileTarget } from "../files/ThreadFilePreviewModal";
import { ThreadWorkspaceFiles } from "../files/ThreadWorkspaceFiles";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { ThreadResultPanel, type ThreadResult } from "./ThreadResultPanel";
import { taskPushAvailable, taskPushPermission, taskPushRequest } from "../agent-awareness/task-push";

type GitFile = {
  path: string;
  previousPath: string | null;
  code: string;
};

type GitResponse =
  | { branch: string | null; revision: string | null; files: GitFile[]; truncated: boolean }
  | { blocks: { kind: "staged" | "unstaged" | "untracked"; output: string; truncated: boolean }[] }
  | { error: string };

export function ThreadGitReviewModal({ environmentId, threadId, cwd, onClose, onFork, onReview }: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly onClose: () => void;
  readonly onFork?: (threadId: ThreadId) => void;
  readonly onReview?: (result: ThreadResult) => void;
}) {
  const gt = useGT();
  const connection = useSavedRemoteConnection(environmentId);
  const base = connection?.httpBaseUrl;
  const token = connection?.bearerToken ?? undefined;
  const [file, setFile] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<GitResponse>();
  const [view, setView] = useState<"git" | "files" | "result">("git");
  const [directory, setDirectory] = useState<string[]>([]);
  const [workspaceFile, setWorkspaceFile] = useState<ThreadFileTarget>();
  const [forking, setForking] = useState(false);
  const fork = useRef({ busy: false, requestId: "" });
  const [following, setFollowing] = useState<boolean>();
  const forkRequest = useRef<AbortController | null>(null);
  useEffect(() => () => forkRequest.current?.abort(), [threadId, base, token]);
  const [loadingFollow, setLoadingFollow] = useState(taskPushAvailable);
  const [savingFollow, setSavingFollow] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the paired Mac's follow subscription
  useEffect(() => {
    if (!connection || !taskPushAvailable || !base || !token) return;
    setLoadingFollow(true);
    const controller = new AbortController();
    void taskPushPermission().then(async (allowed) => {
      if (allowed && !controller.signal.aborted) {
        const data = await taskPushRequest(connection, { threadId }, controller.signal);
        if (!controller.signal.aborted) setFollowing(data.following === true);
      }
    }).catch(() => {}).finally(() => {
      if (!controller.signal.aborted) setLoadingFollow(false);
    });
    return () => controller.abort();
  }, [base, connection, threadId, token]);

  async function toggleFollow() {
    if (!connection || loadingFollow || savingFollow) return;
    setSavingFollow(true);
    const run = async () => {
      if (!await taskPushPermission(true)) {
        Dialog.alert(gt("Notifications disabled"), gt("Allow notifications in your phone settings."));
        return;
      }
      // A permission prompt or a failed initial read leaves the state unknown.
      const current = following ?? (await taskPushRequest(connection, { threadId })).following;
      const data = await taskPushRequest(connection, { threadId, follow: !current });
      setFollowing(data.following === true);
    };
    await run().catch(() => {
      Dialog.alert(gt("Could not change notifications"), gt("Check that push is configured on this Mac."));
    }).finally(() => {
      setSavingFollow(false);
    });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the selected Git view from the paired Mac
  useEffect(() => {
    if (!base || !token || view !== "git") return;
    const controller = new AbortController();
    const url = new URL("/api/mobilecodex/thread-git/" + encodeURIComponent(threadId), base);
    if (file !== undefined) url.searchParams.set("path", file);
    void fetch(url.href, {
      headers: { Authorization: "Bearer " + token },
      signal: controller.signal,
      redirect: "error",
    }).then(async (response) => {
      const data = await response.json().catch(() => null) as GitResponse | null;
      if (!controller.signal.aborted) {
        if (!response.ok && !(data && "error" in data)) setResult({ error: "gitUnavailable" });
        else setResult(data ?? { error: "gitUnavailable" });
      }
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ error: "gitUnavailable" });
    });
    return () => controller.abort();
  }, [attempt, base, file, threadId, token, view]);

  function openFile(path?: string) {
    setResult(undefined);
    setFile(path);
  }

  function refresh() {
    setResult(undefined);
    setAttempt((value) => value + 1);
  }

  async function forkChat() {
    if (!base || !token || !onFork || fork.current.busy) return;
    if (!fork.current.requestId) fork.current.requestId = uuidv4();
    fork.current.busy = true;
    setForking(true);
    const controller = new AbortController();
    forkRequest.current = controller;
    const send = async () => {
      const response = await fetch(new URL("/api/mobilecodex/threads/" + encodeURIComponent(threadId) + "/fork", base).href, {
        method: "POST",
        signal: controller.signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: fork.current.requestId }),
        redirect: "error",
      });
      if (!response.ok) throw Error("Could not fork chat");
      const result = await response.json();
      if (typeof result.threadId !== "string") throw Error("Invalid fork result");
      if (!controller.signal.aborted) onFork(ThreadId.make(result.threadId));
    };
    await send().catch(() => {
      if (!controller.signal.aborted) Dialog.alert(gt("Could not fork chat"), gt("Try again."));
    }).finally(() => {
      fork.current.busy = false;
      setForking(false);
    });
  }

  const error = !base || !token ? "workspaceUnavailable" : result && "error" in result ? result.error : null;
  const patchLabels = {
    staged: gt("Staged changes"),
    unstaged: gt("Unstaged changes"),
    untracked: gt("Untracked file"),
  };

  function closeWorkspace() {
    forkRequest.current?.abort();
    onClose();
  }

  function handleRequestClose() {
    if (view === "git" && file) {
      openFile();
      return;
    }
    if (view === "files" && directory.length > 0) {
      setDirectory((current) => current.slice(0, -1));
      return;
    }
    closeWorkspace();
  }

  return (
    <>
      <Modal animationType="slide" presentationStyle="fullScreen" onRequestClose={handleRequestClose}>
        <SafeAreaProvider style={{ flex: 1 }}>
          <SafeAreaView style={{ flex: 1 }} className="bg-sheet">
            <SheetHeader presentation="inline" title={gt("Workspace")} onClose={closeWorkspace}
              actions={[
                ...(taskPushAvailable ? [{ icon: "bell.badge" as const,
                  accessibilityLabel: following ? gt("Stop following task") : gt("Follow task"),
                  onPress: () => void toggleFollow(), disabled: loadingFollow || !base || !token, loading: loadingFollow || savingFollow }] : []),
                ...(onFork ? [{ icon: "square.on.square" as const, accessibilityLabel: gt("Fork chat"),
                  onPress: () => void forkChat(), loading: forking }] : []),
              ]} />
            <View className="flex-row flex-wrap gap-2 px-4 pb-2">
            <Button label={gt("Review changes")} icon="arrow.triangle.branch" size="compact"
              tone={view === "git" ? "primary" : "text"} onPress={() => setView("git")} />
            <Button label={gt("Result")} size="compact"
              tone={view === "result" ? "primary" : "text"} onPress={() => setView("result")} />
            <Button label={gt("Files")} icon="folder" size="compact"
              tone={view === "files" ? "primary" : "text"} onPress={() => setView("files")} />
          </View>
          {view === "result" ? <ThreadResultPanel environmentId={environmentId} threadId={threadId}
            onReview={onReview} onOpenFile={setWorkspaceFile} /> : null}
          {view === "files" ? (
            <ThreadWorkspaceFiles base={base} token={token} threadId={threadId} path={directory}
              setPath={setDirectory} onOpenFile={(path) => setWorkspaceFile({ path })} />
          ) : null}
          {view === "git" && file !== undefined ? (
            <View className="px-4 pb-2">
              <Button label={gt("Changed files")} icon="chevron.left" onPress={() => openFile()} size="compact" tone="text" />
              <AppText selectable className="px-2 pb-2 text-foreground">{file}</AppText>
            </View>
          ) : null}
          {view !== "git" ? null : error ? (
            <View className="flex-1 justify-center px-6">
              <EmptyState
                title={error === "noRepository" ? gt("This workspace is not a Git repository.") : gt("Git changes unavailable")}
                detail={error === "changeUnavailable" ? gt("This file is no longer changed.") : ""}
                actionLabel={gt("Try again")}
                onAction={refresh}
              />
            </View>
          ) : !result ? <FilePreviewLoading message={gt("Loading changes…")} /> : "files" in result ? (
            <>
              <View className="min-h-12 flex-row items-center justify-between gap-3 px-4">
                <View className="min-w-0 flex-1 flex-row items-center gap-2">
                  <SymbolView name="arrow.triangle.branch" size={16} tintColorClassName="accent-foreground-muted" />
                  <AppText numberOfLines={1} className="shrink font-t3-medium text-foreground">
                    {result.branch ?? result.revision}
                  </AppText>
                </View>
                <Button label={gt("Refresh")} icon="arrow.clockwise" onPress={refresh} size="compact" tone="text" />
              </View>
              {result.files.length === 0 ? (
                <View className="flex-1 justify-center px-6"><EmptyState title={gt("No changes")} detail="" /></View>
              ) : (
                <FlatList
                  className="flex-1 px-4"
                  data={result.files}
                  keyExtractor={(row) => row.path}
                  ListHeaderComponent={result.truncated ? (
                    <AppText className="px-2 py-3 text-foreground-muted">{gt("Some changed files are hidden.")}</AppText>
                  ) : undefined}
                  renderItem={({ item: row }) => (
                    <Pressable accessibilityRole="button" onPress={() => openFile(row.path)} className="min-h-12 flex-row items-center gap-3 border-b border-separator px-2 py-3">
                      <AppText className="w-6 font-mono text-xs text-foreground-muted">{row.code}</AppText>
                      <View className="min-w-0 flex-1">
                        <AppText className="text-foreground">{row.path}</AppText>
                        {row.previousPath ? <AppText className="text-xs text-foreground-muted">{row.previousPath}</AppText> : null}
                      </View>
                      <SymbolView name="chevron.right" size={14} tintColorClassName="accent-foreground-muted" />
                    </Pressable>
                  )}
                />
              )}
            </>
          ) : "blocks" in result ? (
            <ScrollView className="flex-1" contentContainerClassName="pb-4">
              {result.blocks.map((block) => (
                <View key={block.kind} className="pb-4">
                  <AppText accessibilityRole="header" className="px-4 py-2 font-t3-medium text-foreground">{patchLabels[block.kind]}</AppText>
                  {block.truncated ? <AppText className="px-4 pb-2 text-foreground-muted">{gt("Diff preview is truncated.")}</AppText> : null}
                  <ScrollView horizontal>
                    <AppText selectable className="px-4 font-mono text-xs text-foreground">
                      {block.output || gt("No changes")}
                    </AppText>
                  </ScrollView>
                </View>
              ))}
            </ScrollView>
          ) : null}
          </SafeAreaView>
        </SafeAreaProvider>
      </Modal>
      {workspaceFile ? (
        <ThreadFilePreviewModal environmentId={environmentId} threadId={threadId} cwd={cwd}
          target={workspaceFile} onOpen={setWorkspaceFile} onClose={() => setWorkspaceFile(undefined)} />
      ) : null}
    </>
  );
}
