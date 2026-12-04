import { useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { useRef, useState } from "react";
import { Platform } from "react-native";
import { useDeadlinePassed } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useRemoteConnectionStatus, useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { findAndroidRelease } from "../updates/android-update";

export function useVersionSettingsRows() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: "idle" | "checking" | "current";
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const updateInFlight = useRef(false);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const { connectedEnvironments } = useRemoteConnectionStatus();

  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = Platform.OS !== "android" && build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const nativeBuildCode = Number(build);
  const usesAndroidPackage = Platform.OS === "android" && variant === "production" && nativeBuildCode > 0;

  const showCurrent = () => setCheckState({ state: "current", settledUntil: Date.now() + 3000 });
  const showIdle = () => setCheckState({ state: "idle", settledUntil: null });

  async function checkAndroidUpdate() {
    const connections = connectedEnvironments.flatMap(({ environmentId, isEnabled }) => {
      const connection = savedConnectionsById[environmentId];
      return isEnabled && environmentId.startsWith("mobilecodex-") && connection?.bearerToken ? [connection] : [];
    });
    if (connections.length === 0) {
      Dialog.alert(gt("Check for updates"), gt("Pair with a Mac to check for Android updates."));
      return;
    }
    setCheckState({ state: "checking", settledUntil: null });
    const release = await findAndroidRelease(connections);
    if (!release) {
      showIdle();
      Dialog.alert(gt("Check for updates"), gt("No Android build is available from your paired Macs."));
      return;
    }
    if (release.versionCode <= nativeBuildCode) {
      showCurrent();
      return;
    }
    showIdle();
    Dialog.confirm({
      title: gt("Update available"),
      message: gt("Version {version} is ready to download. Open the downloaded APK to install it.", {
        version: release.version,
      }),
      confirmText: gt("Download update"),
      cancelText: gt("Cancel"),
      onConfirm: async () => {
        if (!await tryOpenExternalUrl(release.downloadUrl)) {
          Dialog.alert(gt("Update failed"), gt("Could not open the Android download."));
        }
      },
    });
  }

  async function checkForUpdate() {
    if (!usesAndroidPackage || updateInFlight.current) return;
    updateInFlight.current = true;
    await checkAndroidUpdate().catch(() => {
      showIdle();
      Dialog.alert(gt("Update failed"), gt("Could not check for updates."));
    }).finally(() => {
      updateInFlight.current = false;
    });
  }

  const statusLabel =
    updateState === "checking"
      ? gt("Checking…")
      : updateState === "current"
        ? gt("Up to date")
        : undefined;

  return [
    ...(usesAndroidPackage ? [{
      id: "check-updates",
      icon: "arrow.clockwise" as const,
      label: gt("Check for updates"),
      description: statusLabel,
      valuePosition: "trailing" as const,
      onPress: () => void checkForUpdate(),
      disabled: updateState === "checking",
    }] : []),
    {
      id: "version",
      icon: "info.circle" as const,
      label: gt("Version"),
      value: versionLabel,
      valuePosition: "trailing" as const,
    },
  ];
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
