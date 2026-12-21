import type { LocalLearningEnrolmentRow } from "@almetia/sqlite-sync";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import type { GeistMobilePalette } from "./geist-theme";

export interface ResolvedMobileHighlightItem {
  readonly id: string;
  readonly rowKey?: string | undefined;
  readonly text: string;
  readonly note: string | null;
  readonly color?: string | null | undefined;
  readonly locator?: string | null | undefined;
  readonly attributedTo?: string | null | undefined;
  readonly enrolment?: LocalLearningEnrolmentRow | undefined;
  readonly enrolled?: boolean | undefined;
  readonly paused?: boolean | undefined;
  readonly projectIds?: readonly string[] | undefined;
  readonly isLocalDraft?: boolean | undefined;
  readonly status: "exact" | "reanchored" | "unanchored";
  readonly startOffset: number | null;
}

export interface ReaderHighlightsDrawerProps {
  readonly items: readonly ResolvedMobileHighlightItem[];
  readonly palette: GeistMobilePalette;
  readonly focusedHighlightId?: string | null | undefined;
  readonly onSelectHighlight?: ((startOffset: number) => void) | undefined;
  readonly renderItemActions?:
    ((item: ResolvedMobileHighlightItem) => ReactNode) | undefined;
  readonly onClose?: (() => void) | undefined;
}

export function ReaderHighlightsDrawer(props: ReaderHighlightsDrawerProps) {
  const {
    items,
    palette,
    focusedHighlightId,
    onSelectHighlight,
    renderItemActions,
    onClose,
  } = props;
  const scrollViewRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const rowOffsetsRef = useRef(new Map<string, number>());
  const lastScrolledFocusedIdRef = useRef<string | null>(null);

  const scrollFocusedRowIntoView = useCallback((highlightId: string) => {
    const rowY = rowOffsetsRef.current.get(highlightId);
    if (rowY === undefined) {
      return;
    }
    lastScrolledFocusedIdRef.current = highlightId;
    scrollViewRef.current?.scrollTo({
      y: Math.max(0, rowY - 8),
      animated: false,
    });
  }, []);

  useEffect(() => {
    if (focusedHighlightId === null || focusedHighlightId === undefined) {
      lastScrolledFocusedIdRef.current = null;
      return;
    }
    if (lastScrolledFocusedIdRef.current !== focusedHighlightId) {
      scrollFocusedRowIntoView(focusedHighlightId);
    }
  }, [focusedHighlightId, scrollFocusedRowIntoView]);

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      <View style={styles.header}>
        <Text
          accessibilityRole="header"
          style={[styles.title, { color: palette.text }]}
        >
          Highlights ({String(items.length)})
        </Text>
        {onClose !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close Highlights list"
            onPress={onClose}
            style={[styles.closeButton, { borderColor: palette.border }]}
          >
            <Text style={[styles.closeText, { color: palette.textMuted }]}>
              Close
            </Text>
          </Pressable>
        ) : null}
      </View>

      {items.length === 0 ? (
        <Text style={[styles.empty, { color: palette.textMuted }]}>
          No Highlights on this Document yet. Select prose to create an anchored
          Highlight.
        </Text>
      ) : (
        <ScrollView
          ref={scrollViewRef}
          style={styles.list}
          contentContainerStyle={styles.listBody}
        >
          {items.map((item) => {
            const canJump =
              item.startOffset !== null && onSelectHighlight !== undefined;
            const isFocused = focusedHighlightId === item.id;
            return (
              <View
                key={item.rowKey ?? item.id}
                testID={`reader-highlight-row-${item.id}`}
                onLayout={(event) => {
                  rowOffsetsRef.current.set(
                    item.id,
                    event.nativeEvent.layout.y,
                  );
                  if (
                    focusedHighlightId === item.id &&
                    lastScrolledFocusedIdRef.current !== item.id
                  ) {
                    scrollFocusedRowIntoView(item.id);
                  }
                }}
              >
                <Pressable
                  disabled={!canJump}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isFocused }}
                  onPress={() => {
                    if (item.startOffset !== null && onSelectHighlight) {
                      onSelectHighlight(item.startOffset);
                    }
                  }}
                  style={[
                    styles.card,
                    {
                      backgroundColor: palette.background,
                      borderColor: isFocused ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <View style={styles.cardHeader}>
                    <Text
                      style={[
                        styles.badge,
                        {
                          color:
                            item.status === "unanchored"
                              ? palette.textMuted
                              : palette.accent,
                        },
                      ]}
                    >
                      {item.status === "exact"
                        ? "Anchored"
                        : item.status === "reanchored"
                          ? "Reanchored"
                          : "Unanchored"}
                    </Text>
                    {item.enrolled || item.paused ? (
                      <Text style={[styles.badge, { color: palette.accent }]}>
                        {item.paused ? "Paused" : "In Review"}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={[styles.quote, { color: palette.text }]}>
                    {item.text}
                  </Text>
                  {item.note !== null && item.note.length > 0 ? (
                    <View style={styles.noteWrap}>
                      <MobileMarkdownContent markdown={item.note} compact />
                    </View>
                  ) : null}
                </Pressable>
                {renderItemActions !== undefined ? (
                  <View style={styles.itemActionsRow}>
                    {renderItemActions(item)}
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 14,
    marginTop: 8,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10,
    maxHeight: 280,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 14,
    fontWeight: "600",
  },
  closeButton: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  closeText: {
    fontSize: 12,
    fontWeight: "500",
  },
  empty: {
    fontSize: 13,
    lineHeight: 19,
  },
  list: {
    flexGrow: 0,
  },
  listBody: {
    gap: 8,
  },
  card: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    gap: 4,
  },
  cardHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  badge: {
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase",
  },
  quote: {
    fontSize: 14,
    lineHeight: 20,
  },
  noteWrap: {
    marginTop: 2,
  },
  itemActionsRow: {
    marginTop: 4,
    flexDirection: "row",
    justifyContent: "flex-end",
  },
});
