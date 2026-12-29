import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Haptics from "expo-haptics";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { isHttpsIpAddress } from "@t3tools/shared/hostClassification";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/Button";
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

function validateRoute(url: string, mode: RouteMode) {
  try {
    const target = safePairingTarget(url);
    return mode === "relay" && !isHttpsIpAddress(target.httpBaseUrl) ? "ip" : null;
  } catch {
    return "address";
  }
}

const localForward = "http://127.0.0.1:3773";
const routeModes = {
  relay: msg("IP HTTPS"),
  private: msg("Private HTTPS"),
  ssh: msg("SSH tunnel"),
} as const;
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
  const messages = useMessages();
  const { onConnectPress } = useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [initialPairing] = useState(() => parsePairingUrl(routePairingUrl));
  const initialHost = linked?.host ?? initialPairing.host;
  const initialMode =
    initialHost === localForward
      ? "ssh"
      : !initialHost || isHttpsIpAddress(initialHost)
        ? "relay"
        : "private";
  const [mode, setMode] = useState<RouteMode>(initialMode);
  const [relayInput, setRelayInput] = useState(initialMode === "relay" ? initialHost : "");
  const [privateHost, setPrivateHost] = useState(initialMode === "private" ? initialHost : "");
  const hostInput = mode === "relay" ? relayInput : mode === "ssh" ? localForward : privateHost;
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

  const connectDisabled = connecting || !hostInput.trim() || !codeInput.trim();

  const clearError = () => {
    setSubmitError(null);
    setOwnAttempt(true);
  };

  const handleHostChange = (value: string) => {
    const pairing = parsePairingUrl(value);
    const nextHost = pairing.code ? pairing.host : value;
    if (mode === "relay") {
      setRelayInput(nextHost);
    } else {
      setPrivateHost(nextHost);
    }
    if (pairing.code) {
      setCodeInput(pairing.code);
    }
    clearError();
  };

  const handleCodeChange = (value: string) => {
    setCodeInput(value);
    clearError();
  };

  const handleSubmit = async () => {
    const pairingUrl = buildPairingUrl(hostInput, codeInput);
    const issue = validateRoute(pairingUrl, mode);
    if (issue) {
      setSubmitError(issue === "ip" ? gt("Use an HTTPS IP address for this route.") :
        gt("Check the address. Use HTTPS, or the local address for an SSH tunnel."));
      return;
    }
    setOwnAttempt(true);
    setSubmitError(null);
    setIsSubmitting(true);
    const outcome = await onConnectPress(pairingUrl, routeFor);
    setIsSubmitting(false);
    if (outcome.error) {
      const title =
        outcome.step === "address"
          ? gt("Check the address")
          : outcome.step === "code"
            ? gt("Check the pairing code")
            : outcome.step === "host"
              ? gt("Check the Mac and connection route")
              : gt("Connection failed");
      setSubmitError(`${title} · ${outcome.error}`);
    }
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

  const addLabel = routeFor ? gt("Add route") : gt("Add environment");
  const connectLabel = routeFor ? gt("Add route") : gt("Connect");
  return (
    <SettingsScreen
      title={linked ? gt("Connect to {environment}", { environment: linked.label }) : addLabel}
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
                  {messages(routeModes[key])}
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
                editable={mode !== "ssh" && !connecting}
                placeholder={
                  mode === "relay"
                    ? "https://192.0.2.1:33080"
                    : "https://mac.example.ts.net:8443"
                }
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
                  ? gt(
                      "Verify the Mac host fingerprint in your phone’s SSH client, forward 127.0.0.1:3773 to the same address on the Mac, then enter the Mac pairing code.",
                    )
                  : mode === "private"
                    ? gt(
                        "Enter the Mac’s private HTTPS address. With Tailscale, both devices must join the same tailnet. On the same Wi-Fi, an HTTPS proxy with a trusted certificate also works.",
                      )
                    : gt(
                        "Enter the HTTPS IP address and port. The address is saved on this device. Find the code at ~/.mobilelink/pairing-key on the Mac.",
                      ))}
            </Text>
          </View>
          <Button
            label={connectLabel}
            fullWidth
            tone="primary"
            disabled={connectDisabled}
            loading={connecting}
            onPress={() => void handleSubmit()}
          />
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
