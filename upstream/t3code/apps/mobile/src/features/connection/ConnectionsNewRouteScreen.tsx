import { useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Haptics from "expo-haptics";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { buildPairingUrl, parsePairingUrl, safePairingTarget } from "./pairing";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  autoConnectReport,
  devAutoConnectAttemptAtom,
  pairingLinksAllowed,
} from "./devAutoConnect";
import { linkedEnvironmentPrefillAtom } from "./linkedEnvironmentPrefill";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";

import { mobileCodexRelay as relayHost } from "./mobilecodex-routes";
const localForward = "http://127.0.0.1:3773";
const routeModes = { relay: "阿里云", private: "私网 HTTPS", ssh: "SSH 隧道" } as const;
type RouteMode = keyof typeof routeModes;

type ConnectionsNewRouteParams = {
  readonly mode?: string;
  readonly pairingUrl?: string;
  readonly autoConnect?: string;
  readonly routeFor?: EnvironmentId;
  /** A linked machine this app chose to pair with; its details come from app state, never the link. */
  readonly linked?: string;
};

export function ConnectionsNewRouteScreen({
  route,
}: StaticScreenProps<ConnectionsNewRouteParams | undefined>) {
  const params = route.params ?? {};
  // Store builds ignore the prefill so a link can never supply an attacker-chosen host and token.
  const routePairingUrl = pairingLinksAllowed() ? (params.pairingUrl?.trim() ?? "") : "";
  const known = useAtomValue(linkedEnvironmentPrefillAtom);
  const linked = known !== null && known.environmentId === params.linked ? known : null;
  // A new prefill link replaces whatever the form held.
  return (
    <PairingForm
      key={`${routePairingUrl}:${linked?.environmentId ?? ""}`}
      routePairingUrl={routePairingUrl}
      routeFor={params.routeFor ?? linked?.environmentId}
      linked={linked}
    />
  );
}

function PairingForm({
  routePairingUrl,
  routeFor,
  linked,
}: {
  readonly routePairingUrl: string;
  readonly routeFor: EnvironmentId | undefined;
  readonly linked: { readonly label: string; readonly host: string | null } | null;
}) {
  const gt = useGT();
  const { onConnectPress } = useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [initialPairing] = useState(() => parsePairingUrl(routePairingUrl));
  const initialHost = linked?.host ?? initialPairing.host;
  const [mode, setMode] = useState<RouteMode>(
    initialHost === localForward
      ? "ssh"
      : initialHost && initialHost !== relayHost
        ? "private"
        : "relay",
  );
  const [privateHost, setPrivateHost] = useState(
    initialHost === relayHost || initialHost === localForward ? "" : initialHost,
  );
  const hostInput = mode === "relay" ? relayHost : mode === "ssh" ? localForward : privateHost;
  const [codeInput, setCodeInput] = useState(
    initialHost === initialPairing.host ? initialPairing.code : "",
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // The user's own edit or submit dismisses the dev auto-connect report.
  const [ownAttempt, setOwnAttempt] = useState(false);
  const autoConnect = autoConnectReport(
    useAtomValue(devAutoConnectAttemptAtom),
    routePairingUrl,
    ownAttempt,
  );
  const connecting = isSubmitting || autoConnect.connecting;
  const pairingConnectionError = submitError ?? autoConnect.error;
  const headerIconColor = useUniwindTheme()["--color-icon"];

  const connectDisabled = connecting || !hostInput.trim() || !codeInput.trim();

  const clearError = () => {
    setSubmitError(null);
    setOwnAttempt(true);
  };

  const handleHostChange = (value: string) => {
    const pairing = parsePairingUrl(value);
    if (pairing.code) {
      setPrivateHost(pairing.host);
      setCodeInput(pairing.code);
    } else {
      setPrivateHost(value);
    }
    clearError();
  };

  const handleCodeChange = (value: string) => {
    setCodeInput(value);
    clearError();
  };

  const handleSubmit = async () => {
    const pairingUrl = buildPairingUrl(hostInput, codeInput);
    try {
      safePairingTarget(pairingUrl);
    } catch {
      setSubmitError("请输入受信任的 HTTPS 地址。SSH 转发请使用本机回环地址。");
      return;
    }
    setOwnAttempt(true);
    setSubmitError(null);
    setIsSubmitting(true);
    const outcome = await onConnectPress(pairingUrl, routeFor);
    setIsSubmitting(false);
    setSubmitError(outcome.error);
    void Haptics.notificationAsync(
      outcome.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (outcome.ok) {
      // Replacing with Home would nest it inside any sheet below; return to the opener.
      if (!navigation.canGoBack()) {
        navigation.dispatch(StackActions.replace("Home"));
      } else {
        // Added from the Settings list, the new environment shows on Environments.
        leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
      }
    }
  };

  return (
    <SettingsScreen
      title={
        linked
          ? gt("Connect to {environment}", { environment: linked.label })
          : gt("Add environment")
      }
      actions={[
        {
          accessibilityLabel: connecting
            ? gt("Connecting", { $context: "connection status" })
            : gt("Add environment"),
          loading: connecting,
          icon: "checkmark",
          tintColor: headerIconColor,
          disabled: connectDisabled,
          onPress: () => {
            void handleSubmit();
          },
        },
      ]}
    >
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          <View className="flex-row gap-2" accessibilityRole="tablist">
            {(Object.keys(routeModes) as RouteMode[]).map((key) => (
              <Pressable
                key={key}
                disabled={connecting}
                accessibilityRole="tab"
                accessibilityState={{ selected: mode === key }}
                onPress={() => {
                  if (mode !== key) {
                    setMode(key);
                    setCodeInput("");
                    clearError();
                  }
                }}
                className={cn(
                  "flex-1 rounded-xl py-3 items-center",
                  mode === key ? "bg-primary" : "bg-grouped-card",
                )}
              >
                <Text className={mode === key ? "text-primary-foreground" : "text-foreground"}>
                  {routeModes[key]}
                </Text>
              </Pressable>
            ))}
          </View>
          <View collapsable={false} className="gap-2">
            <View
              collapsable={false}
              className={cn(
                "overflow-hidden rounded-[26px] border-continuous border bg-grouped-card",
                pairingConnectionError ? "border-danger-foreground" : "border-transparent",
              )}
            >
              <PairingInputRow
                label={gt("Address")}
                keyboardType="url"
                editable={mode === "private" && !connecting}
                placeholder="https://mac.example.ts.net:8443"
                value={hostInput}
                onChangeText={handleHostChange}
              />
              <View className="ml-4 border-t border-border-subtle" />
              <PairingInputRow
                label={gt("Code", { $context: "pairing code field" })}
                placeholder={gt("Pairing code")}
                returnKeyType="go"
                secureTextEntry
                editable={!connecting}
                value={codeInput}
                onChangeText={handleCodeChange}
                onSubmitEditing={() => {
                  if (!connectDisabled) void handleSubmit();
                }}
              />
            </View>
            <Text
              accessibilityLiveRegion="polite"
              className={cn(
                "px-4 text-sm leading-normal",
                pairingConnectionError ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {pairingConnectionError ??
                (mode === "ssh"
                  ? "先在手机 SSH 客户端验证 Mac 的主机指纹，将手机 127.0.0.1:3773 转发至 Mac 的 127.0.0.1:3773，再输入 Mac 配对码。"
                  : mode === "private"
                    ? "输入 Mac 的私网 HTTPS 地址。Tailscale 连接需两台设备加入同一私网；同一 Wi-Fi 也可使用带受信证书的 HTTPS 代理。"
                    : "通过阿里云 HTTPS 连接 Mac，服务器优先使用 frp 隧道。配对码保存在 Mac 的 ~/.mobilecodex/pairing-key。")}
            </Text>
          </View>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

function PairingInputRow({
  label,
  ...inputProps
}: Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="w-20 text-base leading-[23px] text-foreground-muted"
      >
        {label}
      </Text>
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        lineBreakModeIOS="middle"
        textAlignVertical="center"
        className="min-h-[48px] flex-1 self-stretch rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}
