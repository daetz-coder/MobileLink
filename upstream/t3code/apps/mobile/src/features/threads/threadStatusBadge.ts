import { msg } from "gt-react-native";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import type { ThreadListV2Status } from "./threadListV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

type BadgeStatus = ThreadListV2Status | "completed" | "stopped";

interface StatusLabel {
  // Null when the icon and timer carry the status on their own.
  readonly label: string | null;
  readonly icon: AppSymbolName;
  readonly className: string;
  readonly iconTintClassName: string;
}
const STATUS_LABEL_BY_STATUS: Partial<Record<BadgeStatus, StatusLabel>> = {
  completed: {
    label: msg("Done", { $context: "thread status, turn finished" }),
    icon: "checkmark.circle",
    className: "text-adaptive-emerald-700-300",
    iconTintClassName: "accent-adaptive-emerald-700-300",
  },
  stopped: {
    label: msg("Stopped"),
    icon: "pause",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  connecting: {
    label: msg("Connecting", { $context: "connection status" }),
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  reconnecting: {
    label: msg("Reconnecting", { $context: "connection status" }),
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  offline: {
    label: msg("Offline", { $context: "connection status" }),
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  approval: {
    label: msg("Approval", { $context: "thread status, waiting for approval" }),
    icon: "exclamationmark.shield",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg("Input", { $context: "thread status, waiting for user input" }),
    icon: "questionmark.bubble",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg("Request", { $context: "thread status, a guest request is waiting" }),
    icon: "person.crop.circle",
    className: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  queued: {
    label: msg("Queued", { $context: "workflow run status: it waits for a free place" }),
    icon: "clock",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  working: {
    label: null,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  waiting: {
    label: msg("Waiting", { $context: "thread status" }),
    icon: "clock",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  failed: {
    label: msg("Failed", { $context: "thread status" }),
    icon: "exclamationmark.circle",
    className: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg("Limited", { $context: "thread status, usage limit reached" }),
    icon: "exclamationmark.circle",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
};

export function threadStatusDotClassName(status: ThreadListV2Status, thread: EnvironmentThreadShell) {
  if (status === "working") return "bg-adaptive-sky-600-400";
  if (status === "ready" && thread.runtime?.status === "completed") {
    return "bg-adaptive-emerald-700-300";
  }
  return "bg-primary";
}

export function threadStatusBadge(status: ThreadListV2Status, thread: EnvironmentThreadShell, unread: boolean) {
  if (status === "working" && thread.runtime?.status === "idle") {
    // A finished parent has no active timer to display next to the spinner.
    return { ...STATUS_LABEL_BY_STATUS.working!, label: msg("Running") };
  }
  let kind: BadgeStatus = status;
  if (status === "ready") {
    switch (thread.runtime?.status) {
      case "completed":
        kind = "completed";
        break;
      case "interrupted":
      case "cancelled":
      case "rolled_back":
        kind = "stopped";
        break;
      case "failed":
        kind = "failed";
        break;
    }
  }
  if (!unread && (kind === "completed" || kind === "stopped" ||
      ((kind === "failed" || kind === "limited") && thread.latestRun?.status === "failed"))) {
    return undefined;
  }
  return STATUS_LABEL_BY_STATUS[kind];
}
