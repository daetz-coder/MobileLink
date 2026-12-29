import { expect, it, vi } from "vite-plus/test";
import { installTaskPushRegistration, taskPushRequest, unregisterTaskPush } from "./task-push";
import type { SavedRemoteConnection } from "../../lib/connection";

const state = vi.hoisted(() => ({
  saved: {} as Record<string, unknown>,
  token: "old",
  rotated: () => {},
  finishDelete: () => {},
}));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { eas: { projectId: "fixture" } } } },
}));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => ({ granted: true }),
  getExpoPushTokenAsync: async () => ({ data: "new" }),
  addPushTokenListener: (fn: () => void) => {
    state.rotated = fn;
    return { remove() {} };
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => state.token,
  setItemAsync: async (_key: string, value: string) => {
    state.token = value;
  },
  deleteItemAsync: () =>
    new Promise<void>((resolve) => {
      state.finishDelete = () => {
        state.token = "";
        resolve();
      };
    }),
}));
vi.mock("gt-react-native", () => ({ msg: (s: string) => s }));
vi.mock("../../i18n/messages", () => ({ m: (s: string) => s }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => state.saved, subscribe: () => () => {} },
}));
vi.mock("../../state/use-remote-environment-registry", () => ({ savedConnectionsByIdAtom: {} }));

it("waits for token invalidation and serializes unregistration after registration", async () => {
  const stop = installTaskPushRegistration();
  const connection = {
    httpBaseUrl: "https://example.test",
    bearerToken: "fixture",
  } as SavedRemoteConnection;
  const sent: { token: string; remove?: boolean }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return { ok: true, json: async () => ({ registered: true }) };
  });
  try {
    await taskPushRequest(connection);
    state.rotated();
    const next = taskPushRequest(connection);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveLength(1);
    state.finishDelete();
    await next;
    await unregisterTaskPush("mobilecodex-fixture", connection);
    expect(sent.map((item) => [item.token, Boolean(item.remove)])).toEqual([
      ["old", false],
      ["new", false],
      ["new", true],
    ]);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
