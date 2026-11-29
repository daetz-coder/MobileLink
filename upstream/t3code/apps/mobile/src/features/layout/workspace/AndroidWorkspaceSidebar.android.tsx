import { useAndroidFloatingTabs } from "../../settings/appearance/AppearancePreferencesProvider";
import { useEnabledNavigationTabs } from "./navigation-tabs";
import { workspaceUsesColumns } from "./workspace-tabs-state";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { FLOATING_TABS } from "./floating-workspace-tabs";
import { AndroidHomeFabLayout } from "../../home/AndroidHomeFab";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { WorkspaceThreadSidebar } from "./WorkspaceThreadSidebar";
import { WorkspaceAppBarScope } from "../../../components/ui/WorkspaceAppBar.android";

/** The Home route in the sidebar column: the selected tab's list. */
export function AndroidWorkspaceSidebar() {
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const workspace = useWorkspaceTabs()!;
  const enabled = useEnabledNavigationTabs();
  const insets = useSafeAreaInsets();
  const { fabSize } = useAndroidControlSizing();
  const { revealPrimarySidebar, startNewTask } = useAdaptiveWorkspaceLayout();

  // Settings and the one-page tabs cover the sidebar.
  const coveredByPage =
    (useAndroidWorkspaceRoot()?.settingsOpen ?? false) ||
    !workspaceUsesColumns(workspace.state.selectedTab);
  const bottomClearance = floatingTabsEnabled
    ? insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize
    : 16;
  const context = { ...workspace, bottomClearance };

  return (
    <WorkspaceAppBarScope>
      <AndroidHomeFabLayout sidebar disabled={coveredByPage} onStartNewTask={startNewTask}>
        <WorkspaceThreadSidebar />
      </AndroidHomeFabLayout>
    </WorkspaceAppBarScope>
  );
}
