import type { TodayQuote } from "@almetia/schemas";
import { Link } from "expo-router";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { resolveMobileTodayQuoteCard } from "@/lib/mobile-quote";
import { useMobileTheme } from "@/theme/theme-context";

export function MobileQuoteOfTheDayCard({
  quote,
  clearing,
  errorMessage,
  onClear,
  onOpenVerified,
}: {
  readonly quote: TodayQuote;
  readonly clearing: boolean;
  readonly errorMessage: string | null;
  readonly onClear: () => void;
  readonly onOpenVerified?: (() => void) | undefined;
}) {
  const { tokens } = useMobileTheme();
  const card = resolveMobileTodayQuoteCard(quote);
  const clearLabel = clearing ? "Clearing..." : "Clear";
  const noteHasBody =
    quote.kind === "note" && quote.bodyMarkdown.trim().length > 0;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: tokens.colors.surface,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Text style={[styles.kicker, { color: tokens.colors.success }]}>
            QUOTE OF THE DAY
          </Text>
          <View
            style={[
              styles.kindBadge,
              {
                backgroundColor: tokens.colors.surfaceRaised,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text
              style={[styles.kindBadgeText, { color: tokens.colors.textMuted }]}
            >
              {card.kindLabel}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${clearLabel} Quote of the Day`}
          accessibilityState={{ disabled: clearing, busy: clearing }}
          disabled={clearing}
          onPress={onClear}
          style={[
            styles.clearButton,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
              borderRadius: tokens.radii.small,
              opacity: clearing ? 0.5 : 1,
            },
          ]}
        >
          <Text
            style={[styles.clearButtonText, { color: tokens.colors.textMuted }]}
          >
            {clearLabel}
          </Text>
        </Pressable>
      </View>

      {quote.kind === "highlight" ? (
        <View style={styles.bodyGroup}>
          <View
            style={[
              styles.passageBox,
              {
                backgroundColor: tokens.colors.surfaceRaised,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text
              numberOfLines={5}
              style={[styles.passageText, { color: tokens.colors.text }]}
            >
              {quote.text}
            </Text>
          </View>
          {quote.note !== null && quote.note.trim().length > 0 ? (
            <MobileMarkdownContent markdown={quote.note} compact />
          ) : null}
        </View>
      ) : (
        <View style={styles.bodyGroup}>
          <Text
            numberOfLines={2}
            style={[styles.noteTitle, { color: tokens.colors.text }]}
          >
            {quote.title.trim().length > 0
              ? quote.title
              : "Untitled Evergreen Note"}
          </Text>
          {noteHasBody ? (
            <MobileMarkdownContent markdown={quote.bodyMarkdown} compact />
          ) : null}
        </View>
      )}

      <View style={styles.footerRow}>
        {card.attribution !== null ? (
          <Text
            numberOfLines={1}
            style={[styles.attribution, { color: tokens.colors.textMuted }]}
          >
            {card.attribution}
          </Text>
        ) : (
          <View style={styles.spacer} />
        )}
        {onOpenVerified !== undefined ? (
          <Pressable accessibilityRole="link" onPress={onOpenVerified}>
            <Text style={[styles.sourceLink, { color: tokens.colors.accent }]}>
              {card.linkLabel}
            </Text>
          </Pressable>
        ) : (
          <Link href={card.href} asChild>
            <Pressable accessibilityRole="link">
              <Text
                style={[styles.sourceLink, { color: tokens.colors.accent }]}
              >
                {card.linkLabel}
              </Text>
            </Pressable>
          </Link>
        )}
      </View>

      {errorMessage !== null ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.errorText, { color: tokens.colors.danger }]}
        >
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, padding: 14, gap: 10 },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  titleGroup: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  kicker: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  kindBadge: { borderWidth: 1, paddingHorizontal: 7, paddingVertical: 2 },
  kindBadgeText: { fontSize: 11, fontWeight: "600" },
  clearButton: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  clearButtonText: { fontSize: 12, fontWeight: "600" },
  bodyGroup: { gap: 8 },
  passageBox: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10 },
  passageText: { fontSize: 15, lineHeight: 22 },
  noteTitle: { fontSize: 16, fontWeight: "600", lineHeight: 22 },
  footerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 10,
  },
  attribution: { flex: 1, fontSize: 12 },
  spacer: { flex: 1 },
  sourceLink: { fontSize: 13, fontWeight: "600" },
  errorText: { fontSize: 12 },
});
