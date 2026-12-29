import { requireOptionalNativeModule } from "expo";
import { AppRegistry, AppState, DeviceEventEmitter, Platform } from "react-native";
import { AsyncResult } from "effect/reactivity";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry as registry } from "../state/atom-registry";
import { mobilePreferencesAtom } from "../state/preferences";
import { environmentThreads, environmentThreadShells } from "../state/threads";
import { backgroundSyncRuns, isSyncingRun } from "./background-sync-cache";

const native = Platform.OS === "android"
  ? requireOptionalNativeModule<{ startBackgroundSync?: (id: string) => Promise<boolean> }>("T3NativeControls")
  : null;
const shells = environmentThreadShells.threadShellsAtom;
const recoveryWindow = 90_000;
const startupGrace = 30_000;
let session: { id: string; started: boolean; cancel: () => void } | undefined;
let serial = 0;

function activeRuns() {
  return registry.get(shells).filter((thread) =>
    thread.environmentId.startsWith("mobilecodex-") && thread.connectionPhase === "connected" &&
    !thread.archivedAt && !thread.deletedAt && isSyncingRun(thread.latestRun?.status),
  );
}

async function syncTask({ session: id }: { session: string }) {
  if (session?.id !== id) return;
  const startedAt = Date.now();
  let everHeld = false;
  const held = new Map<string, { release: () => void; lastActive: number }>();
  await new Promise<void>((resolve) => {
    if (!session || session.id !== id) return resolve();
    const finish = () => {
      clearInterval(timer);
      for (const item of held.values()) item.release();
      backgroundSyncRuns.clear();
      resolve();
    };
    session.cancel(); // Clear the foreground startup watchdog now that Android has handed off.
    session.started = true;
    session.cancel = finish;
    function reconcile() {
      const now = Date.now();
      const active = new Set<string>();
      for (const thread of activeRuns()) {
        const run = thread.latestRun;
        if (!run) continue;
        const key = scopedThreadKey(thread.environmentId, thread.id);
        active.add(key);
        if (backgroundSyncRuns.get(key)?.runId !== run.runId) {
          let lastLogged: boolean | undefined;
          backgroundSyncRuns.set(key, {
            runId: run.runId, savedTerminal: false,
            onSaved(terminal) {
              if (AppState.currentState !== "background" || terminal === lastLogged) return;
              lastLogged = terminal;
              console.info(terminal ? "[BackgroundSync] Final snapshot saved" : "[BackgroundSync] Background snapshot saved");
            },
          });
        }
        const existing = held.get(key);
        if (existing) existing.lastActive = now;
        else {
          held.set(key, {
            release: registry.mount(environmentThreads.stateAtom(thread.environmentId, thread.id)),
            lastActive: now,
          });
          everHeld = true;
        }
      }
      for (const [key, item] of held) {
        if (active.has(key)) continue;
        // Give an interrupted connection time to reconnect and the final snapshot time to commit.
        if (!backgroundSyncRuns.get(key)?.savedTerminal && now - item.lastActive < recoveryWindow) continue;
        item.release();
        held.delete(key);
        backgroundSyncRuns.delete(key);
      }
      // The run may still be reconnecting when Android delivers this task; keep the
      // service alive briefly so it can mount once the connection settles.
      if (!held.size && (everHeld || Date.now() - startedAt >= startupGrace)) finish();
    }
    const timer = setInterval(reconcile, 2_000);
    reconcile();
  });
  if (session?.id === id) session = undefined;
}

if (native?.startBackgroundSync) AppRegistry.registerHeadlessTask("MobileLinkBackgroundSync", () => syncTask);

export function installAndroidBackgroundSync() {
  if (!native?.startBackgroundSync) return () => {};
  let stopObservingShells: (() => void) | undefined;
  let retryAfter = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function scheduleRetry() {
    clearTimeout(retry);
    retryAfter = Date.now() + 30_000;
    retry = setTimeout(() => {
      if (stopObservingShells) startIfNeeded();
    }, 30_000);
  }
  const stop = () => {
    session?.cancel();
    session = undefined;
  };
  function startIfNeeded() {
    if (session || AppState.currentState !== "active" || Date.now() < retryAfter || !activeRuns().length) return;
    const id = String(++serial);
    const resetFailedStart = () => {
      if (session?.id !== id) return;
      scheduleRetry();
      stop();
    };
    const startTimeout = setTimeout(resetFailedStart, 10_000);
    let deliveryTimeout: ReturnType<typeof setTimeout> | undefined;
    session = {
      id,
      started: false,
      cancel: () => {
        clearTimeout(startTimeout);
        clearTimeout(deliveryTimeout);
      },
    };
    void native!.startBackgroundSync!(id).then((accepted) => {
      if (session?.id !== id) return;
      if (!accepted) {
        resetFailedStart();
        return;
      }
      // The native service accepted the start; the headless task may still arrive
      // late on a busy JS thread, so stop watching the start call itself. Skip the
      // delivery watchdog entirely when the task already started.
      clearTimeout(startTimeout);
      if (!session.started) deliveryTimeout = setTimeout(resetFailedStart, 45_000);
    }).catch(resetFailedStart);
  }
  const updatePreference = () => {
    const prefs = registry.get(mobilePreferencesAtom);
    if (AsyncResult.isSuccess(prefs) && prefs.value.androidBackgroundSync) {
      stopObservingShells ??= registry.subscribe(shells, startIfNeeded);
      startIfNeeded();
    } else {
      stopObservingShells?.();
      clearTimeout(retry);
      retryAfter = 0;
      stopObservingShells = undefined;
      stop();
    }
  };
  const stopped = DeviceEventEmitter.addListener("mobilelinkSyncStopped", (id: string) => {
    if (session?.id === id) {
      scheduleRetry();
      stop();
    }
  });
  const resumed = AppState.addEventListener("change", (state) => {
    if (state === "active") { retryAfter = 0; updatePreference(); }
  });
  const unsub = registry.subscribe(mobilePreferencesAtom, updatePreference, { immediate: true });
  return () => { unsub(); resumed.remove(); stopped.remove(); stopObservingShells?.(); clearTimeout(retry); stop(); };
}
