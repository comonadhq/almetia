import type {
  DocumentDownloadState,
  LocalReaderPreferences,
} from "@almetia/sqlite-sync";
import {
  GEIST_MOBILE_TOKENS,
  type MobileColorScheme,
} from "../../theme/geist-tokens.generated";

export type ReaderFontFamily = LocalReaderPreferences["fontFamily"];
export type ReaderThemeMode = LocalReaderPreferences["theme"];
export type ReaderMarginPreset = LocalReaderPreferences["horizontalMargin"];
export type HighlightColorName = "amber" | "blue" | "green" | "pink";

export type ReaderPreferences = LocalReaderPreferences;

export const READER_MARGIN_POINTS: Record<ReaderMarginPreset, number> = {
  compact: 12,
  comfortable: 20,
  wide: 32,
};

export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  fontFamily: "serif",
  fontSize: 17,
  lineHeightMultiple: 1.65,
  horizontalMargin: "comfortable",
  theme: "light",
};

export interface GeistMobilePalette {
  readonly background: string;
  readonly surface: string;
  readonly surfaceSubtle: string;
  readonly border: string;
  readonly text: string;
  readonly textMuted: string;
  readonly accent: string;
  readonly onAccent: string;
  readonly colorScheme: "light" | "dark";
}

function buildGeneratedReaderPalette(
  scheme: "light" | "dark",
): GeistMobilePalette {
  const colors = GEIST_MOBILE_TOKENS[scheme].colors;
  return {
    background: colors.background,
    surface: colors.surface,
    surfaceSubtle: colors.surfaceRaised,
    border: colors.border,
    text: colors.text,
    textMuted: colors.textMuted,
    accent: colors.accent,
    onAccent: colors.onAccent,
    colorScheme: scheme,
  };
}

export const GEIST_MOBILE_PALETTES: Record<
  ReaderThemeMode,
  GeistMobilePalette
> = {
  light: buildGeneratedReaderPalette("light"),
  sepia: {
    background: "#faf8f4",
    surface: "#f3efe6",
    surfaceSubtle: "#ebe5d8",
    border: "#e0d8c8",
    text: "#1f1d1a",
    textMuted: "#6b6256",
    accent: "#0060d6",
    onAccent: "#ffffff",
    colorScheme: "light",
  },
  dark: buildGeneratedReaderPalette("dark"),
};

export interface DownloadLabelDescriptor {
  readonly label: string;
  readonly detail: string;
  readonly backgroundColor: string;
  readonly textColor: string;
  readonly borderColor: string;
}

export function describeDownloadState(
  state: DocumentDownloadState,
  scheme: MobileColorScheme = "light",
): DownloadLabelDescriptor {
  const colors = GEIST_MOBILE_TOKENS[scheme].colors;
  switch (state) {
    case "downloaded":
      return {
        label: "Offline",
        detail: "Cached locally for offline reading.",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.success,
        borderColor: colors.border,
      };
    case "evicted":
      return {
        label: "Evicted",
        detail:
          "Removed from local cache to stay under the 500 MB cap. Highlights stay on device; open online to re-download.",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.warning,
        borderColor: colors.border,
      };
    case "not_downloaded":
      return {
        label: "Not downloaded",
        detail:
          "Article body has not synced to this device yet. Connect online to download.",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.textMuted,
        borderColor: colors.border,
      };
    default: {
      const unhandled: never = state;
      return unhandled;
    }
  }
}

export const HIGHLIGHT_SWATCHES: readonly {
  readonly color: HighlightColorName;
  readonly label: string;
  readonly fill: string;
}[] = [
  { color: "amber", label: "Amber", fill: "#f5b82e" },
  { color: "blue", label: "Blue", fill: "#0070f3" },
  { color: "green", label: "Green", fill: "#2e9b4b" },
  { color: "pink", label: "Pink", fill: "#e03e8c" },
];
