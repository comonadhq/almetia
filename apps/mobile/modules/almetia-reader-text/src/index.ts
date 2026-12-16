import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";

export interface NativeReaderBlockProp {
  readonly kind: string;
  readonly level?: number | undefined;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface NativeReaderHighlightSpanProp {
  readonly id?: string | undefined;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly color?: string | undefined;
}

export interface NativeReaderMatchSpanProp {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly active: boolean;
}

export interface NativeReaderMediaSlotProp {
  readonly id: string;
  readonly mediaId: string;
  readonly anchorOffset: number;
  readonly alt: string;
  readonly placement: "block" | "inline";
  readonly localPath: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly state: "cached" | "evicted" | "loading" | "missing";
}

export interface NativeSelectionPayload {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly exact: string;
}

export interface NativeScrollProgressPayload {
  readonly progress: number;
  readonly direction?: "forward" | "backward" | undefined;
  readonly scrollable?: boolean | undefined;
}

export interface NativeRetryMediaPayload {
  readonly mediaId: string;
}

export interface NativeHighlightTapPayload {
  readonly highlightId: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface NativeBackgroundTapPayload {
  readonly x: number;
  readonly y: number;
}

export interface NativeReaderMediaAnchor {
  readonly slotId: string;
  readonly fraction: number;
  readonly offsetFromAnchor?: number | undefined;
}

export interface NativeScrollJumpRequest {
  readonly offset: number;
  readonly requestId: number;
  readonly progress?: number | undefined;
  readonly progressUnit?: "scroll" | "utf16" | undefined;
  readonly mediaAnchor?: NativeReaderMediaAnchor | undefined;
}

export interface NativeScrollJumpSettledPayload {
  readonly requestId: number;
  readonly progress: number;
  readonly scrollable: boolean;
  readonly mediaAnchor?: NativeReaderMediaAnchor | undefined;
}

export interface NativeInitialProgressSettledPayload {
  readonly progress: number;
  readonly scrollable: boolean;
  readonly mediaAnchor?: NativeReaderMediaAnchor | undefined;
}

export interface NativeViewportProgressPayload {
  readonly progress: number;
  readonly scrollable: boolean;
}

export interface AlmetiaReaderTextViewProps {
  readonly documentKey?: string | undefined;
  readonly plainText: string;
  readonly blocks?: readonly NativeReaderBlockProp[] | undefined;
  readonly highlights?: readonly NativeReaderHighlightSpanProp[] | undefined;
  readonly matches?: readonly NativeReaderMatchSpanProp[] | undefined;
  readonly media?: readonly NativeReaderMediaSlotProp[] | undefined;
  readonly scrollRequest?: NativeScrollJumpRequest | null | undefined;
  readonly initialProgress?: number | undefined;
  readonly initialProgressUnit?: "scroll" | "utf16" | undefined;
  readonly legacySavedProgress?: number | undefined;
  readonly fontSize?: number | undefined;
  readonly lineHeightMultiple?: number | undefined;
  readonly fontFamily?: "sans" | "serif" | "mono" | undefined;
  readonly horizontalMargin?: number | undefined;
  readonly maxContentWidth?: number | undefined;
  readonly textColor?: string | undefined;
  readonly mutedColor?: string | undefined;
  readonly backgroundColorHex?: string | undefined;
  readonly style?: StyleProp<ViewStyle> | undefined;
  readonly onSelectionChange?:
    | ((event: { readonly nativeEvent: NativeSelectionPayload }) => void)
    | undefined;
  readonly onHighlightAction?:
    | ((event: { readonly nativeEvent: NativeSelectionPayload }) => void)
    | undefined;
  readonly onScrollProgress?:
    | ((event: { readonly nativeEvent: NativeScrollProgressPayload }) => void)
    | undefined;
  readonly onRetryMedia?:
    | ((event: { readonly nativeEvent: NativeRetryMediaPayload }) => void)
    | undefined;
  readonly onHighlightTap?:
    | ((event: { readonly nativeEvent: NativeHighlightTapPayload }) => void)
    | undefined;
  readonly onBackgroundTap?:
    | ((event: { readonly nativeEvent: NativeBackgroundTapPayload }) => void)
    | undefined;
  readonly onScrollJumpSettled?:
    | ((event: {
        readonly nativeEvent: NativeScrollJumpSettledPayload;
      }) => void)
    | undefined;
  readonly onInitialProgressSettled?:
    | ((event: {
        readonly nativeEvent: NativeInitialProgressSettledPayload;
      }) => void)
    | undefined;
  readonly onViewportProgressChange?:
    | ((event: { readonly nativeEvent: NativeViewportProgressPayload }) => void)
    | undefined;
}

export interface NativeSelectionParityResult {
  readonly substrate: "uitextview_native_module";
  readonly utf16Length: number;
  readonly elapsedMs: number;
  readonly slices: readonly NativeSelectionPayload[];
}

interface AlmetiaReaderTextNativeModule {
  readonly measureSelectionParity: (
    plainText: string,
    ranges: readonly {
      readonly startOffset: number;
      readonly endOffset: number;
    }[],
  ) => NativeSelectionParityResult;
}

let cachedNativeModule: AlmetiaReaderTextNativeModule | null | undefined;
let cachedNativeView:
  ComponentType<AlmetiaReaderTextViewProps> | null | undefined;
let testNativeViewOverride:
  ComponentType<AlmetiaReaderTextViewProps> | null | undefined;

export function setNativeReaderTextViewForTests(
  view: ComponentType<AlmetiaReaderTextViewProps> | null | undefined,
): void {
  testNativeViewOverride = view;
}

function loadNativeModule(): AlmetiaReaderTextNativeModule | null {
  if (cachedNativeModule !== undefined) {
    return cachedNativeModule;
  }
  try {
    cachedNativeModule =
      requireOptionalNativeModule<AlmetiaReaderTextNativeModule>(
        "AlmetiaReaderText",
      );
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function isNativeReaderTextAvailable(): boolean {
  return loadNativeModule() !== null;
}

export function getNativeReaderTextView(): ComponentType<AlmetiaReaderTextViewProps> | null {
  if (testNativeViewOverride !== undefined) {
    return testNativeViewOverride;
  }
  if (cachedNativeView !== undefined) {
    return cachedNativeView;
  }
  if (!isNativeReaderTextAvailable()) {
    cachedNativeView = null;
    return null;
  }
  try {
    cachedNativeView =
      requireNativeView<AlmetiaReaderTextViewProps>("AlmetiaReaderText");
  } catch {
    cachedNativeView = null;
  }
  return cachedNativeView;
}

export function measureNativeSelectionParity(
  plainText: string,
  ranges: readonly {
    readonly startOffset: number;
    readonly endOffset: number;
  }[],
): NativeSelectionParityResult | null {
  const mod = loadNativeModule();
  if (mod === null) {
    return null;
  }
  return mod.measureSelectionParity(plainText, ranges);
}
