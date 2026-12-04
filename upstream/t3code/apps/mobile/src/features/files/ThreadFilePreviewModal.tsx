import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { fileBasename } from "@t3tools/shared/path";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Modal, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";
import { SourceFileSurface } from "./SourceFileSurface";

export interface ThreadFileTarget {
  readonly path: string;
  readonly line?: number;
}

type PreviewResult = { name: string; text: string; truncated: boolean } | number;

export function ThreadFilePreviewModal(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly target: ThreadFileTarget;
  readonly onOpen: (target: ThreadFileTarget) => void;
  readonly onClose: () => void;
}) {
  return (
    <Modal animationType="slide" presentationStyle="fullScreen" onRequestClose={props.onClose}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 bg-sheet">
            <SafeAreaView style={{ flex: 1 }}>
              <SheetHeader
                presentation="inline"
                title={fileBasename(props.target.path)}
                onClose={props.onClose}
              />
              <ThreadFileContent
                key={JSON.stringify([props.target.path, props.target.line])}
                {...props}
              />
            </SafeAreaView>
          </View>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

function ThreadFileContent({
  environmentId,
  threadId,
  cwd,
  target,
  onOpen,
}: Omit<Parameters<typeof ThreadFilePreviewModal>[0], "onClose">) {
  const gt = useGT();
  const connection = useSavedRemoteConnection(environmentId);
  const base = connection?.httpBaseUrl;
  const token = connection?.bearerToken;
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [attempt, retry] = useState(0);
  const [source, setSource] = useState(target.line !== undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected file on the paired Mac and cancels the request on close
  useEffect(() => {
    if (!base || !token) return;
    const controller = new AbortController();
    const url = new URL(`/api/mobilecodex/thread-file/${encodeURIComponent(threadId)}`, base);
    url.searchParams.set("path", target.path);
    fetch(url.href, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      redirect: "error",
    })
      .then(async (response) => {
        const value = response.ok ? ((await response.json()) as PreviewResult) : response.status;
        if (!controller.signal.aborted) setResult(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult(503);
      });
    return () => controller.abort();
  }, [attempt, base, threadId, target.path, token]);

  const status = !base || !token ? 401 : typeof result === "number" ? result : null;
  if (status !== null) {
    const detail =
      status === 401
        ? gt("Pair with this Mac first.")
        : status === 403
          ? gt("This file is outside the conversation workspace.")
          : status === 404
            ? gt("The file may have been moved or deleted.")
            : status === 415
              ? gt("This file cannot be shown as text.")
              : gt("The file could not be loaded. Reconnect and try again.");
    return (
      <View className="flex-1 justify-center px-6">
        <EmptyState
          title={gt("File unavailable")}
          detail={detail}
          actionLabel={gt("Try again")}
          onAction={() => {
            setResult(null);
            retry((value) => value + 1);
          }}
        />
      </View>
    );
  }
  if (!result || typeof result === "number")
    return <FilePreviewLoading message={gt("Loading file...")} />;
  const markdown = filePreviewKind({ name: result.name }) === "markdown";
  return (
    <View className="flex-1 bg-sheet">
      {result.truncated ? (
        <FilePreviewNotice>{gt("Preview limited to the first 1 MB.")}</FilePreviewNotice>
      ) : null}
      {markdown ? (
        <View className="items-end px-4 py-2">
          <Button
            label={source ? gt("Preview") : gt("View source")}
            tone="secondary"
            onPress={() => setSource(!source)}
          />
        </View>
      ) : null}
      {markdown && !source ? (
        <FileMarkdownPreview
          cwd={cwd}
          relativePath={target.path}
          environmentId={environmentId}
          threadId={threadId}
          markdown={result.text}
          onFileLinkPress={onOpen}
        />
      ) : (
        <SourceFileSurface
          contents={result.text}
          path={result.name}
          initialLine={target.line}
          selectable={target.line === undefined}
        />
      )}
    </View>
  );
}
