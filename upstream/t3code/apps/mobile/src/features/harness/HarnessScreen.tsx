import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { useWorkspaceEnvironments } from "../../state/workspace";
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

export function HarnessTab() {
  const environments = useWorkspaceEnvironments();
  const hosts = environments.filter(
    (env) => env.isEnabled && env.environmentId.startsWith("mobilecodex-"),
  );
  const [choice, choose] = useState<EnvironmentId | null>(null);
  const active = hosts.find((env) => env.environmentId === choice) ?? hosts[0];
  const topInset = useBarOverlap();
  const bottom = useWorkspaceTabs()?.bottomClearance ?? 0;
  return (
    <View className="flex-1 bg-screen" style={{ paddingTop: topInset, paddingBottom: bottom }}>
      {hosts.length > 1 && (
        <View className="flex-row flex-wrap">
          {hosts.map((env) => (
            <Pressable
              key={env.environmentId}
              accessibilityRole="button"
              accessibilityState={{ selected: env === active }}
              onPress={() => choose(env.environmentId)}
            >
              <AppText
                className={
                  env === active
                    ? "p-3 font-t3-medium text-foreground"
                    : "p-3 text-foreground-muted"
                }
              >
                {env.environmentLabel}
              </AppText>
            </Pressable>
          ))}
        </View>
      )}
      {active ? (
        <HarnessContent key={active.environmentId} environmentId={active.environmentId} />
      ) : (
        <AppText className="p-4 text-foreground-muted">请先在设置中连接 Mac。</AppText>
      )}
    </View>
  );
}

function HarnessContent({ environmentId }: { environmentId: EnvironmentId }) {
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
      if (!base || !token) throw Error("请先配对这台 Mac。");
      const response = await fetch(new URL("/api/mobilecodex/harness", base).href, {
        headers: { Authorization: "Bearer " + token },
        signal: controller.signal,
        redirect: "error",
      });
      const body = await response.json();
      if (!response.ok) throw Error(body.error || "无法读取 Harness 入口。");
      const url = new URL(body.origin);
      if (url.protocol !== "https:" || url.origin !== body.origin)
        throw Error("Harness 入口地址无效。");
      if (!controller.signal.aborted)
        setEntry({ origin: url.origin, privateCA: body.privateCA === true });
    }
    void discover().catch((cause) => {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "无法连接 Mac。");
    });
    return () => controller.abort();
  }, [attempt, base, token]);

  return (
    <View className="flex-1 bg-screen">
      {error ? (
        <View className="gap-3 p-5">
          <AppText className="text-foreground">{error}</AppText>
          <Pressable accessibilityRole="button" onPress={() => retry((value) => value + 1)}>
            <AppText className="py-2 text-foreground">重试</AppText>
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
              setError("请先在 Mac 的 Harness「移动访问 → 远程访问」生成浏览器配对码，再点重试。");
          }}
          onError={({ nativeEvent }) => {
            const detail = nativeEvent.description || "无法连接 Harness。";
            setError(
              entry.privateCA && /cert|ssl|tls|证书/i.test(detail)
                ? detail + " 请在手机系统中信任此 Mac 的 Harness 远程 CA，再重试。"
                : detail,
            );
          }}
        />
      ) : (
        <ActivityIndicator accessibilityLabel="正在连接 Harness" />
      )}
    </View>
  );
}
