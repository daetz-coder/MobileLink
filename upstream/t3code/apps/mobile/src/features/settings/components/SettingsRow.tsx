import { useNavigation, useRoute } from "@react-navigation/native";
import { use, type ComponentProps } from "react";
import { Platform } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";
import type { SettingsPageTarget } from "./settings-page-targets";
import { SettingsSidebarContext } from "./SettingsSection";
import { openSettings } from "../settings-navigation";

export function SettingsRow(props: {
  readonly disabled?: boolean;
  readonly icon: ComponentProps<typeof ListRow>["icon"];
  readonly accessory?: ComponentProps<typeof ListRowLayout>["accessory"];
  readonly leading?: ComponentProps<typeof ListRow>["leading"];
  readonly label: string;
  readonly description?: string;
  readonly value?: string;
  readonly valuePosition?: "below" | "trailing";
  readonly target?: SettingsPageTarget;
  readonly onPress?: () => void;
  readonly expanded?: boolean;
}) {
  const navigation = useNavigation();
  const sidebar = use(SettingsSidebarContext);
  // The Settings list opens pages in place of the detail column; a page's own rows push below.
  const inList = ["Home", "Settings"].includes(useRoute().name);
  const valueBelow =
    props.valuePosition === "below" ||
    (props.valuePosition === undefined && Platform.OS === "android");
  const content = {
    icon: props.icon,
    leading: props.leading,
    label: props.label,
    description: valueBelow ? props.value : props.description,
    detail: valueBelow ? undefined : props.value,
    disabled: props.disabled,
  };
  if (!props.target && !props.onPress) {
    return <ListRowLayout {...content} accessory={props.accessory} />;
  }
  const onPress = () => {
    if (props.target) {
      if (inList) openSettings(navigation, props.target);
      else navigation.navigate(props.target);
    } else {
      props.onPress?.();
    }
  };
  if (props.expanded !== undefined) {
    return (
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[props.label, props.value].filter(Boolean).join(", ")}
        accessibilityState={{ expanded: props.expanded, disabled: props.disabled }}
        disabled={props.disabled}
        onPress={onPress}
        className="rounded-2xl"
      >
        <ListRowLayout
          {...content}
          accessory={<SymbolView name={props.expanded ? "chevron.up" : "chevron.down"} size={14} tintColorClassName="accent-chevron" />}
        />
      </RowPressable>
    );
  }
  if (sidebar) {
    const selected = props.target !== undefined && props.target === sidebar.selected;
    return (
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[props.label, props.description, props.value]
          .filter(Boolean)
          .join(", ")}
        accessibilityState={{ disabled: Boolean(props.disabled), selected }}
        disabled={props.disabled}
        onPress={onPress}
        className={cn("rounded-2xl", selected && "bg-thread-selected")}
      >
        <ListRowLayout {...content} />
      </RowPressable>
    );
  }
  return <ListRow {...content} onPress={onPress} />;
}
