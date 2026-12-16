import {
  buildHighlightAnchor,
  canMoveResumeHere,
  clampReadingProgress,
  createHighlightResolutionIndex,
  createInitialDualProgressState,
  type DualProgressTransition,
  type DualReadingProgressState,
  type HighlightAnchor,
  HighlightAnchorSchema,
  isResumeDiverged,
  projectMarkdownToReaderText,
  type ProgressWriteSource,
  type ReaderBlock,
  type ReaderProjection,
  type ReadingProgressUnit,
  type ResolvedHighlightAnchor,
  type Result,
  reduceDualProgress,
  resolveHighlightAnchor,
  type ScrollDirection,
} from "@almetia/schemas";
import {
  type LocalReaderPreferences,
  LocalReaderPreferencesSchema,
} from "@almetia/sqlite-sync";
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

export interface ScrollJumpMediaAnchor {
  readonly slotId: string;
  readonly fraction: number;
  readonly offsetFromAnchor?: number | undefined;
}

export interface ScrollJumpRequest {
  readonly offset: number;
  readonly requestId: number;
  readonly progress?: number | undefined;
  readonly progressUnit?: ReadingProgressUnit | undefined;
  readonly mediaAnchor?: ScrollJumpMediaAnchor | undefined;
}

export function createScrollJumpRequest(
  previous: ScrollJumpRequest | null,
  offset: number,
  progress?: number | undefined,
  progressUnit?: ReadingProgressUnit | undefined,
  mediaAnchor?: ScrollJumpMediaAnchor | undefined,
): ScrollJumpRequest {
  return {
    offset: Math.max(0, Math.floor(offset)),
    requestId: (previous?.requestId ?? 0) + 1,
    ...(progress !== undefined
      ? { progress: clampReadingProgress(progress) }
      : {}),
    ...(progress !== undefined && progressUnit !== undefined
      ? { progressUnit }
      : {}),
    ...(mediaAnchor !== undefined ? { mediaAnchor } : {}),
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
    readonly progress?: number | undefined;
    readonly progressUnit?: ReadingProgressUnit | undefined;
    readonly mediaAnchor?: ScrollJumpMediaAnchor | undefined;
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
    input.progress,
    input.progressUnit,
    input.mediaAnchor,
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
    { requireUnambiguous: true },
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

export function sanitizeOpenSourceUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (rawUrl === undefined || rawUrl === null) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveMobileHighlightAnchor(
  plainText: string,
  anchor: HighlightAnchor,
  activeSnapshotId?: string | null,
  resolutionIndex?: ReturnType<typeof createHighlightResolutionIndex>,
): ResolvedHighlightAnchor {
  return resolveHighlightAnchor(
    plainText,
    anchor,
    activeSnapshotId,
    resolutionIndex,
    {
      requireUnambiguous: true,
    },
  );
}

export interface DocumentBoundProgressCommitPayload {
  readonly documentId: string;
  readonly progress: number;
  readonly source: ProgressWriteSource;
  readonly resolve: () => void;
  readonly reject: () => void;
}

export interface UserScrollProgressOptions {
  readonly tentative?: boolean | undefined;
  readonly supersedesTentative?: boolean | undefined;
}

export interface DocumentBoundProgressController {
  readonly getDocumentId: () => string | null;
  readonly getState: () => DualReadingProgressState;
  readonly getLastExplicitError: () => boolean;
  readonly isDiverged: () => boolean;
  readonly canSetSavedHere: () => boolean;
  readonly openDocument: (
    documentId: string | null,
    initialProgress: number,
    scrollable?: boolean,
  ) => DualReadingProgressState;
  readonly setScrollable: (
    scrollable: boolean,
    currentProgress?: number,
  ) => DualReadingProgressState;
  readonly rebaseBaseline: (
    progress: number,
    scrollable?: boolean,
    preserveCurrent?: boolean,
  ) => DualReadingProgressState;
  readonly handleUserScroll: (
    progress: number,
    direction?: ScrollDirection,
    scrollOptions?: UserScrollProgressOptions,
  ) => DualProgressTransition;
  readonly handleProgrammaticJump: (progress: number) => DualProgressTransition;
  readonly setSavedHere: (progress?: number) => DualProgressTransition;
  readonly flushPending: () => boolean;
  readonly cancelPending: () => void;
  readonly runWithReflowLock: <T>(fn: () => T) => T;
  readonly isReflowLocked: () => boolean;
}

export function createDocumentBoundProgressController(options: {
  readonly delayMs: number;
  readonly onCommit: (payload: DocumentBoundProgressCommitPayload) => void;
  readonly onStateChange?: (state: DualReadingProgressState) => void;
  readonly scheduleTimer?: (
    callback: () => void,
    delayMs: number,
  ) => () => void;
}): DocumentBoundProgressController {
  const scheduleTimer =
    options.scheduleTimer ??
    ((callback: () => void, delayMs: number) => {
      const handle = setTimeout(callback, delayMs);
      return () => {
        clearTimeout(handle);
      };
    });

  let activeDocumentId: string | null = null;
  let generation = 0;
  let state = createInitialDualProgressState(0, false);
  let lastExplicitError = false;
  let reflowLockDepth = 0;
  let cancelTimer: (() => void) | null = null;
  let tentativeBaseline: {
    readonly savedProgress: number;
    readonly currentProgress: number;
  } | null = null;
  const latestGenByDoc = new Map<string, number>();
  const detachedPendingByGen = new Map<
    number,
    {
      readonly documentId: string;
      readonly progress: number;
      readonly source: ProgressWriteSource;
    }
  >();

  const notify = (): void => {
    options.onStateChange?.(state);
  };

  const clearTimer = (): void => {
    if (cancelTimer !== null) {
      cancelTimer();
      cancelTimer = null;
    }
  };

  const drainDetachedForGen = (
    targetGen: number,
    targetDocId: string,
    settledProgress: number,
  ): void => {
    const drained = detachedPendingByGen.get(targetGen);
    if (drained === undefined) {
      return;
    }
    detachedPendingByGen.delete(targetGen);
    if (
      drained.documentId !== targetDocId ||
      drained.progress === settledProgress ||
      latestGenByDoc.get(targetDocId) !== targetGen
    ) {
      return;
    }
    dispatchCommitNow(drained.documentId, -1, drained.progress, drained.source);
  };

  const dispatchCommitNow = (
    targetDocId: string,
    targetGen: number,
    targetProgress: number,
    source: ProgressWriteSource,
  ): void => {
    if (targetGen === generation && activeDocumentId === targetDocId) {
      clearTimer();
      const started = reduceDualProgress(state, {
        kind: "write_started",
        target: targetProgress,
      });
      state = started.state;
      notify();
    }
    let settled = false;
    const handleResolve = (): void => {
      if (settled) return;
      settled = true;
      if (targetGen !== generation || activeDocumentId !== targetDocId) {
        drainDetachedForGen(targetGen, targetDocId, targetProgress);
        return;
      }
      detachedPendingByGen.delete(targetGen);
      const transition = reduceDualProgress(state, {
        kind: "write_succeeded",
        target: targetProgress,
      });
      state = transition.state;
      lastExplicitError = false;
      notify();
      scheduleFromTransition(transition, targetDocId, targetGen);
    };
    const handleReject = (): void => {
      if (settled) return;
      settled = true;
      if (targetGen !== generation || activeDocumentId !== targetDocId) {
        drainDetachedForGen(targetGen, targetDocId, targetProgress);
        return;
      }
      detachedPendingByGen.delete(targetGen);
      const transition = reduceDualProgress(state, {
        kind: "write_failed",
        target: targetProgress,
      });
      state = transition.state;
      lastExplicitError = transition.notifyExplicitError;
      notify();
      scheduleFromTransition(transition, targetDocId, targetGen);
    };
    try {
      const maybePromise: unknown = options.onCommit({
        documentId: targetDocId,
        progress: targetProgress,
        source,
        resolve: handleResolve,
        reject: handleReject,
      });
      if (
        typeof maybePromise === "object" &&
        maybePromise !== null &&
        "then" in maybePromise &&
        typeof maybePromise.then === "function"
      ) {
        void Promise.resolve(maybePromise).catch(() => {
          handleReject();
        });
      }
    } catch {
      handleReject();
    }
  };

  const scheduleFromTransition = (
    transition: DualProgressTransition,
    docId: string,
    gen: number,
  ): void => {
    const pendingTarget = transition.state.pendingTarget;
    const pendingSource = transition.state.pendingSource ?? "passive";
    if (pendingTarget === null) {
      return;
    }
    if (transition.flushMode === "immediate") {
      dispatchCommitNow(docId, gen, pendingTarget, pendingSource);
      return;
    }
    if (transition.flushMode === "debounced") {
      clearTimer();
      cancelTimer = scheduleTimer(() => {
        cancelTimer = null;
        if (gen !== generation || activeDocumentId !== docId) {
          return;
        }
        if (state.inFlightTarget !== null || state.pendingTarget === null) {
          return;
        }
        dispatchCommitNow(
          docId,
          gen,
          state.pendingTarget,
          state.pendingSource ?? "passive",
        );
      }, options.delayMs);
    }
  };

  const flushPending = (): boolean => {
    clearTimer();
    if (activeDocumentId === null || state.pendingTarget === null) {
      return false;
    }
    if (state.inFlightTarget !== null) {
      if (state.pendingTarget === state.inFlightTarget) {
        return false;
      }
      detachedPendingByGen.set(generation, {
        documentId: activeDocumentId,
        progress: state.pendingTarget,
        source: state.pendingSource ?? "passive",
      });
      return true;
    }
    dispatchCommitNow(
      activeDocumentId,
      generation,
      state.pendingTarget,
      state.pendingSource ?? "passive",
    );
    return true;
  };

  return {
    getDocumentId: () => activeDocumentId,
    getState: () => state,
    getLastExplicitError: () => lastExplicitError,
    isDiverged: () => isResumeDiverged(state),
    canSetSavedHere: () => canMoveResumeHere(state),
    openDocument(documentId, initialProgress, scrollable = false) {
      if (documentId === activeDocumentId && documentId !== null) {
        return state;
      }
      flushPending();
      clearTimer();
      generation += 1;
      activeDocumentId = documentId;
      if (documentId !== null) {
        latestGenByDoc.set(documentId, generation);
        for (const [genKey, entry] of detachedPendingByGen) {
          if (entry.documentId === documentId) {
            detachedPendingByGen.delete(genKey);
          }
        }
      }
      lastExplicitError = false;
      tentativeBaseline = null;
      state = createInitialDualProgressState(initialProgress, scrollable);
      notify();
      return state;
    },
    setScrollable(scrollable, currentProgress) {
      const transition = reduceDualProgress(state, {
        kind: "set_scrollable",
        scrollable,
        ...(currentProgress !== undefined ? { currentProgress } : {}),
      });
      state = transition.state;
      notify();
      return state;
    },
    rebaseBaseline(progress, scrollable, preserveCurrent) {
      tentativeBaseline = null;
      const transition = reduceDualProgress(state, {
        kind: "rebase_baseline",
        progress: clampReadingProgress(progress),
        ...(scrollable !== undefined ? { scrollable } : {}),
        ...(preserveCurrent !== undefined ? { preserveCurrent } : {}),
      });
      state = transition.state;
      notify();
      return state;
    },
    handleUserScroll(progress, direction, scrollOptions) {
      if (activeDocumentId === null || reflowLockDepth > 0) {
        return { state, flushMode: "none", notifyExplicitError: false };
      }
      const clamped = clampReadingProgress(progress);
      if (scrollOptions?.tentative !== true && tentativeBaseline !== null) {
        const baseline = tentativeBaseline;
        tentativeBaseline = null;
        clearTimer();
        const referenceCurrent =
          scrollOptions?.supersedesTentative === true
            ? baseline.currentProgress
            : state.currentProgress;
        const inferredDirection: ScrollDirection =
          direction ?? (clamped < referenceCurrent ? "backward" : "forward");
        const baseState: DualReadingProgressState = {
          ...state,
          currentProgress: baseline.currentProgress,
          savedProgress: baseline.savedProgress,
          pendingTarget: null,
          pendingSource: null,
        };
        const reduced = reduceDualProgress(baseState, {
          kind: "user_scroll",
          progress: clamped,
          direction: inferredDirection,
        });
        let transition = reduced;
        const needsCorrection =
          reduced.state.pendingTarget === null &&
          (reduced.state.savedProgress !== state.persistedProgress ||
            (state.inFlightTarget !== null &&
              reduced.state.savedProgress !== state.inFlightTarget));
        if (needsCorrection) {
          transition = {
            state: {
              ...reduced.state,
              pendingTarget: reduced.state.savedProgress,
              pendingSource: "passive",
            },
            flushMode: state.inFlightTarget !== null ? "none" : "debounced",
            notifyExplicitError: false,
          };
        }
        state = transition.state;
        notify();
        scheduleFromTransition(transition, activeDocumentId, generation);
        return transition;
      }
      if (scrollOptions?.tentative === true && tentativeBaseline === null) {
        tentativeBaseline = {
          savedProgress: state.savedProgress,
          currentProgress: state.currentProgress,
        };
      }
      const inferredDirection: ScrollDirection =
        direction ?? (clamped < state.currentProgress ? "backward" : "forward");
      const transition = reduceDualProgress(state, {
        kind: "user_scroll",
        progress: clamped,
        direction: inferredDirection,
      });
      state = transition.state;
      notify();
      scheduleFromTransition(transition, activeDocumentId, generation);
      return transition;
    },
    handleProgrammaticJump(progress) {
      if (activeDocumentId === null) {
        return { state, flushMode: "none", notifyExplicitError: false };
      }
      const transition = reduceDualProgress(state, {
        kind: "programmatic_scroll",
        progress: clampReadingProgress(progress),
      });
      state = transition.state;
      notify();
      return transition;
    },
    setSavedHere(progress) {
      if (activeDocumentId === null) {
        return { state, flushMode: "none", notifyExplicitError: false };
      }
      tentativeBaseline = null;
      const target = clampReadingProgress(progress ?? state.currentProgress);
      const transition = reduceDualProgress(state, {
        kind: "explicit_resume",
        progress: target,
      });
      state = transition.state;
      lastExplicitError = false;
      notify();
      scheduleFromTransition(transition, activeDocumentId, generation);
      return transition;
    },
    flushPending,
    cancelPending() {
      clearTimer();
      generation += 1;
      activeDocumentId = null;
      lastExplicitError = false;
      tentativeBaseline = null;
      state = createInitialDualProgressState(0, false);
      notify();
    },
    runWithReflowLock<T>(fn: () => T): T {
      reflowLockDepth += 1;
      try {
        return fn();
      } finally {
        reflowLockDepth -= 1;
      }
    },
    isReflowLocked: () => reflowLockDepth > 0,
  };
}

export type ReaderResolveError =
  "InvalidInput" | "Unauthorized" | "Unavailable";

export type ReaderApplyError = "Conflict" | "StorageError" | "TransportError";

export interface ReaderSession {
  readonly documentId: string;
  readonly preferences: LocalReaderPreferences;
  readonly progress: DualReadingProgressState;
  readonly reflowAnchorOffset: number;
  readonly lastOpenedSourceUrl: string | null;
}

export type ReaderIntent =
  | {
      readonly kind: "update_preferences";
      readonly current: LocalReaderPreferences;
      readonly patch: Partial<LocalReaderPreferences>;
    }
  | {
      readonly kind: "open_source";
      readonly url: string | null | undefined;
    }
  | {
      readonly kind: "user_scroll";
      readonly documentId: string;
      readonly progress: number;
      readonly direction?: ScrollDirection | undefined;
    }
  | {
      readonly kind: "programmatic_jump";
      readonly documentId: string;
      readonly progress: number;
    }
  | {
      readonly kind: "set_saved_here";
      readonly documentId: string;
      readonly progress: number;
    }
  | {
      readonly kind: "reflow_preserve";
      readonly documentId: string;
      readonly anchorOffset: number;
    };

export type ReaderChange =
  | {
      readonly kind: "preferences_updated";
      readonly preferences: LocalReaderPreferences;
    }
  | {
      readonly kind: "open_source";
      readonly url: string;
    }
  | {
      readonly kind: "progress_action";
      readonly documentId: string;
      readonly action:
        | {
            readonly kind: "user_scroll";
            readonly progress: number;
            readonly direction?: ScrollDirection;
          }
        | { readonly kind: "programmatic_scroll"; readonly progress: number }
        | { readonly kind: "explicit_resume"; readonly progress: number };
    }
  | {
      readonly kind: "reflow_preserve";
      readonly documentId: string;
      readonly anchorOffset: number;
    };

export function resolveQuietChromeVisible(input: {
  readonly userChromeVisible: boolean;
  readonly hasOpenDrawer: boolean;
  readonly hasSelection: boolean;
  readonly hasProjection: boolean;
}): boolean {
  return (
    input.userChromeVisible ||
    input.hasOpenDrawer ||
    input.hasSelection ||
    !input.hasProjection
  );
}

export async function openDocumentSourceUrl(
  rawUrl: string | null | undefined,
  openBrowser: (url: string) => Promise<unknown>,
): Promise<Result<string, "InvalidInput" | "TransportError">> {
  const safeUrl = sanitizeOpenSourceUrl(rawUrl);
  if (safeUrl === null) {
    return { ok: false, error: "InvalidInput" };
  }
  try {
    await openBrowser(safeUrl);
    return { ok: true, value: safeUrl };
  } catch {
    return { ok: false, error: "TransportError" };
  }
}

export function resolveReader(
  intent: ReaderIntent,
  deps: { readonly authorized: boolean },
): Result<ReaderChange, ReaderResolveError> {
  if (!deps.authorized) {
    return { ok: false, error: "Unauthorized" };
  }
  switch (intent.kind) {
    case "update_preferences": {
      const merged = LocalReaderPreferencesSchema.safeParse({
        ...intent.current,
        ...intent.patch,
      });
      if (!merged.success) {
        return { ok: false, error: "InvalidInput" };
      }
      return {
        ok: true,
        value: { kind: "preferences_updated", preferences: merged.data },
      };
    }
    case "open_source": {
      const safeUrl = sanitizeOpenSourceUrl(intent.url);
      if (safeUrl === null) {
        return { ok: false, error: "InvalidInput" };
      }
      return { ok: true, value: { kind: "open_source", url: safeUrl } };
    }
    case "user_scroll": {
      if (intent.documentId.length === 0 || !Number.isFinite(intent.progress)) {
        return { ok: false, error: "InvalidInput" };
      }
      return {
        ok: true,
        value: {
          kind: "progress_action",
          documentId: intent.documentId,
          action: {
            kind: "user_scroll",
            progress: clampReadingProgress(intent.progress),
            ...(intent.direction !== undefined
              ? { direction: intent.direction }
              : {}),
          },
        },
      };
    }
    case "programmatic_jump": {
      if (intent.documentId.length === 0 || !Number.isFinite(intent.progress)) {
        return { ok: false, error: "InvalidInput" };
      }
      return {
        ok: true,
        value: {
          kind: "progress_action",
          documentId: intent.documentId,
          action: {
            kind: "programmatic_scroll",
            progress: clampReadingProgress(intent.progress),
          },
        },
      };
    }
    case "set_saved_here": {
      if (intent.documentId.length === 0 || !Number.isFinite(intent.progress)) {
        return { ok: false, error: "InvalidInput" };
      }
      return {
        ok: true,
        value: {
          kind: "progress_action",
          documentId: intent.documentId,
          action: {
            kind: "explicit_resume",
            progress: clampReadingProgress(intent.progress),
          },
        },
      };
    }
    case "reflow_preserve": {
      if (
        intent.documentId.length === 0 ||
        !Number.isSafeInteger(intent.anchorOffset) ||
        intent.anchorOffset < 0
      ) {
        return { ok: false, error: "InvalidInput" };
      }
      return {
        ok: true,
        value: {
          kind: "reflow_preserve",
          documentId: intent.documentId,
          anchorOffset: intent.anchorOffset,
        },
      };
    }
    default: {
      const unhandled: never = intent;
      return unhandled;
    }
  }
}

export function applyReader(
  change: ReaderChange,
  session: ReaderSession,
  deps: {
    readonly writePreferences: (
      preferences: LocalReaderPreferences,
    ) => Result<void, "StorageError">;
    readonly commitProgress: (params: {
      readonly documentId: string;
      readonly progress: number;
      readonly source: ProgressWriteSource;
    }) => Result<void, ReaderApplyError>;
    readonly openExternalUrl: (url: string) => Result<void, "TransportError">;
  },
): Result<ReaderSession, ReaderApplyError> {
  switch (change.kind) {
    case "preferences_updated": {
      const saved = deps.writePreferences(change.preferences);
      if (!saved.ok) return saved;
      return {
        ok: true,
        value: { ...session, preferences: change.preferences },
      };
    }
    case "open_source": {
      const opened = deps.openExternalUrl(change.url);
      if (!opened.ok) return opened;
      return {
        ok: true,
        value: { ...session, lastOpenedSourceUrl: change.url },
      };
    }
    case "progress_action": {
      if (change.documentId !== session.documentId) {
        return { ok: false, error: "Conflict" };
      }
      const transition = reduceDualProgress(session.progress, change.action);
      if (
        transition.flushMode !== "none" &&
        transition.state.pendingTarget !== null
      ) {
        const committed = deps.commitProgress({
          documentId: change.documentId,
          progress: transition.state.pendingTarget,
          source: transition.state.pendingSource ?? "passive",
        });
        if (!committed.ok) {
          return { ok: false, error: committed.error };
        }
        const started = reduceDualProgress(transition.state, {
          kind: "write_started",
          target: transition.state.pendingTarget,
        });
        const succeeded = reduceDualProgress(started.state, {
          kind: "write_succeeded",
          target: transition.state.pendingTarget,
        });
        return {
          ok: true,
          value: { ...session, progress: succeeded.state },
        };
      }
      return {
        ok: true,
        value: { ...session, progress: transition.state },
      };
    }
    case "reflow_preserve": {
      if (change.documentId !== session.documentId) {
        return { ok: false, error: "Conflict" };
      }
      return {
        ok: true,
        value: { ...session, reflowAnchorOffset: change.anchorOffset },
      };
    }
    default: {
      const unhandled: never = change;
      return unhandled;
    }
  }
}

export interface ReaderLayoutViewportSpec {
  readonly widthPx: number;
  readonly viewportHeightPx: number;
  readonly fontSize: number;
  readonly lineHeightMultiple: number;
  readonly horizontalMarginPx: number;
  readonly maxContentWidthPx?: number | undefined;
}

export interface CrossDeviceDriftSample {
  readonly sourceBlockIndex: number;
  readonly targetBlockIndex: number;
  readonly paragraphDrift: number;
  readonly fractionalProgress: number;
  readonly passageVisibleInViewport: boolean;
}

export interface CrossDevicePassageDriftReport {
  readonly samples: readonly CrossDeviceDriftSample[];
  readonly maxParagraphDrift: number;
  readonly allPassagesVisibleInViewport: boolean;
}

function estimateBlockTopPositions(
  blocks: readonly ReaderBlock[],
  spec: ReaderLayoutViewportSpec,
): { readonly tops: readonly number[]; readonly contentHeight: number } {
  const effectiveWidth =
    spec.maxContentWidthPx !== undefined
      ? Math.min(spec.widthPx, spec.maxContentWidthPx)
      : spec.widthPx;
  const usableWidth = Math.max(
    120,
    effectiveWidth - spec.horizontalMarginPx * 2,
  );
  const avgCharWidth = spec.fontSize * 0.54;
  const charsPerLine = Math.max(12, Math.floor(usableWidth / avgCharWidth));
  const lineHeight = spec.fontSize * spec.lineHeightMultiple;
  const paragraphGap = spec.fontSize * 0.9;
  const tops: number[] = [];
  let y = 16;
  for (const block of blocks) {
    tops.push(y);
    const lines = Math.max(1, Math.ceil(block.text.length / charsPerLine));
    const scale = block.kind === "heading" ? 1.35 : 1;
    y += lines * lineHeight * scale + paragraphGap;
  }
  return { tops, contentHeight: y + 32 };
}

export function measureCrossDevicePassageDrift(params: {
  readonly projection: ReaderProjection;
  readonly sourceDevice: ReaderLayoutViewportSpec;
  readonly targetDevice: ReaderLayoutViewportSpec;
  readonly sampleBlockIndices: readonly number[];
}): CrossDevicePassageDriftReport {
  const sourceLayout = estimateBlockTopPositions(
    params.projection.blocks,
    params.sourceDevice,
  );
  const targetLayout = estimateBlockTopPositions(
    params.projection.blocks,
    params.targetDevice,
  );
  const sourceMaxScroll = Math.max(
    1,
    sourceLayout.contentHeight - params.sourceDevice.viewportHeightPx,
  );
  const targetMaxScroll = Math.max(
    1,
    targetLayout.contentHeight - params.targetDevice.viewportHeightPx,
  );
  const plainLength = params.projection.plainText.length;

  const resolveBlockTopByOffset = (
    offset: number,
    layout: {
      readonly tops: readonly number[];
      readonly contentHeight: number;
    },
    maxScroll: number,
  ): number => {
    const blocks = params.projection.blocks;
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const top = layout.tops[i];
      if (block === undefined || top === undefined) continue;
      if (offset <= block.endOffset) {
        const nextTop = layout.tops[i + 1] ?? layout.contentHeight;
        const span = Math.max(1, block.endOffset - block.startOffset);
        const ratio = Math.max(
          0,
          Math.min(1, (offset - block.startOffset) / span),
        );
        const blockHeight = Math.max(1, nextTop - top);
        return Math.max(0, Math.min(maxScroll, top + ratio * blockHeight - 12));
      }
    }
    return maxScroll;
  };

  const samples: CrossDeviceDriftSample[] = [];
  let maxParagraphDrift = 0;
  let allPassagesVisibleInViewport = true;

  for (const sourceBlockIndex of params.sampleBlockIndices) {
    const sourceBlock = params.projection.blocks[sourceBlockIndex];
    const sourceTop = sourceLayout.tops[sourceBlockIndex];
    if (sourceBlock === undefined || sourceTop === undefined) continue;

    const sourceScrollY = Math.max(
      0,
      Math.min(sourceMaxScroll, sourceTop - 12),
    );
    let progress: number;
    if (sourceScrollY <= 1) {
      progress = 0;
    } else if (sourceScrollY >= sourceMaxScroll - 2) {
      progress = 1;
    } else if (plainLength > 0) {
      progress = clampReadingProgress(sourceBlock.startOffset / plainLength);
    } else {
      progress = clampReadingProgress(sourceScrollY / sourceMaxScroll);
    }

    let targetScrollY: number;
    if (progress <= 0.000001) {
      targetScrollY = 0;
    } else if (progress >= 0.999999) {
      targetScrollY = targetMaxScroll;
    } else if (plainLength > 0) {
      const restoredOffset = Math.round(progress * plainLength);
      targetScrollY = resolveBlockTopByOffset(
        restoredOffset,
        targetLayout,
        targetMaxScroll,
      );
    } else {
      targetScrollY = progress * targetMaxScroll;
    }

    const sourceBlockTargetTop = targetLayout.tops[sourceBlockIndex] ?? 0;
    const passageVisibleInViewport =
      sourceBlockTargetTop >= targetScrollY - 24 &&
      sourceBlockTargetTop <=
        targetScrollY + params.targetDevice.viewportHeightPx;
    if (!passageVisibleInViewport) {
      allPassagesVisibleInViewport = false;
    }

    let targetBlockIndex = sourceBlockIndex;
    if (
      progress < 0.999999 &&
      (targetScrollY < targetMaxScroll - 2 || !passageVisibleInViewport)
    ) {
      const targetAnchorY = targetScrollY + 12;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < targetLayout.tops.length; i += 1) {
        const top = targetLayout.tops[i];
        if (top === undefined) continue;
        const dist = Math.abs(top - targetAnchorY);
        if (dist < bestDist) {
          bestDist = dist;
          targetBlockIndex = i;
        }
      }
    }

    const paragraphDrift = Math.abs(targetBlockIndex - sourceBlockIndex);
    if (paragraphDrift > maxParagraphDrift) {
      maxParagraphDrift = paragraphDrift;
    }
    samples.push({
      sourceBlockIndex,
      targetBlockIndex,
      paragraphDrift,
      fractionalProgress: progress,
      passageVisibleInViewport,
    });
  }

  return { samples, maxParagraphDrift, allPassagesVisibleInViewport };
}
