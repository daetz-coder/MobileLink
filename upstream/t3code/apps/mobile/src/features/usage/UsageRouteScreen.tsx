// @effect-diagnostics globalDate:off -- The usage range follows the viewer's local calendar.
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused } from "@react-navigation/native";
import { formatCount, formatTokens, makeWindow } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { Pressable, RefreshControl, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { useUsage } from "../../state/usage";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { AccountLimits, useRefreshLimits } from "./UsageLimitsSection";
import { PROVIDER_LABEL, PROVIDER_ORDER, usageProviderKind, useProviderColors } from "./usageProviders";

type Props = StaticScreenProps<{ readonly tab?: "limits" } | undefined>;
const ranges = [1, 7, 30] as const;
const mobileLinkProviders = new Set(["codex", "claude", "antigravity", "gemini"]);

export function UsageRouteScreen({ route }: Props) {
  const gt = useGT();
  const locale = useLocale();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const now = useNowMinuteMs();
  const [days, setDays] = useState<(typeof ranges)[number]>(7);
  const [refreshing, setRefreshing] = useState(false);
  const usage = useUsage(makeWindow(days, new Date(now)), null, focused);
  const limits = useRefreshLimits(null, focused);
  const colors = useProviderColors();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const sources = usage.selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []);
  const busy = refreshing || limits.refreshing;
  const connected = usage.environments.some((environment) => environment.isConnected);
  const loading = connected && usage.isPending;
  const rangeLabels = [gt("Today"), gt("Last 7 days"), gt("Last 30 days")];
  const incomplete = usage.selectedEnvironments.some((environment) => environment.error !== null) ||
    sources.some((source) => source.status === "failed" || source.status === "partial");
  const refresh = async () => {
    if (busy) return;
    setRefreshing(true);
    await Promise.allSettled([usage.refresh(), limits.refresh()]).finally(() => {
      setRefreshing(false);
    });
  };
  const accounts = [...presentations.values()].flatMap((presentation) =>
    presentation.connection.phase === "connected"
      ? (presentation.serverConfig?.providers ?? []).flatMap((provider) => {
          const kind = usageProviderKind(provider.driver);
          return provider.usageLimits && kind
            ? [{ provider, kind, label: presentation.entry.target.label, limits: provider.usageLimits,
                key: `${presentation.entry.target.environmentId}:${provider.instanceId}` }]
            : [];
        })
      : [],
  );
  const maxTokens = Math.max(1, ...usage.merged.daily.map((day) => day.totalTokens));
  const format = new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short", day: "numeric" });
  const accountSection = (
    <SettingsSection title={gt("Usage limits")}>
      {accounts.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {limits.failedLabels.length > 0 ? gt("Could not read limits.") : gt("No limits reported.")}
        </Text>
      ) : accounts.map((account, index) => (
        <AccountLimits
          key={account.key}
          first={index === 0}
          driver={account.provider.driver}
          accentColor={account.provider.accentColor}
          label={PROVIDER_LABEL[account.kind]}
          instanceLabel={presentations.size > 1 ? account.label : PROVIDER_LABEL[account.kind]}
          detail={account.provider.auth.label}
          limits={account.limits}
          now={now}
        />
      ))}
    </SettingsSection>
  );
  return (
    <SettingsScreen
      title={gt("Usage")}
      refresh={{ accessibilityLabel: gt("Refresh"), disabled: busy, onPress: () => void refresh() }}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void refresh()} />}
      >
        {route.params?.tab === "limits" ? accountSection : null}
        <View className="flex-row flex-wrap gap-2">
          {ranges.map((value, index) => (
            <Pressable
              key={value}
              accessibilityRole="button"
              accessibilityState={{ selected: days === value }}
              onPress={() => setDays(value)}
              className={`min-h-11 justify-center rounded-full px-4 ${days === value ? "bg-foreground" : "bg-subtle"}`}
            >
              <Text className={`text-sm font-t3-medium ${days === value ? "text-sheet" : "text-foreground"}`}>{rangeLabels[index]}</Text>
            </Pressable>
          ))}
        </View>
        <SettingsSection title={gt("Token usage")}>
          <View className="gap-2 p-4">
            <Text accessibilityLiveRegion="polite" className="text-3xl font-t3-semibold tabular-nums text-foreground">
              {loading ? "…" : !connected || (incomplete && usage.merged.records === 0) ? "—" : formatCount(usage.merged.totalTokens, locale)}
            </Text>
            {loading ? (
              <Text className="text-sm text-foreground-muted">{gt("Reading usage…")}</Text>
            ) : !connected ? (
              <Text className="text-sm text-foreground-muted">{gt("Connect a device to see usage.")}</Text>
            ) : incomplete && usage.merged.records === 0 ? null : usage.merged.totalTokens === 0 ? (
              <Text className="text-sm text-foreground-muted">{gt("No usage recorded in this period.")}</Text>
            ) : (
              <>
                <Text className="text-sm text-foreground-muted">
                  {gt("{input} uncached input · {cache} cache · {output} output", {
                    input: formatTokens(usage.merged.uncachedInputTokens),
                    cache: formatTokens(usage.merged.cachedInputTokens + usage.merged.cacheCreationTokens),
                    output: formatTokens(usage.merged.outputTokens),
                  })}
                </Text>
                {usage.merged.daily.length > 1 ? (
                  <View className="gap-1">
                    <View accessible accessibilityLabel={gt("Daily token usage")} className="h-16 flex-row items-end gap-1">
                      {usage.merged.daily.map((day) => (
                        <View key={day.day} className="h-full flex-1 justify-end">
                          <View className="w-full overflow-hidden rounded-sm bg-subtle-strong" style={{ height: Math.max(2, day.totalTokens / maxTokens * 56) }}>
                            {PROVIDER_ORDER.map((kind) => {
                              const tokens = day.byProvider.get(kind)?.totalTokens ?? 0;
                              return tokens > 0 ? <View key={kind} style={{ flex: tokens, backgroundColor: colors[kind] }} /> : null;
                            })}
                          </View>
                        </View>
                      ))}
                    </View>
                    <View className="flex-row justify-between">
                      <Text className="text-xs text-foreground-muted">{format.format(new Date(usage.merged.daily[0]!.day))}</Text>
                      <Text className="text-xs text-foreground-muted">{format.format(new Date(usage.merged.daily.at(-1)!.day))}</Text>
                    </View>
                  </View>
                ) : null}
              </>
            )}
            {incomplete || usage.isPartial ? (
              <Text className="text-sm text-foreground-muted">{gt("Some usage data is unavailable.")}</Text>
            ) : null}
          </View>
        </SettingsSection>
        <SettingsSection title={gt("By provider")}>
          {PROVIDER_ORDER.filter((kind) => mobileLinkProviders.has(kind) ||
            usage.merged.providers.some((provider) => provider.provider === kind)).map((kind, index) => {
            const row = usage.merged.providers.find((provider) => provider.provider === kind);
            const canRead = sources.some((source) => source.fingerprint.provider === kind && ["ok", "partial"].includes(source.status));
            return (
              <View key={kind} className={`flex-row items-center gap-3 px-4 py-3 ${index ? "border-t border-border-subtle" : ""}`}>
                <ProviderIcon provider={kind === "claude" ? "claudeAgent" : kind} size={20} />
                <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">{PROVIDER_LABEL[kind]}</Text>
                <Text className="text-base font-t3-medium tabular-nums text-foreground">
                  {row || canRead ? formatTokens(row?.totalTokens ?? 0) : "—"}
                </Text>
              </View>
            );
          })}
        </SettingsSection>
        {route.params?.tab !== "limits" ? accountSection : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
