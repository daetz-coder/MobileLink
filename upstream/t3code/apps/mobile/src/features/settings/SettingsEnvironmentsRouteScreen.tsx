import { useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsScreen } from "./components/SettingsScreen";
import { LocalEnvironmentList } from "../connection/LocalEnvironmentList";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";

export function SettingsEnvironmentsRouteScreen({
  route,
}: StaticScreenProps<{ environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const {
    connectedEnvironments,
    onReconnectEnvironment,
    onRemoveEnvironmentPress,
    onSetEnvironmentEnabled,
    onUpdateEnvironment,
  } = useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const focusId = route.params?.environmentId;
  const environments = focusId
    ? [...connectedEnvironments].sort(
        (a, b) => Number(b.environmentId === focusId) - Number(a.environmentId === focusId),
      )
    : connectedEnvironments;
  const headerIconColor = useUniwindTheme()["--color-icon"];
  return (
    <SettingsScreen
      title={gt("Environments")}
      actions={[
        {
          accessibilityLabel: gt("Add environment"),
          icon: "plus",
          tintColor: headerIconColor,
          onPress: () => navigation.navigate("SettingsEnvironmentNew"),
        },
      ]}
    >
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <LocalEnvironmentList
          environments={environments}
          renderRoutes={(environment) => (
            <EnvironmentRoutesSection
              environmentId={environment.environmentId}
              connected={environment.connectionState === "connected"}
              onAddRoute={() =>
                navigation.navigate("SettingsEnvironmentNew", {
                  routeFor: environment.environmentId,
                })
              }
            />
          )}
          onReconnect={onReconnectEnvironment}
          onRemove={onRemoveEnvironmentPress}
          onSetEnabled={onSetEnvironmentEnabled}
          onUpdate={onUpdateEnvironment}
        />
      </ScrollView>
    </SettingsScreen>
  );
}
