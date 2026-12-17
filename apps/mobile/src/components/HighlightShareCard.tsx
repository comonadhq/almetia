import { type ComponentRef, forwardRef } from "react";
import { StyleSheet, Text, View } from "react-native";
import { HIGHLIGHT_SWATCHES } from "@/components/reader/geist-theme";
import { useMobileTheme } from "@/theme/theme-context";

export interface HighlightShareCardProps {
  readonly text: string;
  readonly note?: string | null | undefined;
  readonly color?: string | null | undefined;
  readonly sourceTitle?: string | null | undefined;
  readonly author?: string | null | undefined;
  readonly locator?: string | null | undefined;
}

function resolveAccentBarColor(
  color: string | null | undefined,
  fallbackAccent: string,
): string {
  const normalized = color?.trim().toLowerCase();
  if (normalized === "yellow") {
    return (
      HIGHLIGHT_SWATCHES.find((swatch) => swatch.color === "amber")?.fill ??
      fallbackAccent
    );
  }
  const match = HIGHLIGHT_SWATCHES.find(
    (swatch) => swatch.color === normalized,
  );
  return match?.fill ?? fallbackAccent;
}

export const HighlightShareCard = forwardRef<
  ComponentRef<typeof View>,
  HighlightShareCardProps
>(function HighlightShareCard(props, ref) {
  const { tokens } = useMobileTheme();
  const barColor = resolveAccentBarColor(props.color, tokens.colors.accent);
  const attributionParts = [props.sourceTitle, props.author, props.locator]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const uniqueAttribution = [...new Set(attributionParts)];

  return (
    <View
      ref={ref}
      collapsable={false}
      testID="highlight-share-card"
      accessibilityRole="summary"
      accessibilityLabel="Highlight share card preview"
      style={[
        styles.card,
        {
          backgroundColor: tokens.colors.surface,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <View style={styles.bodyRow}>
        <View
          style={[
            styles.accentBar,
            {
              backgroundColor: barColor,
              borderRadius: tokens.radii.small,
            },
          ]}
        />
        <View style={styles.textColumn}>
          <Text style={[styles.quote, { color: tokens.colors.text }]}>
            {props.text}
          </Text>
          {props.note !== undefined &&
          props.note !== null &&
          props.note.trim().length > 0 ? (
            <Text style={[styles.note, { color: tokens.colors.textMuted }]}>
              {props.note}
            </Text>
          ) : null}
        </View>
      </View>
      <View
        style={[styles.footer, { borderTopColor: tokens.colors.separator }]}
      >
        <Text
          numberOfLines={2}
          style={[styles.attribution, { color: tokens.colors.textMuted }]}
        >
          {uniqueAttribution.length > 0
            ? uniqueAttribution.join(" | ")
            : "Almetia Highlight"}
        </Text>
        <Text style={[styles.brand, { color: tokens.colors.textFaint }]}>
          ALMETIA
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    padding: 18,
    gap: 14,
  },
  bodyRow: {
    flexDirection: "row",
    gap: 12,
  },
  accentBar: {
    width: 4,
    alignSelf: "stretch",
  },
  textColumn: {
    flex: 1,
    gap: 8,
  },
  quote: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "500",
  },
  note: {
    fontSize: 13,
    lineHeight: 19,
  },
  footer: {
    borderTopWidth: 1,
    paddingTop: 10,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  attribution: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  brand: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1,
  },
});
