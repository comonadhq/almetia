import * as AppleAuthentication from "expo-apple-authentication";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useMobileTheme } from "@/theme/theme-context";

export interface AppleSignInButtonProps {
  readonly disabled?: boolean;
  readonly onPress: () => void;
}

export function AppleSignInButton(props: AppleSignInButtonProps) {
  const { scheme, tokens } = useMobileTheme();
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    void AppleAuthentication.isAvailableAsync()
      .then((result) => {
        if (active) {
          setAvailable(result);
        }
      })
      .catch(() => {
        if (active) {
          setAvailable(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  if (!available) {
    return null;
  }

  return (
    <View
      pointerEvents={props.disabled ? "none" : "auto"}
      accessibilityElementsHidden={props.disabled}
      importantForAccessibility={
        props.disabled ? "no-hide-descendants" : "auto"
      }
      style={props.disabled ? styles.disabled : undefined}
    >
      <AppleAuthentication.AppleAuthenticationButton
        buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
        buttonStyle={
          scheme === "dark"
            ? AppleAuthentication.AppleAuthenticationButtonStyle.WHITE
            : AppleAuthentication.AppleAuthenticationButtonStyle.BLACK
        }
        cornerRadius={tokens.radii.small}
        style={[
          styles.button,
          { height: Math.max(44, tokens.controlHeight.lg) },
        ]}
        onPress={() => {
          if (!props.disabled) {
            props.onPress();
          }
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  button: {
    width: "100%",
  },
  disabled: {
    opacity: 0.5,
  },
});
