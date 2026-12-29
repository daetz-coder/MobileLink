import { afterEach, expect, it, vi } from "vite-plus/test";
import { AsyncResult } from "effect/reactivity";
import { AppState } from "react-native";
import { installAndroidBackgroundSync } from "./android-background-sync";
import { backgroundSyncRuns } from "./background-sync-cache";

const mock = vi.hoisted(() => ({
  task: undefined as undefined | ((input: { session: string }) => Promise<void>),
  enabled: false,
  active: true,
  watch: new Map<string, () => void>(),
  release: vi.fn(),
  start: vi.fn(async (_id: string) => true),
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => ({ startBackgroundSync: mock.start }) }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  DeviceEventEmitter: { addListener: () => ({ remove() {} }) },
  AppRegistry: { registerHeadlessTask: (_key: string, provide: () => typeof mock.task) => { mock.task = provide(); } },
}));
vi.mock("../state/preferences", () => ({ mobilePreferencesAtom: "prefs" }));
vi.mock("../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: "shells" },
  environmentThreads: { stateAtom: () => "detail" },
}));
vi.mock("../state/atom-registry", () => ({ appAtomRegistry: {
  get: (key: string) => key === "prefs" ? AsyncResult.success({ androidBackgroundSync: mock.enabled }) :
    [{ environmentId: "mobilecodex-test", id: "thread", connectionPhase: "connected",
      latestRun: { runId: "run", status: mock.active ? "running" : "completed" } }],
  mount: () => mock.release,
  subscribe: (key: string, fn: () => void, options?: { immediate: boolean }) => {
    mock.watch.set(key, fn);
    if (options?.immediate) fn();
    return () => mock.watch.delete(key);
  },
} }));

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); AppState.currentState = "active"; });

it("starts in foreground only and keeps the thread until its terminal snapshot is stored", async () => {
  vi.useFakeTimers();
  mock.enabled = false;
  mock.active = true;
  const dispose = installAndroidBackgroundSync();
  try {
    expect(mock.start).not.toHaveBeenCalled();
    mock.enabled = true;
    AppState.currentState = "background";
    mock.watch.get("prefs")!();
    expect(mock.start).not.toHaveBeenCalled();
    AppState.currentState = "active";
    mock.watch.get("shells")!();
    const id = mock.start.mock.calls[0]![0];
    const running = mock.task!({ session: id });
    AppState.currentState = "background";
    mock.active = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(mock.release).not.toHaveBeenCalled();
    backgroundSyncRuns.get("mobilecodex-test:thread")!.savedTerminal = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await running;
    expect(mock.release).toHaveBeenCalledOnce();
    expect(backgroundSyncRuns.size).toBe(0);
  } finally { dispose(); }
});

it("releases the live subscription when sync is turned off mid-run", async () => {
  vi.useFakeTimers();
  mock.enabled = true;
  mock.active = true;
  const dispose = installAndroidBackgroundSync();
  try {
    const running = mock.task!({ session: mock.start.mock.calls[0]![0] });
    expect(backgroundSyncRuns.size).toBe(1);
    mock.enabled = false;
    mock.watch.get("prefs")!();
    await running;
    expect(mock.release).toHaveBeenCalledOnce();
    expect(backgroundSyncRuns.size).toBe(0);
  } finally { dispose(); }
});

it("releases a disconnected thread after the recovery window without starting another service in background", async () => {
  vi.useFakeTimers();
  mock.enabled = true;
  mock.active = true;
  const dispose = installAndroidBackgroundSync();
  try {
    const running = mock.task!({ session: mock.start.mock.calls[0]![0] });
    AppState.currentState = "background";
    mock.active = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    mock.active = true;
    mock.watch.get("shells")!();
    expect(mock.start).toHaveBeenCalledOnce();
    expect(mock.release).toHaveBeenCalledOnce();
  } finally { dispose(); }
});

it("retries after a transient failure with stable shells and cancels retries on disposal", async () => {
  vi.useFakeTimers();
  mock.enabled = true;
  mock.active = true;
  mock.start.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  const stop = installAndroidBackgroundSync();
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mock.start).toHaveBeenCalledTimes(2);
  } finally { stop(); }
  await vi.advanceTimersByTimeAsync(90_000);
  expect(mock.start).toHaveBeenCalledTimes(2);
});
