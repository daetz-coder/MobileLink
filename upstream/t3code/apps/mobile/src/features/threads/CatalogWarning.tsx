import { useLocale } from "gt-react-native";
import { AppText } from "../../components/ui/AppText";

export function CatalogWarning({
  warning,
  offline,
}: {
  readonly warning?: "partial" | "length" | undefined;
  readonly offline?: string | undefined;
}) {
  const zh = useLocale().startsWith("zh");
  if (!warning && !offline) return null;
  return (
    <AppText accessibilityLiveRegion="polite" className="px-4 py-2 text-xs text-amber-600">
      {offline
        ? (zh ? "Codex 离线，缓存时间 " : "Codex offline. Cached at ") +
          new Date(offline).toLocaleString() +
          " "
        : ""}
      {warning === "length"
        ? zh
          ? "仅搜索前 200 个字符。"
          : "Searching only the first 200 characters."
        : warning === "partial"
          ? zh
            ? "部分对话未能搜索，请稍后重试。"
            : "Some chats could not be searched. Try again later."
          : ""}
    </AppText>
  );
}
