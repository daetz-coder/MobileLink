import { useGT } from "gt-react-native";
import { useState } from "react";
import { FlatList, Modal, Pressable, useWindowDimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { IconButton } from "../../components/ui/IconButton";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SettingsDragHandle } from "../settings/components/SettingsDragHandle";
import type { ProjectChatSort } from "../../persistence/mobile-preferences";
import type { arrangeProjectChats } from "./ProjectThreadSection";

type Group = ReturnType<typeof arrangeProjectChats>[number];
type Row = { readonly key: string; readonly title: string };

export function ProjectChatArrangement(props: {
  readonly groups: readonly Group[];
  readonly folderSort: ProjectChatSort;
  readonly onReorder: (projectKey: string | null, keys: readonly string[]) => void;
  readonly onSort: (projectKey: string | null, sort: ProjectChatSort) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const height = Math.max(52, Math.ceil(36 * fontScale));
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [drag, setDrag] = useState<{
    readonly key: string;
    readonly translation: number;
    readonly rows: readonly Row[];
  } | null>(null);
  const project = props.groups.find((group) => group.key === projectKey);
  const sort = project?.sort ?? props.folderSort;
  const currentRows = project
    ? project.rows.flatMap((row) =>
        row.type === "v2-thread" ? [{ key: row.key, title: row.item.thread.title }] : [],
      )
    : props.groups;
  const rows = drag?.rows ?? currentRows;

  const source = drag ? rows.findIndex((row) => row.key === drag.key) : -1;
  const targetAt = (index: number, translation: number) =>
    Math.max(0, Math.min(rows.length - 1, index + Math.round(translation / height)));
  const target = drag && source >= 0 ? targetAt(source, drag.translation) : -1;

  function move(key: string, distance: number) {
    const keys = rows.map((row) => row.key);
    const from = keys.indexOf(key);
    const to = targetAt(from, distance);
    if (from < 0 || from === to) return;
    keys.splice(from, 1);
    keys.splice(to, 0, key);
    props.onReorder(projectKey, keys);
  }

  function back() {
    if (project) {
      setDrag(null);
      setProjectKey(null);
    } else {
      props.onClose();
    }
  }
  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={back}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <SafeAreaView className="flex-1 bg-screen">
            <SheetHeader
              presentation="inline"
              title={project?.title ?? gt("Arrange threads")}
              onClose={props.onClose}
              accessibilityLabel={gt("Close")}
            />
            <View className="flex-row flex-wrap items-center gap-2 px-2 pb-2">
              {project ? (
                <IconButton accessibilityLabel={gt("Projects")} icon="arrow.left" onPress={back} />
              ) : null}
              {([
                { value: "newest", label: gt("Newest first") },
                { value: "oldest", label: gt("Oldest first") },
                { value: "manual", label: gt("Reorder") },
              ] as const).map(({ value, label }) => {
                const selected = sort === value;
                return (
                  <Pressable
                    key={value}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => props.onSort(project?.key ?? null, value)}
                    className={cn("rounded-full px-3 py-2", selected && "bg-thread-selected")}
                  >
                    <AppText textRole="footnote">{label}</AppText>
                  </Pressable>
                );
              })}
            </View>
            {!project && sort !== "manual" ? (
              <AppText textRole="footnote" className="px-4 pb-2 text-foreground-muted">
                {gt("Folder order updates daily")}
              </AppText>
            ) : null}
            <FlatList
              key={project?.key ?? "projects"}
              data={rows}
              extraData={drag}
              scrollEnabled={drag === null}
              keyExtractor={(row) => row.key}
              getItemLayout={(_, index) => ({ index, length: height, offset: index * height })}
              CellRendererComponent={({ item, style, ...cellProps }) => {
                const isLifted = drag?.key === item.key;
                return (
                  <View
                    {...cellProps}
                    style={[style, { zIndex: isLifted ? 10 : 0, elevation: isLifted ? 4 : 0 }]}
                  />
                );
              }}
              renderItem={({ item, index }) => {
                const lifted = drag?.key === item.key;
                const displaced =
                  source < target && index > source && index <= target
                    ? -height
                    : source > target && index >= target && index < source
                      ? height
                      : 0;

                return (
                  <View
                    className={lifted ? "flex-row bg-card" : "flex-row bg-screen"}
                    style={{
                      height,
                      zIndex: lifted ? 1 : 0,
                      elevation: lifted ? 3 : 0,
                      transform: [{ translateY: lifted ? drag.translation : displaced }],
                    }}
                  >
                    {project ? (
                      <View className="min-w-0 flex-1 justify-center pl-4">
                        <AppText numberOfLines={1}>{item.title}</AppText>
                      </View>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setProjectKey(item.key)}
                        className="min-w-0 flex-1 flex-row items-center gap-3 px-4 active:bg-foreground/10"
                      >
                        <SymbolView
                          name="folder"
                          size={18}
                          tintColorClassName="accent-icon-muted"
                        />
                        <AppText numberOfLines={1} className="flex-1">
                          {item.title}
                        </AppText>
                        <SymbolView
                          name="chevron.right"
                          size={14}
                          tintColorClassName="accent-icon-muted"
                        />
                      </Pressable>
                    )}
                    {rows.length > 1 && sort === "manual" ? (
                      <SettingsDragHandle
                        title={item.title}
                        canMoveUp={index > 0}
                        canMoveDown={index < rows.length - 1}
                        onStart={() => setDrag({ key: item.key, translation: 0, rows })}
                        onMove={(translation) =>
                          setDrag((current) => current && { ...current, translation })
                        }
                        onEnd={(translation, cancelled) => {
                          if (!cancelled) move(item.key, translation);
                          setDrag(null);
                        }}
                        onStep={(direction) =>
                          move(item.key, direction === "up" ? -height : height)
                        }
                      />
                    ) : null}
                  </View>
                );
              }}
            />
          </SafeAreaView>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}
