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
let tokenGeneration = 0;
let invalidating = Promise.resolve();
let refreshRequired = false;
const removing = new Set<string>();
const requests = new Map<string, Promise<unknown>>();

async function resolvePushToken(forRemoval: boolean): Promise<string | undefined> {
  await invalidating;
  if (pushToken) return pushToken;
  const generation = tokenGeneration;
  const cached = refreshRequired
    ? null
    : await SecureStore.getItemAsync(PUSH_TOKEN_KEY).catch(() => null);
  if (generation !== tokenGeneration) return resolvePushToken(forRemoval);
  if (cached) return (pushToken = cached);
  if (forRemoval || typeof projectId !== "string") return undefined;
  if (!tokenPromise) {
    tokenPromise = Notifications.getExpoPushTokenAsync({ projectId })
      .then(async (result) => {
        if (generation !== tokenGeneration) return undefined;
        pushToken = result.data;
        refreshRequired = false;
        await SecureStore.setItemAsync(PUSH_TOKEN_KEY, result.data).catch(() => {});
        return generation === tokenGeneration ? result.data : undefined;
      })
      .finally(() => {
        if (generation === tokenGeneration) tokenPromise = undefined;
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
  const permission = prompt
    ? await Notifications.requestPermissionsAsync()
    : await Notifications.getPermissionsAsync();
  return (
    permission.granted ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
  );
}

export function taskPushRequest(
  connection: SavedRemoteConnection,
  options: {
    readonly threadId?: string;
    readonly follow?: boolean;
    readonly remove?: boolean;
  } = {},
  signal?: AbortSignal,
) {
  const key = connection.httpBaseUrl;
  const job = (requests.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => sendPushRequest(connection, options, signal));
  requests.set(key, job);
  const release = () => {
    if (requests.get(key) === job) requests.delete(key);
  };
  void job.then(release, release);
  return job;
}

export async function unregisterTaskPush(id: string, connection: SavedRemoteConnection) {
  if (!taskPushAvailable || !id.startsWith("mobilecodex-")) return;
  removing.add(id);
  try {
    if (await resolvePushToken(true)) await taskPushRequest(connection, { remove: true });
    registered.delete(id);
  } catch (error) {
    removing.delete(id);
    throw error;
  }
}

async function sendPushRequest(
  connection: SavedRemoteConnection,
  options: {
    readonly threadId?: string;
    readonly follow?: boolean;
    readonly remove?: boolean;
  } = {},
  signal?: AbortSignal,
): Promise<{ registered: boolean; following?: boolean }> {
  if (typeof projectId !== "string" || !connection.bearerToken) throw Error("Push unavailable");
  const token = await resolvePushToken(options.remove === true);
  if (!token) throw Error("Push token unavailable");
  const url = new URL("/api/mobilecodex/task-push", connection.httpBaseUrl);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener("abort", cancel);
  const timer = setTimeout(cancel, 12_000);
  try {
    const response = await fetch(url.href, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + connection.bearerToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        token,
        zh: Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh"),
        completionChannel: Platform.OS === "android" ? taskCompletionChannel : undefined,
        ...options,
      }),
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) throw Error("Mac push registration unavailable");
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function installTaskPushRegistration() {
  if (!taskPushAvailable) return () => {};
  let disposed = false;
  let inFlight = false;
  let pending = false;
  async function refresh(onlyUnregistered = false) {
    if (disposed || AppState.currentState !== "active") return;
    if (inFlight) {
      pending = true;
      return;
    }
    inFlight = true;
    try {
      const enabled = await taskPushPermission();
      const saved = appAtomRegistry.get(savedConnectionsByIdAtom);
      for (const id of removing) if (!Object.hasOwn(saved, id)) removing.delete(id);
      for (const id of registered) if (!Object.hasOwn(saved, id)) registered.delete(id);
      const entries = Object.entries(saved).filter(([id]) => id.startsWith("mobilecodex-"));
      if (enabled) await resolvePushToken(false).catch(() => undefined);
      await Promise.all(
        entries.map(async ([id, connection]) => {
          if (onlyUnregistered && enabled && registered.has(id)) return;
          const token = await resolvePushToken(!enabled).catch(() => undefined);
          if (removing.has(id) || !Object.hasOwn(appAtomRegistry.get(savedConnectionsByIdAtom), id))
            return;
          if (!enabled && !token) {
            registered.delete(id);
            return;
          }
          try {
            const result = await taskPushRequest(connection, enabled ? {} : { remove: true });
            if (!disposed && result.registered) registered.add(id);
            else registered.delete(id);
          } catch {
            registered.delete(id);
          }
        }),
      );
    } catch {
      registered.clear();
    } finally {
      inFlight = false;
      if (pending) {
        pending = false;
        void refresh(false);
      }
    }
  }
  const state = AppState.addEventListener("change", () => void refresh(false));
  const tokens = Notifications.addPushTokenListener(() => {
    tokenGeneration++;
    refreshRequired = true;
    registered.clear();
    pushToken = undefined;
    const pendingToken = tokenPromise;
    tokenPromise = undefined;
    invalidating = invalidating.then(async () => {
      await pendingToken?.catch(() => {});
      await SecureStore.deleteItemAsync(PUSH_TOKEN_KEY).catch(() => {});
    });
    void refresh(false);
  });
  const unsubscribe = appAtomRegistry.subscribe(
    savedConnectionsByIdAtom,
    () => void refresh(false),
    { immediate: true },
  );
  const retry = setInterval(() => void refresh(true), 60_000);
  return () => {
    disposed = true;
    state.remove();
    tokens.remove();
    unsubscribe();
    clearInterval(retry);
  };
}
