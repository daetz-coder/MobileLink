import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { NewTaskRouteScreen } from "./NewTaskRouteScreen";
const harness = vi.hoisted(() => ({ dispatch: vi.fn(), harnessAvailable: false }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => harness,
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({ environment: { capabilities: { harnessChats: harness.harnessAvailable } } }),
  useProjects: () => [{ id: "p", environmentId: "e", title: "Project", workspaceRoot: "/project" }],
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnection: () => ({ httpBaseUrl: "https://example.test", bearerToken: "test" }),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "first-turn" }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("react-native", () => ({
  View: "div",
  ScrollView: "section",
  Pressable: ({
    children,
    disabled,
    onPress,
  }: PropsWithChildren<{ disabled?: boolean; onPress: () => void }>) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: "span",
  AppTextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => (
    <textarea onInput={(event) => onChangeText(event.currentTarget.value)} />
  ),
}));
it.each(["codex", "dsh"])("creates a %s chat and opens the returned desktop thread", async (engine) => {
  harness.harnessAvailable = engine === "dsh";
  harness.dispatch.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetcher = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ threadId: "desktop-id" }) });
  vi.stubGlobal("fetch", fetcher);
  const el = document.createElement("div"),
    root = createRoot(el);
  try {
    await act(async () => root.render(<NewTaskRouteScreen />));
    await act(async () => el.querySelector("button")!.click());
    if (engine === "dsh") {
      await act(async () =>
        Array.from(el.querySelectorAll("button"))
          .find((b) => b.textContent === "DeepSeek Harness")!
          .click(),
      );
    }
    const input = el.querySelector("textarea")!;
    await act(async () => {
      input.value = "hello";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      Array.from(el.querySelectorAll("button"))
        .find((b) => b.textContent === "Send")!
        .click(),
    );
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({
      projectId: "p",
      requestId: "first-turn",
      text: "hello",
      ...(engine === "dsh" ? { engine } : {}),
    });
    expect(harness.dispatch).toHaveBeenCalledWith({
      name: "Thread",
      params: { environmentId: "e", threadId: "desktop-id" },
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
