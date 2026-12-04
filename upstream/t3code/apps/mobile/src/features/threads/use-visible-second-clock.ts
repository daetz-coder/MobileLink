import { useIsFocused } from "@react-navigation/native";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { useContext, useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { usePaneRole } from "../../components/ui/Pane";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

const subscribeNever = () => () => undefined;

/**
 * Retained routes stay mounted when hidden, so an ungated tick would keep
 * re-rendering them. Every visible label shares one module-level tick.
 */
export function useVisibleSecondClock(enabled: boolean, select?: (now: number) => number): number {
  const focused = useIsFocused();
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  const tab = useContext(NativeWorkspaceTabActivityContext);
  const ticking = enabled && tab?.active !== false && (focused || inSidebar) && appActive;
  // While paused the snapshot still reads the shared tick, so resuming shows
  // the current second rather than the one the clock stopped on.
  const snapshot = select ? () => select(secondTick.getSnapshot()) : secondTick.getSnapshot;
  return useSyncExternalStore(
    ticking ? secondTick.subscribe : subscribeNever,
    snapshot,
    snapshot,
  );
}

export function useVisibleThreadRunElapsed(
  environmentId: EnvironmentId,
  startedAtMs: number,
  visible = true,
): number | null {
  const hasStart = Number.isFinite(startedAtMs);
  const elapsed = useVisibleSecondClock(visible && hasStart, (now) => {
    if (!hasStart) return 0;
    const ms = Math.max(0, toServerClock(environmentId, now) - startedAtMs);
    const unit = ms < 60_000 ? 1_000 : 60_000;
    return Math.floor(ms / unit) * unit;
  });
  return hasStart ? elapsed : null;
}
