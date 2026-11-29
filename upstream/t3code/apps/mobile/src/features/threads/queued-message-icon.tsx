import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

export function QueuedMessageIcon({
  selected = false,
  count = 0,
}: {
  readonly selected?: boolean;
  readonly count?: number;
}) {
  return (
    <View className="flex-row items-center gap-0.5">
      <SymbolView
        name="tray.and.arrow.up"
        size={12}
        tintColorClassName={
          selected ? "accent-user-bubble-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
      />
      {count > 0 ? (
        <AppText className={selected
          ? "text-2xs text-user-bubble-foreground-muted"
          : "text-2xs text-foreground-muted"}>
          {count}
        </AppText>
      ) : null}
    </View>
  );
}
