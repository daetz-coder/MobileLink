import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";

const badgeColors = {
  Codex: {
    surface: "border-adaptive-violet-600-400 bg-adaptive-violet-500-a12-a16",
    text: "text-adaptive-violet-700-300",
  },
  DSH: {
    surface: "border-adaptive-sky-600-400 bg-adaptive-sky-500-a12-a16",
    text: "text-adaptive-sky-700-300",
  },
} as const;

export function threadEngineLabel(instanceId: string): "DSH" | "Codex" | null {
  if (instanceId === "dsh") return "DSH";
  if (instanceId === "codex") return "Codex";
  return null;
}

export function ThreadEngineBadge({ label }: { readonly label: "DSH" | "Codex" }) {
  const colors = badgeColors[label];
  return (
    <View className={`shrink-0 self-center rounded-full border px-2 py-0.5 ${colors.surface}`}>
      <AppText className={`text-xs font-t3-medium ${colors.text}`}>{label}</AppText>
    </View>
  );
}
