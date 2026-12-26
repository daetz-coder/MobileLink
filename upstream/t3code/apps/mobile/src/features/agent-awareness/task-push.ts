import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import type { SavedRemoteConnection } from "../../lib/connection";

export const taskNotificationChannel = "agent-alerts";
export const taskCompletionChannel = "task-completions";
const PUSH_TOKEN_KEY = "mobilelink.taskPushToken";
const projectId: unknown = Constants.expoConfig?.extra?.eas?.projectId;
export const taskPushAvailable = typeof projectId === "string" && projectId.length > 0;
const registered = new Set<string>();
let pushToken: string | undefined;
let tokenPromise: Promise<string | undefined> | undefined;

async function resolvePushToken(forRemoval: boolean): Promise<string | undefined> {
  if (pushToken) return pushToken;
  const cached = await SecureStore.getItemAsync(PUSH_TOKEN_KEY).catch(() => null);
  if (cached) {
    pushToken = cached;
    return cached;
  }
  if (forRemoval || typeof projectId !== "string") return undefined;
  if (!tokenPromise) {
    tokenPromise = Notifications.getExpoPushTokenAsync({ projectId })
      .then((result) => {
        pushToken = result.data;
        void SecureStore.setItemAsync(PUSH_TOKEN_KEY, result.data).catch(() => {});
        return result.data;
      })
      .finally(() => {
        tokenPromise = undefined;
      });
  }
  return tokenPromise;
}

export function hasTaskPush(environmentId: string) {
  return registered.has(environmentId);
}

let channelsReady: Promise<void> | undefined;

export function ensureTaskNotificationChannels() {
  return (channelsReady ??= createTaskNotificationChannels().catch((error) => {
    channelsReady = undefined;
    throw error;
  }));
}

async function createTaskNotificationChannels() {
  if (Platform.OS !== "android") return;
  await Notifications.setNotificationChannelAsync(taskNotificationChannel, {
    name: m(msg("Task notifications")),
    importance: Notifications.AndroidImportance.HIGH,
  });
  // Android retains alert settings across upgrades. Keep completions on a separate channel.
  await Notifications.setNotificationChannelAsync(taskCompletionChannel, {
    name: m(msg("Project work completed")),
    importance: Notifications.AndroidImportance.LOW,
    enableVibrate: false,
    sound: null,
  });
}

export async function taskPushPermission(prompt = false) {
  await ensureTaskNotificationChannels();
  const permission = prompt ? await Notifications.requestPermissionsAsync() :
    await Notifications.getPermissionsAsync();
  return permission.granted ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
}

export async function taskPushRequest(
  connection: SavedRemoteConnection,
  options: { readonly threadId?: string; readonly follow?: boolean; readonly remove?: boolean } = {},
  signal?: AbortSignal,
): Promise<{ registered: boolean; following?: boolean }> {
  if (typeof projectId !== "string" || !connection.bearerToken) throw Error("Push unavailable");
  const token = await resolvePushToken(options.remove === true);
  if (!token) throw Error("Push token unavailable");
  const url = new URL("/api/mobilecodex/task-push", connection.httpBaseUrl);
  const response = await fetch(url.href, {
    method: "POST",
    headers: { Authorization: "Bearer " + connection.bearerToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      token,
      zh: Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh"),
      completionChannel: Platform.OS === "android" ? taskCompletionChannel : undefined,
      ...options,
    }),
    signal,
    redirect: "error",
  });
  if (!response.ok) throw Error("Mac push registration unavailable");
  return response.json();
}

export function installTaskPushRegistration() {
  if (!taskPushAvailable) return () => {};
  let disposed = false;
  let inFlight = false;
  let pending = false;
  async function refresh(onlyUnregistered = false) {
    if (disposed || AppState.currentState !== "active") return;
    if (inFlight) { pending = true; return; }
    inFlight = true;
    try {
      const saved = appAtomRegistry.get(savedConnectionsByIdAtom);
      const enabled = await taskPushPermission();
      const entries = Object.entries(saved).filter(([id]) => id.startsWith("mobilecodex-"));
      if (enabled) await resolvePushToken(false).catch(() => undefined);
      await Promise.all(entries.map(async ([id, connection]) => {
        if (onlyUnregistered && enabled && registered.has(id)) return;
        const token = await resolvePushToken(!enabled).catch(() => undefined);
        if (!enabled && !token) { registered.delete(id); return; }
        try {
          const result = await taskPushRequest(connection, enabled ? {} : { remove: true });
          if (!disposed && result.registered) registered.add(id);
          else registered.delete(id);
        } catch {
          registered.delete(id);
        }
      }));
    } catch {
      registered.clear();
    } finally {
      inFlight = false;
      if (pending) { pending = false; void refresh(false); }
    }
  }
  const state = AppState.addEventListener("change", () => void refresh(false));
  const tokens = Notifications.addPushTokenListener(() => {
    pushToken = undefined;
    void SecureStore.deleteItemAsync(PUSH_TOKEN_KEY).catch(() => {});
    void refresh(false);
  });
  const unsubscribe = appAtomRegistry.subscribe(savedConnectionsByIdAtom, () => void refresh(false), { immediate: true });
  const retry = setInterval(() => void refresh(true), 60_000);
  return () => {
    disposed = true;
    state.remove();
    tokens.remove();
    unsubscribe();
    clearInterval(retry);
  };
}
