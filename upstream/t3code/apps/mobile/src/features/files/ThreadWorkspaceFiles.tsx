import type { ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { SymbolView } from "../../components/ui/AppSymbol";
import { FilePreviewLoading } from "./FilePreviewFeedback";

type Entry = { name: string; directory: boolean };
type Directory = { entries: Entry[]; nextOffset: number | null };

type WorkspaceProps = {
  readonly base: string | undefined;
  readonly token: string | undefined;
  readonly threadId: ThreadId;
  readonly path: string[];
  readonly setPath: (path: string[]) => void;
  readonly onOpenFile: (path: string) => void;
};

export function ThreadWorkspaceFiles(props: WorkspaceProps) {
  return <WorkspaceDirectory key={JSON.stringify([props.threadId, props.path, props.base])} {...props} />;
}

function WorkspaceDirectory({ base, token, threadId, path, setPath, onOpenFile }: WorkspaceProps) {
  const gt = useGT();
  const [page, setPage] = useState(0);
  const [data, setData] = useState<Directory>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const current = path.join("/");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the selected directory on the paired Mac
  useEffect(() => {
    if (!base || !token) return;
    const controller = new AbortController();
    const url = new URL("/api/mobilecodex/thread-files/" + encodeURIComponent(threadId), base);
    url.searchParams.set("path", current);
    url.searchParams.set("offset", String(page));
    if (page > 0) setLoadingMore(true);
    void fetch(url.href, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw Error("Directory unavailable");
      const directory = (await response.json()) as Directory;
      if (!controller.signal.aborted) {
        setData((previous) => ({
          ...directory,
          entries: page === 0 ? directory.entries : [...(previous?.entries ?? []), ...directory.entries],
        }));
      }
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingMore(false);
    });
    return () => controller.abort();
  }, [attempt, base, current, page, threadId, token]);

  function openPath(next: string[]) {
    setPath(next);
  }

  return (
    <>
      <View className="min-h-12 flex-row items-center gap-2 px-4">
        {path.length > 0 ? (
          <Button icon="chevron.left" label={gt("Parent folder")} size="compact" tone="text" onPress={() => openPath(path.slice(0, -1))} />
        ) : null}
        <AppText numberOfLines={1} className="shrink text-foreground">{current || gt("Workspace files")}</AppText>
      </View>
      {failed || !base || !token ? (
        <View className="flex-1 justify-center px-6">
          <EmptyState title={gt("Folder unavailable")} detail="" actionLabel={gt("Try again")} onAction={() => {
            setFailed(false);
            setAttempt((value) => value + 1);
          }} />
        </View>
      ) : !data ? (
        <FilePreviewLoading message={gt("Loading workspace files…")} />
      ) : (
        <FlatList className="flex-1 px-4" data={data.entries} keyExtractor={(entry) => entry.name}
          ListEmptyComponent={<AppText className="p-4 text-foreground-muted">{gt("This folder is empty.")}</AppText>}
          ListFooterComponent={data.nextOffset !== null ? (
            <Button label={gt("Show more")} loading={loadingMore} disabled={loadingMore}
              onPress={() => setPage(data.nextOffset ?? page)} size="compact" tone="text" />
          ) : undefined}
          renderItem={({ item }) => (
            <Pressable accessibilityRole="button" className="min-h-12 flex-row items-center gap-3 border-b border-separator px-2 py-3"
              onPress={() => {
                const next = [...path, item.name];
                if (item.directory) openPath(next);
                else onOpenFile(next.join("/"));
              }}>
              <SymbolView name={item.directory ? "folder" : "doc.text"} size={18} tintColorClassName="accent-foreground-muted" />
              <AppText className="min-w-0 flex-1 text-foreground">{item.name}</AppText>
              <SymbolView name="chevron.right" size={14} tintColorClassName="accent-foreground-muted" />
            </Pressable>
          )}
        />
      )}
    </>
  );
}
