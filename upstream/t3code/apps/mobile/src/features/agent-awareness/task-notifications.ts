import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";
import { Platform } from "react-native";
import { m } from "../../i18n/messages";
import { isAppActive } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { agentNotificationThreadOnScreen } from "./notificationNavigation";
import { createTaskNotificationTracker, type TaskNotice } from "./task-notification-policy";
import {
  ensureTaskNotificationChannels,
  hasTaskPush,
  taskCompletionChannel,
  taskNotificationChannel,
} from "./task-push";

const TITLES = {
  completed: msg("Project work completed"),
  failed: msg("Project work failed"),
  stopped: msg("Project work stopped"),
  approval: msg("Approval needed"),
  input: msg("User input needed"),
  review: msg("Review needed"),
} satisfies Record<TaskNotice["kind"], string>;

export function installTaskNotifications(): () => void {
  const observe = createTaskNotificationTracker(Date.now());
  const shells = environmentThreadShells.threadShellsAtom;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let delivery = ensureTaskNotificationChannels().catch(() => {});
  let prompted = false;

  async function deliver(notices: readonly TaskNotice[]) {
    await ensureTaskNotificationChannels();
    for (const { kind, thread } of notices) {
      if (disposed) return;
      const { environmentId, id: threadId, projectId } = thread;
      if (hasTaskPush(environmentId) && ["approval", "input", "failed", "completed"].includes(kind)) continue;
      const path = `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
      if (isAppActive() && agentNotificationThreadOnScreen() === path) continue;
      let permission = await Notifications.getPermissionsAsync();
      if (permission.status === "undetermined" && !prompted && isAppActive()) {
        prompted = true;
        permission = await Notifications.requestPermissionsAsync();
      }
      if (
        disposed ||
        (!permission.granted &&
          permission.ios?.status !== Notifications.IosAuthorizationStatus.PROVISIONAL)
      )
        return;
      const project = appAtomRegistry.get(
        environmentProjects.projectAtom({ environmentId, projectId }),
      );
      const channelId = kind === "completed" ? taskCompletionChannel : taskNotificationChannel;
      await Notifications.scheduleNotificationAsync({
        content: {
          title: m(TITLES[kind]),
          body: [project?.title, thread.title].filter(Boolean).join(" · "),
          data: { environmentId, threadId, mobilelinkTaskKind: kind },
          ...(kind === "completed" ? { sound: false } : {}),
        },
        trigger: Platform.OS === "android" ? { channelId } : null,
      });
    }
  }

  function refresh() {
    if (timer !== undefined) clearTimeout(timer);
    const now = Date.now();
    const { notices, nextCheck } = observe(appAtomRegistry.get(shells), now);
    timer = nextCheck === null ? undefined : setTimeout(refresh, Math.max(0, nextCheck - now));
    if (notices.length) delivery = delivery.then(() => deliver(notices)).catch(() => {});
  }

  const unsubscribe = appAtomRegistry.subscribe(shells, refresh, { immediate: true });
  return () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe();
  };
}
