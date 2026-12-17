import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeActionButton } from "@/ui/native/controls";
import {
  type GeistMobilePalette,
  type ReaderFontFamily,
  type ReaderMarginPreset,
  type ReaderPreferences,
  type ReaderThemeMode,
} from "./geist-theme";

export interface ReaderPreferencesSheetProps {
  readonly preferences: ReaderPreferences;
  readonly palette: GeistMobilePalette;
  readonly onChange: (next: ReaderPreferences) => void;
  readonly onClose: () => void;
}

const FONT_FAMILIES: readonly {
  readonly value: ReaderFontFamily;
  readonly label: string;
}[] = [
  { value: "serif", label: "Serif" },
  { value: "sans", label: "Sans" },
  { value: "mono", label: "Mono" },
];

const MARGINS: readonly {
  readonly value: ReaderMarginPreset;
  readonly label: string;
}[] = [
  { value: "compact", label: "Compact" },
  { value: "comfortable", label: "Comfortable" },
  { value: "wide", label: "Wide" },
];

const THEMES: readonly {
  readonly value: ReaderThemeMode;
  readonly label: string;
}[] = [
  { value: "light", label: "Light" },
  { value: "sepia", label: "Sepia" },
  { value: "dark", label: "Dark" },
];

export function ReaderPreferencesSheet(props: ReaderPreferencesSheetProps) {
  const { preferences, palette, onChange, onClose } = props;

  const stepFontSize = (delta: number) => {
    const nextSize = Math.max(14, Math.min(26, preferences.fontSize + delta));
    onChange({ ...preferences, fontSize: nextSize });
  };

  const stepLineHeight = (nextLineHeight: number) => {
    onChange({ ...preferences, lineHeightMultiple: nextLineHeight });
  };

  return (
    <View
      style={[
        styles.panel,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
      accessibilityLabel="Reader typography preferences"
    >
      <View style={styles.headerRow}>
        <Text
          accessibilityRole="header"
          style={[styles.title, { color: palette.text }]}
        >
          Appearance & Type
        </Text>
        <NativeActionButton
          label="Done"
          accessibilityLabel="Close preferences"
          colorScheme={palette.colorScheme}
          onPress={onClose}
        />
      </View>

      <View style={styles.section}>
        <Text style={[styles.label, { color: palette.textMuted }]}>Font</Text>
        <View style={styles.row}>
          {FONT_FAMILIES.map((item) => {
            const active = preferences.fontFamily === item.value;
            return (
              <Pressable
                key={item.value}
                accessibilityRole="button"
                accessibilityLabel={`Font ${item.label}`}
                accessibilityState={{ selected: active }}
                onPress={() =>
                  onChange({ ...preferences, fontFamily: item.value })
                }
                style={[
                  styles.chip,
                  {
                    borderColor: active ? palette.accent : palette.border,
                    backgroundColor: active
                      ? palette.accent
                      : palette.surfaceSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.onAccent : palette.text },
                  ]}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.label, { color: palette.textMuted }]}>
          Size ({String(preferences.fontSize)} pt)
        </Text>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Decrease font size"
            onPress={() => stepFontSize(-1)}
            style={[
              styles.chip,
              {
                borderColor: palette.border,
                backgroundColor: palette.surfaceSubtle,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: palette.text }]}>A-</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Increase font size"
            onPress={() => stepFontSize(1)}
            style={[
              styles.chip,
              {
                borderColor: palette.border,
                backgroundColor: palette.surfaceSubtle,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: palette.text }]}>A+</Text>
          </Pressable>
          {[
            { label: "Tight", value: 1.4 },
            { label: "Balanced", value: 1.65 },
            { label: "Airy", value: 1.9 },
          ].map((spacing) => {
            const active =
              Math.abs(preferences.lineHeightMultiple - spacing.value) < 0.05;
            return (
              <Pressable
                key={spacing.label}
                accessibilityRole="button"
                accessibilityLabel={`Line spacing ${spacing.label}`}
                accessibilityState={{ selected: active }}
                onPress={() => stepLineHeight(spacing.value)}
                style={[
                  styles.chip,
                  {
                    borderColor: active ? palette.accent : palette.border,
                    backgroundColor: active
                      ? palette.accent
                      : palette.surfaceSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.onAccent : palette.text },
                  ]}
                >
                  {spacing.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.label, { color: palette.textMuted }]}>
          Margins
        </Text>
        <View style={styles.row}>
          {MARGINS.map((item) => {
            const active = preferences.horizontalMargin === item.value;
            return (
              <Pressable
                key={item.value}
                accessibilityRole="button"
                accessibilityLabel={`Margins ${item.label}`}
                accessibilityState={{ selected: active }}
                onPress={() =>
                  onChange({ ...preferences, horizontalMargin: item.value })
                }
                style={[
                  styles.chip,
                  {
                    borderColor: active ? palette.accent : palette.border,
                    backgroundColor: active
                      ? palette.accent
                      : palette.surfaceSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.onAccent : palette.text },
                  ]}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.label, { color: palette.textMuted }]}>Theme</Text>
        <View style={styles.row}>
          {THEMES.map((item) => {
            const active = preferences.theme === item.value;
            return (
              <Pressable
                key={item.value}
                accessibilityRole="button"
                accessibilityLabel={`Theme ${item.label}`}
                accessibilityState={{ selected: active }}
                onPress={() => onChange({ ...preferences, theme: item.value })}
                style={[
                  styles.chip,
                  {
                    borderColor: active ? palette.accent : palette.border,
                    backgroundColor: active
                      ? palette.accent
                      : palette.surfaceSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.onAccent : palette.text },
                  ]}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    marginHorizontal: 14,
    marginTop: 8,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    gap: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 14,
    fontWeight: "600",
  },
  section: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: "500",
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 13,
    fontWeight: "500",
  },
});
