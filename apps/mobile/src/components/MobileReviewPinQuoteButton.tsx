import { Pressable, StyleSheet, Text } from "react-native";
import { useMobileTheme } from "@/theme/theme-context";

export function MobileReviewPinQuoteButton({
  pinned,
  busy,
  disabled,
  onToggle,
}: {
  readonly pinned: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const { tokens } = useMobileTheme();
  const label = busy
    ? pinned
      ? "Unpinning..."
      : "Pinning..."
    : pinned
      ? "Pinned for Today"
      : "Quote of the Day";
  const isDisabled = busy || disabled;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{
        selected: pinned,
        disabled: isDisabled,
        busy,
      }}
      disabled={isDisabled}
      onPress={onToggle}
      style={[
        styles.button,
        {
          borderColor: pinned ? tokens.colors.success : tokens.colors.border,
          backgroundColor: pinned
            ? tokens.colors.surfaceRaised
            : tokens.colors.surface,
          borderRadius: tokens.radii.small,
          opacity: isDisabled ? 0.5 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.label,
          { color: pinned ? tokens.colors.success : tokens.colors.text },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
    alignSelf: "flex-start",
  },
  label: { fontSize: 12, fontWeight: "600" },
});
