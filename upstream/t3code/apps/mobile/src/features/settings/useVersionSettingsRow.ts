import { useGT } from "gt-react-native";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { Platform } from "react-native";

export function useVersionSettingsRows() {
  const gt = useGT();

  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = Platform.OS !== "android" && build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;

  return [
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
