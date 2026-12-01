import type { ReaderBlock } from "@almetia/schemas";
import { ScrollView, StyleSheet, Text } from "react-native";
import {
  getNativeReaderTextView,
  type NativeReaderHighlightSpanProp,
  type NativeReaderMatchSpanProp,
  type NativeSelectionPayload,
} from "../../../modules/almetia-reader-text/src";
import type { GeistMobilePalette, ReaderPreferences } from "./geist-theme";

export interface ReaderSurfaceProps {
  readonly plainText: string;
  readonly blocks: readonly ReaderBlock[];
  readonly highlights: readonly NativeReaderHighlightSpanProp[];
  readonly matches: readonly NativeReaderMatchSpanProp[];
  readonly scrollToOffset: number | null;
  readonly preferences: ReaderPreferences;
  readonly palette: GeistMobilePalette;
  readonly onSelectionChange: (selection: NativeSelectionPayload) => void;
  readonly onHighlightAction: (selection: NativeSelectionPayload) => void;
  readonly onScrollProgress: (progress: number) => void;
}

export function ReaderSurface(props: ReaderSurfaceProps) {
  const {
    plainText,
    blocks,
    highlights,
    matches,
    scrollToOffset,
    preferences,
    palette,
    onSelectionChange,
    onHighlightAction,
    onScrollProgress,
  } = props;

  const NativeView = getNativeReaderTextView();
  if (NativeView !== null) {
    return (
      <NativeView
        style={[styles.native, { backgroundColor: palette.background }]}
        plainText={plainText}
        blocks={blocks.map((block) => ({
          kind: block.kind,
          ...(block.level !== undefined ? { level: block.level } : {}),
          startOffset: block.startOffset,
          endOffset: block.endOffset,
        }))}
        highlights={highlights}
        matches={matches}
        scrollToOffset={scrollToOffset}
        fontSize={preferences.fontSize}
        lineHeightMultiple={preferences.lineHeightMultiple}
        fontFamily={preferences.fontFamily}
        textColor={palette.text}
        mutedColor={palette.textMuted}
        backgroundColorHex={palette.background}
        onSelectionChange={(event) => onSelectionChange(event.nativeEvent)}
        onHighlightAction={(event) => onHighlightAction(event.nativeEvent)}
        onScrollProgress={(event) =>
          onScrollProgress(event.nativeEvent.progress)
        }
      />
    );
  }

  return (
    <ScrollView
      style={[styles.fallbackScroll, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.fallbackContent}
      onScroll={(event) => {
        const { contentOffset, contentSize, layoutMeasurement } =
          event.nativeEvent;
        const maxScroll = Math.max(
          1,
          contentSize.height - layoutMeasurement.height,
        );
        const ratio = Math.max(0, Math.min(1, contentOffset.y / maxScroll));
        onScrollProgress(ratio);
      }}
      scrollEventThrottle={120}
    >
      <Text
        selectable
        style={{
          color: palette.text,
          fontSize: preferences.fontSize,
          lineHeight: Math.round(
            preferences.fontSize * preferences.lineHeightMultiple,
          ),
          fontFamily:
            preferences.fontFamily === "mono"
              ? "Menlo"
              : preferences.fontFamily === "serif"
                ? "Georgia"
                : undefined,
        }}
      >
        {plainText}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  native: {
    flex: 1,
  },
  fallbackScroll: {
    flex: 1,
  },
  fallbackContent: {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 120,
  },
});
