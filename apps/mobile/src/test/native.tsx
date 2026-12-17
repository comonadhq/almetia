import { mock } from "bun:test";
import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import { JSDOM } from "jsdom";
import * as React from "react";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

export interface RecordedAlertButton {
  readonly text?: string;
  readonly style?: "default" | "cancel" | "destructive";
  readonly onPress?: () => void;
}

export interface RecordedAlert {
  readonly title: string;
  readonly message?: string;
  readonly buttons?: readonly RecordedAlertButton[];
}

export interface TestWindowDimensions {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly fontScale: number;
}

let testPlatformOs: "ios" | "android" = "ios";
let testColorScheme: "light" | "dark" = "light";
let testWindowDimensions: TestWindowDimensions = {
  width: 390,
  height: 844,
  scale: 3,
  fontScale: 1,
};
const windowDimensionListeners = new Set<() => void>();
let nextMockNodeTag = 101;
const mockNodeTags = new WeakMap<object, number>();
let testReduceMotion = false;
const reduceMotionListeners = new Set<(enabled: boolean) => void>();
const recordedAnnouncements: string[] = [];
const recordedAccessibilityFocusTags: number[] = [];
const backHandlerListeners: (() => boolean)[] = [];
const recordedClipboardTexts: string[] = [];
const recordedTextShares: {
  readonly message: string;
  readonly title?: string | undefined;
}[] = [];
const recordedFileShares: {
  readonly uri: string;
  readonly options?: Record<string, unknown> | undefined;
}[] = [];
const recordedReleasedCaptures: string[] = [];
let mockShareTextHandler:
  | ((input: {
      readonly message: string;
      readonly title?: string | undefined;
    }) => Promise<{ readonly action: "sharedAction" | "dismissedAction" }>)
  | null = null;
let mockCaptureRefHandler:
  | ((viewRef: unknown, options?: Record<string, unknown>) => Promise<string>)
  | null = null;
let mockSharingAvailable = true;
let mockShareFileHandler:
  ((uri: string, options?: Record<string, unknown>) => Promise<void>) | null =
  null;
let mockMobileSpaceStore: LocalSpaceStore | null = null;
let mockMobileAuthState: {
  readonly session: {
    readonly access_token: string;
    readonly user: {
      readonly id: string;
      readonly app_metadata: Record<string, unknown>;
    };
  } | null;
  readonly userEmail: string | null;
  readonly configured: boolean;
  readonly loading: boolean;
} = {
  session: {
    access_token: "token-mobile-test",
    user: { id: "user-mobile-test", app_metadata: { provider: "apple" } },
  },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
};
let mockRouteParams: Record<string, string | undefined> = {};
let mockPathname = "/";
let mockScreenFocused = true;
const mockScreenFocusListeners = new Set<() => void>();
let mockRouterCanGoBack = true;
let mockRouterBackCount = 0;
const recordedRouterPushes: unknown[] = [];
let lastTabsTabBarStyle: Record<string, unknown> | undefined;
const recordedAlerts: RecordedAlert[] = [];
export interface RecordedScrollToCall {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly animated?: boolean | undefined;
}
const recordedScrollCalls: RecordedScrollToCall[] = [];
let activeScrollViewLayoutHandler:
  | ((event: {
      readonly nativeEvent: {
        readonly layout: {
          readonly x: number;
          readonly y: number;
          readonly width: number;
          readonly height: number;
        };
      };
    }) => void)
  | undefined;
let activeScrollViewContentSizeHandler:
  ((width: number, height: number) => void) | undefined;
let activeScrollViewBeginDragHandler: (() => void) | undefined;
let activeScrollViewScrollHandler:
  | ((event: {
      readonly nativeEvent: {
        readonly contentOffset: { readonly x: number; readonly y: number };
        readonly contentSize: {
          readonly width: number;
          readonly height: number;
        };
        readonly layoutMeasurement: {
          readonly width: number;
          readonly height: number;
        };
      };
    }) => void)
  | undefined;
export interface RecordedWebViewInstance {
  readonly props: Record<string, unknown>;
  readonly injectedScripts: string[];
  readonly sendMessage: (data: string) => void;
  readonly checkNavigation: (url: string) => boolean;
}
let activeWebViewInstance: RecordedWebViewInstance | null = null;
type MockMeasureLayoutResolver = (testID: string) => {
  readonly x?: number | undefined;
  readonly y: number;
  readonly width?: number | undefined;
  readonly height: number;
} | null;
let activeMockMeasureLayoutResolver: MockMeasureLayoutResolver | null = null;
type MockAsyncMeasureLayoutHandler = (
  testID: string,
  onSuccess: (x: number, y: number, width: number, height: number) => void,
  onFail?: () => void,
) => boolean;
let activeMockAsyncMeasureLayoutHandler: MockAsyncMeasureLayoutHandler | null =
  null;
type MockInnerViewMeasureResolver = (
  callback: (
    x: number,
    y: number,
    width: number,
    height: number,
    pageX: number,
    pageY: number,
  ) => void,
) => void;
let activeMockInnerViewMeasureResolver: MockInnerViewMeasureResolver | null =
  null;
const MOCK_SCROLL_INNER_VIEW = {};
const viewLayoutHandlers = new Map<
  string,
  (event: {
    readonly nativeEvent: {
      readonly layout: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      };
    };
  }) => void
>();

export function getRecordedScrollCalls(): readonly RecordedScrollToCall[] {
  return recordedScrollCalls;
}

export function triggerMockScrollViewLayout(layout: {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}): void {
  activeScrollViewLayoutHandler?.({
    nativeEvent: {
      layout: {
        x: layout.x ?? 0,
        y: layout.y ?? 0,
        width: layout.width,
        height: layout.height,
      },
    },
  });
}

export function triggerMockScrollViewContentSize(
  width: number,
  height: number,
): void {
  activeScrollViewContentSizeHandler?.(width, height);
}

export function triggerMockScrollViewBeginDrag(): void {
  activeScrollViewBeginDragHandler?.();
}

export function triggerMockScrollViewScroll(event: {
  readonly y: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly width?: number;
}): void {
  activeScrollViewScrollHandler?.({
    nativeEvent: {
      contentOffset: { x: 0, y: event.y },
      contentSize: { width: event.width ?? 375, height: event.contentHeight },
      layoutMeasurement: {
        width: event.width ?? 375,
        height: event.viewportHeight,
      },
    },
  });
}

export function triggerMockViewLayout(
  testID: string,
  layout: {
    readonly x?: number;
    readonly y: number;
    readonly width?: number;
    readonly height: number;
  },
): void {
  viewLayoutHandlers.get(testID)?.({
    nativeEvent: {
      layout: {
        x: layout.x ?? 0,
        y: layout.y,
        width: layout.width ?? 320,
        height: layout.height,
      },
    },
  });
}

export function setTestPlatformOs(os: "ios" | "android"): void {
  testPlatformOs = os;
}

export function setTestColorScheme(scheme: "light" | "dark"): void {
  testColorScheme = scheme;
}

export function setTestWindowDimensions(
  dimensions: Partial<TestWindowDimensions>,
): void {
  testWindowDimensions = {
    ...testWindowDimensions,
    ...dimensions,
  };
  for (const listener of windowDimensionListeners) {
    listener();
  }
}

export function setTestReduceMotion(enabled: boolean): void {
  testReduceMotion = enabled;
  for (const listener of reduceMotionListeners) {
    listener(enabled);
  }
}

export function getRecordedAnnouncements(): readonly string[] {
  return recordedAnnouncements;
}

export function getRecordedAccessibilityFocusTags(): readonly number[] {
  return recordedAccessibilityFocusTags;
}

export function triggerMockHardwareBackPress(): boolean {
  for (let i = backHandlerListeners.length - 1; i >= 0; i -= 1) {
    const handler = backHandlerListeners[i];
    if (handler !== undefined && handler() === true) {
      return true;
    }
  }
  return false;
}

export function getRecordedClipboardTexts(): readonly string[] {
  return recordedClipboardTexts;
}

export function getRecordedTextShares(): readonly {
  readonly message: string;
  readonly title?: string | undefined;
}[] {
  return recordedTextShares;
}

export function getRecordedFileShares(): readonly {
  readonly uri: string;
  readonly options?: Record<string, unknown> | undefined;
}[] {
  return recordedFileShares;
}

export function getRecordedReleasedCaptures(): readonly string[] {
  return recordedReleasedCaptures;
}

export function setMockShareTextHandler(
  handler: typeof mockShareTextHandler,
): void {
  mockShareTextHandler = handler;
}

export function setMockCaptureRefHandler(
  handler: typeof mockCaptureRefHandler,
): void {
  mockCaptureRefHandler = handler;
}

export function setMockSharingAvailable(available: boolean): void {
  mockSharingAvailable = available;
}

export function setMockShareFileHandler(
  handler: typeof mockShareFileHandler,
): void {
  mockShareFileHandler = handler;
}

export function setMockMobileSpaceStore(store: LocalSpaceStore | null): void {
  mockMobileSpaceStore = store;
}

export function setMockMobileAuthState(
  next: Partial<typeof mockMobileAuthState>,
): void {
  mockMobileAuthState = {
    ...mockMobileAuthState,
    ...next,
  };
}

export function setMockRouteParams(
  params: Record<string, string | undefined>,
): void {
  mockRouteParams = params;
}

export function setMockPathname(pathname: string): void {
  mockPathname = pathname;
}

export function setMockScreenFocused(focused: boolean): void {
  mockScreenFocused = focused;
  for (const listener of mockScreenFocusListeners) {
    listener();
  }
}

export function setMockRouterCanGoBack(canGoBack: boolean): void {
  mockRouterCanGoBack = canGoBack;
}

export function getRecordedRouterPushes(): readonly unknown[] {
  return recordedRouterPushes;
}

export function getRecordedRouterBackCount(): number {
  return mockRouterBackCount;
}

export function getLastTabsTabBarStyle(): Record<string, unknown> | undefined {
  return lastTabsTabBarStyle;
}

export function getRecordedAlerts(): readonly RecordedAlert[] {
  return recordedAlerts;
}

export function getActiveMockWebView(): RecordedWebViewInstance | null {
  return activeWebViewInstance;
}

export function setMockMeasureLayoutResolver(
  resolver: MockMeasureLayoutResolver | null,
): void {
  activeMockMeasureLayoutResolver = resolver;
}

export function setMockAsyncMeasureLayoutHandler(
  handler: MockAsyncMeasureLayoutHandler | null,
): void {
  activeMockAsyncMeasureLayoutHandler = handler;
}

export function setMockInnerViewMeasureResolver(
  resolver: MockInnerViewMeasureResolver | null,
): void {
  activeMockInnerViewMeasureResolver = resolver;
}

export function resetMobileTestHarness(): void {
  testPlatformOs = "ios";
  testColorScheme = "light";
  testWindowDimensions = {
    width: 390,
    height: 844,
    scale: 3,
    fontScale: 1,
  };
  windowDimensionListeners.clear();
  nextMockNodeTag = 101;
  testReduceMotion = false;
  reduceMotionListeners.clear();
  recordedAnnouncements.length = 0;
  recordedAccessibilityFocusTags.length = 0;
  backHandlerListeners.length = 0;
  recordedClipboardTexts.length = 0;
  recordedTextShares.length = 0;
  recordedFileShares.length = 0;
  recordedReleasedCaptures.length = 0;
  mockShareTextHandler = null;
  mockCaptureRefHandler = null;
  mockSharingAvailable = true;
  mockShareFileHandler = null;
  mockMobileSpaceStore = null;
  mockMobileAuthState = {
    session: {
      access_token: "token-mobile-test",
      user: { id: "user-mobile-test", app_metadata: { provider: "apple" } },
    },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  };
  mockRouteParams = {};
  mockPathname = "/";
  mockScreenFocused = true;
  mockScreenFocusListeners.clear();
  mockRouterCanGoBack = true;
  mockRouterBackCount = 0;
  recordedRouterPushes.length = 0;
  lastTabsTabBarStyle = undefined;
  recordedAlerts.length = 0;
  recordedScrollCalls.length = 0;
  activeScrollViewLayoutHandler = undefined;
  activeScrollViewContentSizeHandler = undefined;
  activeScrollViewBeginDragHandler = undefined;
  activeScrollViewScrollHandler = undefined;
  activeWebViewInstance = null;
  activeMockMeasureLayoutResolver = null;
  activeMockAsyncMeasureLayoutHandler = null;
  activeMockInnerViewMeasureResolver = null;
  viewLayoutHandlers.clear();
}

const FORCE_WINDOW_GLOBALS = new Set([
  "window",
  "document",
  "navigator",
  "Event",
  "EventTarget",
  "CustomEvent",
  "getComputedStyle",
  "localStorage",
  "sessionStorage",
]);

const SKIP_WINDOW_GLOBALS = new Set([
  "globalThis",
  "self",
  "top",
  "parent",
  "frames",
  "length",
  "name",
  "location",
  "history",
  "console",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "fetch",
  "Request",
  "Response",
  "Headers",
  "URL",
  "URLSearchParams",
  "AbortController",
  "AbortSignal",
  "TextEncoder",
  "TextDecoder",
  "atob",
  "btoa",
  "structuredClone",
  "performance",
  "crypto",
]);

let domInitialized = false;

export function ensureMobileTestDom(): void {
  if (domInitialized) {
    return;
  }
  domInitialized = true;

  if (typeof globalThis.document === "undefined") {
    const dom = new JSDOM(
      "<!doctype html><html><head></head><body></body></html>",
      { url: "http://localhost/" },
    );

    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (SKIP_WINDOW_GLOBALS.has(key)) {
        continue;
      }
      const shouldCopy =
        FORCE_WINDOW_GLOBALS.has(key) ||
        (/^[A-Z]/.test(key) && Reflect.get(globalThis, key) === undefined);
      if (!shouldCopy) {
        continue;
      }
      const value: unknown = Reflect.get(dom.window, key);
      if (value !== undefined) {
        Reflect.set(globalThis, key, value);
      }
    }

    if (
      typeof Reflect.get(globalThis, "requestAnimationFrame") === "undefined"
    ) {
      const raf = (cb: FrameRequestCallback): number =>
        Number(setTimeout(() => cb(Date.now()), 0));
      const caf = (id: number): void => {
        clearTimeout(id);
      };
      Reflect.set(dom.window, "requestAnimationFrame", raf);
      Reflect.set(dom.window, "cancelAnimationFrame", caf);
      Reflect.set(globalThis, "requestAnimationFrame", raf);
      Reflect.set(globalThis, "cancelAnimationFrame", caf);
    }
  }

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
}

interface NativeCommonProps {
  readonly children?: React.ReactNode;
  readonly style?: unknown;
  readonly testID?: string;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityLiveRegion?: "none" | "polite" | "assertive";
  readonly accessibilityState?: {
    readonly disabled?: boolean;
    readonly selected?: boolean;
    readonly checked?: boolean | "mixed";
    readonly busy?: boolean;
    readonly expanded?: boolean;
  };
  readonly nativeID?: string;
}

function mapAccessibilityProps(
  props: Omit<NativeCommonProps, "children">,
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  if (props.testID !== undefined) {
    mapped["data-testid"] = props.testID;
  }
  if (props.nativeID !== undefined) {
    mapped.id = props.nativeID;
  }
  if (props.accessibilityLabel !== undefined) {
    mapped["aria-label"] = props.accessibilityLabel;
  }
  if (props.accessibilityHint !== undefined) {
    mapped["aria-description"] = props.accessibilityHint;
  }
  if (props.accessibilityRole !== undefined) {
    mapped.role = props.accessibilityRole;
  }
  if (
    props.accessibilityLiveRegion !== undefined &&
    props.accessibilityLiveRegion !== "none"
  ) {
    mapped["aria-live"] = props.accessibilityLiveRegion;
  }
  if (props.accessibilityState !== undefined) {
    if (props.accessibilityState.disabled !== undefined) {
      mapped["aria-disabled"] = props.accessibilityState.disabled
        ? "true"
        : "false";
    }
    if (props.accessibilityState.selected !== undefined) {
      mapped["aria-selected"] = props.accessibilityState.selected
        ? "true"
        : "false";
    }
    if (props.accessibilityState.checked !== undefined) {
      mapped["aria-checked"] =
        props.accessibilityState.checked === "mixed"
          ? "mixed"
          : props.accessibilityState.checked
            ? "true"
            : "false";
    }
    if (props.accessibilityState.busy !== undefined) {
      mapped["aria-busy"] = props.accessibilityState.busy ? "true" : "false";
    }
    if (props.accessibilityState.expanded !== undefined) {
      mapped["aria-expanded"] = props.accessibilityState.expanded
        ? "true"
        : "false";
    }
  }
  return mapped;
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (style === null || style === undefined || typeof style !== "object") {
    return {};
  }
  if (Array.isArray(style)) {
    const merged: Record<string, unknown> = {};
    for (const item of style) {
      Object.assign(merged, flattenStyle(item));
    }
    return merged;
  }
  return { ...style };
}

interface MockViewProps extends NativeCommonProps {
  readonly onLayout?: (event: {
    readonly nativeEvent: {
      readonly layout: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      };
    };
  }) => void;
}

function mapLayoutMetadata(style: unknown): Record<string, string> {
  const flat = flattenStyle(style);
  const metadata: Record<string, string> = {};
  if (typeof flat.maxHeight === "number") {
    metadata["data-max-height"] = String(flat.maxHeight);
  }
  if (typeof flat.minHeight === "number") {
    metadata["data-min-height"] = String(flat.minHeight);
  }
  if (typeof flat.height === "number") {
    metadata["data-height"] = String(flat.height);
  }
  if (typeof flat.flexGrow === "number") {
    metadata["data-flex-grow"] = String(flat.flexGrow);
  }
  if (typeof flat.flexShrink === "number") {
    metadata["data-flex-shrink"] = String(flat.flexShrink);
  }
  if (typeof flat.flexWrap === "string") {
    metadata["data-flex-wrap"] = flat.flexWrap;
  }
  return metadata;
}

const MockView = React.forwardRef<
  {
    readonly measureLayout?: (
      relativeToNativeNode: unknown,
      onSuccess: (x: number, y: number, width: number, height: number) => void,
      onFail?: () => void,
    ) => void;
  },
  MockViewProps
>(function MockView(props, ref) {
  if (props.testID !== undefined && props.onLayout !== undefined) {
    viewLayoutHandlers.set(props.testID, props.onLayout);
  }
  React.useImperativeHandle(ref, () => {
    if (
      (activeMockMeasureLayoutResolver === null &&
        activeMockAsyncMeasureLayoutHandler === null) ||
      props.testID === undefined
    ) {
      return {};
    }
    const testID = props.testID;
    return {
      measureLayout: (
        _relativeToNativeNode: unknown,
        onSuccess: (
          x: number,
          y: number,
          width: number,
          height: number,
        ) => void,
        onFail?: () => void,
      ) => {
        if (
          activeMockAsyncMeasureLayoutHandler?.(testID, onSuccess, onFail) ===
          true
        ) {
          return;
        }
        const measured = activeMockMeasureLayoutResolver?.(testID) ?? null;
        if (measured === null) {
          onFail?.();
          return;
        }
        onSuccess(
          measured.x ?? 0,
          measured.y,
          measured.width ?? 320,
          measured.height,
        );
      },
    };
  });
  return React.createElement(
    "div",
    {
      ...mapAccessibilityProps(props),
      ...mapLayoutMetadata(props.style),
    },
    props.children,
  );
});

interface MockScrollViewProps extends MockViewProps {
  readonly contentContainerStyle?: unknown;
  readonly onContentSizeChange?: (width: number, height: number) => void;
  readonly onScrollBeginDrag?: () => void;
  readonly onScroll?: (event: {
    readonly nativeEvent: {
      readonly contentOffset: { readonly x: number; readonly y: number };
      readonly contentSize: { readonly width: number; readonly height: number };
      readonly layoutMeasurement: {
        readonly width: number;
        readonly height: number;
      };
    };
  }) => void;
}

const MockScrollView = React.forwardRef<
  {
    readonly scrollTo: (options: RecordedScrollToCall) => void;
    readonly getInnerViewRef: () => object | null;
  },
  MockScrollViewProps
>(function MockScrollView(props, ref) {
  if (props.onLayout !== undefined) {
    activeScrollViewLayoutHandler = props.onLayout;
  }
  if (props.onContentSizeChange !== undefined) {
    activeScrollViewContentSizeHandler = props.onContentSizeChange;
  }
  if (props.onScrollBeginDrag !== undefined) {
    activeScrollViewBeginDragHandler = props.onScrollBeginDrag;
  }
  if (props.onScroll !== undefined) {
    activeScrollViewScrollHandler = props.onScroll;
  }
  React.useImperativeHandle(ref, () => ({
    scrollTo(options: RecordedScrollToCall) {
      recordedScrollCalls.push(options);
    },
    getInnerViewRef() {
      if (activeMockInnerViewMeasureResolver !== null) {
        return {
          measure: (
            callback: (
              x: number,
              y: number,
              width: number,
              height: number,
              pageX: number,
              pageY: number,
            ) => void,
          ) => {
            activeMockInnerViewMeasureResolver?.(callback);
          },
        };
      }
      return activeMockMeasureLayoutResolver !== null
        ? MOCK_SCROLL_INNER_VIEW
        : null;
    },
  }));
  const flattenedContent = flattenStyle(props.contentContainerStyle);
  const contentPaddingHorizontal =
    typeof flattenedContent?.paddingHorizontal === "number"
      ? String(flattenedContent.paddingHorizontal)
      : undefined;
  return React.createElement(
    "div",
    {
      ...mapAccessibilityProps(props),
      ...mapLayoutMetadata(props.style),
      "data-scrollview": "true",
      ...(contentPaddingHorizontal !== undefined
        ? { "data-content-padding-horizontal": contentPaddingHorizontal }
        : {}),
    },
    props.children,
  );
});

function MockText(props: NativeCommonProps) {
  return React.createElement(
    "span",
    mapAccessibilityProps(props),
    props.children,
  );
}

interface MockPressableProps extends Omit<NativeCommonProps, "children"> {
  readonly children?:
    | React.ReactNode
    | ((state: { readonly pressed: boolean }) => React.ReactNode);
  readonly disabled?: boolean | null;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
}

const MockPressable = React.forwardRef<HTMLButtonElement, MockPressableProps>(
  function MockPressable(props, ref) {
    const isDisabled = Boolean(props.disabled);
    const renderedChildren =
      typeof props.children === "function"
        ? props.children({ pressed: false })
        : props.children;
    const aria = mapAccessibilityProps(props);
    return React.createElement(
      "button",
      {
        ref,
        type: "button",
        ...aria,
        disabled: isDisabled,
        "aria-disabled": isDisabled ? "true" : aria["aria-disabled"],
        onClick: isDisabled ? undefined : props.onPress,
        onContextMenu: isDisabled
          ? undefined
          : (event: React.MouseEvent<HTMLButtonElement>) => {
              event.preventDefault();
              props.onLongPress?.();
            },
      },
      renderedChildren,
    );
  },
);

interface MockTextInputProps extends NativeCommonProps {
  readonly value?: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly editable?: boolean;
  readonly multiline?: boolean;
  readonly onChangeText?: (text: string) => void;
  readonly onSubmitEditing?: (event: {
    readonly nativeEvent: { readonly text: string };
  }) => void;
}

function MockTextInput(props: MockTextInputProps) {
  const isDisabled = props.editable === false;
  const aria = mapAccessibilityProps(props);
  if (props.multiline) {
    return React.createElement("textarea", {
      ...aria,
      value: props.value,
      defaultValue: props.value === undefined ? props.defaultValue : undefined,
      placeholder: props.placeholder,
      disabled: isDisabled,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
        props.onChangeText?.(event.currentTarget.value);
      },
    });
  }
  return React.createElement("input", {
    type: "text",
    ...aria,
    ...mapLayoutMetadata(props.style),
    value: props.value,
    defaultValue: props.value === undefined ? props.defaultValue : undefined,
    placeholder: props.placeholder,
    disabled: isDisabled,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      props.onChangeText?.(event.currentTarget.value);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        props.onSubmitEditing?.({
          nativeEvent: { text: event.currentTarget.value },
        });
      }
    },
  });
}

interface MockSwitchProps extends NativeCommonProps {
  readonly value?: boolean;
  readonly disabled?: boolean;
  readonly onValueChange?: (value: boolean) => void;
}

function MockSwitch(props: MockSwitchProps) {
  const aria = mapAccessibilityProps(props);
  return React.createElement("input", {
    type: "checkbox",
    role: "switch",
    ...aria,
    checked: Boolean(props.value),
    disabled: Boolean(props.disabled),
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      props.onValueChange?.(event.currentTarget.checked);
    },
  });
}

function MockActivityIndicator(props: NativeCommonProps) {
  return React.createElement("div", {
    role: "progressbar",
    "aria-label": props.accessibilityLabel ?? "Loading",
    ...mapAccessibilityProps(props),
  });
}

interface MockModalProps extends NativeCommonProps {
  readonly visible?: boolean;
  readonly animationType?: "none" | "slide" | "fade";
  readonly onRequestClose?: () => void;
}

function MockModal(props: MockModalProps) {
  if (props.visible === false) {
    return null;
  }
  return React.createElement(
    "div",
    {
      role: "dialog",
      "aria-modal": "true",
      "data-animation-type": props.animationType ?? "none",
      ...mapAccessibilityProps(props),
    },
    props.children,
  );
}

interface MockImageProps extends NativeCommonProps {
  readonly source?: { readonly uri?: string } | number;
}

function MockImage(props: MockImageProps) {
  const src =
    typeof props.source === "object" && props.source !== null
      ? props.source.uri
      : undefined;
  return React.createElement("img", {
    src,
    alt: props.accessibilityLabel ?? "",
    ...mapAccessibilityProps(props),
  });
}

interface MockFlatListProps<T> extends NativeCommonProps {
  readonly data?: readonly T[] | null;
  readonly renderItem?: (info: {
    readonly item: T;
    readonly index: number;
  }) => React.ReactNode;
  readonly keyExtractor?: (item: T, index: number) => string;
  readonly ListHeaderComponent?: React.ReactNode | React.ComponentType;
  readonly ListFooterComponent?: React.ReactNode | React.ComponentType;
  readonly ListEmptyComponent?: React.ReactNode | React.ComponentType;
}

function renderSlot(
  slot: React.ReactNode | React.ComponentType | undefined,
): React.ReactNode {
  if (slot === undefined || slot === null) {
    return null;
  }
  if (typeof slot === "function") {
    const Component = slot;
    return React.createElement(Component);
  }
  return slot;
}

function MockFlatList<T>(props: MockFlatListProps<T>) {
  const items = props.data ?? [];
  const rows =
    items.length === 0
      ? renderSlot(props.ListEmptyComponent)
      : items.map((item, index) => {
          const key = props.keyExtractor
            ? props.keyExtractor(item, index)
            : String(index);
          return React.createElement(
            React.Fragment,
            { key },
            props.renderItem ? props.renderItem({ item, index }) : null,
          );
        });
  return React.createElement(
    "div",
    mapAccessibilityProps(props),
    renderSlot(props.ListHeaderComponent),
    rows,
    renderSlot(props.ListFooterComponent),
  );
}

function MockRefreshControl(props: NativeCommonProps) {
  return React.createElement("div", mapAccessibilityProps(props));
}

ensureMobileTestDom();

mock.module("react-native", () => ({
  View: MockView,
  SafeAreaView: MockView,
  KeyboardAvoidingView: MockView,
  ScrollView: MockScrollView,
  Text: MockText,
  Pressable: MockPressable,
  TouchableOpacity: MockPressable,
  TouchableHighlight: MockPressable,
  TextInput: MockTextInput,
  Switch: MockSwitch,
  ActivityIndicator: MockActivityIndicator,
  Modal: MockModal,
  Image: MockImage,
  FlatList: MockFlatList,
  RefreshControl: MockRefreshControl,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
    flatten: flattenStyle,
    hairlineWidth: 1,
    absoluteFillObject: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
    },
  },
  Platform: {
    get OS(): "ios" | "android" {
      return testPlatformOs;
    },
    Version: 18,
    select: <T,>(
      spec: Partial<Record<"ios" | "android" | "web" | "default", T>>,
    ): T | undefined => spec[testPlatformOs] ?? spec.default,
  },
  useColorScheme: () => testColorScheme,
  useWindowDimensions: () =>
    React.useSyncExternalStore(
      (listener) => {
        windowDimensionListeners.add(listener);
        return () => {
          windowDimensionListeners.delete(listener);
        };
      },
      () => testWindowDimensions,
    ),
  Appearance: {
    getColorScheme: () => testColorScheme,
    addChangeListener: () => ({ remove: () => {} }),
  },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => testReduceMotion,
    addEventListener: (
      eventName: string,
      handler: (enabled: boolean) => void,
    ) => {
      if (eventName === "reduceMotionChanged") {
        reduceMotionListeners.add(handler);
        return {
          remove: () => {
            reduceMotionListeners.delete(handler);
          },
        };
      }
      return { remove: () => {} };
    },
    announceForAccessibility: (message: string) => {
      recordedAnnouncements.push(message);
    },
    setAccessibilityFocus: (reactTag: number) => {
      recordedAccessibilityFocusTags.push(reactTag);
    },
  },
  findNodeHandle: (node: unknown) => {
    if (node === null || node === undefined) return null;
    if (typeof node === "number") return node;
    if (typeof node === "object") {
      const existing = mockNodeTags.get(node);
      if (existing !== undefined) return existing;
      const assigned = nextMockNodeTag;
      nextMockNodeTag += 1;
      mockNodeTags.set(node, assigned);
      return assigned;
    }
    return 101;
  },
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: readonly RecordedAlertButton[],
    ) => {
      recordedAlerts.push({ title, message, buttons });
    },
  },
  BackHandler: {
    addEventListener: (eventName: string, handler: () => boolean) => {
      if (eventName === "hardwareBackPress") {
        backHandlerListeners.push(handler);
        return {
          remove: () => {
            const idx = backHandlerListeners.indexOf(handler);
            if (idx >= 0) backHandlerListeners.splice(idx, 1);
          },
        };
      }
      return { remove: () => {} };
    },
  },
  Keyboard: {
    dismiss: () => {},
    addListener: () => ({ remove: () => {} }),
  },
  Linking: {
    openURL: async () => {},
    canOpenURL: async () => true,
  },
  Share: {
    share: async (content: {
      readonly message: string;
      readonly title?: string | undefined;
    }) => {
      recordedTextShares.push(content);
      if (mockShareTextHandler !== null) {
        return mockShareTextHandler(content);
      }
      return { action: "sharedAction" as const };
    },
  },
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => {} }),
  },
  StatusBar: {
    currentHeight: 24,
  },
}));

mock.module("react-native-webview", () => {
  interface MockWebViewProps extends NativeCommonProps {
    readonly source?: { readonly html?: string; readonly uri?: string };
    readonly originWhitelist?: readonly string[];
    readonly allowFileAccess?: boolean;
    readonly allowFileAccessFromFileURLs?: boolean;
    readonly allowUniversalAccessFromFileURLs?: boolean;
    readonly domStorageEnabled?: boolean;
    readonly mixedContentMode?: string;
    readonly javaScriptEnabled?: boolean;
    readonly javaScriptCanOpenWindowsAutomatically?: boolean;
    readonly setSupportMultipleWindows?: boolean;
    readonly onMessage?: (event: {
      readonly nativeEvent: { readonly data: string };
    }) => void;
    readonly onShouldStartLoadWithRequest?: (request: {
      readonly url: string;
    }) => boolean;
    readonly onLoadEnd?: () => void;
  }

  const MockWebView = React.forwardRef<
    { readonly injectJavaScript: (script: string) => void },
    MockWebViewProps
  >(function MockWebView(props, ref) {
    const scriptsRef = React.useRef<string[]>([]);

    React.useImperativeHandle(ref, () => ({
      injectJavaScript(script: string) {
        scriptsRef.current.push(script);
      },
    }));

    activeWebViewInstance = {
      props: { ...props },
      injectedScripts: scriptsRef.current,
      sendMessage(data: string) {
        props.onMessage?.({ nativeEvent: { data } });
      },
      checkNavigation(url: string) {
        return props.onShouldStartLoadWithRequest?.({ url }) ?? true;
      },
    };

    return React.createElement("div", {
      ...mapAccessibilityProps(props),
      "data-webview": "true",
      "data-has-html":
        typeof props.source?.html === "string" ? "true" : "false",
    });
  });

  return {
    WebView: MockWebView,
    default: MockWebView,
  };
});

mock.module("expo-clipboard", () => ({
  setStringAsync: async (text: string) => {
    recordedClipboardTexts.push(text);
    return true;
  },
  getStringAsync: async () =>
    recordedClipboardTexts[recordedClipboardTexts.length - 1] ?? "",
}));

mock.module("expo-sharing", () => ({
  isAvailableAsync: async () => mockSharingAvailable,
  shareAsync: async (uri: string, options?: Record<string, unknown>) => {
    recordedFileShares.push({ uri, options });
    if (mockShareFileHandler !== null) {
      await mockShareFileHandler(uri, options);
    }
  },
}));

mock.module("react-native-view-shot", () => {
  const MockViewShot = React.forwardRef<HTMLDivElement, NativeCommonProps>(
    function MockViewShot(props, ref) {
      return React.createElement("div", {
        ...mapAccessibilityProps(props),
        ref,
      });
    },
  );
  const captureRef = async (
    viewRef: unknown,
    options?: Record<string, unknown>,
  ) => {
    if (mockCaptureRefHandler !== null) {
      return mockCaptureRefHandler(viewRef, options);
    }
    return "file:///tmp/almetia-highlight-card.png";
  };
  const releaseCapture = (uri: string) => {
    recordedReleasedCaptures.push(uri);
  };
  return {
    default: Object.assign(MockViewShot, { captureRef, releaseCapture }),
    captureRef,
    releaseCapture,
  };
});

let appTestMocksInstalled = false;

export function installMobileAppTestMocks(): void {
  if (appTestMocksInstalled) {
    return;
  }
  appTestMocksInstalled = true;

  mock.module("expo", () => ({
    CodedError: Error,
    UnavailabilityError: Error,
    NativeModule: class {},
    EventEmitter: class {},
    SharedObject: class {},
    requireNativeView: () => null,
    requireOptionalNativeModule: () => null,
    requireNativeModule: () => ({}),
  }));

  mock.module("expo-secure-store", () => ({
    getItemAsync: async () => null,
    setItemAsync: async () => {},
    deleteItemAsync: async () => {},
  }));

  mock.module("expo-linking", () => ({
    createURL: (path: string) => `almetia://${path}`,
    openURL: async () => true,
    canOpenURL: async () => true,
  }));

  mock.module("expo-web-browser", () => ({
    openBrowserAsync: async () => ({ type: "opened" }),
  }));

  mock.module("expo-router", () => ({
    Link: ({ children }: { readonly children?: React.ReactNode }) =>
      children ?? null,
    Stack: Object.assign(
      ({
        children,
        screenOptions,
      }: {
        readonly children?: React.ReactNode;
        readonly screenOptions?: Record<string, unknown>;
      }) =>
        React.createElement(
          "div",
          {
            "data-testid": "mock-stack",
            "data-animation": String(screenOptions?.animation ?? "default"),
          },
          children,
        ),
      { Screen: () => null },
    ),
    Tabs: Object.assign(
      ({
        children,
        screenOptions,
      }: {
        readonly children?: React.ReactNode;
        readonly screenOptions?: {
          readonly tabBarStyle?: Record<string, unknown>;
        };
      }) => {
        lastTabsTabBarStyle = screenOptions?.tabBarStyle;
        return React.createElement(
          "div",
          {
            "data-testid": "mock-tabs",
            "data-tabbar-display": String(
              screenOptions?.tabBarStyle?.display ?? "flex",
            ),
          },
          children,
        );
      },
      { Screen: () => null },
    ),
    useRouter: () => ({
      push: (target: unknown) => {
        recordedRouterPushes.push(target);
      },
      replace: (target: unknown) => {
        recordedRouterPushes.push(target);
      },
      back: () => {
        mockRouterBackCount += 1;
      },
      canGoBack: () => mockRouterCanGoBack,
    }),
    usePathname: () => mockPathname,
    useLocalSearchParams: () => mockRouteParams,
    useFocusEffect: (cb: () => void | (() => void)) => {
      const focused = React.useSyncExternalStore(
        (listener) => {
          mockScreenFocusListeners.add(listener);
          return () => {
            mockScreenFocusListeners.delete(listener);
          };
        },
        () => mockScreenFocused,
      );
      React.useEffect(() => {
        if (!focused) return undefined;
        return cb();
      }, [cb, focused]);
    },
  }));

  mock.module("@/lib/local-db", () => ({
    getMobileSpaceStore: () => {
      if (mockMobileSpaceStore === null) {
        throw new Error("Mock mobile space store is not initialized");
      }
      return mockMobileSpaceStore;
    },
    getOpenMobileSpaceStore: () => mockMobileSpaceStore,
    deleteMobileSpaceDatabase: async () => {},
    getExpoShareKeyStore: () => ({
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    }),
    clearExpoShareKeyStore: () => {},
  }));

  mock.module("@/lib/auth/auth-context", () => ({
    useMobileAuth: () => ({
      ...mockMobileAuthState,
      signOut: async () => ({ status: "signed_out" as const }),
    }),
  }));

  mock.module("@/lib/auth/supabase", () => ({
    DEFAULT_MOBILE_API_URL: "https://api.almetia.test",
    sendMobileEmailOtp: async () => {},
    verifyMobileEmailOtp: async () => {},
    signInWithMobileApple: async () => null,
    signInWithMobileGoogle: async () => null,
  }));

  mock.module("@/lib/sync-active-space", () => ({
    confirmPendingSpaceSwitchChanges: async () => true,
    syncActiveMobileSpace: async () => ({
      ok: true,
      result: { cancelled: false, requiresSignIn: false, failedCount: 0 },
    }),
  }));

  mock.module("@/components/auth/AppleSignInButton", () => ({
    AppleSignInButton: () => null,
  }));
}

const testingLibrary = await import("@testing-library/react/pure");

export const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  testingLibrary;
