import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { NewTaskProjectRouteScreen } from "./NewTaskRouteScreen";
const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  harnessAvailable: false,
  claudeAvailable: false,
  hasModels: false,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => harness,
  StackActions: { push: (name: string, params: unknown) => ({ name, params }), replace: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: {
      capabilities: {
        claudeChats: harness.claudeAvailable,
        antigravityChats: true,
        threadRuntimeModes: true,
      },
    },
    providers: harness.hasModels
      ? [
          {
            instanceId: "codex",
            models: [
              { slug: "default-codex", name: "Default Codex", isDefault: true },
              {
                slug: "other-codex",
                name: "Other Codex",
                capabilities: {
                  optionDescriptors: [
                    {
                      type: "select",
                      role: "reasoning",
                      options: [{ id: "high", label: "High effort" }],
                    },
                  ],
                },
              },
            ],
          },
        ]
      : [],
  }),
  useProjects: () => [
    { id: "p", environmentId: "e", title: "Project", workspaceRoot: "/project" },
    { id: "p", environmentId: "other-mac", title: "Project", workspaceRoot: "/other/project" },
  ],
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnection: () => ({ httpBaseUrl: "https://example.test", bearerToken: "test" }),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "first-turn" }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => <span data-provider={provider} />,
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    children,
    title,
    onClose,
  }: PropsWithChildren<{ title: string; onClose: () => void }>) => (
    <section aria-label={title}>
      {children}
      <button onClick={onClose}>Close</button>
    </section>
  ),
}));
vi.mock("react-native", () => ({
  View: "div",
  Modal: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Platform: { OS: "ios" },
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { hairlineWidth: 1 },
  ActivityIndicator: () => null,
  useWindowDimensions: () => ({ fontScale: 1 }),
  ScrollView: "section",
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: PropsWithChildren<{
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }>) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: "span",
  AppTextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => (
    <textarea onInput={(event) => onChangeText(event.currentTarget.value)} />
  ),
}));
it.each([
  { engine: "codex", folderProjectKey: "other-mac:p", environmentId: "other-mac", warning: true },
  { engine: "codex", folderProjectKey: undefined, environmentId: "e" },
  { engine: "antigravity", folderProjectKey: undefined, environmentId: "e" },
  { engine: "claude", folderProjectKey: "other-mac:p", environmentId: "other-mac" },
  {
    engine: "codex",
    folderProjectKey: "other-mac:p",
    environmentId: "other-mac",
    chooseModel: true,
  },
])(
  "creates a $engine chat on $environmentId",
  async ({ engine, folderProjectKey, environmentId, chooseModel, warning }) => {
    harness.claudeAvailable = engine === "claude";
    harness.hasModels = chooseModel === true;
    harness.dispatch.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetcher = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ threadId: "desktop-id", warning: warning ? "Lost reply" : undefined }) });
    vi.stubGlobal("fetch", fetcher);
    const el = document.createElement("div"),
      root = createRoot(el);
    try {
      await act(async () =>
        root.render(
          <NewTaskProjectRouteScreen
            route={{ params: folderProjectKey ? { projectKey: folderProjectKey } : undefined }}
          />,
        ),
      );
      const click = async (label: string) =>
        act(async () =>
          el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
        );
      if (!folderProjectKey) {
        await click("Project, Choose project");
        await click("Project, /project");
      } else {
        expect(el.textContent).toContain("/other/project");
      }
      if (engine !== "codex") {
        await click("Provider, Codex");
        expect(
          el.querySelector(`[data-provider="${engine === "claude" ? "claudeAgent" : engine}"]`),
        ).not.toBeNull();
        await click(engine === "claude" ? "Claude Code" : "Antigravity");
      }
      if (chooseModel) {
        await click("Model, Default Codex");
        await click("Other Codex");
        await click("Reasoning effort, Default");
        await click("High effort");
        await click("Runtime, Default");
        await click("Supervised, Ask before commands and file changes.");
      }
      const input = el.querySelector("textarea")!;
      await act(async () => {
        input.value = "hello";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Send");
      expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({
        projectId: "p",
        requestId: "first-turn",
        text: "hello",
        ...(engine !== "codex" ? { engine } : {}),
        ...(engine === "antigravity" ? { runtimeMode: "approval-required" } : {}),
        ...(chooseModel ? { model: "other-codex", effort: "high", runtimeMode: "approval-required" } : {}),
      });
      if (warning) {
        expect(harness.dispatch).not.toHaveBeenCalled();
        expect(el.textContent).toContain("Lost reply");
        expect(input.value).toBe("hello");
        await click("Send");
        expect(fetcher).toHaveBeenCalledOnce();
        const open = [...el.querySelectorAll("button")].find((button) => button.textContent === "Check the created chat");
        await act(async () => open!.click());
      }
      expect(harness.dispatch).toHaveBeenCalledWith({
        name: "Thread",
        params: { environmentId, threadId: "desktop-id" },
      });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
