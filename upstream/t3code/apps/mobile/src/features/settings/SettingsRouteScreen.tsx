import {useCacheSettings} from "./useCacheSettings";
import { AsyncResult } from "effect/reactivity";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useVersionSettingsRows } from "./useVersionSettingsRow";
import { currentWorkspaceSelections } from "../layout/workspace/workspace-selection-store";
import { rememberedSettingsPage } from "../layout/workspace/workspace-tab-navigation";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import type { ServerProvider } from "@t3tools/contracts";
import { use, useState, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { environmentPresentations } from "../../state/presentation";
import { useConnectionsReady } from "../../state/workspace";
import { ProviderIcon } from "../../components/ProviderIcon";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { cn } from "../../lib/cn";
import { connectionTone } from "../connection/connectionTone";
import { useRenameEnvironment } from "../connection/ConnectionEnvironmentRow";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { openSettings } from "./settings-navigation";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection, SettingsSidebarContext } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";
import type { SettingsPageTarget } from "./components/settings-page-targets";
import { filterSettingsSections } from "./settings-search";
import { usePaneRole } from "../../components/ui/Pane";
import { msg, useGT, useLocale, useMessages } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export function SettingsRouteScreen() {
  const list = useSettingsListPlacement();
  return <SettingsListScreen sidebar={list.sidebar} selected={list.selected} />;
}

/** The Settings list inside a workspace shell that draws its bar, title and search itself. */
export function WorkspaceSettingsList() {
  const list = useSettingsListPlacement();
  return (
    <SettingsSidebarContext value={list.sidebar ? { selected: list.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsListContent />
      </View>
    </SettingsSidebarContext>
  );
}

function useSettingsListPlacement() {
  const sidebar = usePaneRole() === "sidebar";
  // The page open beside the list: the route right above the Settings tab's route. While
  // another tab is open this list stays mounted, hidden, and must keep showing the page Settings
  // reopens on; otherwise returning shows it unselected for a frame before the page arrives.
  const selected = useNavigationState((state) => {
    const list = state.routes.findIndex((route) => route.name === "Settings");
    return list < 0
      ? rememberedSettingsPage(currentWorkspaceSelections())
      : (state.routes[list + 1]?.name ?? null);
  });
  return { sidebar, selected };
}

function SettingsListContent() {
  return <SettingsList />;
}

export function SettingsListScreen(props: {
  readonly sidebar: boolean;
  readonly selected: string | null;
}) {
  const gt = useGT();
  const workspace = useWorkspaceTabs();
  return (
    <SettingsSidebarContext value={props.sidebar ? { selected: props.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsScreen
          title={gt("Settings")}
          workspaceRoot={props.sidebar}
          search={
            workspace
              ? {
                  value: workspace.state.tabs.settings.query,
                  onChangeText: (query) =>
                    workspace.dispatch({ type: "query", tab: "settings", query }),
                  placeholder: gt("Search settings"),
                }
              : undefined
          }
        >
          <SettingsListContent />
        </SettingsScreen>
      </View>
    </SettingsSidebarContext>
  );
}

type SettingsListRow = ComponentProps<typeof SettingsRow> & {
  readonly id: string;
  readonly children?: readonly SettingsListRow[];
  readonly expanded?: boolean;
};

interface SettingsListSection {
  readonly title?: string;
  readonly rows: readonly SettingsListRow[];
}

const connectionGuides = {
  codex: [
    msg("On your Mac, open Codex, sign in and start a chat in a project."),
    msg("In MobileLink, open Manage environments and pair the Mac using its connection address and pairing key."),
    msg("Open Chats and select the same project to continue the conversation."),
  ],
  claudeAgent: [
    msg("On your Mac, open a terminal in your project and run claude."),
    msg("Sign in when prompted and send a message to create a Claude Code session."),
    msg("In MobileLink, pair the Mac under Manage environments, then open the session in Chats."),
  ],
  gemini: [
    msg("Sign in to Gemini on your Mac and keep one window open with the sidebar visible."),
    msg("Allow Accessibility access for the bridge in System Settings under Privacy & Security."),
    msg("With the MobileLink Gemini Chrome extension, you can send text to verified chats while your Mac is locked. Other messages wait for unlock."),
  ],
  antigravity: [
    msg("On your Mac, open Antigravity or run agy in a project and sign in."),
    msg("In MobileLink, pair the Mac under Manage environments so its Antigravity chats and models sync."),
    msg("Open Chats and select the project to continue or start an Antigravity conversation."),
  ],
} as const;

function useConnectionStatusSections(): SettingsListSection[] {
  const locale = useLocale();
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const ready = useConnectionsReady();
  const [expandedDevices, setExpandedDevices] = useState<Record<string, boolean>>({});
  const { connectedEnvironments: environments, onUpdateEnvironment } = useRemoteConnections();
  const rename = useRenameEnvironment(onUpdateEnvironment);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const deviceRows: SettingsListRow[] = [];
  for (const environment of environments) {
    const { environmentId, environmentLabel, connectionState, isEnabled } = environment;
    const connected = isEnabled && connectionState === "connected";
    const providers = providersByEnvironment.get(environmentId);
    const agents: SettingsListRow[] = (providers ?? []).map((provider) => {
      const status = connected
        ? agentStatus(provider, m)
        : { value: gt("Device disconnected"), tone: "muted" as const };
      const driver: string = provider.driver;
      const guide = environmentId.startsWith("mobilecodex-") &&
        (driver === "codex" || driver === "claudeAgent" || driver === "antigravity" || driver === "gemini")
        ? driver === "gemini" && locale.startsWith("zh")
          ? ["在 Mac 登录 Gemini，保留一个展开侧栏的窗口。", "在系统设置的「隐私与安全性 → 辅助功能」中允许桥接服务。", "启用 MobileLink Gemini 扩展后，Mac 锁屏时仍可向已核对的对话发送文字。其他消息等解锁后发送。"]
          : connectionGuides[driver]
        : undefined;
      const label = resolveProviderInstanceDisplayName(provider);
      return {
        id: `agent:${provider.instanceId}`,
        icon: undefined,
        leading: (
          <View className="flex-row items-center">
            <AgentStatusDot tone={status.tone} />
            <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={20} />
          </View>
        ),
        label,
        ...(guide ? {
          onPress: () => Dialog.confirm({
            title: gt("Connect {provider}", { provider: label }),
            message: guide.map((step, index) => `${index + 1}. ${m(step)}`).join("\n\n"),
            confirmText: gt("Connection settings"),
            cancelText: gt("Close"),
            inlineActions: true,
            onConfirm: () => openSettings(navigation, "SettingsEnvironments", { environmentId }),
          }),
        } : {}),
        value: status.value,
        valuePosition: "trailing",
      };
    });
    if (connected && agents.length === 0) {
      agents.push({
        id: "agent-status",
        icon: undefined,
        label: providers ? gt("No Agent status reported") : gt("Checking Agent status"),
      });
    }
    const expanded = expandedDevices[environmentId] === true;
    deviceRows.push({
      id: `device:${environmentId}`,
      icon: "desktopcomputer",
      label: environmentLabel,
      value: connected
        ? undefined
        : isEnabled || connectionState === "unsupported"
          ? connectionTone(connectionState, undefined, m).label
          : m(msg("Off", { $context: "environment is switched off" })),
      valuePosition: "trailing",
      onPress: () => setExpandedDevices((previous) => ({ ...previous, [environmentId]: !expanded })),
      children: environment.isRelayManaged ? agents : [...agents, {
        id: "rename:" + environmentId,
        icon: "pencil",
        label: gt("Rename"),
        onPress: () => rename(environment),
      }],
      expanded,
    });
  }
  if (ready && environments.length === 0) {
    deviceRows.push({
      id: "agent-status:no-devices",
      icon: undefined,
      label: gt("Connect a device to see its Agents."),
    });
  }
  return [
    {
      title: gt("Device connections"),
      rows: [
        ...deviceRows,
        ready && environments.length === 0
          ? {
              id: "SettingsEnvironmentNew",
              icon: "plus",
              label: gt("Add environment"),
              onPress: () => openSettings(navigation, "SettingsEnvironmentNew"),
            }
          : {
              id: "SettingsEnvironments",
              icon: "slider.horizontal.3",
              label: gt("Manage environments"),
              target: "SettingsEnvironments",
            },
      ],
    },
  ];
}

const agentStatusColors = {
  ready: "bg-adaptive-emerald-700-300",
  warning: "bg-warning-foreground",
  muted: "bg-foreground-muted",
} as const;

type AgentStatusTone = keyof typeof agentStatusColors;

function AgentStatusDot({ tone }: { readonly tone: AgentStatusTone }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={cn("absolute -left-3 size-1.5 rounded-full opacity-75", agentStatusColors[tone])}
    />
  );
}

function agentStatus(
  provider: ServerProvider,
  m: MessageResolver,
): { readonly value: string; readonly tone: AgentStatusTone } {
  if (!provider.enabled || provider.status === "disabled") {
    return { value: m(msg("Disabled")), tone: "muted" };
  }
  if (!provider.installed) return { value: m(msg("Not installed")), tone: "muted" };
  if (provider.auth.status === "unauthenticated") {
    return { value: m(msg("Sign-in required")), tone: "warning" };
  }
  if (provider.availability === "unavailable" || provider.status === "error") {
    return { value: m(msg("Unavailable", { $context: "agent status" })), tone: "muted" };
  }
  return provider.status === "warning"
    ? { value: m(msg("Needs attention")), tone: "warning" }
    : { value: m(msg("Ready")), tone: "ready" };
}

function SettingsList() {
  const gt = useGT();
  const m = useMessages();
  // UIKit's scroll-edge material takes the scroll view's own color; like the chat list, match
  // the sidebar's surface so the bar doesn't darken over content at rest.
  // Grouped cards only lift off the screen surface; the drawer is as dark as they are.
  const listSurface = use(SettingsSidebarContext) ? "bg-drawer" : "bg-screen";
  const insets = useSafeAreaInsets();
  // UIKit insets the scroll view by its column's safe area, which this context can report as 0.
  const bottomSafeArea = useNativeColumnLayoutMetrics()?.safeArea.bottom ?? insets.bottom;
  const workspace = useWorkspaceTabs();
  const query = workspace?.state.tabs.settings.query ?? "";
  const connectionSections = useConnectionStatusSections();
  const indexSections = useSettingsIndexSections();
  const sections = filterSettingsSections(
    [...connectionSections, ...indexSections],
    query,
    m,
  );

  return (
    <View collapsable={false} className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className={`flex-1 ${listSurface}`}
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{
          // The workspace's clearance keeps the last row above its search field and keyboard.
          paddingBottom:
            Platform.OS === "ios"
              ? Math.max(Math.max(bottomSafeArea, 18) + 18, workspace?.bottomClearance ?? 0) -
                bottomSafeArea
              : Math.max(Math.max(insets.bottom, 18) + 18, workspace?.bottomClearance ?? 0),
        }}
      >
        {sections.length ? (
          sections.map((section, index) => (
            <SettingsSection key={section.title ?? `untitled-${index}`} title={section.title}>
              {section.rows.map(({ id, children, expanded, ...row }) =>
                children?.length ? (
                  <View key={id}>
                    <SettingsRow {...row} expanded={Boolean(expanded || query.trim())} />
                    {(expanded || query.trim()) && <View className="ml-7">
                      {children.map(({ id: childId, ...child }) => (
                        <SettingsRow key={childId} {...child} />
                      ))}
                    </View>}
                  </View>
                ) : (
                  <SettingsRow key={id} {...row} />
                ),
              )}
            </SettingsSection>
          ))
        ) : (
          <EmptyState
            variant="plain"
            title={gt("No results")}
            detail={gt("No settings match “{query}”.", { query: query.trim() })}
          />
        )}
      </ScrollView>
    </View>
  );
}

function useSettingsIndexSections(): SettingsListSection[] {
  const gt = useGT();
  const versionRows = useVersionSettingsRows();
  const cacheRow = useCacheSettings();
  const prefs = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const syncEnabled = AsyncResult.isSuccess(prefs) && prefs.value.androidBackgroundSync === true;
  const page = (
    target: SettingsPageTarget,
    icon: SettingsListRow["icon"],
    label: string,
  ): SettingsListRow => ({ id: target, icon, label, target });
  return [
    {
      title: gt("General"),
      rows: [
        ...(Platform.OS === "android" ? [{
          id: "android-background-sync",
          icon: "arrow.clockwise" as const,
          label: gt("Background sync"),
          accessory: <ThemedSwitch
            accessibilityLabel={gt("Background sync")}
            accessibilityHint={gt("Sync running Mac tasks while MobileLink is in the background.")}
            style={{ marginVertical: -8 }}
            value={syncEnabled}
            disabled={!AsyncResult.isSuccess(prefs)}
            onValueChange={(value) => { void savePreferences({ androidBackgroundSync: value }); }} />,
        }] : []),
        page("SettingsUsage", "chart.bar.xaxis", gt("Usage")),
        cacheRow,
        page("SettingsAppearance", "paintbrush", gt("Appearance")),
        page("SettingsLanguage", "globe", gt("Language")),
      ],
    },
    {
      title: gt("About"),
      rows: versionRows,
    },
  ];
}
