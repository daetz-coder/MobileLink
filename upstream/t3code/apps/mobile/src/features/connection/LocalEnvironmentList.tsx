import { T } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ConnectionEnvironmentRow } from "./ConnectionEnvironmentRow";

type EnvironmentRowProps = ComponentProps<typeof ConnectionEnvironmentRow>;

export function LocalEnvironmentList({
  environments,
  renderRoutes,
  ...rowActions
}: Pick<EnvironmentRowProps, "onReconnect" | "onRemove" | "onSetEnabled" | "onUpdate"> & {
  readonly environments: ReadonlyArray<EnvironmentRowProps["environment"]>;
  readonly renderRoutes?: (environment: EnvironmentRowProps["environment"]) => ReactNode;
}) {
  if (environments.length === 0) {
    return (
      <View
        collapsable={false}
        className="items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-8"
      >
        <View className="h-12 w-12 items-center justify-center rounded-[16px] bg-subtle">
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={20}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </View>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          <T>No environments connected yet.</T>
          {"\n"}
          <T>
            Tap <Text className="font-t3-bold text-foreground">+</Text> to add one.
          </T>
        </Text>
      </View>
    );
  }

  return (
    <View collapsable={false} className="gap-4">
      {environments.map((environment) => (
        <View
          key={environment.environmentId}
          collapsable={false}
          className="overflow-hidden rounded-[24px] bg-grouped-card"
        >
          <ConnectionEnvironmentRow environment={environment} {...rowActions} />
          {renderRoutes?.(environment)}
        </View>
      ))}
    </View>
  );
}
