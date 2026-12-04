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
  return <ThreadRowCount icon="tray.and.arrow.up" count={count} selected={selected} />;
}

export function ActiveSubagentCount({ count, selected = false }: {
  readonly count: number;
  readonly selected?: boolean;
}) {
  return count > 0 ? <ThreadRowCount icon="person.2" count={count} selected={selected} /> : null;
}

function ThreadRowCount({ icon, count, selected }: {
  readonly icon: "tray.and.arrow.up" | "person.2";
  readonly count: number;
  readonly selected: boolean;
}) {
  return (
    <View className="shrink-0 flex-row items-center gap-0.5">
      <SymbolView
        name={icon}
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
