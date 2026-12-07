import { RegistryContext } from "@effect/atom-react";
import { use, useEffect, useRef, useState } from "react";

import { environmentShell } from "../../state/shell";
import { useWorkspaceEnvironments } from "../../state/workspace";

const REFRESH_SETTLE_MS = 650;

/**
 * Triggers a live shell resync for all enabled environments and manages
 * a bounded spinner cycle for Android/iOS pull-to-refresh controls.
 */
export function useShellPullToRefresh() {
  const registry = use(RegistryContext);
  const environments = useWorkspaceEnvironments();
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pull-to-refresh settle timer on unmount
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const onRefresh = () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    for (const environment of environments) {
      if (environment.isEnabled) {
        registry.refresh(environmentShell.stateAtom(environment.environmentId));
      }
    }
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    }, REFRESH_SETTLE_MS);
  };

  return { refreshing, onRefresh };
}
