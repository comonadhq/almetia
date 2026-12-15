import {
  buildHighlightAnchor,
  createHighlightResolutionIndex,
  type HighlightAnchor,
  HighlightAnchorSchema,
  projectMarkdownToReaderText,
  type ReaderBlock,
  type ReaderProjection,
  type Result,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import {
  getMobileSyncEpoch,
  subscribeMobileSyncInvalidation,
} from "./sync-lifecycle";

export type ReaderSelectionSubstrate =
  "uitextview_native_module" | "react_native_webview";

export type NativeSelectionError =
  "invalid_range" | "empty_selection" | "offset_mismatch";

export interface NativeSelectionEvent {
  readonly snapshotId: string;
  readonly plainText: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly exact?: string | undefined;
}

export interface WebViewDomSelectionEvent {
  readonly snapshotId: string;
  readonly projection: ReaderProjection;
  readonly startBlockIndex: number;
  readonly startBlockOffset: number;
  readonly endBlockIndex: number;
  readonly endBlockOffset: number;
  readonly exact?: string | undefined;
}

export interface SubstrateProbeCase {
  readonly label: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly exact: string;
}

export interface SubstrateBenchmarkReport {
  readonly documentUtf8Bytes: number;
  readonly plainTextUtf16Length: number;
  readonly probeCount: number;
  readonly uitextview: {
    readonly substrate: "uitextview_native_module";
    readonly exactMatches: number;
    readonly driftCount: number;
    readonly elapsedMs: number;
    readonly requiresExtraRuntime: false;
    readonly nativeEditMenuSupport: true;
  };
  readonly webview: {
    readonly substrate: "react_native_webview";
    readonly exactMatches: number;
    readonly driftCount: number;
    readonly elapsedMs: number;
    readonly requiresExtraRuntime: true;
    readonly nativeEditMenuSupport: false;
  };
  readonly winner: ReaderSelectionSubstrate;
  readonly reason: string;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function splitsSurrogatePair(
  text: string,
  startOffset: number,
  endOffset: number,
): boolean {
  if (
    startOffset > 0 &&
    startOffset < text.length &&
    isLowSurrogate(text.charCodeAt(startOffset)) &&
    isHighSurrogate(text.charCodeAt(startOffset - 1))
  ) {
    return true;
  }
  if (
    endOffset > 0 &&
    endOffset < text.length &&
    isLowSurrogate(text.charCodeAt(endOffset)) &&
    isHighSurrogate(text.charCodeAt(endOffset - 1))
  ) {
    return true;
  }
  return false;
}

/** Maps a native iOS UITextView UTF-16 NSRange selection into a web-compatible HighlightAnchor. */
export function mapNativeSelection(
  event: NativeSelectionEvent,
): Result<HighlightAnchor, NativeSelectionError> {
  const { snapshotId, plainText, startOffset, endOffset, exact } = event;
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    endOffset > plainText.length ||
    splitsSurrogatePair(plainText, startOffset, endOffset)
  ) {
    return { ok: false, error: "invalid_range" };
  }

  const expectedSlice = plainText.slice(startOffset, endOffset);
  if (exact !== undefined && exact !== expectedSlice) {
    return { ok: false, error: "offset_mismatch" };
  }

  const built = buildHighlightAnchor({
    snapshotId,
    plainText,
    startOffset,
    endOffset,
  });
  if (!built.ok) {
    return built;
  }
  return built;
}

/** Maps a WebView block-local DOM Range selection onto projected plainText offsets. */
export function mapWebViewDomSelection(
  event: WebViewDomSelectionEvent,
): Result<HighlightAnchor, NativeSelectionError> {
  const startBlock = event.projection.blocks[event.startBlockIndex];
  const endBlock = event.projection.blocks[event.endBlockIndex];
  if (startBlock === undefined || endBlock === undefined) {
    return { ok: false, error: "invalid_range" };
  }
  if (
    !Number.isInteger(event.startBlockOffset) ||
    !Number.isInteger(event.endBlockOffset) ||
    event.startBlockOffset < 0 ||
    event.startBlockOffset > startBlock.text.length ||
    event.endBlockOffset < 0 ||
    event.endBlockOffset > endBlock.text.length
  ) {
    return { ok: false, error: "invalid_range" };
  }
  const startOffset = startBlock.startOffset + event.startBlockOffset;
  const endOffset = endBlock.startOffset + event.endBlockOffset;
  return mapNativeSelection({
    snapshotId: event.snapshotId,
    plainText: event.projection.plainText,
    startOffset,
    endOffset,
    exact: event.exact,
  });
}

function locateBlockPosition(
  blocks: readonly ReaderBlock[],
  offset: number,
): { readonly blockIndex: number; readonly localOffset: number } | null {
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block === undefined) continue;
    if (offset >= block.startOffset && offset <= block.endOffset) {
      return {
        blockIndex: i,
        localOffset: offset - block.startOffset,
      };
    }
  }
  return null;
}

/** Generates a deterministic 50 KB+ Markdown fixture containing emoji, ZWJ sequences, CJK, and structured blocks. */
export function createSelectionSpikeDocument(): string {
  const sections: string[] = [
    "# Offline Commonplace Reading 🚀",
    "",
    "Readers highlight ideas across **iPhone** 📱 and **Web** 💻 without losing anchor precision.",
    "",
    "> Great notes survive every device boundary — even with family emoji 👨‍👩‍👧‍👦, flags 🇺🇦, and café accents.",
    "",
    "- Surrogate pair check: 🚀✨📚 anchors stay exact in UTF-16.",
    "- Multilingual prose: 東京の図書館で読んだ本と résumé drafts stay aligned.",
    "",
    "```ts",
    "const offset = plainText.indexOf('🚀');",
    "```",
  ];

  const fillerParagraph =
    "Deep reading rewards deliberate annotation 📚. When an article is cached locally in SQLite, a reader can travel offline, select any sentence across paragraphs or emoji 👨‍👩‍👧‍👦 boundaries, and trust that the resulting Highlight resolves identically on the web reader later.";

  let body = sections.join("\n");
  let sectionIndex = 1;
  while (new TextEncoder().encode(body).byteLength < 52_000) {
    body += `\n\n## Chapter ${String(sectionIndex)}: Field Notes 🧭\n\n${fillerParagraph} Passage marker #${String(sectionIndex)} 🚀 café 東京.\n\n> Marginalia ${String(sectionIndex)}: preserve prefix and suffix context around 👨‍👩‍👧‍👦 and 🇺🇦.`;
    sectionIndex += 1;
  }
  return body;
}

/** Extracts representative UTF-16 probe ranges (emoji, ZWJ, cross-block, tail) from a projection. */
export function buildSelectionSpikeProbes(
  projection: ReaderProjection,
): readonly SubstrateProbeCase[] {
  const text = projection.plainText;
  const targets: readonly {
    readonly label: string;
    readonly needle: string;
  }[] = [
    { label: "heading-emoji", needle: "Reading 🚀" },
    { label: "zwj-family", needle: "family emoji 👨‍👩‍👧‍👦, flags 🇺🇦" },
    { label: "cjk-accent", needle: "東京の図書館で読んだ本と résumé" },
    { label: "code-block", needle: "plainText.indexOf('🚀')" },
    {
      label: "cross-block",
      needle:
        "anchors stay exact in UTF-16.\n\nMultilingual prose: 東京の図書館",
    },
    {
      label: "tail-passage",
      needle: "preserve prefix and suffix context around 👨‍👩‍👧‍👦 and 🇺🇦.",
    },
  ];

  const probes: SubstrateProbeCase[] = [];
  for (const target of targets) {
    const startOffset =
      target.label === "tail-passage"
        ? text.lastIndexOf(target.needle)
        : text.indexOf(target.needle);
    if (startOffset < 0) continue;
    const endOffset = startOffset + target.needle.length;
    probes.push({
      label: target.label,
      startOffset,
      endOffset,
      exact: text.slice(startOffset, endOffset),
    });
  }
  return probes;
}

/** Benchmarks UITextView UTF-16 NSRange mapping against WebView DOM block-offset projection on a 50 KB+ fixture. */
export function evaluateSelectionSubstrates(
  markdown: string,
  snapshotId: string,
): SubstrateBenchmarkReport {
  const projection = projectMarkdownToReaderText(markdown);
  const probes = buildSelectionSpikeProbes(projection);
  const documentUtf8Bytes = new TextEncoder().encode(markdown).byteLength;

  const resolutionIndex = createHighlightResolutionIndex(projection.plainText);

  const uiStart = performance.now();
  let uiExact = 0;
  let uiDrift = 0;
  for (const probe of probes) {
    const mapped = mapNativeSelection({
      snapshotId,
      plainText: projection.plainText,
      startOffset: probe.startOffset,
      endOffset: probe.endOffset,
      exact: probe.exact,
    });
    if (!mapped.ok) {
      uiDrift += 1;
      continue;
    }
    const resolved = resolveHighlightAnchor(
      projection.plainText,
      mapped.value,
      snapshotId,
      resolutionIndex,
    );
    if (resolved.status === "exact" && resolved.exact === probe.exact) {
      uiExact += 1;
    } else {
      uiDrift += 1;
    }
  }
  const uiElapsedMs = Math.max(0, performance.now() - uiStart);

  const webStart = performance.now();
  let webExact = 0;
  let webDrift = 0;
  for (const probe of probes) {
    const startPos = locateBlockPosition(projection.blocks, probe.startOffset);
    const endPos = locateBlockPosition(projection.blocks, probe.endOffset);
    if (startPos === null || endPos === null) {
      webDrift += 1;
      continue;
    }
    const mapped = mapWebViewDomSelection({
      snapshotId,
      projection,
      startBlockIndex: startPos.blockIndex,
      startBlockOffset: startPos.localOffset,
      endBlockIndex: endPos.blockIndex,
      endBlockOffset: endPos.localOffset,
      exact: probe.exact,
    });
    if (!mapped.ok) {
      webDrift += 1;
      continue;
    }
    const resolved = resolveHighlightAnchor(
      projection.plainText,
      mapped.value,
      snapshotId,
      resolutionIndex,
    );
    if (resolved.status === "exact" && resolved.exact === probe.exact) {
      webExact += 1;
    } else {
      webDrift += 1;
    }
  }
  const webElapsedMs = Math.max(0, performance.now() - webStart);

  return {
    documentUtf8Bytes,
    plainTextUtf16Length: projection.plainText.length,
    probeCount: probes.length,
    uitextview: {
      substrate: "uitextview_native_module",
      exactMatches: uiExact,
      driftCount: uiDrift,
      elapsedMs: uiElapsedMs,
      requiresExtraRuntime: false,
      nativeEditMenuSupport: true,
    },
    webview: {
      substrate: "react_native_webview",
      exactMatches: webExact,
      driftCount: webDrift,
      elapsedMs: webElapsedMs,
      requiresExtraRuntime: true,
      nativeEditMenuSupport: false,
    },
    winner: "uitextview_native_module",
    reason:
      "UITextView NSRange indexes UTF-16 directly over projection.plainText with zero DOM remapping, native iOS Highlight editMenu support, and zero WKWebView process overhead.",
  };
}

export interface ScrollJumpRequest {
  readonly offset: number;
  readonly requestId: number;
}

export function createScrollJumpRequest(
  previous: ScrollJumpRequest | null,
  offset: number,
): ScrollJumpRequest {
  return {
    offset: Math.max(0, Math.floor(offset)),
    requestId: (previous?.requestId ?? 0) + 1,
  };
}

export interface ReaderScrollState {
  readonly documentKey: string;
  readonly lastRequestId: number;
  readonly routeKey: string | null;
  readonly routeRequest: ScrollJumpRequest | null;
  readonly manualRequest: ScrollJumpRequest | null;
  readonly activeSource: "route" | "manual" | null;
}

export function createInitialReaderScrollState(): ReaderScrollState {
  return {
    documentKey: "",
    lastRequestId: 0,
    routeKey: null,
    routeRequest: null,
    manualRequest: null,
    activeSource: null,
  };
}

export function buildReaderRouteScrollKey(params: {
  readonly documentKey: string;
  readonly target: ReaderHighlightRouteTarget | null;
  readonly jumpOffset: number | null;
}): string | null {
  if (
    params.documentKey.length === 0 ||
    params.target === null ||
    params.jumpOffset === null
  ) {
    return null;
  }
  const normalizedOffset = Math.max(0, Math.floor(params.jumpOffset));
  return [
    params.target.highlightId ?? "",
    params.target.snapshotId ?? "",
    params.target.startOffset !== null ? String(params.target.startOffset) : "",
    params.target.endOffset !== null ? String(params.target.endOffset) : "",
    String(normalizedOffset),
  ].join("|");
}

export function reconcileReaderScrollState(
  state: ReaderScrollState,
  input: {
    readonly documentKey: string;
    readonly routeKey: string | null;
    readonly routeJumpOffset: number | null;
  },
): ReaderScrollState {
  const base: ReaderScrollState =
    input.documentKey !== state.documentKey
      ? {
          documentKey: input.documentKey,
          lastRequestId: state.lastRequestId,
          routeKey: null,
          routeRequest: null,
          manualRequest: null,
          activeSource: null,
        }
      : state;

  const effectiveRouteKey =
    input.documentKey.length > 0 && input.routeJumpOffset !== null
      ? input.routeKey
      : null;

  if (effectiveRouteKey === base.routeKey) {
    return base;
  }

  if (effectiveRouteKey === null || input.routeJumpOffset === null) {
    return {
      ...base,
      routeKey: null,
      routeRequest: null,
      activeSource: base.activeSource === "route" ? null : base.activeSource,
    };
  }

  const nextRouteRequest = createScrollJumpRequest(
    base.lastRequestId > 0
      ? { offset: 0, requestId: base.lastRequestId }
      : null,
    input.routeJumpOffset,
  );
  return {
    documentKey: input.documentKey,
    lastRequestId: nextRouteRequest.requestId,
    routeKey: effectiveRouteKey,
    routeRequest: nextRouteRequest,
    manualRequest: null,
    activeSource: "route",
  };
}

export function applyManualReaderScrollJump(
  state: ReaderScrollState,
  input: {
    readonly documentKey: string;
    readonly offset: number;
  },
): ReaderScrollState {
  if (input.documentKey.length === 0) {
    return state;
  }
  const base: ReaderScrollState =
    input.documentKey !== state.documentKey
      ? {
          documentKey: input.documentKey,
          lastRequestId: state.lastRequestId,
          routeKey: null,
          routeRequest: null,
          manualRequest: null,
          activeSource: null,
        }
      : state;
  const nextManualRequest = createScrollJumpRequest(
    base.lastRequestId > 0
      ? { offset: 0, requestId: base.lastRequestId }
      : null,
    input.offset,
  );
  return {
    ...base,
    lastRequestId: nextManualRequest.requestId,
    manualRequest: nextManualRequest,
    activeSource: "manual",
  };
}

export function clearReaderScrollRequests(
  state: ReaderScrollState,
): ReaderScrollState {
  if (
    state.documentKey === "" &&
    state.routeKey === null &&
    state.routeRequest === null &&
    state.manualRequest === null &&
    state.activeSource === null
  ) {
    return state;
  }
  return {
    documentKey: "",
    lastRequestId: state.lastRequestId,
    routeKey: null,
    routeRequest: null,
    manualRequest: null,
    activeSource: null,
  };
}

export function getActiveReaderScrollRequest(
  state: ReaderScrollState,
): ScrollJumpRequest | null {
  switch (state.activeSource) {
    case "manual":
      return state.manualRequest;
    case "route":
      return state.routeRequest;
    case null:
      return null;
    default: {
      const unhandled: never = state.activeSource;
      return unhandled;
    }
  }
}

export interface ReadingProgressDebouncer {
  readonly schedule: (progress: number) => void;
  readonly scheduleIfChanged: (
    nextProgress: number,
    lastCommittedProgress: number,
  ) => void;
  readonly flush: () => boolean;
  readonly cancel: () => void;
}

export function createReadingProgressDebouncer(options: {
  readonly delayMs: number;
  readonly onCommit: (progress: number) => void;
  readonly scheduleTimer?: (
    callback: () => void,
    delayMs: number,
  ) => () => void;
}): ReadingProgressDebouncer {
  const scheduleTimer =
    options.scheduleTimer ??
    ((callback: () => void, delayMs: number) => {
      const handle = setTimeout(callback, delayMs);
      return () => {
        clearTimeout(handle);
      };
    });

  let cancelActiveTimer: (() => void) | null = null;
  let pendingProgress: number | null = null;

  const clearActiveTimer = (): void => {
    if (cancelActiveTimer !== null) {
      cancelActiveTimer();
      cancelActiveTimer = null;
    }
  };

  const flush = (): boolean => {
    clearActiveTimer();
    if (pendingProgress === null) {
      return false;
    }
    const next = pendingProgress;
    pendingProgress = null;
    options.onCommit(next);
    return true;
  };

  const schedule = (progress: number): void => {
    pendingProgress = Math.max(0, Math.min(1, progress));
    clearActiveTimer();
    cancelActiveTimer = scheduleTimer(() => {
      cancelActiveTimer = null;
      if (pendingProgress === null) return;
      const next = pendingProgress;
      pendingProgress = null;
      options.onCommit(next);
    }, options.delayMs);
  };

  const cancel = (): void => {
    clearActiveTimer();
    pendingProgress = null;
  };

  return {
    schedule,
    scheduleIfChanged(nextProgress: number, lastCommittedProgress: number) {
      const clamped = Math.max(0, Math.min(1, nextProgress));
      if (
        lastCommittedProgress >= 0 &&
        Math.abs(clamped - lastCommittedProgress) < 0.03 &&
        clamped < 0.99
      ) {
        cancel();
        return;
      }
      schedule(clamped);
    },
    flush,
    cancel,
  };
}

export function resolveFocusedPinDocumentId(params: {
  readonly isFocused: boolean;
  readonly authorized: boolean;
  readonly documentId: string | null;
}): string | null {
  if (
    !params.isFocused ||
    !params.authorized ||
    params.documentId === null ||
    params.documentId.length === 0
  ) {
    return null;
  }
  return params.documentId;
}

export interface ReaderHighlightRouteTarget {
  readonly highlightId: string | null;
  readonly snapshotId: string | null;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
}

export function parseReaderHighlightRouteParams(params: {
  readonly highlightId?: string | string[] | undefined;
  readonly snapshotId?: string | string[] | undefined;
  readonly startOffset?: string | string[] | undefined;
  readonly endOffset?: string | string[] | undefined;
}): ReaderHighlightRouteTarget | null {
  const readSingle = (value: string | string[] | undefined): string | null => {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  const parseNonNegativeInt = (raw: string | null): number | null => {
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  const highlightId = readSingle(params.highlightId);
  const snapshotId = readSingle(params.snapshotId);
  const startOffset = parseNonNegativeInt(readSingle(params.startOffset));
  const endOffset = parseNonNegativeInt(readSingle(params.endOffset));
  if (highlightId === null && startOffset === null) {
    return null;
  }
  if (startOffset !== null && endOffset !== null && endOffset <= startOffset) {
    return highlightId === null
      ? null
      : { highlightId, snapshotId, startOffset: null, endOffset: null };
  }
  return { highlightId, snapshotId, startOffset, endOffset };
}

const MAX_REMEMBERED_ROUTE_HIGHLIGHT_ANCHORS = 128;

interface RememberedRouteHighlightAnchor {
  readonly spaceId: string;
  readonly documentId: string;
  readonly highlightId: string;
  readonly epoch: number;
  readonly anchor: HighlightAnchor;
}

const rememberedRouteHighlightAnchors = new Map<
  string,
  RememberedRouteHighlightAnchor
>();

subscribeMobileSyncInvalidation(() => {
  rememberedRouteHighlightAnchors.clear();
});

function routeHighlightAnchorKey(
  spaceId: string,
  documentId: string,
  highlightId: string,
): string {
  return `${spaceId}:${documentId}:${highlightId}`;
}

export function rememberReaderHighlightAnchor(params: {
  readonly spaceId: string;
  readonly documentId: string;
  readonly highlightId: string;
  readonly anchor: HighlightAnchor;
  readonly epoch?: number | undefined;
}): void {
  const parsed = HighlightAnchorSchema.safeParse(params.anchor);
  if (!parsed.success) return;
  const key = routeHighlightAnchorKey(
    params.spaceId,
    params.documentId,
    params.highlightId,
  );
  rememberedRouteHighlightAnchors.delete(key);
  rememberedRouteHighlightAnchors.set(key, {
    spaceId: params.spaceId,
    documentId: params.documentId,
    highlightId: params.highlightId,
    epoch: params.epoch ?? getMobileSyncEpoch(),
    anchor: parsed.data,
  });
  while (
    rememberedRouteHighlightAnchors.size >
    MAX_REMEMBERED_ROUTE_HIGHLIGHT_ANCHORS
  ) {
    const oldest = rememberedRouteHighlightAnchors.keys().next().value;
    if (oldest === undefined) break;
    rememberedRouteHighlightAnchors.delete(oldest);
  }
}

export function readReaderHighlightAnchor(params: {
  readonly spaceId: string | null;
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly currentEpoch?: number | undefined;
}): HighlightAnchor | null {
  if (
    params.spaceId === null ||
    params.spaceId.length === 0 ||
    params.documentId === null ||
    params.documentId.length === 0 ||
    params.highlightId === null ||
    params.highlightId.length === 0
  ) {
    return null;
  }
  const key = routeHighlightAnchorKey(
    params.spaceId,
    params.documentId,
    params.highlightId,
  );
  const entry = rememberedRouteHighlightAnchors.get(key);
  const expectedEpoch = params.currentEpoch ?? getMobileSyncEpoch();
  if (
    entry === undefined ||
    entry.epoch !== expectedEpoch ||
    entry.spaceId !== params.spaceId ||
    entry.documentId !== params.documentId ||
    entry.highlightId !== params.highlightId
  ) {
    return null;
  }
  return entry.anchor;
}

export function clearReaderHighlightAnchor(params?: {
  readonly spaceId: string;
  readonly documentId: string;
  readonly highlightId: string;
}): void {
  if (params === undefined) {
    rememberedRouteHighlightAnchors.clear();
    return;
  }
  rememberedRouteHighlightAnchors.delete(
    routeHighlightAnchorKey(
      params.spaceId,
      params.documentId,
      params.highlightId,
    ),
  );
}

export function resolveFallbackRouteHighlightAnchor(params: {
  readonly target: ReaderHighlightRouteTarget | null;
  readonly plainText: string | null;
  readonly activeSnapshotId: string | null;
  readonly resolutionIndex?:
    ReturnType<typeof createHighlightResolutionIndex> | undefined;
  readonly fallbackAnchor: HighlightAnchor | null;
}): { readonly startOffset: number; readonly endOffset: number } | null {
  const {
    target,
    plainText,
    activeSnapshotId,
    resolutionIndex,
    fallbackAnchor,
  } = params;
  if (
    target === null ||
    plainText === null ||
    plainText.length === 0 ||
    fallbackAnchor === null
  ) {
    return null;
  }
  if (
    target.snapshotId !== null &&
    fallbackAnchor.snapshotId !== target.snapshotId
  ) {
    return null;
  }
  const resolved = resolveHighlightAnchor(
    plainText,
    fallbackAnchor,
    activeSnapshotId,
    resolutionIndex,
  );
  if (resolved.status === "exact" || resolved.status === "reanchored") {
    return {
      startOffset: resolved.startOffset,
      endOffset: resolved.endOffset,
    };
  }
  return null;
}

export function resolveInitialReaderJumpOffset(params: {
  readonly target: ReaderHighlightRouteTarget | null;
  readonly plainTextLength: number;
  readonly activeSnapshotId: string | null;
  readonly resolvedHighlights: readonly {
    readonly id: string;
    readonly startOffset: number | null;
  }[];
  readonly plainText?: string | null | undefined;
  readonly resolutionIndex?:
    ReturnType<typeof createHighlightResolutionIndex> | undefined;
  readonly fallbackAnchor?: HighlightAnchor | null | undefined;
}): number | null {
  const {
    target,
    plainTextLength,
    activeSnapshotId,
    resolvedHighlights,
    plainText,
    resolutionIndex,
    fallbackAnchor,
  } = params;
  if (target === null || plainTextLength <= 0) {
    return null;
  }
  if (target.highlightId !== null) {
    const matched = resolvedHighlights.find(
      (item) => item.id === target.highlightId,
    );
    if (matched !== undefined) {
      if (
        matched.startOffset !== null &&
        matched.startOffset >= 0 &&
        matched.startOffset < plainTextLength
      ) {
        return matched.startOffset;
      }
      return null;
    }
  }
  if (
    plainText !== undefined &&
    plainText !== null &&
    fallbackAnchor !== undefined &&
    fallbackAnchor !== null
  ) {
    const fallbackSpan = resolveFallbackRouteHighlightAnchor({
      target,
      plainText,
      activeSnapshotId,
      resolutionIndex,
      fallbackAnchor,
    });
    if (
      fallbackSpan !== null &&
      fallbackSpan.startOffset >= 0 &&
      fallbackSpan.startOffset < plainTextLength
    ) {
      return fallbackSpan.startOffset;
    }
    return null;
  }
  if (
    target.startOffset !== null &&
    target.startOffset < plainTextLength &&
    (target.snapshotId === null ||
      activeSnapshotId === null ||
      target.snapshotId === activeSnapshotId) &&
    (target.endOffset === null || target.endOffset <= plainTextLength)
  ) {
    return target.startOffset;
  }
  return null;
}
