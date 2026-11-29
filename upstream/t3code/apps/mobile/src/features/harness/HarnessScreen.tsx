import { msg, useGT, useMessages } from "gt-react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";

interface Entry {
  origin: string;
  privateCA: boolean;
}

export function HarnessScreen({ route }: StaticScreenProps<{ environmentId: EnvironmentId }>) {
  const navigation = useNavigation();
  const topInset = useBarOverlap();
  return (
    <View className="flex-1 bg-screen">
      <AppBar title="DeepSeek Harness" onBack={() => navigation.goBack()} />
      <View className="flex-1" style={{ marginTop: topInset }}>
        <HarnessContent
          key={route.params.environmentId}
          environmentId={route.params.environmentId}
        />
      </View>
    </View>
  );
}

function HarnessContent({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const connection = useSavedRemoteConnection(environmentId);
  const base = connection?.httpBaseUrl;
  const token = connection?.bearerToken;
  const [attempt, retry] = useState(0);
  const [entry, setEntry] = useState<Entry | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setEntry(null);
    setError("");
    async function discover() {
      if (!base || !token) {
        setError(msg("Pair with this Mac first."));
        return;
      }
      const response = await fetch(new URL("/api/mobilecodex/harness", base).href, {
        headers: { Authorization: "Bearer " + token },
        signal: controller.signal,
        redirect: "error",
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(
          response.status === 404
            ? msg("Enable FRP in Harness Mobile Access on this Mac first.")
            : response.status === 401
              ? msg("Pair with this Mac first.")
              : msg("Could not load the Harness address."),
        );
        return;
      }
      const body = await response.json();
      let url: URL | null = null;
      try {
        if (typeof body.origin === "string") url = new URL(body.origin);
      } catch {
        // An invalid address is reported in the current UI language below.
      }
      if (!url || url.protocol !== "https:" || url.origin !== body.origin) {
        if (!controller.signal.aborted) setError(msg("The Harness address is invalid."));
        return;
      }
      if (!controller.signal.aborted)
        setEntry({ origin: url.origin, privateCA: body.privateCA === true });
    }
    void discover().catch(() => {
      if (!controller.signal.aborted) setError(msg("Could not connect to the Mac."));
    });
    return () => controller.abort();
  }, [attempt, base, token]);

  return (
    <View className="flex-1 bg-screen">
      {error ? (
        <View className="gap-3 p-5">
          <AppText className="text-foreground">{messages(error)}</AppText>
          <Pressable accessibilityRole="button" onPress={() => retry((value) => value + 1)}>
            <AppText className="py-2 text-foreground">{gt("Retry")}</AppText>
          </Pressable>
        </View>
      ) : entry ? (
        <WebView
          source={{ uri: entry.origin }}
          automaticallyAdjustContentInsets={false}
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) => {
            try {
              return new URL(url).origin === entry.origin;
            } catch {
              return false;
            }
          }}
          onOpenWindow={() => {}}
          allowFileAccess={false}
          thirdPartyCookiesEnabled={false}
          onHttpError={({ nativeEvent }) => {
            if (
              nativeEvent.statusCode === 404 &&
              nativeEvent.url === entry.origin + "/mobile-access/pair"
            )
              setError(
                msg(
                  "Generate a browser pairing code in Harness on the Mac under Mobile Access → Remote Access, then try again.",
                ),
              );
          }}
          onError={({ nativeEvent }) => {
            const detail = nativeEvent.description;
            setError(
              entry.privateCA && /cert|ssl|tls|证书/i.test(detail)
                ? msg(
                    "Trust this Mac’s Harness remote certificate authority on the phone, then try again.",
                  )
                : msg("Could not connect to Harness."),
            );
          }}
        />
      ) : (
        <ActivityIndicator accessibilityLabel={gt("Connecting to Harness")} />
      )}
    </View>
  );
}
