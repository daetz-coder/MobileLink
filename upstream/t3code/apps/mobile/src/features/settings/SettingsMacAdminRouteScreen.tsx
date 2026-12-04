import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as SecureStore from "expo-secure-store";
import { useGT } from "gt-react-native";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { StaticScreenProps } from "@react-navigation/native";
import { ActivityIndicator, View } from "react-native";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useRemoteConnectionStatus, useRemoteEnvironmentRuntime, useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { SettingsScreen } from "./components/SettingsScreen";
import type { MacAdminRequest, MacAdminSession } from "./MacAdminTerminal";

const MacAdminTerminal = lazy(() => import("./MacAdminTerminal").then((module) => ({ default: module.MacAdminTerminal })));

type AdminStatus = {
  device: { label: string };
  hostname: string;
  engines: { id: "codex" | "claude"; label: string; available: boolean; managed: boolean }[];
  harnessConfigured: boolean;
  settings: { terminalIdleMinutes: number; scheduledPromptsEnabled: boolean };
  activeSessions?: MacAdminSession[];
};
type Plan = {
  id: string;
  threadId: string;
  text: string;
  dueAt: number;
  status: "scheduled" | "sending" | "sent" | "failed" | "cancelled";
  error: string | null;
};
type Props = StaticScreenProps<{ readonly environmentId?: EnvironmentId; readonly threadId?: string } | undefined>;

export function SettingsMacAdminRouteScreen({ route }: Props) {
  const gt = useGT();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const environments = connectedEnvironments.filter((row) => row.environmentId.startsWith("mobilecodex-") && row.isEnabled);
  const [picked, setPicked] = useState(route.params?.environmentId);
  const environment = environments.find((row) => row.environmentId === picked) ?? environments[0];
  return (
    <SettingsScreen title={gt("Mac administration")}>
      {environment ? (
        <MacAdminHost key={environment.environmentId} environmentId={environment.environmentId}
          initialThread={route.params?.environmentId === environment.environmentId ? route.params?.threadId : undefined}
          hostPicker={environments.length > 1 ? (
            <View className="flex-row flex-wrap gap-2">
              {environments.map((row) => (
                <Button key={row.environmentId} label={row.environmentLabel} size="compact"
                  tone={row.environmentId === environment.environmentId ? "primary" : "secondary"}
                  onPress={() => setPicked(row.environmentId)} />
              ))}
            </View>
          ) : null} />
      ) : <AppText className="p-5 text-foreground-muted">{gt("Connect to a MobileLink Mac first.")}</AppText>}
    </SettingsScreen>
  );
}

const responseError = (status: number, message: string) => Object.assign(new Error(message), { status });
const forbidden = (error: unknown) => error instanceof Error && "status" in error && error.status === 403;

function MacAdminHost({ environmentId, initialThread, hostPicker }: {
  readonly environmentId: EnvironmentId;
  readonly initialThread: string | undefined;
  readonly hostPicker: React.ReactNode;
}) {
  const gt = useGT();
  const connection = useSavedRemoteConnection(environmentId);
  const runtime = useRemoteEnvironmentRuntime(environmentId);
  const base = connection?.httpBaseUrl;
  const bearer = connection?.bearerToken;
  const supported = runtime?.serverConfig?.environment.capabilities.mobileCodexAdmin === true;
  const credentialKey = "mobilelink.admin." + environmentId;
  const [credential, setCredential] = useState<string | null>();
  const [code, setCode] = useState("");
  const [status, setStatus] = useState<AdminStatus>();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [session, setSession] = useState<MacAdminSession>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the separate administrator credential for this host
  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(credentialKey).then(
      (value) => { if (active) setCredential(value); },
      () => { if (active) setCredential(null); },
    );
    return () => { active = false; };
  }, [credentialKey]);

  const request: MacAdminRequest = useCallback(async (path, init) => {
    if (!base || !bearer) throw responseError(0, "");
    const response = await fetch(new URL("/api/mobilecodex/admin" + path, base).href, {
      ...init,
      headers: {
        ...init?.headers,
        Authorization: "Bearer " + bearer,
        ...(credential ? { "X-MobileLink-Admin": credential } : {}),
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "error",
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw responseError(response.status, typeof body?.error === "string" ? body.error : "");
    }
    return response;
  }, [base, bearer, credential]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks this phone's privilege with its paired Mac before showing controls
  useEffect(() => {
    if (!supported || !credential || !base || !bearer) return;
    const controller = new AbortController();
    void Promise.all([request("/status", { signal: controller.signal }), request("/schedules", { signal: controller.signal })])
      .then(async ([host, schedule]) => {
        const [value, list] = await Promise.all([host.json(), schedule.json()]);
        if (!controller.signal.aborted) {
          setStatus(value);
          setPlans(Array.isArray(list?.prompts) ? list.prompts : []);
        }
      }).catch((failure) => {
        if (controller.signal.aborted) return;
        if (forbidden(failure)) {
          setCredential(null);
          void SecureStore.deleteItemAsync(credentialKey).catch(() => {});
        } else {
          setError(gt("Could not connect to the Mac."));
        }
      });
    return () => controller.abort();
  }, [base, bearer, credential, credentialKey, gt, request, supported]);

  function describe(failure: unknown) {
    return failure instanceof Error && "status" in failure && failure.message ? failure.message : gt("Could not complete the Mac operation.");
  }

  async function runOperation(operation: () => Promise<void>) {
    setBusy(true);
    await operation().catch((failure) => {
      setError(describe(failure));
    }).finally(() => {
      setBusy(false);
    });
  }

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    const load = async () => {
      const [host, schedule] = await Promise.all([request("/status"), request("/schedules")]);
      const [value, list] = await Promise.all([host.json(), schedule.json()]);
      setStatus(value);
      setPlans(Array.isArray(list?.prompts) ? list.prompts : []);
      setError("");
    };
    await load().catch((failure) => {
      setError(describe(failure));
      if (forbidden(failure)) {
        setStatus(undefined);
        setCredential(null);
        void SecureStore.deleteItemAsync(credentialKey).catch(() => {});
      }
    }).finally(() => {
      setRefreshing(false);
    });
  }

  async function claim() {
    if (busy || !code.trim()) return;
    setError("");
    await runOperation(async () => {
      const response = await request("/claim", { method: "POST", body: JSON.stringify({ code: code.trim() }) });
      const data = await response.json();
      if (typeof data.token !== "string") throw Error("Missing administrator token");
      await SecureStore.setItemAsync(credentialKey, data.token);
      setCode("");
      setCredential(data.token);
    });
  }

  async function open(path: "/terminal" | "/engine", value: object) {
    if (busy) return;
    setError("");
    await runOperation(async () => {
      const response = await request(path, { method: "POST", body: JSON.stringify(value) });
      setSession(await response.json());
    });
  }

  async function update(patch: Partial<AdminStatus["settings"]>) {
    if (busy) return;
    await runOperation(async () => {
      const response = await request("/settings", { method: "POST", body: JSON.stringify(patch) });
      const settings = (await response.json()) as AdminStatus["settings"];
      setStatus((current) => current ? { ...current, settings } : current);
      setError("");
    });
  }

  return (
    <ScreenScrollView className="flex-1" keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 px-5 pb-12 pt-3">
      {hostPicker}
      {error ? <AppText accessibilityRole="alert" className="text-danger-foreground">{error}</AppText> : null}
      {!supported ? (
        <AppText className="text-foreground-muted">{gt("Update and connect to the MobileLink Mac bridge first.")}</AppText>
      ) : credential === null ? (
        <>
          <AppText className="text-foreground-muted">{gt("Generate a one-time administrator code in the Mac terminal.")}</AppText>
          <AppText selectable className="rounded-xl bg-card p-3 font-mono text-xs text-foreground">node scripts/admin-devices.mjs authorize "My phone"</AppText>
          <AppTextInput accessibilityLabel={gt("Administrator code")} placeholder={gt("Administrator code")}
            value={code} onChangeText={setCode} autoCapitalize="none" autoCorrect={false}
            secureTextEntry editable={!busy} className="rounded-xl border border-border bg-card p-3 text-foreground" />
          <Button label={gt("Authorize this device")} onPress={() => void claim()} disabled={!code.trim()} loading={busy} tone="primary" />
        </>
      ) : credential === undefined || (!status && !error) ? (
        <View className="items-center py-8">
          <ActivityIndicator />
        </View>
      ) : !status ? (
        <Button label={gt("Refresh")} loading={refreshing} onPress={() => void refresh()} disabled={!credential || refreshing} />
      ) : (
        <>
          <View className="gap-2">
            <AppText textRole="headline" className="font-t3-bold text-foreground">{status.hostname}</AppText>
            <AppText className="text-foreground-muted">{gt("Authorized device")} · {status.device.label}</AppText>
            <View className="flex-row flex-wrap gap-2">
              <Button label={gt("Open Mac terminal")} icon="terminal" onPress={() => void open("/terminal", { threadId: initialThread })} disabled={busy} tone="primary" />
              <Button label={gt("Refresh")} loading={refreshing} disabled={refreshing} onPress={() => void refresh()} />
            </View>
            {status.activeSessions?.map((item) => (
              <Button key={item.id} label={item.label} onPress={() => setSession(item)} />
            ))}
          </View>
          <AppText textRole="headline" className="font-t3-bold text-foreground">{gt("Engines")}</AppText>
          {status.engines.map((engine) => (
            <View key={engine.id} className="gap-2 rounded-2xl bg-card p-4">
              <AppText className="font-t3-medium text-foreground">{engine.label}</AppText>
              <AppText className="text-foreground-muted">{engine.available ? gt("Installed") : gt("Not installed")}</AppText>
              <View className="flex-row flex-wrap gap-2">
                <Button label={engine.managed ? gt("Update CLI") : gt("Install CLI")} size="compact" disabled={busy}
                  onPress={() => void open("/engine", { engine: engine.id, action: "install" })} />
                {engine.available ? <Button label={gt("Sign in")} size="compact" disabled={busy}
                  onPress={() => void open("/engine", { engine: engine.id, action: "login" })} /> : null}
                {engine.managed ? <Button label={gt("Remove MobileLink installation")} size="compact" tone="danger" disabled={busy}
                  onPress={() => Dialog.confirm({ title: gt("Remove MobileLink installation?"), confirmText: gt("Remove"), cancelText: gt("Cancel"),
                    onConfirm: () => open("/engine", { engine: engine.id, action: "remove" }) })} /> : null}
              </View>
            </View>
          ))}
          <AppText className="text-foreground-muted">DeepSeek Harness · {status.harnessConfigured ? gt("Configured on Mac") : gt("Manage on Mac")}</AppText>
          <AppText textRole="headline" className="font-t3-bold text-foreground">{gt("Mac bridge settings")}</AppText>
          <View className="gap-2 rounded-2xl bg-card p-4">
            <AppText className="text-foreground">{gt("Terminal idle timeout")}</AppText>
            <View className="flex-row flex-wrap gap-2">
              {[5, 20, 60].map((minutes) => (
                <Button key={minutes} label={gt("{minutes} min", { minutes })} size="compact"
                  tone={minutes === status.settings.terminalIdleMinutes ? "primary" : "secondary"}
                  disabled={busy} onPress={() => void update({ terminalIdleMinutes: minutes })} />
              ))}
            </View>
            <Button label={status.settings.scheduledPromptsEnabled ? gt("Pause scheduled prompts") : gt("Resume scheduled prompts")}
              size="compact" disabled={busy} onPress={() => void update({ scheduledPromptsEnabled: !status.settings.scheduledPromptsEnabled })} />
          </View>
          <SchedulePrompts environmentId={environmentId} initialThread={initialThread} plans={plans} request={request}
            refresh={refresh} onError={(failure) => setError(describe(failure))} />
        </>
      )}
      {session ? (
        <Suspense fallback={null}>
          <MacAdminTerminal key={session.id} session={session} request={request}
            onClose={() => { setSession(undefined); void refresh(); }} />
        </Suspense>
      ) : null}
    </ScreenScrollView>
  );
}

function dueTime(value: string) {
  const match = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)$/.exec(value.trim());
  if (!match) return NaN;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const min = Number(match[5]);
  const date = new Date(y, m - 1, d, h, min);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d &&
    date.getHours() === h && date.getMinutes() === min ? date.getTime() : NaN;
}

function SchedulePrompts({ environmentId, initialThread, plans, request, refresh, onError }: {
  readonly environmentId: EnvironmentId;
  readonly initialThread: string | undefined;
  readonly plans: Plan[];
  readonly request: MacAdminRequest;
  readonly refresh: () => Promise<void>;
  readonly onError: (value: unknown) => void;
}) {
  const gt = useGT();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom)
    .filter((thread) => thread.environmentId === environmentId && !thread.archivedAt && !thread.deletedAt);
  const [query, setQuery] = useState("");
  const [threadId, setThread] = useState<string | undefined>(initialThread);
  const [text, setText] = useState("");
  const [time, setTime] = useState("");
  const [sending, setSending] = useState(false);
  const [cancellingId, setCancellingId] = useState<string>();
  const selected = threads.find((thread) => thread.id === threadId);
  const dueAt = dueTime(time);
  const validDate = Number.isFinite(dueAt) && dueAt > Date.now();
  const planStatus = { scheduled: gt("Scheduled"), sending: gt("Sending…"), sent: gt("Sent"), failed: gt("Failed"), cancelled: gt("Cancelled") };
  const matches = query.trim() ? threads.filter((thread) => thread.title.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 8) : [];
  async function submit() {
    if (!selected || !text.trim() || !validDate || sending) return;
    setSending(true);
    const send = async () => {
      await request("/schedules", { method: "POST", body: JSON.stringify({ threadId, text, dueAt }) });
      setText("");
      setTime("");
      await refresh();
    };
    await send().catch(onError).finally(() => {
      setSending(false);
    });
  }
  return (
    <View className="gap-3">
      <AppText textRole="headline" className="font-t3-bold text-foreground">{gt("Scheduled prompts")}</AppText>
      {selected ? (
        <Button label={selected.title} size="compact" onPress={() => setThread(undefined)} />
      ) : (
        <>
          <AppTextInput accessibilityLabel={gt("Find a chat")} placeholder={gt("Find a chat")} value={query} onChangeText={setQuery}
            className="rounded-xl border border-border bg-card p-3 text-foreground" />
          {matches.map((thread) => (
            <Button key={thread.id} label={thread.title} size="compact" onPress={() => setThread(thread.id)} />
          ))}
        </>
      )}
      <AppTextInput accessibilityLabel={gt("Prompt")} placeholder={gt("Prompt")} value={text} onChangeText={setText}
        multiline className="min-h-16 rounded-xl border border-border bg-card p-3 text-foreground" />
      <AppTextInput accessibilityLabel={gt("Run at local time")} placeholder="YYYY-MM-DD HH:mm" value={time} onChangeText={setTime}
        autoCorrect={false} className="rounded-xl border border-border bg-card p-3 text-foreground" />
      {time.trim().length > 0 && !validDate ? (
        <AppText textRole="footnote" className="text-danger-foreground">YYYY-MM-DD HH:mm</AppText>
      ) : null}
      <Button label={gt("Schedule prompt")} tone="primary" loading={sending} onPress={() => void submit()}
        disabled={!selected || !text.trim() || !validDate} />
      {plans.map((plan) => (
        <View key={plan.id} className="gap-2 rounded-2xl bg-card p-4">
          <AppText numberOfLines={3} className="text-foreground">{plan.text}</AppText>
          <AppText className="text-foreground-muted">{new Date(plan.dueAt).toLocaleString()} · {planStatus[plan.status]}</AppText>
          {plan.error ? <AppText className="text-danger-foreground">{plan.error}</AppText> : null}
          {plan.status === "scheduled" ? <Button label={gt("Cancel scheduled prompt")} size="compact" tone="text"
            loading={cancellingId === plan.id} disabled={cancellingId !== undefined}
            onPress={() => Dialog.confirm({
              title: gt("Cancel scheduled prompt"),
              confirmText: gt("Cancel scheduled prompt"),
              cancelText: gt("Cancel"),
              onConfirm: async () => {
                setCancellingId(plan.id);
                await request("/schedules/" + encodeURIComponent(plan.id), { method: "DELETE" })
                  .then(refresh)
                  .catch(onError)
                  .finally(() => setCancellingId(undefined));
              },
            })} /> : null}
        </View>
      ))}
    </View>
  );
}
