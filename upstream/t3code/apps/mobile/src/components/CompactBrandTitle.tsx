import { NATIVE_WORKSPACE_COLUMNS_SUPPORTED } from "../native/NativeWorkspaceColumns";
import { useGT } from "gt-react-native";
import { Platform, View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { IPAD_HOME_TITLE_OFFSET } from "../lib/layoutMetrics";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";

const BRAND_MAX_FONT_SCALE = 1.4;

export function brandTitleOffset(): number {
  if (Platform.OS !== "ios") return 0;
  return Platform.isPad && !NATIVE_WORKSPACE_COLUMNS_SUPPORTED ? IPAD_HOME_TITLE_OFFSET : 0;
}

export function CompactBrandTitle(
  props: {
    readonly allowFontScaling?: boolean;
    readonly accessibilityLabel?: string;
    /** Fills the available header width. */
    readonly fit?: boolean;
  } = {},
) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  return (
    <View className={props.fit ? "min-w-0 flex-1 justify-center" : "justify-center"}>
      <Text
        role="heading"
        aria-level={1}
        accessibilityLabel={
          props.accessibilityLabel ??
          gt("{product}, {title}", { product: "MobileLink", title: gt("Chats") })
        }
        allowFontScaling={props.allowFontScaling}
        maxFontSizeMultiplier={BRAND_MAX_FONT_SCALE}
        numberOfLines={1}
        className="font-t3-medium text-foreground"
        style={{
          marginLeft: brandTitleOffset(),
          fontSize: 21 * scale,
          letterSpacing: -0.5 * scale,
        }}
      >
        MobileLink
      </Text>
    </View>
  );
}
