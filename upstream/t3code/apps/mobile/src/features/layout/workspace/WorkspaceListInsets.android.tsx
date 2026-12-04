import type { ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { useAndroidFloatingTabs } from "../../settings/appearance/AppearancePreferencesProvider";
import { FLOATING_TABS } from "./floating-workspace-tabs";
import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";

export function WorkspaceListInsets({ children }: { readonly children: ReactNode }) {
  const floating = useAndroidFloatingTabs();
  const insets = useSafeAreaInsets();
  const { fabSize } = useAndroidControlSizing();
  const workspace = useWorkspaceTabs();
  const bottomClearance = insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize;
  return (
    <WorkspaceTabsContext
      value={floating && workspace ? { ...workspace, bottomClearance } : workspace}
    >
      {children}
    </WorkspaceTabsContext>
  );
}
