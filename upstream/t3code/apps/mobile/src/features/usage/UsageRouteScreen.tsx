// @effect-diagnostics globalDate:off -- The usage range follows the viewer's local calendar.
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused } from "@react-navigation/native";
import { formatCount, formatTokens, makeWindow } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react-native";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, AppState, Pressable, RefreshControl, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { useUsage } from "../../state/usage";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { type LimitTarget, refreshAccountLimits, shouldRefreshAccount } from "./usageLimitsRefresh";
import { AccountLimits, useRefreshLimits } from "./UsageLimitsSection";
import { PROVIDER_LABEL, PROVIDER_ORDER, usageProviderKind, useProviderColors } from "./usageProviders";

type Props = StaticScreenProps<{ readonly tab?: "limits" } | undefined>;
const ranges = [1, 7, 30] as const;
const mobileLinkProviders = new Set(["codex", "claude", "antigravity", "gemini"]);

// The bridge publishes each provider independently via the config stream.
// Do not let a slow quota probe hold the token refresh or another account.
function useAccountRefresh(targets: readonly LimitTarget[], focused: boolean) {
  const registry = useContext(RegistryContext);
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Record<string, { failed: boolean; finishedAt: number; retries: number }>>({});
  const refresh = useCallback(async (target: LimitTarget, manual: boolean) => {
    const { key } = target;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setBusy(new Set(pending.current));
    let failed = true;
    try {
      const result = await refreshAccountLimits(registry, target, manual);
      failed = result._tag === "Failure";
    } catch {
      // The last successful provider snapshot stays readable while disconnected.
    } finally {
      const finishedAt = Date.now();
      setResults((last) => ({
        ...last,
        [key]: {
          failed, finishedAt,
          retries: manual || !last[key] || finishedAt - last[key].finishedAt >= 60_000 ? 0 : last[key].retries + 1,
        },
      }));
      pending.current.delete(key);
      setBusy(new Set(pending.current));
    }
  }, [registry]);
  useEffect(() => {
    if (!focused || !targets.length) return;
    const check = () => {
      if (AppState.currentState !== "active") return;
      for (const target of targets) {
        if (shouldRefreshAccount(Date.now(), target.provider.usageLimits, results[target.key])) {
          void refresh(target, false);
        }
      }
    };
    check();
    const timer = setInterval(check, 5_000);
    return () => clearInterval(timer);
  }, [focused, refresh, results, targets]);
  return { busy, results, refresh };
}

export function UsageRouteScreen({ route }: Props) {
  const gt = useGT();
  const locale = useLocale();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const now = useNowMinuteMs();
  const [days, setDays] = useState<(typeof ranges)[number]>(7);
  const [showExact, setShowExact] = useState(false);
  const tokenCount = (value: number) => showExact ? formatCount(value, locale) : formatTokens(value);
  const [refreshing, setRefreshing] = useState(false);
  const usage = useUsage(makeWindow(days, new Date(now)), null, focused);
  const zh = locale.startsWith("zh");
  const colors = useProviderColors();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const sources = usage.selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []);
  const otherIds = new Set([...presentations.keys()].filter((id) => !id.startsWith("mobilecodex-")));
  const limits = useRefreshLimits(otherIds, focused);
  const accounts = useMemo(() => [...presentations.entries()].flatMap(([environmentId, presentation]) =>
    presentation.connection.phase === "connected"
      ? (presentation.serverConfig?.providers ?? []).flatMap((provider) => {
          const kind = usageProviderKind(provider.driver);
          const local = environmentId.startsWith("mobilecodex-") && mobileLinkProviders.has(kind ?? "");
          return kind && (local || provider.usageLimits)
            ? [{ provider, kind, local, environmentId, label: presentation.entry.target.label,
                key: JSON.stringify([environmentId, provider.instanceId]) }]
            : [];
        })
      : [],
  ), [presentations]);
  const localAccounts = useMemo(() => accounts.filter((account) => account.local), [accounts]);
  const accountRefresh = useAccountRefresh(localAccounts, focused);
  const busy = refreshing || limits.refreshing;
  const connected = usage.environments.some((environment) => environment.isConnected);
  const loading = connected && usage.isPending;
  const rangeLabels = [gt("Today"), gt("Last 7 days"), gt("Last 30 days")];
  const incomplete = usage.selectedEnvironments.some((environment) => environment.error !== null) ||
    sources.some((source) => source.status === "failed" || source.status === "partial");
  const refresh = async () => {
    if (busy) return;
    setRefreshing(true);
    for (const account of localAccounts) void accountRefresh.refresh(account, true);
    await Promise.allSettled([usage.refresh(), limits.refresh()]).finally(() => {
      setRefreshing(false);
    });
  };
  const timeFormat = new Intl.DateTimeFormat(locale, {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const maxTokens = Math.max(1, ...usage.merged.daily.map((day) => day.totalTokens));
  const format = new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short", day: "numeric" });
  const accountSection = (
    <SettingsSection title={gt("Usage limits")}>
      {accounts.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {limits.failedLabels.length > 0 ? gt("Could not read limits.") : gt("No limits reported.")}
        </Text>
      ) : accounts.map((account, index) => {
        const { provider, kind, key, local } = account;
        const snapshot = provider.usageLimits;
        const pending = accountRefresh.busy.has(key);
        const failed = accountRefresh.results[key]?.failed || snapshot?.unavailable?.reason === "probeFailed";
        const checked = snapshot?.checkedAt && snapshot.windows.length ? timeFormat.format(new Date(snapshot.checkedAt)) : null;
        const label = PROVIDER_LABEL[kind];
        const retry = local ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={zh ? `刷新 ${label} 额度` : `Refresh ${label} limits`}
            disabled={pending}
            hitSlop={8}
            onPress={() => void accountRefresh.refresh(account, true)}
            className="min-h-8 min-w-12 items-center justify-center rounded-lg bg-subtle px-2 active:opacity-70"
          >
            {pending ? <ActivityIndicator size="small" /> : (
              <Text className="text-xs font-t3-medium text-primary">{gt("Refresh")}</Text>
            )}
          </Pressable>
        ) : null;
        if (!snapshot) return (
          <View key={key} className="gap-2 p-4">
            <View className="flex-row items-center justify-between">
              <Text className="text-base font-t3-medium text-foreground">{label}</Text>
              {retry}
            </View>
            <Text className="text-xs text-foreground-muted">{failed ? gt("Could not read limits.") : gt("Reading usage…")}</Text>
          </View>
        );
        return (
          <AccountLimits
            key={key}
            first={index === 0}
            driver={provider.driver}
            accentColor={provider.accentColor}
            label={label}
            instanceLabel={presentations.size > 1 ? account.label : label}
            detail={provider.auth.label}
            limits={snapshot}
            now={now}
            trailing={retry}
            footer={checked ? (
              <Text accessibilityLiveRegion="polite" className={failed ? "text-xs text-amber-600" : "text-xs text-foreground-tertiary"}>
                {failed
                  ? (zh ? "刷新失败 · 上次成功 " : "Refresh failed · Last success ")
                  : (zh ? "更新于 " : "Updated ")}
                {checked}
              </Text>
            ) : null}
          />
        );
      })}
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
        <SettingsSection
          title={gt("Token usage")}
          trailing={
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => setShowExact((current) => !current)}
              className="px-4 py-1 active:opacity-60"
            >
              <Text className="text-xs font-t3-medium text-primary">
                {showExact
                  ? (zh ? "显示简写" : "Show compact")
                  : (zh ? "显示精确值" : "Show exact")}
              </Text>
            </Pressable>
          }
        >
          <View className="gap-2 p-4">
            <Text accessibilityLiveRegion="polite" className="text-3xl font-t3-semibold tabular-nums text-foreground">
              {loading ? "…" : !connected || (incomplete && usage.merged.records === 0) ? "—" : tokenCount(usage.merged.totalTokens)}
            </Text>
            {loading ? (
              <Text className="text-sm text-foreground-muted">{gt("Reading usage…")}</Text>
            ) : !connected ? (
              <Text className="text-sm text-foreground-muted">{gt("Connect a device to see usage.")}</Text>
            ) : incomplete && usage.merged.records === 0 ? null : usage.merged.totalTokens === 0 ? (
              <Text className="text-sm text-foreground-muted">{gt("No usage recorded in this period.")}</Text>
            ) : (
              <>
                <Text className="text-xs text-foreground-muted">
                  {zh ? "总量含缓存读写，不代表计费金额" : "Includes cache reads and writes. Not a billing estimate."}
                </Text>
                <View className="flex-row flex-wrap gap-y-2 py-1">
                  {[
                    [zh ? "未缓存输入" : "Uncached input", usage.merged.uncachedInputTokens],
                    [zh ? "输出" : "Output", usage.merged.outputTokens],
                    [zh ? "缓存读取" : "Cache reads", usage.merged.cachedInputTokens],
                    [zh ? "缓存写入" : "Cache writes", usage.merged.cacheCreationTokens],
                  ].map(([label, value]) => (
                    <View key={label} className="w-1/2">
                      <Text className="text-xs text-foreground-muted">{label}</Text>
                      <Text className="text-sm font-t3-medium tabular-nums text-foreground">{tokenCount(Number(value))}</Text>
                    </View>
                  ))}
                </View>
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
                  {row || canRead ? tokenCount(row?.totalTokens ?? 0)
                    : kind === "gemini" && connected && !loading ? (zh ? "仅提供额度" : "Limits only") : "—"}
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
