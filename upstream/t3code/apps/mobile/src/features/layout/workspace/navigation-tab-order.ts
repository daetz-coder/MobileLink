import { msg } from "gt-react-native";

export const NAVIGATION_TAB_ORDER: readonly NavigationTab[] = ["threads", "recent"] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type NavigationTab =
  | "threads"
  | "recent"
  | "pullRequests"
  | "issues"
  | "usage"
  | UnlistedTab;

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string>> = {
  recent: msg("Recent"),
  threads: msg("Threads", { $context: "navigation tab, list of chat threads" }),
  pullRequests: msg("Pulls", { $context: "navigation tab, pull requests" }),
  issues: msg("Issues", { $context: "navigation tab, issues from an issue tracker" }),
  workflows: msg("Workflows", { $context: "navigation tab, durable workflow runs" }),
  usage: msg("Usage", { $context: "navigation tab, provider usage limits" }),
};

function isNavigationTab(value: unknown): value is NavigationTab {
  return NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(saved?: readonly unknown[]): readonly NavigationTab[] {
  if (!saved?.length) return NAVIGATION_TAB_ORDER;
  return [...new Set([...saved.filter(isNavigationTab), ...NAVIGATION_TAB_ORDER])];
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  capacity = 4,
) {
  return resolveNavigationTabOrder(saved).slice(0, capacity);
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  capacity = 4,
): NavigationTab | "settings" {
  return settingsOpen || !visibleNavigationTabs(saved, capacity).includes(selected)
    ? "settings"
    : selected;
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
) {
  const enabled = resolveNavigationTabOrder(saved);
  return enabled.includes(selected) ? selected : enabled[0];
}
