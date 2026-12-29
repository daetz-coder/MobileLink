import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { useGT, useLocale } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { markThreadResultReviewed } from "../../state/thread-result-reads";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { FilePreviewLoading } from "../files/FilePreviewFeedback";
import type { ThreadFileTarget } from "../files/ThreadFilePreviewModal";

export type ThreadResult = {
  readonly workspace: string | null;
  readonly branch: string | null;
  readonly status: string;
  readonly completedAt: string | null;
  readonly summary: string;
  readonly truncated?: boolean;
  readonly totalFiles?: number;
  readonly files: readonly string[];
  readonly tests: ReadonlyArray<{ readonly command: string; readonly exitCode: number | null }>;
};

export function ThreadResultPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenFile: (file: ThreadFileTarget) => void;
  readonly onReview?: (result: ThreadResult) => void;
}) {
  const gt = useGT();
  const zh = useLocale().startsWith("zh");
  const connection = useSavedRemoteConnection(props.environmentId);
  const base = connection?.httpBaseUrl;
  const token = connection?.bearerToken;
  const [result, setResult] = useState<ThreadResult | "error">();
  const [attempt, setAttempt] = useState(0);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const [marking, setMarking] = useState(false);
  const [showFiles, setShowFiles] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the latest recorded result from the paired Mac
  useEffect(() => {
    if (!base || !token) return;
    const controller = new AbortController();
    const url = new URL("/api/mobilecodex/thread-result/" + encodeURIComponent(props.threadId), base);
    void fetch(url.href, {
      headers: { Authorization: "Bearer " + token },
      signal: controller.signal,
      redirect: "error",
    }).then(async (response) => {
      if (!response.ok) throw Error("Result unavailable");
      const data = await response.json() as ThreadResult;
      if (!controller.signal.aborted) setResult(data);
    }).catch(() => {
      if (!controller.signal.aborted) setResult("error");
    });
    return () => controller.abort();
  }, [attempt, base, props.threadId, token]);

  if (!base || !token || result === "error") {
    return <View className="flex-1 justify-center px-6"><EmptyState title={gt("Task result unavailable")} detail=""
      actionLabel={gt("Try again")} onAction={() => { setResult(undefined); setAttempt((value) => value + 1); }} /></View>;
  }
  if (!result) return <FilePreviewLoading message={gt("Loading task result…")} />;
  const onReview = props.onReview;
  const key = scopedThreadKey(props.environmentId, props.threadId);
  const completedAt = Date.parse(result.completedAt ?? "");
  const reviewed = AsyncResult.isSuccess(preferences) &&
    (preferences.value.threadResultsReviewedThrough?.[key] ?? 0) >= completedAt;
  async function markReviewed() {
    setMarking(true);
    await markThreadResultReviewed(key, completedAt)
      .catch(() => {})
      .finally(() => {
        setMarking(false);
      });
  }
  const header = (
    <View className="gap-2 pb-4">
      {result.branch ? <AppText textRole="footnote">{result.branch}</AppText> : null}
      <View className="flex-row flex-wrap gap-2">
        {result.status === "completed" && Number.isFinite(completedAt) ?
          <Button label={reviewed ? gt("Reviewed") : gt("Mark as reviewed")} size="compact" tone="secondary"
            disabled={reviewed || marking} onPress={() => void markReviewed()} /> : null}
        {onReview ? <Button label={gt("Review with another engine")} size="compact" tone="secondary"
          onPress={() => onReview(result)} /> : null}
      </View>
      {result.truncated ? <AppText textRole="footnote" className="text-amber-600">
        {zh ? "结果已截断，请在原对话中核对完整记录。" : "Partial result. Check the original chat for the full record."}
        {result.totalFiles ? " " + result.files.length + "/" + result.totalFiles : ""}
      </AppText> : null}
      {result.tests.length > 0 ? <AppText accessibilityRole="header">{gt("Test commands")}</AppText> : null}
      {result.tests.map(({ command, exitCode }, index) => <AppText key={index} textRole="footnote">
        {command} · {exitCode === null ? gt("No recorded exit code") : gt("Exit code {code}", { code: exitCode })}
      </AppText>)}
      {result.files.length > 0 ? <View className="items-start">
        <Button label={gt("Changed files")} icon={showFiles ? "chevron.up" : "chevron.down"} size="compact"
          tone="text" onPress={() => setShowFiles(!showFiles)} />
        {showFiles ? result.files.map((path) => (
          <Pressable key={path} accessibilityRole="button" accessibilityLabel={path}
            className="w-full gap-0.5 px-3 py-2.5 active:bg-row-hover" onPress={() => props.onOpenFile({ path })}>
            <AppText numberOfLines={1} className="text-primary">{fileBasename(path)}</AppText>
            {fileBasename(path) !== path ? <AppText numberOfLines={1} ellipsizeMode="middle"
              textRole="footnote" className="text-foreground-muted">{path}</AppText> : null}
          </Pressable>
        )) : null}
      </View> : null}
    </View>
  );
  return result.summary ? <FileMarkdownPreview environmentId={props.environmentId} threadId={props.threadId}
    markdown={result.summary} relativePath="" cwd={result.workspace ?? ""} onFileLinkPress={props.onOpenFile} header={header} /> :
    <ScrollView contentContainerClassName="px-4 py-3">
      {header}
      <AppText className="text-foreground-muted">{gt("No final reply was recorded for this turn.")}</AppText>
    </ScrollView>;
}
