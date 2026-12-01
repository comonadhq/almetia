import type { DocumentDownloadState } from "@almetia/sqlite-sync";

export type ReaderFontFamily = "serif" | "sans" | "mono";
export type ReaderThemeMode = "light" | "sepia" | "dark";
export type HighlightColorName = "amber" | "blue" | "green" | "pink";

export interface ReaderPreferences {
  readonly fontFamily: ReaderFontFamily;
  readonly fontSize: number;
  readonly lineHeightMultiple: number;
  readonly theme: ReaderThemeMode;
}

export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  fontFamily: "serif",
  fontSize: 17,
  lineHeightMultiple: 1.65,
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

export const GEIST_MOBILE_PALETTES: Record<
  ReaderThemeMode,
  GeistMobilePalette
> = {
  light: {
    background: "#ffffff",
    surface: "#fafafa",
    surfaceSubtle: "#f2f2f2",
    border: "#e5e5e5",
    text: "#171717",
    textMuted: "#666666",
    accent: "#0070f3",
    onAccent: "#ffffff",
    colorScheme: "light",
  },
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
  dark: {
    background: "#0a0a0a",
    surface: "#141414",
    surfaceSubtle: "#1f1f1f",
    border: "#292929",
    text: "#ededed",
    textMuted: "#a1a1a1",
    accent: "#52a8ff",
    onAccent: "#0a0a0a",
    colorScheme: "dark",
  },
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
): DownloadLabelDescriptor {
  switch (state) {
    case "downloaded":
      return {
        label: "Offline",
        detail: "Cached locally for offline reading.",
        backgroundColor: "#eaf7ee",
        textColor: "#246632",
        borderColor: "#c4e6cd",
      };
    case "evicted":
      return {
        label: "Evicted",
        detail:
          "Removed from local cache to stay under the 500 MB cap. Highlights stay on device; open online to re-download.",
        backgroundColor: "#fff4e0",
        textColor: "#8f4a00",
        borderColor: "#f5d7a3",
      };
    case "not_downloaded":
      return {
        label: "Not downloaded",
        detail:
          "Article body has not synced to this device yet. Connect online to download.",
        backgroundColor: "#f2f2f2",
        textColor: "#4d4d4d",
        borderColor: "#dedede",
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
