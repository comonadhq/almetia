"use client";

import {
  createLocalStorage,
  createPreference,
  type Preference,
} from "@almetia/ui";

export const READER_FONT_FAMILIES = ["serif", "sans", "mono"] as const;
export type ReaderFontFamily = (typeof READER_FONT_FAMILIES)[number];

export const READER_FONT_SIZES = ["16", "18", "20", "22", "24"] as const;
export type ReaderFontSize = (typeof READER_FONT_SIZES)[number];

export const READER_LINE_HEIGHTS = ["1.5", "1.7", "1.9"] as const;
export type ReaderLineHeight = (typeof READER_LINE_HEIGHTS)[number];

export const READER_MEASURES = ["narrow", "comfortable", "wide"] as const;
export type ReaderMeasure = (typeof READER_MEASURES)[number];

export const READER_TOOLBAR_STATES = ["expanded", "collapsed"] as const;
export type ReaderToolbarState = (typeof READER_TOOLBAR_STATES)[number];

export interface ReaderPreferenceSet {
  readonly fontFamily: Preference<ReaderFontFamily>;
  readonly fontSize: Preference<ReaderFontSize>;
  readonly lineHeight: Preference<ReaderLineHeight>;
  readonly measure: Preference<ReaderMeasure>;
  readonly toolbar: Preference<ReaderToolbarState>;
  readonly all: readonly [
    Preference<ReaderFontFamily>,
    Preference<ReaderFontSize>,
    Preference<ReaderLineHeight>,
    Preference<ReaderMeasure>,
    Preference<ReaderToolbarState>,
  ];
}

export function createReaderPreferences(
  storagePrefix = "almetia-reader",
): ReaderPreferenceSet {
  const fontFamily = createPreference({
    values: READER_FONT_FAMILIES,
    defaultValue: "serif",
    attribute: "data-reader-font",
    storage: createLocalStorage(`${storagePrefix}-font`),
  });
  const fontSize = createPreference({
    values: READER_FONT_SIZES,
    defaultValue: "18",
    attribute: "data-reader-size",
    storage: createLocalStorage(`${storagePrefix}-size`),
  });
  const lineHeight = createPreference({
    values: READER_LINE_HEIGHTS,
    defaultValue: "1.7",
    attribute: "data-reader-leading",
    storage: createLocalStorage(`${storagePrefix}-leading`),
  });
  const measure = createPreference({
    values: READER_MEASURES,
    defaultValue: "comfortable",
    attribute: "data-reader-measure",
    storage: createLocalStorage(`${storagePrefix}-measure`),
  });
  const toolbar = createPreference({
    values: READER_TOOLBAR_STATES,
    defaultValue: "expanded",
    attribute: "data-reader-toolbar",
    storage: createLocalStorage(`${storagePrefix}-toolbar`),
  });

  return {
    fontFamily,
    fontSize,
    lineHeight,
    measure,
    toolbar,
    all: [fontFamily, fontSize, lineHeight, measure, toolbar],
  };
}

export const READER_PREFERENCES: ReaderPreferenceSet =
  createReaderPreferences();

export function isReaderFontFamily(value: string): value is ReaderFontFamily {
  return value === "serif" || value === "sans" || value === "mono";
}

export function isReaderMeasure(value: string): value is ReaderMeasure {
  return value === "narrow" || value === "comfortable" || value === "wide";
}

export function numericFontSizeToPreset(value: number): ReaderFontSize {
  if (value <= 17) return "16";
  if (value <= 19) return "18";
  if (value <= 21) return "20";
  if (value <= 23) return "22";
  return "24";
}

export function fontSizePresetToNumber(preset: ReaderFontSize): number {
  return Number.parseInt(preset, 10);
}

export function numericLineHeightToPreset(value: number): ReaderLineHeight {
  if (value <= 1.6) return "1.5";
  if (value <= 1.8) return "1.7";
  return "1.9";
}

export function lineHeightPresetToNumber(preset: ReaderLineHeight): number {
  return Number.parseFloat(preset);
}

export function readerFontClass(fontFamily: ReaderFontFamily): string {
  switch (fontFamily) {
    case "sans":
      return "font-sans";
    case "mono":
      return "font-mono";
    case "serif":
      return "font-serif";
    default: {
      const exhaustive: never = fontFamily;
      return exhaustive;
    }
  }
}

export function readerFontSizeClass(fontSize: ReaderFontSize): string {
  switch (fontSize) {
    case "16":
      return "text-base";
    case "18":
      return "text-lg";
    case "20":
      return "text-xl";
    case "22":
      return "text-[1.375rem]";
    case "24":
      return "text-2xl";
    default: {
      const exhaustive: never = fontSize;
      return exhaustive;
    }
  }
}

export function readerLineHeightClass(lineHeight: ReaderLineHeight): string {
  switch (lineHeight) {
    case "1.5":
      return "leading-[1.5]";
    case "1.7":
      return "leading-[1.7]";
    case "1.9":
      return "leading-[1.9]";
    default: {
      const exhaustive: never = lineHeight;
      return exhaustive;
    }
  }
}

export function readerMeasureClass(measure: ReaderMeasure): string {
  switch (measure) {
    case "narrow":
      return "max-w-[52ch]";
    case "comfortable":
      return "max-w-[65ch]";
    case "wide":
      return "max-w-[78ch]";
    default: {
      const exhaustive: never = measure;
      return exhaustive;
    }
  }
}
