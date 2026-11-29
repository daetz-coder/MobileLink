import { useGT } from "gt-react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { uuidv4 } from "../../lib/uuid";
import * as Dialog from "../../components/ui/Dialog";

type ChatEngine = "codex" | "dsh";

async function createDesktopThread(
  baseUrl: string,
  token: string,
  projectId: string,
  text: string,
  requestId: string,
  engine: ChatEngine,
): Promise<{ threadId: string; warning?: string }> {
  const response = await fetch(new URL("/api/mobilecodex/threads", baseUrl).href, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ projectId, text, requestId, ...(engine === "dsh" ? { engine } : {}) }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.threadId !== "string")
    throw new Error("Could not create the chat.");
  return result;
}

export function NewTaskRouteScreen() {
  const gt = useGT();
  const projects = useProjects();
  const navigation = useNavigation();
  const [projectKey, setProjectKey] = useState("");
  const [engine, setEngine] = useState<ChatEngine>("codex");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef({ signature: "", id: "", pending: false });
  const selected = projects.find((p) => p.environmentId + ":" + p.id === projectKey);
  const connection = useSavedRemoteConnection(selected?.environmentId ?? null);
  const harnessAvailable =
    useEnvironmentServerConfig(selected?.environmentId ?? null)?.environment.capabilities
      .harnessChats === true;
  const activeEngine = harnessAvailable ? engine : "codex";
  async function submit() {
    if (!selected || !connection?.bearerToken || !text.trim() || operation.current.pending) return;
    const signature = JSON.stringify([projectKey, activeEngine, text]);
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
      activeEngine,
    ).then(
      (result) => {
        navigation.dispatch(
          StackActions.replace("Thread", {
            environmentId: selected.environmentId,
            threadId: result.threadId,
          }),
        );
        if (result.warning)
          Dialog.alert(
            gt("Check the first message"),
            gt(
              "The chat was created, but the Mac could not confirm the first message. Check the conversation before sending again.",
            ),
          );
      },
      () => setError(gt("Could not create the chat. Try again.")),
    );
    operation.current.pending = false;
    setBusy(false);
  }
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt("New chat")} onBack={() => navigation.goBack()} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-3 p-4"
      >
        <AppText className="text-foreground-secondary">{gt("Existing projects")}</AppText>
        {selected ? (
          <Pressable disabled={busy} onPress={() => {
            setProjectKey("");
            setEngine("codex");
          }}>
            <AppText className="py-3 text-foreground">
              {selected.workspaceRoot} · {gt("Change project")}
            </AppText>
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
          <AppText className="text-foreground-secondary">
            {gt("Connect to a Mac to choose an existing project.")}
          </AppText>
        )}
        {selected && (
          <>
            {harnessAvailable && (
              <View className="flex-row gap-2">
                {(["codex", "dsh"] as const).map((option) => (
                  <Pressable
                    key={option}
                    accessibilityRole="button"
                    accessibilityState={{ selected: activeEngine === option }}
                    disabled={busy}
                    onPress={() => setEngine(option)}
                    className={`rounded-xl px-3 py-2 ${activeEngine === option ? "bg-subtle-strong" : "bg-input"}`}
                  >
                    <AppText className="text-foreground">
                      {option === "codex" ? "Codex" : "DeepSeek Harness"}
                    </AppText>
                  </Pressable>
                ))}
              </View>
            )}
            <AppTextInput
              accessibilityLabel={gt("First message")}
              placeholder={gt("First message")}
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
              <AppText className="py-3 text-foreground">
                {busy ? gt("Sending…") : gt("Send")}
              </AppText>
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
