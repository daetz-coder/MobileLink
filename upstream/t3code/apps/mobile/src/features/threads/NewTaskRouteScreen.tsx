import type { RuntimeMode } from "@t3tools/contracts";
import { runtimeModeChoicesForSupportedModes } from "./thread-settings-options";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useRef, useState, type ReactNode } from "react";
import { Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListRowLayout, type ListRowContentProps } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { uuidv4 } from "../../lib/uuid";
import { scopedProjectKey } from "../../lib/scopedEntities";

type ChatEngine = "codex" | "claude" | "antigravity" | "gemini";
type DesktopChat = { id: string; title: string };
type Picker = "desktop" | "project" | "provider" | "model" | "effort" | "runtime";

type Choice = ListRowContentProps & {
  readonly key: string;
  readonly selected: boolean;
  readonly select: () => void;
};

const groupClassName = "overflow-hidden rounded-2xl border-continuous bg-card dark:bg-grouped-card";

function SettingRow(props: ListRowContentProps & { readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.detail ?? props.description].filter(Boolean).join(", ")}
      disabled={props.disabled}
      onPress={props.onPress}
      className="active:bg-row-hover"
    >
      <ListRowLayout
        {...props}
        accessory={
          <SymbolView
            name="chevron.right"
            size={13}
            weight="semibold"
            tintColorClassName="accent-chevron"
          />
        }
      />
    </Pressable>
  );
}

function RowSeparator() {
  return <View className="ml-4 bg-border-subtle" style={{ height: StyleSheet.hairlineWidth }} />;
}

function PickerSheet(props: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const list = (
    <ScrollView
      nestedScrollEnabled
      className={Platform.OS === "ios" ? "flex-1" : "grow-0 shrink"}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="w-full max-w-[600px] self-center px-5 pb-8 pt-3"
    >
      {props.children}
    </ScrollView>
  );
  if (Platform.OS === "ios") {
    return (
      <Sheet title={props.title} onClose={props.onClose}>
        {list}
      </Sheet>
    );
  }
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onClose}>
      <View className="flex-1 justify-end">
        <Pressable
          importantForAccessibility="no"
          className="absolute inset-0 bg-black/40"
          onPress={props.onClose}
        />
        <View
          accessibilityViewIsModal
          style={{ paddingBottom: insets.bottom }}
          className="max-h-[82%] overflow-hidden rounded-t-[28px] bg-screen"
        >
          <View className="flex-row items-center justify-between gap-3 px-5 pb-1 pt-3">
            <AppText textRole="headline" className="shrink">
              {props.title}
            </AppText>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Close {title}", { title: props.title })}
              onPress={props.onClose}
              className="size-11 items-center justify-center rounded-full bg-grouped-card"
            >
              <SymbolView
                name="xmark"
                size={15}
                weight="semibold"
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>
          </View>
          {list}
        </View>
      </View>
    </Modal>
  );
}

const engineLabels: Record<ChatEngine, string> = {
  codex: "Codex",
  claude: "Claude Code",
  gemini: "Gemini Desktop",
  antigravity: "Antigravity",
};
const providerIds = {
  codex: "codex",
  claude: "claudeAgent",
  gemini: "gemini",
  antigravity: "antigravity",
} as const;

async function createDesktopThread(
  baseUrl: string,
  token: string,
  projectId: string,
  text: string,
  requestId: string,
  engine: ChatEngine,
  model: string | undefined,
  effort: string | undefined,
  runtimeMode: RuntimeMode | undefined,
  reviewSource?: string,
  desktopId?: string,
): Promise<{ threadId: string; warning?: string }> {
  const response = await fetch(new URL("/api/mobilecodex/threads", baseUrl).href, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      projectId,
      text,
      requestId,
      model,
      effort,
      runtimeMode,
      reviewSource,
      desktopId,
      ...(engine !== "codex" ? { engine } : {}),
    }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.threadId !== "string")
    throw new Error(result?.error || "Could not create the chat.");
  return result;
}

async function fetchGeminiDesktopChats(
  baseUrl: string,
  token: string,
): Promise<{
  readonly chats: DesktopChat[];
  readonly model?: string;
  readonly busy?: boolean;
  readonly usage?: { readonly session?: number; readonly weekly?: number };
}> {
  const response = await fetch(new URL("/api/mobilecodex/gemini/chats", baseUrl).href, {
    headers: { Authorization: "Bearer " + token },
  });
  const body = await response.json();
  if (!response.ok || !Array.isArray(body.chats)) {
    throw new Error(body.error || "Gemini Desktop unavailable");
  }
  return body;
}

type ReviewDraft = { readonly text: string; readonly engine: ChatEngine; readonly source: string };

export function NewTaskProjectRouteScreen({
  route,
}: StaticScreenProps<{ readonly projectKey: string; readonly review?: ReviewDraft } | undefined>) {
  return <NewTaskRouteScreen folderProjectKey={route.params?.projectKey} review={route.params?.review} />;
}

export function NewTaskRouteScreen({ folderProjectKey, review }: {
  readonly folderProjectKey?: string;
  readonly review?: ReviewDraft;
}) {
  const gt = useGT();
  const messages = useMessages();
  const zh = useLocale().startsWith("zh");
  const [desktopInfo, setDesktopInfo] = useState("");
  const [desktopChat, setDesktopChat] = useState<DesktopChat>();
  const [desktopChats, setDesktopChats] = useState<DesktopChat[]>([]);
  const projects = useProjects();
  const navigation = useNavigation();
  const [pickedProjectKey, setProjectKey] = useState("");
  const projectKey = folderProjectKey ?? pickedProjectKey;
  const [engine, setEngine] = useState<ChatEngine>(review?.engine ?? "codex");
  const [pickedModel, setModel] = useState<string>();
  const [pickedMode, setMode] = useState<RuntimeMode>();
  const [pickedEffort, setEffort] = useState<string>();
  const [picker, setPicker] = useState<Picker | null>(null);
  const [text, setText] = useState(review?.text ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<{ environmentId: string; threadId: string }>();
  const operation = useRef({ signature: "", id: "", pending: false });
  const selected = projects.find((p) => scopedProjectKey(p.environmentId, p.id) === projectKey);
  const connection = useSavedRemoteConnection(selected?.environmentId ?? null);
  const config = useEnvironmentServerConfig(selected?.environmentId ?? null);
  const capabilities = config?.environment.capabilities;
  const engines: ChatEngine[] = ["codex"];
  if (capabilities?.claudeChats) engines.push("claude");
  if (capabilities?.antigravityChats) engines.push("antigravity");
  if (capabilities?.geminiChats) engines.push("gemini");
  const activeEngine = engines.includes(engine) ? engine : "codex";
  const desktopId = activeEngine === "gemini" ? desktopChat?.id : undefined;
  async function chooseDesktopChat() {
    if (!connection?.bearerToken || busy) return;
    setBusy(true);
    setError("");
    await fetchGeminiDesktopChats(connection.httpBaseUrl, connection.bearerToken).then(
      (body) => {
        setDesktopInfo(
          [
            body.model,
            body.busy ? (zh ? "正在生成" : "Generating") : "",
            typeof body.usage?.session === "number"
              ? (zh ? "当前用量 " : "Session ") + body.usage.session + "%"
              : "",
            typeof body.usage?.weekly === "number"
              ? (zh ? "每周用量 " : "Weekly ") + body.usage.weekly + "%"
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
        );
        setDesktopChats(body.chats);
        openPicker("desktop");
      },
      (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Gemini Desktop unavailable");
      },
    );
    setBusy(false);
  }
  const provider = config?.providers?.find((entry) => entry.instanceId === providerIds[activeEngine]);
  const models = provider?.models ?? [];
  const modes = capabilities?.threadRuntimeModes && activeEngine !== "gemini"
    ? runtimeModeChoicesForSupportedModes(provider?.supportedRuntimeModes)
    : [];
  const defaultMode = activeEngine === "antigravity" ? "approval-required" : undefined;
  const mode = modes.find((entry) => entry.mode === (pickedMode ?? defaultMode));
  const runtimeMode = mode?.mode;
  const model = models.find((option) => option.slug === pickedModel);
  const defaultModel = models.find((option) => option.isDefault);
  const modelLabel = model?.name ?? defaultModel?.name ?? gt("Default");
  const reasoning = (model ?? defaultModel)?.capabilities?.optionDescriptors?.find(
    (option) => option.type === "select" && option.role === "reasoning",
  );
  const efforts = reasoning?.type === "select" ? reasoning.options : [];
  const effort = efforts.find((option) => option.id === pickedEffort)?.id;
  const effectiveModel = model?.slug ?? (effort ? defaultModel?.slug : undefined);
  const defaultEffort = efforts.find((option) => option.isDefault);
  function pickEngine(option: ChatEngine) {
    setDesktopInfo("");
    setDesktopChat(undefined);
    setEngine(option);
    setMode(undefined);
    setModel(undefined);
    setEffort(undefined);
  }
  async function submit() {
    if (unconfirmed || !selected || !connection?.bearerToken || (!text.trim() && !desktopId) || operation.current.pending) return;
    if ((pickedModel && !model) || (pickedEffort && !effort) || (pickedMode && !runtimeMode) || activeEngine !== engine) {
      setError(gt("Model unavailable"));
      return;
    }
    const signature = JSON.stringify([projectKey, activeEngine, desktopId, text, effectiveModel, effort, runtimeMode]);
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
      effectiveModel,
      effort,
      runtimeMode,
      review?.source,
      desktopId,
    ).then(
      (result) => {
        if (result.warning) {
          setUnconfirmed({ environmentId: selected.environmentId, threadId: result.threadId });
          setError((zh ? "首条消息未确认，请复制原文并打开会话核对。" :
            "First message unconfirmed. Copy your text and check the chat before resending.") + " " + result.warning);
          return;
        }
        navigation.dispatch(
          StackActions.replace("Thread", {
            environmentId: selected.environmentId,
            threadId: result.threadId,
          }),
        );
      },
      (cause: unknown) => setError(
        cause instanceof Error && cause.message ? cause.message : gt("Could not create the chat. Try again."),
      ),
    );
    operation.current.pending = false;
    setBusy(false);
  }
  const labels = {
    desktop: zh ? "桌面对话" : "Desktop chat",
    project: gt("Project"),
    provider: gt("Provider"),
    model: gt("Model"),
    effort: gt("Reasoning effort"),
    runtime: gt("Runtime", { $context: "agent permission mode setting" }),
  };
  const defaultLabel = gt("Default");
  const defaultEffortLabel = defaultEffort
    ? `${defaultLabel} · ${defaultEffort.label}`
    : defaultLabel;
  const canSend = Boolean(!unconfirmed && selected && connection?.bearerToken && (text.trim() || desktopId) && !busy);

  function openPicker(field: Picker) {
    Keyboard.dismiss();
    setPicker(field);
  }

  let choices: Choice[] = [];
  switch (picker) {
    case "desktop":
      choices = [
        { key: "new", label: gt("New chat"), description: desktopInfo, selected: !desktopId, select: () => setDesktopChat(undefined) },
        ...desktopChats.map(chat => ({
          key: chat.id, label: chat.title, description: chat.id.slice(-8),
          selected: chat.id === desktopId, select: () => setDesktopChat(chat),
        })),
      ];
      break;
    case "project":
      choices = projects.map((project) => {
        const key = scopedProjectKey(project.environmentId, project.id);
        return {
          key,
          label: project.title,
          description: project.workspaceRoot,
          selected: key === projectKey,
          select: () => {
            if (key === projectKey) return;
            setProjectKey(key);
            pickEngine("codex");
          },
        };
      });
      break;
    case "provider":
      choices = engines.map((option) => ({
        key: option,
        label: engineLabels[option],
        selected: option === activeEngine,
        leading: <ProviderIcon provider={providerIds[option]} size={19} />,
        select: () => {
          if (option !== engine) pickEngine(option);
        },
      }));
      break;
    case "model":
      choices = [
        { slug: undefined, name: defaultLabel, subProvider: undefined },
        ...models.filter((entry) => entry.slug !== "default" || !entry.isDefault),
      ].map(
        (option) => ({
          key: option.slug ?? "",
          label: option.name,
          description: option.subProvider,
          selected: option.slug === model?.slug,
          select: () => {
            if (option.slug === pickedModel) return;
            setModel(option.slug);
            setEffort(undefined);
          },
        }),
      );
      break;
    case "runtime":
      choices = [
        ...(defaultMode ? [] : [
          { key: "", label: defaultLabel, selected: !mode, select: () => setMode(undefined) },
        ]),
        ...modes.map((entry) => ({
          key: entry.mode,
          label: messages(entry.label),
          description: messages(entry.description),
          selected: entry.mode === runtimeMode,
          select: () => setMode(entry.mode),
        })),
      ];
      break;
    case "effort":
      choices = [{ id: undefined, label: defaultEffortLabel }, ...efforts].map((option) => ({
        key: option.id ?? "",
        label: option.label,
        selected: option.id === effort,
        select: () => setEffort(option.id),
      }));
      break;
  }

  return (
    <View className="flex-1 bg-grouped-card dark:bg-screen">
      <AppBar title={gt("New chat")} onBack={() => navigation.goBack()} hideBottomBorder />
      <ScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="w-full max-w-[600px] self-center gap-5 px-5 pb-8 pt-5"
      >
        <View className={groupClassName}>
          {folderProjectKey ? (
            <ListRowLayout
              icon="folder.fill"
              label={selected?.title ?? gt("This project is no longer available.")}
              description={selected?.workspaceRoot}
            />
          ) : (
            <SettingRow
              icon="folder.fill"
              label={labels.project}
              detail={selected?.title ?? gt("Choose project")}
              disabled={busy || !projects.length}
              onPress={() => openPicker("project")}
            />
          )}
        </View>
        {!folderProjectKey && !projects.length && (
          <AppText textRole="footnote" className="px-4 text-foreground-muted">
            {gt("Connect to a Mac to choose an existing project.")}
          </AppText>
        )}
        {selected && (
          <>
            <View className={groupClassName}>
              {engines.length > 1 ? (
                <SettingRow
                  label={labels.provider}
                  detail={engineLabels[activeEngine]}
                  disabled={busy}
                  onPress={() => openPicker("provider")}
                />
              ) : (
                <ListRowLayout label={labels.provider} detail={engineLabels[activeEngine]} />
              )}
              {activeEngine === "gemini" && (
                <>
                  <RowSeparator />
                  <SettingRow
                    label={labels.desktop}
                    detail={desktopChat?.title ?? gt("New chat")}
                    description={zh ? "仅导入可见记录。留空消息可直接打开。" : "Visible history only. Leave the message blank to open."}
                    disabled={busy}
                    onPress={() => void chooseDesktopChat()}
                  />
                </>
              )}
              {modes.length > 0 && (
                <>
                  <RowSeparator />
                  <SettingRow
                    label={labels.runtime}
                    detail={mode ? messages(mode.label) : defaultLabel}
                    disabled={busy}
                    onPress={() => openPicker("runtime")}
                  />
                </>
              )}
              {models.length > 0 && (
                <>
                  <RowSeparator />
                  <SettingRow
                    label={labels.model}
                    {...(modelLabel.length > 14 ? { description: modelLabel } : { detail: modelLabel })}
                    disabled={busy}
                    onPress={() => openPicker("model")}
                  />
                </>
              )}
              {efforts.length > 0 && (
                <>
                  <RowSeparator />
                  <SettingRow
                    label={labels.effort}
                    detail={
                      efforts.find((option) => option.id === effort)?.label ?? defaultEffortLabel
                    }
                    disabled={busy}
                    onPress={() => openPicker("effort")}
                  />
                </>
              )}
            </View>
            <View className={groupClassName}>
              <AppTextInput
                accessibilityLabel={gt("First message")}
                placeholder={gt("First message")}
                multiline
                value={text}
                editable={!busy}
                onChangeText={setText}
                textAlignVertical="top"
                className="min-h-[120px] max-h-[260px] rounded-none border-0 bg-transparent px-4 pt-4 text-foreground"
              />
              <View className="flex-row justify-end px-3 pb-3">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={busy ? gt("Sending…") : desktopId && !text.trim() ? gt("Open") : gt("Send")}
                  accessibilityState={{ disabled: !canSend, busy }}
                  disabled={!canSend}
                  onPress={submit}
                  className={`size-11 items-center justify-center rounded-full ${canSend ? "bg-primary active:opacity-70" : "bg-grouped-card"}`}
                >
                  {busy ? (
                    <AppActivityIndicator colorClassName="accent-primary-text" />
                  ) : (
                    <SymbolView
                      name="arrow.up"
                      size={21}
                      weight="semibold"
                      tintColorClassName={
                        canSend ? "accent-primary-foreground" : "accent-foreground-muted"
                      }
                    />
                  )}
                </Pressable>
              </View>
            </View>
          </>
        )}
        {unconfirmed && (
          <Pressable accessibilityRole="button" className="p-4" onPress={() =>
            navigation.dispatch(StackActions.push("Thread", unconfirmed))}>
            <AppText className="text-primary">{zh ? "打开已创建的会话核对" : "Check the created chat"}</AppText>
          </Pressable>
        )}
        {!!error && (
          <AppText accessibilityRole="alert" className="px-4 text-destructive">
            {error}
          </AppText>
        )}
      </ScrollView>
      {picker && (
        <PickerSheet title={labels[picker]} onClose={() => setPicker(null)}>
          <ListSection>
            {choices.map(({ key, select, selected: checked, ...row }, index) => (
              <View key={key}>
                {index > 0 && <RowSeparator />}
                <Pressable
                  accessibilityRole="radio"
                  accessibilityLabel={[row.label, row.description].filter(Boolean).join(", ")}
                  accessibilityState={{ checked }}
                  className="active:bg-subtle"
                  onPress={() => {
                    select();
                    setPicker(null);
                  }}
                >
                  <ListRowLayout
                    {...row}
                    accessory={
                      <View className="size-5 items-center justify-center">
                        {checked && (
                          <SymbolView
                            name="checkmark"
                            size={16}
                            weight="semibold"
                            tintColorClassName="accent-primary-text"
                          />
                        )}
                      </View>
                    }
                  />
                </Pressable>
              </View>
            ))}
          </ListSection>
        </PickerSheet>
      )}
    </View>
  );
}
