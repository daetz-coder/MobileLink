import { StackActions, useNavigation } from "@react-navigation/native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { useProjects } from "../../state/entities";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { uuidv4 } from "../../lib/uuid";
import * as Dialog from "../../components/ui/Dialog";

async function createDesktopThread(
  baseUrl: string,
  token: string,
  projectId: string,
  text: string,
  requestId: string,
): Promise<{ threadId: string; warning?: string }> {
  const response = await fetch(new URL("/api/mobilecodex/threads", baseUrl).href, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ projectId, text, requestId }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.threadId !== "string")
    throw Error(result.error || "创建失败，请重试。");
  return result;
}

export function NewTaskRouteScreen() {
  const projects = useProjects();
  const navigation = useNavigation();
  const [projectKey, setProjectKey] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef({ signature: "", id: "", pending: false });
  const selected = projects.find((p) => p.environmentId + ":" + p.id === projectKey);
  const connection = useSavedRemoteConnection(selected?.environmentId ?? null);
  async function submit() {
    if (!selected || !connection?.bearerToken || !text.trim() || operation.current.pending) return;
    const signature = JSON.stringify([projectKey, text]);
    if (operation.current.signature !== signature)
      operation.current = { signature, id: uuidv4(), pending: false };
    operation.current.pending = true;
    setBusy(true);
    setError("");
    await createDesktopThread(
      connection.httpBaseUrl,
      connection.bearerToken,
      selected.id,
      text,
      operation.current.id,
    ).then(
      (result) => {
        navigation.dispatch(
          StackActions.replace("Thread", {
            environmentId: selected.environmentId,
            threadId: result.threadId,
          }),
        );
        if (result.warning) Dialog.alert("请核对首条消息", result.warning);
      },
      (error) => setError(error instanceof Error ? error.message : String(error)),
    );
    operation.current.pending = false;
    setBusy(false);
  }
  return (
    <View className="flex-1 bg-screen">
      <AppBar title="新建对话" onBack={() => navigation.goBack()} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-3 p-4"
      >
        <AppText className="text-foreground-secondary">已有项目</AppText>
        {selected ? (
          <Pressable disabled={busy} onPress={() => setProjectKey("")}>
            <AppText className="py-3 text-foreground">{selected.workspaceRoot} · 更换</AppText>
          </Pressable>
        ) : (
          projects.map((p) => (
            <Pressable
              key={p.environmentId + ":" + p.id}
              accessibilityRole="button"
              onPress={() => setProjectKey(p.environmentId + ":" + p.id)}
            >
              <AppText className="text-foreground">{p.title}</AppText>
              <AppText className="text-xs text-foreground-secondary">{p.workspaceRoot}</AppText>
            </Pressable>
          ))
        )}
        {!projects.length && (
          <AppText className="text-foreground-secondary">连接 Mac 后可选择已有项目。</AppText>
        )}
        {selected && (
          <>
            <AppTextInput
              accessibilityLabel="第一条消息"
              placeholder="第一条消息"
              multiline
              value={text}
              editable={!busy}
              onChangeText={setText}
              className="min-h-24 rounded-xl bg-input p-3 text-foreground"
            />
            <Pressable
              accessibilityRole="button"
              disabled={!text.trim() || busy || !connection?.bearerToken}
              onPress={submit}
            >
              <AppText className="py-3 text-foreground">{busy ? "正在发送…" : "发送"}</AppText>
            </Pressable>
          </>
        )}
        {!!error && (
          <AppText accessibilityRole="alert" className="text-destructive">
            {error}
          </AppText>
        )}
      </ScrollView>
    </View>
  );
}
