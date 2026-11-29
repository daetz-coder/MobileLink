import { useGT } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
}) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      onBackToList={goBack}
      onCompose={props.draft ? undefined : startNewTask}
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
