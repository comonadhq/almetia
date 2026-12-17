import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { GeistMobilePalette } from "./geist-theme";

export interface ReaderFindBarProps {
  readonly query: string;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly palette: GeistMobilePalette;
  readonly onChangeQuery: (query: string) => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
}

export function ReaderFindBar(props: ReaderFindBarProps) {
  const {
    query,
    matchCount,
    activeIndex,
    palette,
    onChangeQuery,
    onPrev,
    onNext,
    onClose,
  } = props;

  const counterLabel =
    query.trim().length === 0
      ? ""
      : matchCount === 0
        ? "0 matches"
        : `${String(activeIndex + 1)} / ${String(matchCount)}`;

  return (
    <View
      style={[
        styles.bar,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      <TextInput
        value={query}
        onChangeText={onChangeQuery}
        placeholder="Find in Document..."
        placeholderTextColor={palette.textMuted}
        accessibilityLabel="Find in Document"
        autoCapitalize="none"
        autoCorrect={false}
        style={[
          styles.input,
          {
            color: palette.text,
            backgroundColor: palette.surfaceSubtle,
            borderColor: palette.border,
          },
        ]}
      />
      {counterLabel.length > 0 ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.counter, { color: palette.textMuted }]}
        >
          {counterLabel}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Previous match"
        disabled={matchCount === 0}
        onPress={onPrev}
        style={[
          styles.navButton,
          {
            borderColor: palette.border,
            opacity: matchCount === 0 ? 0.4 : 1,
          },
        ]}
      >
        <Text style={[styles.navText, { color: palette.text }]}>Prev</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Next match"
        disabled={matchCount === 0}
        onPress={onNext}
        style={[
          styles.navButton,
          {
            borderColor: palette.border,
            opacity: matchCount === 0 ? 0.4 : 1,
          },
        ]}
      >
        <Text style={[styles.navText, { color: palette.text }]}>Next</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close Find bar"
        onPress={onClose}
        style={[styles.navButton, { borderColor: palette.border }]}
      >
        <Text style={[styles.navText, { color: palette.textMuted }]}>Done</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginHorizontal: 14,
    marginTop: 8,
    padding: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  input: {
    flex: 1,
    minHeight: 38,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    fontSize: 14,
  },
  counter: {
    fontSize: 12,
    minWidth: 44,
    textAlign: "center",
  },
  navButton: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  navText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
