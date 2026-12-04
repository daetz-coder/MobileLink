import { useEffect, useState } from "react";
import { Animated, Easing } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { SymbolView } from "../../components/ui/AppSymbol";

export function ThreadWorkingSpinner({ selected = false }: { readonly selected?: boolean }) {
  const reduceMotion = useReducedMotion();
  const [turn] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (reduceMotion) return;
    const spin = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: 3600,
        easing: Easing.linear,
        useNativeDriver: true,
        isInteraction: false,
      }),
    );
    spin.start();
    return () => spin.stop();
  }, [reduceMotion, turn]);

  return (
    <Animated.View
      accessible={false}
      pointerEvents="none"
      className="shrink-0"
      style={{
        transform: [
          { rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) },
        ],
      }}
    >
      <SymbolView
        name="circle.dashed"
        size={13}
        tintColorClassName={
          selected ? "accent-thread-selected-foreground" : "accent-adaptive-sky-600-400"
        }
        type="monochrome"
        weight="semibold"
      />
    </Animated.View>
  );
}
