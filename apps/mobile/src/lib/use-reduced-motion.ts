import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

export function resolveModalAnimationType(
  reduceMotion: boolean,
): "none" | "fade" {
  return reduceMotion ? "none" : "fade";
}

export function resolveStackAnimation(
  reduceMotion: boolean,
): "none" | "default" {
  return reduceMotion ? "none" : "default";
}

export function useReducedMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) {
          setReduceMotion(enabled);
        }
      })
      .catch(() => undefined);

    const subscription = AccessibilityInfo.addEventListener(
      "reduceMotionChanged",
      (enabled) => {
        setReduceMotion(enabled);
      },
    );

    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  return reduceMotion;
}
