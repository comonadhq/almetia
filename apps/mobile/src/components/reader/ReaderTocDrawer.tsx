import type { ReaderTocItem } from "@almetia/schemas";
import { useCallback } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import type { GeistMobilePalette } from "./geist-theme";

export interface ReaderTocDrawerProps {
  readonly items: readonly ReaderTocItem[];
  readonly palette: GeistMobilePalette;
  readonly activeOffset?: number | undefined;
  readonly onSelectItem: (item: ReaderTocItem) => void;
  readonly onClose: () => void;
}

interface ReaderTocRowProps {
  readonly item: ReaderTocItem;
  readonly palette: GeistMobilePalette;
  readonly active: boolean;
  readonly onSelectItem: (item: ReaderTocItem) => void;
}

function ReaderTocRow({
  item,
  palette,
  active,
  onSelectItem,
}: ReaderTocRowProps) {
  const indent = Math.max(0, Math.min(4, item.level - 1)) * 12;
  const handlePress = useCallback(() => {
    onSelectItem(item);
  }, [item, onSelectItem]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to ${item.text}`}
      accessibilityState={{ selected: active }}
      onPress={handlePress}
      style={[
        styles.row,
        {
          paddingLeft: 10 + indent,
          borderColor: active ? palette.accent : palette.border,
          backgroundColor: palette.background,
        },
      ]}
    >
      <Text
        numberOfLines={2}
        style={[
          styles.rowText,
          item.level <= 2 ? styles.rowHeadingPrimary : styles.rowHeadingSub,
          { color: active ? palette.accent : palette.text },
        ]}
      >
        {item.text}
      </Text>
    </Pressable>
  );
}

function keyExtractor(item: ReaderTocItem): string {
  return item.id;
}

export function ReaderTocDrawer(props: ReaderTocDrawerProps) {
  const { items, palette, activeOffset, onSelectItem, onClose } = props;

  const renderItem = useCallback(
    ({ item }: { readonly item: ReaderTocItem }) => {
      const isActive =
        activeOffset !== undefined &&
        activeOffset >= item.startOffset &&
        activeOffset <= item.endOffset;
      return (
        <ReaderTocRow
          item={item}
          palette={palette}
          active={isActive}
          onSelectItem={onSelectItem}
        />
      );
    },
    [activeOffset, onSelectItem, palette],
  );

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
      accessibilityLabel="Table of contents"
    >
      <View style={styles.header}>
        <Text
          accessibilityRole="header"
          style={[styles.title, { color: palette.text }]}
        >
          Contents ({String(items.length)})
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close Contents"
          onPress={onClose}
          style={[styles.closeButton, { borderColor: palette.border }]}
        >
          <Text style={[styles.closeText, { color: palette.textMuted }]}>
            Close
          </Text>
        </Pressable>
      </View>

      {items.length === 0 ? (
        <Text style={[styles.empty, { color: palette.textMuted }]}>
          No headings in this Document.
        </Text>
      ) : (
        <FlatList
          data={items}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          style={styles.list}
          contentContainerStyle={styles.listBody}
        />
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
    gap: 6,
  },
  row: {
    paddingVertical: 8,
    paddingRight: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  rowText: {
    lineHeight: 19,
  },
  rowHeadingPrimary: {
    fontSize: 14,
    fontWeight: "600",
  },
  rowHeadingSub: {
    fontSize: 13,
    fontWeight: "400",
  },
});
