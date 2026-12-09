import { Keyboard } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

/** Opens a workspace tab, Settings included, from a tab bar, rail, toolbar or command. */
export function useSelectWorkspaceTab() {
  const workspace = useWorkspaceTabs();
  const dispatch = workspace?.dispatch;
  const noteTabTap = workspace?.noteTabTap;
  const { openWorkspaceTab } = useAdaptiveWorkspaceLayout();
  return (tab: WorkspaceTab | "settings") => {
    Keyboard.dismiss();
    noteTabTap?.(tab);
    openWorkspaceTab(tab);
    if (tab !== "settings") dispatch?.({ type: "select", tab });
  };
}
