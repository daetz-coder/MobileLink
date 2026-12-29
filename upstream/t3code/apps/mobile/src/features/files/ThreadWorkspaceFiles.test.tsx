import { ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";
import { ThreadWorkspaceFiles } from "./ThreadWorkspaceFiles";
vi.mock("gt-react-native", () => ({ useGT: () => (x: string) => x }));
vi.mock("react-native", () => ({
  View: "div",
  Pressable: "div",
  FlatList: ({
    data,
    ListFooterComponent,
  }: {
    data: { name: string }[];
    ListFooterComponent: React.ReactNode;
  }) => (
    <div>
      {data.map((x) => x.name).join(",")}
      {ListFooterComponent}
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));
it("returns from page two via system back", async () => {
  const node = document.createElement("div"),
    root = createRoot(node);
  const fetcher = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => ({
      entries: [{ name: new URL(url).searchParams.get("path") || "root" }],
      nextOffset: 200,
    }),
  }));
  vi.stubGlobal("fetch", fetcher);
  const render = (path: string[]) =>
    act(async () =>
      root.render(
        <ThreadWorkspaceFiles
          path={path}
          base="https://demo.test"
          token="demo"
          threadId={ThreadId.make("demo")}
          setPath={vi.fn()}
          onOpenFile={vi.fn()}
        />,
      ),
    );
  try {
    await render(["child"]);
    await act(async () => node.querySelectorAll("button")[1]!.click());
    await render([]);
    expect(node.textContent).not.toContain("child");
    expect(new URL(fetcher.mock.calls.at(-1)![0]).searchParams.get("offset")).toBe("0");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
