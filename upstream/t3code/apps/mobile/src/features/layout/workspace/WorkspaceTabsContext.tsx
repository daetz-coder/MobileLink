import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { createContext, use, useState, type Dispatch, type ReactNode } from "react";

import { NAVIGATION_TAB_ORDER, resolveSelectedNavigationTab } from "./navigation-tab-order";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  type WorkspaceSearchTab,
  type WorkspaceTab,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
} from "./workspace-tabs-state";

export const CHATS_DOUBLE_TAP_WINDOW_MS = 400;

export const WorkspaceTabsContext = createContext<{
  readonly state: WorkspaceTabsState;
  readonly dispatch: Dispatch<WorkspaceTabsAction>;
  readonly isTabActive: (tab: WorkspaceTab) => boolean;
  readonly bottomClearance: number;
  readonly settingsOpen: boolean;
  readonly unreadJumpRequest: number;
  readonly noteTabTap: (tab: WorkspaceTab | "settings") => void;
  readonly getScrollOffset: (tab: WorkspaceSearchTab) => number;
  readonly recordScrollOffset: (tab: WorkspaceSearchTab, offset: number) => void;
  /** Leaves search and returns the list to where it was when search began. */
  readonly cancelSearch: (tab: WorkspaceSearchTab) => void;
} | null>(null);

export function useWorkspaceTabs() {
  return use(WorkspaceTabsContext);
}

/** Retired selections return to the first visible tab. */
function resolveWorkspaceTabsSelection(state: WorkspaceTabsState): WorkspaceTabsState {
  const selected = resolveSelectedNavigationTab(NAVIGATION_TAB_ORDER, state.selectedTab);
  return selected && selected !== state.selectedTab
    ? workspaceTabsReducer(state, { type: "select", tab: selected })
    : state;
}

// One model per provider. Handlers on frozen screens keep stale closures, so
// they read the current selection from the registry at call time.
function createWorkspaceTabsModel(selectedTab?: WorkspaceTab) {
  const stored = Atom.make(initialWorkspaceTabsState(selectedTab));
  const unreadJumpRequest = Atom.make(0);
  let lastThreadsTapAt = 0;
  const scrollOffsets: Record<WorkspaceSearchTab, number> = {
    recent: 0,
    threads: 0,
    pullRequests: 0,
    issues: 0,
    workflows: 0,
    usage: 0,
    settings: 0,
  };
  return {
    stored,
    unreadJumpRequest,
    resolved: Atom.make((get) =>
      resolveWorkspaceTabsSelection(get(stored)),
    ),
    recordThreadsTap: (tab: WorkspaceTab | "settings", now = Date.now()): boolean => {
      if (tab !== "threads") {
        lastThreadsTapAt = 0;
        return false;
      }
      if (lastThreadsTapAt > 0 && now - lastThreadsTapAt <= CHATS_DOUBLE_TAP_WINDOW_MS) {
        lastThreadsTapAt = 0;
        return true;
      }
      lastThreadsTapAt = now;
      return false;
    },
    getScrollOffset: (tab: WorkspaceSearchTab) => scrollOffsets[tab],
    recordScrollOffset: (tab: WorkspaceSearchTab, offset: number) => {
      scrollOffsets[tab] = offset;
    },
  };
}

export function WorkspaceTabsProvider(props: {
  readonly children: ReactNode;
  readonly settingsOpen?: boolean;
  readonly initialTab?: WorkspaceTab;
}) {
  const registry = use(RegistryContext);
  const [model] = useState(() => createWorkspaceTabsModel(props.initialTab));
  const state = useAtomValue(model.resolved);
  const unreadJumpRequest = useAtomValue(model.unreadJumpRequest);
  const dispatch = (action: WorkspaceTabsAction) => {
    registry.set(model.stored, workspaceTabsReducer(registry.get(model.resolved), action));
  };
  const context = {
    state,
    dispatch,
    isTabActive: (tab: WorkspaceTab) => registry.get(model.resolved).selectedTab === tab,
    bottomClearance: 0,
    settingsOpen: props.settingsOpen ?? false,
    unreadJumpRequest,
    noteTabTap: (tab: WorkspaceTab | "settings") => {
      if (model.recordThreadsTap(tab)) {
        registry.set(model.unreadJumpRequest, registry.get(model.unreadJumpRequest) + 1);
      }
    },
    getScrollOffset: model.getScrollOffset,
    recordScrollOffset: model.recordScrollOffset,
    cancelSearch: (tab: WorkspaceSearchTab) => {
      model.recordScrollOffset(tab, registry.get(model.resolved).tabs[tab].searchEntryOffset);
      dispatch({ type: "cancel", tab });
    },
  };
  return <WorkspaceTabsContext value={context}>{props.children}</WorkspaceTabsContext>;
}
