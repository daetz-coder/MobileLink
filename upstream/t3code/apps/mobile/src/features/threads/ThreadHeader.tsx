import { useGT } from "gt-react-native";

import { View } from "react-native";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText } from "../../components/ui/AppText";
import { AppBar } from "../../components/ui/AppBar";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly provider?: "claudeAgent" | "gemini";
  readonly onReturnToThread?: () => void;
  readonly onOpenQueue?: () => void;
  readonly onOpenGitReview?: () => void;
  readonly onSyncDesktopHistory?: () => void;
  readonly syncingDesktopHistory?: boolean;
  readonly queuedCount?: number;
  readonly draft?: boolean;
}) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  return (
    <AppBar
      title={props.title}
      titleContent={
        props.provider ? (
          <View className="min-w-0 flex-row items-center gap-2">
            <ProviderIcon provider={props.provider} size={20} />
            <View className="min-w-0 shrink">
              <AppText numberOfLines={1} className="font-t3-medium text-lg text-foreground">
                {props.title}
              </AppText>
              {props.subtitle ? (
                <AppText numberOfLines={1} className="text-xs text-foreground-muted">
                  {props.subtitle}
                </AppText>
              ) : null}
            </View>
          </View>
        ) : undefined
      }
      subtitle={props.subtitle}
      onBackToList={goBack}
      onCompose={props.draft ? undefined : startNewTask}
      actions={[
        ...(props.onSyncDesktopHistory ? [{
          accessibilityLabel: gt("Sync desktop history"),
          icon: "arrow.clockwise" as const,
          loading: props.syncingDesktopHistory,
          disabled: props.syncingDesktopHistory,
          onPress: props.onSyncDesktopHistory,
        }] : []),
        ...(props.onOpenGitReview ? [{
          accessibilityLabel: gt("Review changes"),
          icon: "arrow.triangle.branch" as const,
          onPress: props.onOpenGitReview,
        }] : []),
        ...(props.onOpenQueue ? [{
          accessibilityLabel: props.queuedCount
            ? gt("Queue · {count}", { count: props.queuedCount })
            : gt("Queue"),
          icon: "list.number" as const,
          onPress: props.onOpenQueue,
        }] : []),
      ]}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt("Return to chat"),
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      hideBottomBorder
    />
  );
}
