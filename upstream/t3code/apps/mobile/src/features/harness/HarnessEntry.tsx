import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { Pressable } from "react-native";
import { AppText } from "../../components/ui/AppText";

export function HarnessEntry({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label?: string;
}) {
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-11 self-start justify-center px-4 py-3"
      onPress={() => navigation.navigate("Harness", { environmentId })}
    >
      <AppText className="text-base text-foreground">
        DeepSeek Harness{label ? " · " + label : ""} ›
      </AppText>
    </Pressable>
  );
}
