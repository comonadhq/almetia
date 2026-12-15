import { describe, expect, test } from "bun:test";
import {
  createInitialDualProgressState,
  projectMarkdownToReaderText,
  type Result,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import {
  applyManualReaderScrollJump,
  applyReader,
  buildReaderRouteScrollKey,
  buildSelectionSpikeProbes,
  clearReaderScrollRequests,
  createDocumentBoundProgressController,
  createInitialReaderScrollState,
  createReadingProgressDebouncer,
  createScrollJumpRequest,
  createSelectionSpikeDocument,
  evaluateSelectionSubstrates,
  getActiveReaderScrollRequest,
  mapNativeSelection,
  mapWebViewDomSelection,
  measureCrossDevicePassageDrift,
  type ReaderApplyError,
  type ReaderChange,
  type ReaderIntent,
  type ReaderResolveError,
  type ReaderSession,
  reconcileReaderScrollState,
  resolveFocusedPinDocumentId,
  resolveMobileHighlightAnchor,
  resolveReader,
  sanitizeOpenSourceUrl,
} from "./reader-anchors";

const SNAPSHOT_ID = "11111111-1111-4111-8111-111111111111";

describe("@almetia/mobile reader-anchors selection spike and UTF-16 parity", () => {
  test("[criterion:B10-SPIKE-1] benchmarks UITextView UTF-16 NSRange vs WebView DOM mapping on a 50 KB+ emoji Document with zero drift", () => {
    const markdown = createSelectionSpikeDocument();
    const report = evaluateSelectionSubstrates(markdown, SNAPSHOT_ID);

    expect(report.documentUtf8Bytes).toBeGreaterThanOrEqual(50 * 1024);
    expect(report.probeCount).toBe(6);
    expect(report.uitextview.exactMatches).toBe(6);
    expect(report.uitextview.driftCount).toBe(0);
    expect(report.webview.exactMatches).toBe(6);
    expect(report.webview.driftCount).toBe(0);
    expect(report.winner).toBe("uitextview_native_module");
    expect(report.uitextview.requiresExtraRuntime).toBe(false);
    expect(report.uitextview.nativeEditMenuSupport).toBe(true);
  });

  test("[criterion:B10-ANCHOR-1] maps surrogate-pair, ZWJ emoji, and cross-block native selections to exact Web Reader anchors", () => {
    const markdown = createSelectionSpikeDocument();
    const projection = projectMarkdownToReaderText(markdown);
    const probes = buildSelectionSpikeProbes(projection);

    for (const probe of probes) {
      const result = mapNativeSelection({
        snapshotId: SNAPSHOT_ID,
        plainText: projection.plainText,
        startOffset: probe.startOffset,
        endOffset: probe.endOffset,
        exact: probe.exact,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.exact).toBe(probe.exact);

      const resolvedOnWeb = resolveHighlightAnchor(
        projection.plainText,
        result.value,
        SNAPSHOT_ID,
      );
      expect(resolvedOnWeb.status).toBe("exact");
      if (resolvedOnWeb.status === "exact") {
        expect(resolvedOnWeb.startOffset).toBe(probe.startOffset);
        expect(resolvedOnWeb.endOffset).toBe(probe.endOffset);
        expect(resolvedOnWeb.exact).toBe(probe.exact);
      }
    }
  });

  test("rejects split surrogate pairs, offset mismatches, whitespace-only selections, and out-of-bounds ranges", () => {
    const projection = projectMarkdownToReaderText("Hello 🚀 world!");
    const rocketIndex = projection.plainText.indexOf("🚀");
    expect(rocketIndex).toBeGreaterThan(0);

    const splitStart = mapNativeSelection({
      snapshotId: SNAPSHOT_ID,
      plainText: projection.plainText,
      startOffset: rocketIndex + 1,
      endOffset: projection.plainText.length,
    });
    expect(splitStart).toEqual({ ok: false, error: "invalid_range" });

    const splitEnd = mapNativeSelection({
      snapshotId: SNAPSHOT_ID,
      plainText: projection.plainText,
      startOffset: 0,
      endOffset: rocketIndex + 1,
    });
    expect(splitEnd).toEqual({ ok: false, error: "invalid_range" });

    const mismatch = mapNativeSelection({
      snapshotId: SNAPSHOT_ID,
      plainText: projection.plainText,
      startOffset: 0,
      endOffset: 5,
      exact: "Wrong",
    });
    expect(mismatch).toEqual({ ok: false, error: "offset_mismatch" });

    const whitespaceOnly = mapNativeSelection({
      snapshotId: SNAPSHOT_ID,
      plainText: projection.plainText,
      startOffset: 5,
      endOffset: 6,
    });
    expect(whitespaceOnly).toEqual({ ok: false, error: "empty_selection" });

    const badWebBlock = mapWebViewDomSelection({
      snapshotId: SNAPSHOT_ID,
      projection,
      startBlockIndex: 99,
      startBlockOffset: 0,
      endBlockIndex: 99,
      endBlockOffset: 2,
    });
    expect(badWebBlock).toEqual({ ok: false, error: "invalid_range" });
  });

  test("assigns a distinct monotonically increasing requestId for repeated scroll jumps to the same offset", () => {
    const first = createScrollJumpRequest(null, 42);
    const second = createScrollJumpRequest(first, 42);
    const third = createScrollJumpRequest(second, 128);

    expect(first).toEqual({ offset: 42, requestId: 1 });
    expect(second).toEqual({ offset: 42, requestId: 2 });
    expect(third).toEqual({ offset: 128, requestId: 3 });
    expect(second.requestId).toBeGreaterThan(first.requestId);
  });

  test("flushes pending debounced reading progress immediately on blur before clearing the timer", () => {
    const committed: number[] = [];
    const clearedTimers: number[] = [];
    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();

    const debouncer = createReadingProgressDebouncer({
      delayMs: 450,
      onCommit: (progress) => {
        committed.push(progress);
      },
      scheduleTimer: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return () => {
          clearedTimers.push(id);
          scheduled.delete(id);
        };
      },
    });

    debouncer.schedule(0.42);
    debouncer.schedule(0.94);
    expect(committed).toEqual([]);

    const flushed = debouncer.flush();
    expect(flushed).toBe(true);
    expect(committed).toEqual([0.94]);
    expect(scheduled.size).toBe(0);
    expect(clearedTimers).toHaveLength(2);
    expect(debouncer.flush()).toBe(false);

    debouncer.schedule(0.5);
    debouncer.cancel();
    expect(debouncer.flush()).toBe(false);
    expect(committed).toEqual([0.94]);

    debouncer.scheduleIfChanged(0.6, 0.2);
    debouncer.scheduleIfChanged(0.21, 0.2);
    expect(debouncer.flush()).toBe(false);
    expect(committed).toEqual([0.94]);

    debouncer.scheduleIfChanged(0.995, 0.97);
    expect(debouncer.flush()).toBe(true);
    expect(committed).toEqual([0.94, 0.995]);
  });

  test("acquires the reader pin only when both focused and authorized and releases it when either turns false", () => {
    const docId = "66666666-6666-4666-8666-666666666666";
    expect(
      resolveFocusedPinDocumentId({
        isFocused: true,
        authorized: false,
        documentId: docId,
      }),
    ).toBeNull();
    expect(
      resolveFocusedPinDocumentId({
        isFocused: true,
        authorized: true,
        documentId: docId,
      }),
    ).toBe(docId);
    expect(
      resolveFocusedPinDocumentId({
        isFocused: false,
        authorized: true,
        documentId: docId,
      }),
    ).toBeNull();
    expect(
      resolveFocusedPinDocumentId({
        isFocused: true,
        authorized: true,
        documentId: null,
      }),
    ).toBeNull();
  });

  test("[criterion:SEARCH-6] parses Highlight route offsets and resolves initial Reader jump without falling back to saved progress", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const screenSource = readFileSync(
      join(import.meta.dir, "..", "..", "app", "document", "[id].tsx"),
      "utf8",
    );
    expect(screenSource).toContain("parseReaderHighlightRouteParams");
    expect(screenSource).toContain("resolveInitialReaderJumpOffset");

    const anchors = await import("./reader-anchors");
    const target = anchors.parseReaderHighlightRouteParams({
      highlightId: "30000000-0000-4000-8000-000000000001",
      snapshotId: "50000000-0000-4000-8000-000000000001",
      startOffset: "10",
      endOffset: "16",
    });
    expect(target).toEqual({
      highlightId: "30000000-0000-4000-8000-000000000001",
      snapshotId: "50000000-0000-4000-8000-000000000001",
      startOffset: 10,
      endOffset: 16,
    });

    expect(
      anchors.resolveInitialReaderJumpOffset({
        target,
        plainTextLength: 40,
        activeSnapshotId: "50000000-0000-4000-8000-000000000001",
        resolvedHighlights: [],
      }),
    ).toBe(10);

    expect(
      anchors.resolveInitialReaderJumpOffset({
        target,
        plainTextLength: 40,
        activeSnapshotId: "50000000-0000-4000-8000-000000000099",
        resolvedHighlights: [
          {
            id: "30000000-0000-4000-8000-000000000001",
            startOffset: 14,
          },
        ],
      }),
    ).toBe(14);

    expect(
      anchors.resolveInitialReaderJumpOffset({
        target,
        plainTextLength: 40,
        activeSnapshotId: "50000000-0000-4000-8000-000000000099",
        resolvedHighlights: [],
      }),
    ).toBeNull();

    expect(
      anchors.parseReaderHighlightRouteParams({
        startOffset: "bad",
        endOffset: "16",
      }),
    ).toBeNull();
  });

  test("[criterion:SEARCH-6] preserves saved initialProgress when a Highlight route link is stale and cannot resolve an offset", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const screenSource = readFileSync(
      join(import.meta.dir, "..", "..", "app", "document", "[id].tsx"),
      "utf8",
    );
    expect(screenSource).not.toContain(
      "routeHighlightTarget !== null ? 0 : initialProgress",
    );
    expect(screenSource).toContain(
      "routeScrollRequest !== null ? 0 : initialProgress",
    );
  });

  test("[criterion:SEARCH-6] reconciles route and manual Reader scroll requests with strictly monotonic requestIds", () => {
    const doc1 = "doc-1";
    const doc2 = "doc-2";
    const targetA = {
      highlightId: "hl-a",
      snapshotId: "snap-1",
      startOffset: 10,
      endOffset: 24,
    };
    const targetB = {
      highlightId: "hl-b",
      snapshotId: "snap-1",
      startOffset: 10,
      endOffset: 30,
    };
    const keyA = buildReaderRouteScrollKey({
      documentKey: doc1,
      target: targetA,
      jumpOffset: 10,
    });
    const keyB = buildReaderRouteScrollKey({
      documentKey: doc1,
      target: targetB,
      jumpOffset: 10,
    });
    expect(keyA).not.toBeNull();
    expect(keyB).not.toBeNull();
    expect(keyB).not.toBe(keyA);

    const s0 = createInitialReaderScrollState();
    const s1 = reconcileReaderScrollState(s0, {
      documentKey: doc1,
      routeKey: keyA,
      routeJumpOffset: 10,
    });
    expect(getActiveReaderScrollRequest(s1)).toEqual({
      offset: 10,
      requestId: 1,
    });

    const s1Same = reconcileReaderScrollState(s1, {
      documentKey: doc1,
      routeKey: keyA,
      routeJumpOffset: 10,
    });
    expect(s1Same).toBe(s1);

    const s2 = reconcileReaderScrollState(s1, {
      documentKey: doc1,
      routeKey: keyB,
      routeJumpOffset: 10,
    });
    expect(getActiveReaderScrollRequest(s2)).toEqual({
      offset: 10,
      requestId: 2,
    });

    const s3 = applyManualReaderScrollJump(s2, {
      documentKey: doc1,
      offset: 88,
    });
    expect(getActiveReaderScrollRequest(s3)).toEqual({
      offset: 88,
      requestId: 3,
    });
    expect(
      reconcileReaderScrollState(s3, {
        documentKey: doc1,
        routeKey: keyB,
        routeJumpOffset: 10,
      }),
    ).toBe(s3);

    const s3RouteDeleted = reconcileReaderScrollState(s3, {
      documentKey: doc1,
      routeKey: null,
      routeJumpOffset: null,
    });
    expect(getActiveReaderScrollRequest(s3RouteDeleted)).toEqual({
      offset: 88,
      requestId: 3,
    });
    expect(s3RouteDeleted.routeRequest).toBeNull();

    const s4 = reconcileReaderScrollState(s3, {
      documentKey: doc1,
      routeKey: keyA,
      routeJumpOffset: 10,
    });
    expect(getActiveReaderScrollRequest(s4)).toEqual({
      offset: 10,
      requestId: 4,
    });

    const s5Cleared = reconcileReaderScrollState(s4, {
      documentKey: doc1,
      routeKey: null,
      routeJumpOffset: null,
    });
    expect(getActiveReaderScrollRequest(s5Cleared)).toBeNull();
    expect(s5Cleared.lastRequestId).toBe(4);

    const s6OtherDocPlain = reconcileReaderScrollState(s4, {
      documentKey: doc2,
      routeKey: null,
      routeJumpOffset: null,
    });
    expect(getActiveReaderScrollRequest(s6OtherDocPlain)).toBeNull();

    const s7OtherDocRoute = reconcileReaderScrollState(s6OtherDocPlain, {
      documentKey: doc2,
      routeKey: keyB,
      routeJumpOffset: 42,
    });
    expect(getActiveReaderScrollRequest(s7OtherDocRoute)).toEqual({
      offset: 42,
      requestId: 5,
    });

    const s8SignedOut = clearReaderScrollRequests(s7OtherDocRoute);
    expect(getActiveReaderScrollRequest(s8SignedOut)).toBeNull();
    expect(s8SignedOut.lastRequestId).toBe(5);
    const s9SignedBackIn = reconcileReaderScrollState(s8SignedOut, {
      documentKey: doc1,
      routeKey: keyA,
      routeJumpOffset: 10,
    });
    expect(getActiveReaderScrollRequest(s9SignedBackIn)).toEqual({
      offset: 10,
      requestId: 6,
    });
  });

  test("[criterion:READ-2] [criterion:READ-7] [prop:reading-s2-progress] [control:reading-s2-doc-bound] binds debounced writes to source Document, preserves savedProgress on jumps, rewinds on Set here, recovers failed writes, and blocks writes during reflow", () => {
    const timers: Array<{
      readonly id: number;
      cancelled: boolean;
      readonly cb: () => void;
    }> = [];
    let nextTimerId = 1;
    const commits: Array<{
      readonly documentId: string;
      readonly progress: number;
      readonly source: "passive" | "explicit";
      readonly resolve: () => void;
      readonly reject: () => void;
    }> = [];

    const controller = createDocumentBoundProgressController({
      delayMs: 450,
      scheduleTimer: (cb) => {
        const entry = { id: nextTimerId++, cancelled: false, cb };
        timers.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
      onCommit: (payload) => {
        commits.push(payload);
      },
    });

    const docA = "11111111-1111-4111-8111-11111111111a";
    const docB = "22222222-2222-4222-8222-22222222222b";

    controller.openDocument(docA, 0.2, true);
    controller.handleUserScroll(0.45, "forward");
    expect(controller.getState().currentProgress).toBe(0.45);
    expect(controller.getState().savedProgress).toBe(0.45);
    expect(commits).toHaveLength(0);

    controller.handleProgrammaticJump(0.8);
    expect(controller.getState().currentProgress).toBe(0.8);
    expect(controller.getState().savedProgress).toBe(0.45);

    controller.handleUserScroll(0.3, "backward");
    expect(controller.getState().currentProgress).toBe(0.3);
    expect(controller.getState().savedProgress).toBe(0.45);

    controller.openDocument(docB, 0.1, true);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.documentId).toBe(docA);
    expect(commits[0]?.progress).toBe(0.45);
    expect(controller.getDocumentId()).toBe(docB);
    expect(controller.getState().savedProgress).toBe(0.1);

    commits[0]?.reject();
    expect(controller.getState().savedProgress).toBe(0.1);
    expect(controller.getState().currentProgress).toBe(0.1);

    controller.runWithReflowLock(() => {
      controller.handleUserScroll(0.75, "forward");
    });
    expect(controller.getState().savedProgress).toBe(0.1);
    expect(commits).toHaveLength(1);

    controller.handleUserScroll(0.6, "forward");
    for (const timer of timers) {
      if (!timer.cancelled) timer.cb();
    }
    expect(commits).toHaveLength(2);
    expect(commits[1]?.documentId).toBe(docB);
    expect(commits[1]?.progress).toBe(0.6);
    commits[1]?.resolve();

    const rewindResult = controller.setSavedHere(0.25);
    expect(rewindResult.notifyExplicitError).toBe(false);
    expect(commits).toHaveLength(3);
    expect(commits[2]?.documentId).toBe(docB);
    expect(commits[2]?.progress).toBe(0.25);
    expect(commits[2]?.source).toBe("explicit");

    commits[2]?.reject();
    expect(controller.getState().savedProgress).toBe(0.6);
    expect(controller.getLastExplicitError()).toBe(true);

    controller.setSavedHere(0.25);
    expect(commits).toHaveLength(4);
    commits[3]?.resolve();
    expect(controller.getState().savedProgress).toBe(0.25);
    expect(controller.getState().persistedProgress).toBe(0.25);
    expect(controller.getLastExplicitError()).toBe(false);
  });

  test("[criterion:READ-8] [prop:reading-s2-reanchor] [prop:reading-s2-reflow] [control:reading-s2-reanchor] validates Open Source URLs, enforces unambiguous re-anchoring, and composes resolveReader and applyReader", () => {
    expect(sanitizeOpenSourceUrl("https://example.com/essay?p=1#top")).toBe(
      "https://example.com/essay?p=1#top",
    );
    expect(sanitizeOpenSourceUrl("http://news.ycombinator.com")).toBe(
      "http://news.ycombinator.com/",
    );
    expect(sanitizeOpenSourceUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeOpenSourceUrl("data:text/html,hi")).toBeNull();
    expect(sanitizeOpenSourceUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeOpenSourceUrl("https://user:pass@example.com/")).toBeNull();
    expect(sanitizeOpenSourceUrl("   ")).toBeNull();

    const text = "alpha repeated phrase beta\n\ngamma repeated phrase delta";
    const tieAnchor = {
      snapshotId: "11111111-1111-4111-8111-111111111111",
      exact: "repeated phrase",
      prefix: "rewritten ",
      suffix: " rewritten",
      startOffset: 6,
      endOffset: 21,
    };
    expect(
      resolveMobileHighlightAnchor(
        text,
        tieAnchor,
        "22222222-2222-4222-8222-222222222222",
      ),
    ).toEqual({ status: "unanchored", exact: "repeated phrase" });

    const invalidSource = resolveReader(
      { kind: "open_source", url: "javascript:void(0)" },
      { authorized: true },
    );
    expect(invalidSource).toEqual({ ok: false, error: "InvalidInput" });

    const validSource = resolveReader(
      { kind: "open_source", url: "https://almetia.com/docs" },
      { authorized: true },
    );
    expect(validSource).toEqual({
      ok: true,
      value: { kind: "open_source", url: "https://almetia.com/docs" },
    });

    const effects: string[] = [];
    const session0 = {
      documentId: "11111111-1111-4111-8111-11111111111a",
      preferences: {
        fontFamily: "serif" as const,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMargin: "comfortable" as const,
        theme: "light" as const,
      },
      progress: {
        currentProgress: 0.2,
        savedProgress: 0.2,
        persistedProgress: 0.2,
        scrollable: true,
        inFlightTarget: null,
        inFlightSource: null,
        pendingTarget: null,
        pendingSource: null,
        endpointRetryPending: false,
      },
      reflowAnchorOffset: 0,
      lastOpenedSourceUrl: null,
    };
    const reflowChange = resolveReader(
      {
        kind: "reflow_preserve",
        documentId: session0.documentId,
        anchorOffset: 340,
      },
      { authorized: true },
    );
    expect(reflowChange.ok).toBe(true);
    if (reflowChange.ok) {
      const applied = applyReader(reflowChange.value, session0, {
        writePreferences: () => {
          effects.push("writePrefs");
          return { ok: true, value: undefined };
        },
        commitProgress: () => {
          effects.push("commitProgress");
          return { ok: true, value: undefined };
        },
        openExternalUrl: () => {
          effects.push("openSource");
          return { ok: true, value: undefined };
        },
      });
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(applied.value.reflowAnchorOffset).toBe(340);
        expect(applied.value.progress.savedProgress).toBe(0.2);
      }
      expect(effects).toEqual([]);
    }
  });

  test("[criterion:READ-7] [control:reading-s2-cross-device-drift] measures cross-device passage preservation across iPhone SE and iPad Pro widths within 2 paragraphs", () => {
    const blocks = Array.from({ length: 40 }, (_, idx) =>
      idx % 10 === 0
        ? `## Section ${String(idx / 10 + 1)}`
        : idx % 3 === 0
          ? `Short commonplace note ${String(idx + 1)}.`
          : `Paragraph ${String(idx + 1)} examines how portable reading systems preserve UTF-16 passage positions and steady line widths across handheld phones and desktop tablets without losing the reader place.`,
    );
    const projection = projectMarkdownToReaderText(blocks.join("\n\n"));
    const report = measureCrossDevicePassageDrift({
      projection,
      sourceDevice: {
        widthPx: 375,
        viewportHeightPx: 667,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 20,
        maxContentWidthPx: 680,
      },
      targetDevice: {
        widthPx: 1024,
        viewportHeightPx: 1366,
        fontSize: 20,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 32,
        maxContentWidthPx: 680,
      },
      sampleBlockIndices: [5, 15, 25, 34],
    });
    expect(report.maxParagraphDrift).toBeLessThanOrEqual(2);
    expect(report.allPassagesVisibleInViewport).toBe(true);
    expect(report.samples).toHaveLength(4);
  });

  test("[criterion:READ-2] [criterion:READ-7] [criterion:READ-8] [control:reading-s2-flow-laws] witnesses Kleisli identity, associativity, monad laws, first-error preservation, and ordered effects for resolveReader >=> applyReader", () => {
    type FlowError = ReaderResolveError | ReaderApplyError;
    type Arrow<A, B> = (input: A) => Result<B, FlowError>;

    const idArrow = <A>(value: A): Result<A, FlowError> => ({
      ok: true,
      value,
    });
    const compose =
      <A, B, C>(first: Arrow<A, B>, second: Arrow<B, C>): Arrow<A, C> =>
      (input: A) => {
        const out = first(input);
        if (!out.ok) {
          return out;
        }
        return second(out.value);
      };

    const baseSession: ReaderSession = {
      documentId: "doc-laws",
      preferences: {
        fontFamily: "serif",
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMargin: "comfortable",
        theme: "light",
      },
      progress: createInitialDualProgressState(0.4, true),
      reflowAnchorOffset: 120,
      lastOpenedSourceUrl: null,
    };

    const makeApply = (
      trace: string[],
      failAt?: "prefs" | "progress" | "open",
    ): Arrow<ReaderChange, ReaderSession> => {
      return (change) =>
        applyReader(change, baseSession, {
          writePreferences: (prefs) => {
            trace.push(
              `writePrefs:${prefs.horizontalMargin}:${prefs.fontSize}`,
            );
            return failAt === "prefs"
              ? { ok: false, error: "StorageError" }
              : { ok: true, value: undefined };
          },
          commitProgress: (p) => {
            trace.push(`commitProgress:${p.documentId}:${p.progress}`);
            return failAt === "progress"
              ? { ok: false, error: "StorageError" }
              : { ok: true, value: undefined };
          },
          openExternalUrl: (url) => {
            trace.push(`openSource:${url}`);
            return failAt === "open"
              ? { ok: false, error: "TransportError" }
              : { ok: true, value: undefined };
          },
        });
    };

    const observe =
      (trace: string[]): Arrow<ReaderSession, string> =>
      (session) => {
        trace.push(
          `observe:${session.documentId}:${session.preferences.horizontalMargin}:${session.progress.savedProgress}`,
        );
        return {
          ok: true,
          value: `${session.documentId}:${session.preferences.horizontalMargin}:${session.progress.savedProgress}`,
        };
      };

    const intents: readonly ReaderIntent[] = [
      {
        kind: "update_preferences",
        current: baseSession.preferences,
        patch: { horizontalMargin: "wide", fontSize: 19 },
      },
      { kind: "set_saved_here", documentId: "doc-laws", progress: 0.2 },
      { kind: "open_source", url: "https://example.com/article" },
      { kind: "open_source", url: "javascript:alert(1)" },
      { kind: "reflow_preserve", documentId: "doc-laws", anchorOffset: 300 },
    ];

    for (const intent of intents) {
      const resolveStep: Arrow<ReaderIntent, ReaderChange> = (x) =>
        resolveReader(x, { authorized: true });

      const direct = resolveStep(intent);
      const idIntent: Arrow<ReaderIntent, ReaderIntent> = idArrow;
      const idChange: Arrow<ReaderChange, ReaderChange> = idArrow;
      expect(compose(idIntent, resolveStep)(intent)).toEqual(direct);
      expect(compose(resolveStep, idChange)(intent)).toEqual(direct);

      const leftTrace: string[] = [];
      const rightTrace: string[] = [];
      const leftRes = compose(
        compose(resolveStep, makeApply(leftTrace)),
        observe(leftTrace),
      )(intent);
      const rightRes = compose(
        resolveStep,
        compose(makeApply(rightTrace), observe(rightTrace)),
      )(intent);

      expect(leftRes).toEqual(rightRes);
      expect(leftTrace).toEqual(rightTrace);

      const failTraceA: string[] = [];
      const failTraceB: string[] = [];
      const failLeft = compose(
        compose(resolveStep, makeApply(failTraceA, "prefs")),
        observe(failTraceA),
      )(intent);
      const failRight = compose(
        resolveStep,
        compose(makeApply(failTraceB, "prefs"), observe(failTraceB)),
      )(intent);
      expect(failLeft).toEqual(failRight);
      expect(failTraceA).toEqual(failTraceB);
    }

    const unauthTrace: string[] = [];
    const unauthRes = compose(
      (x: ReaderIntent) => resolveReader(x, { authorized: false }),
      makeApply(unauthTrace),
    )({
      kind: "update_preferences",
      current: baseSession.preferences,
      patch: { horizontalMargin: "wide" },
    });
    expect(unauthRes).toEqual({ ok: false, error: "Unauthorized" });
    expect(unauthTrace).toEqual([]);
  });

  test("[criterion:READ-7] keeps cross-device passage drift within 2 paragraphs on heterogeneous 150 short plus 28 long paragraphs (D12)", () => {
    const shortParagraphs = Array.from(
      { length: 150 },
      () => "A short field note.",
    );
    const longParagraph =
      "Reading at a different screen width changes how many lines a paragraph occupies. ".repeat(
        8,
      );
    const longParagraphs = Array.from({ length: 28 }, () =>
      longParagraph.trim(),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );

    const report = measureCrossDevicePassageDrift({
      projection,
      sourceDevice: {
        widthPx: 375,
        viewportHeightPx: 667,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 20,
        maxContentWidthPx: 680,
      },
      targetDevice: {
        widthPx: 1024,
        viewportHeightPx: 1366,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 20,
        maxContentWidthPx: 680,
      },
      sampleBlockIndices: [0, 75, 149, 150, 160, 170],
    });

    expect(report.maxParagraphDrift).toBeLessThanOrEqual(2);
    expect(report.allPassagesVisibleInViewport).toBe(true);
    const sample150 = report.samples.find(
      (sample) => sample.sourceBlockIndex === 150,
    );
    expect(sample150?.paragraphDrift).toBeLessThanOrEqual(2);
    expect(sample150?.passageVisibleInViewport).toBe(true);
  });

  test("[criterion:READ-7] preserves short-paragraph precision within 2 paragraphs on a 581 KB book-length Document across float32 storage (D12)", () => {
    const longChapters = Array.from(
      { length: 256 },
      (_, i) =>
        `Chapter ${String(i)}. ` +
        "The reader can follow the chapter at a different width. ".repeat(20),
    );
    const shortReplies = Array.from({ length: 160 }, (_, i) =>
      i % 2 === 1 ? "No." : "Yes.",
    );
    const projection = projectMarkdownToReaderText(
      [...longChapters, ...shortReplies, ...longChapters].join("\n\n"),
    );
    const block277 = projection.blocks[277];
    expect(block277).toBeDefined();
    if (block277 === undefined) return;
    expect(projection.plainText.length).toBeGreaterThan(500_000);

    const report = measureCrossDevicePassageDrift({
      projection,
      sourceDevice: {
        widthPx: 375,
        viewportHeightPx: 667,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 20,
        maxContentWidthPx: 680,
      },
      targetDevice: {
        widthPx: 1024,
        viewportHeightPx: 1366,
        fontSize: 17,
        lineHeightMultiple: 1.65,
        horizontalMarginPx: 20,
        maxContentWidthPx: 680,
      },
      sampleBlockIndices: [256, 277, 320, 415],
    });

    expect(report.maxParagraphDrift).toBeLessThanOrEqual(2);
    expect(report.allPassagesVisibleInViewport).toBe(true);
    const sample277 = report.samples.find((s) => s.sourceBlockIndex === 277);
    expect(sample277).toBeDefined();
    if (sample277 !== undefined) {
      const float32Stored = Math.fround(sample277.fractionalProgress);
      const restoredOffset = Math.round(
        float32Stored * projection.plainText.length,
      );
      const restoredBlockIdx = projection.blocks.findIndex(
        (b) => restoredOffset <= b.endOffset,
      );
      expect(Math.abs(restoredBlockIdx - 277)).toBeLessThanOrEqual(2);
    }
  });

  test("[criterion:READ-2] preserves latest queued progress across Document switch and unmount cleanup while an earlier commit is in flight", () => {
    const commits: {
      readonly documentId: string;
      readonly progress: number;
      readonly resolve: () => void;
      readonly reject: () => void;
    }[] = [];
    const controller = createDocumentBoundProgressController({
      delayMs: 400,
      onCommit: (commit) => {
        commits.push({
          documentId: commit.documentId,
          progress: commit.progress,
          resolve: commit.resolve,
          reject: commit.reject,
        });
      },
    });

    controller.openDocument("doc-a", 0, true);
    controller.handleUserScroll(0.6, "forward");
    expect(controller.flushPending()).toBe(true);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.documentId).toBe("doc-a");
    expect(commits[0]?.progress).toBe(0.6);

    controller.handleUserScroll(0.9, "forward");
    controller.openDocument("doc-b", 0.1, true);

    commits[0]?.resolve();
    expect(commits).toHaveLength(2);
    expect(commits[1]?.documentId).toBe("doc-a");
    expect(commits[1]?.progress).toBe(0.9);
    commits[1]?.resolve();

    controller.handleUserScroll(0.5, "forward");
    expect(controller.flushPending()).toBe(true);
    expect(commits).toHaveLength(3);
    expect(commits[2]?.documentId).toBe("doc-b");
    expect(commits[2]?.progress).toBe(0.5);

    controller.handleUserScroll(0.85, "forward");
    controller.flushPending();
    controller.cancelPending();

    commits[2]?.resolve();
    expect(commits).toHaveLength(4);
    expect(commits[3]?.documentId).toBe("doc-b");
    expect(commits[3]?.progress).toBe(0.85);
    commits[3]?.resolve();
  });

  test("[criterion:READ-2] routes synchronous storage exceptions through write failure recovery so later saves never stall", () => {
    let attempts = 0;
    const saved: number[] = [];
    const controller = createDocumentBoundProgressController({
      delayMs: 400,
      onCommit: ({ progress, resolve }) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("SQLITE_BUSY");
        }
        saved.push(progress);
        resolve();
      },
    });

    controller.openDocument("doc-busy", 0.8, true);
    controller.setSavedHere(0.2);
    expect(attempts).toBe(1);
    expect(controller.getState().inFlightTarget).toBeNull();
    expect(controller.getState().savedProgress).toBe(0.8);
    expect(controller.getLastExplicitError()).toBe(true);

    controller.setSavedHere(0.3);
    expect(attempts).toBe(2);
    expect(saved).toEqual([0.3]);
    expect(controller.getState().inFlightTarget).toBeNull();
    expect(controller.getState().pendingTarget).toBeNull();
    expect(controller.getState().savedProgress).toBe(0.3);
    expect(controller.getLastExplicitError()).toBe(false);
  });

  test("[criterion:READ-2] draining a detached Document A write never cancels Document B's pending debounce timer", () => {
    for (const outcome of ["resolve", "reject"] as const) {
      const commits: {
        readonly documentId: string;
        readonly progress: number;
        readonly resolve: () => void;
        readonly reject: () => void;
      }[] = [];
      let scheduled: (() => void) | null = null;
      const runScheduled = (): void => {
        const fn = scheduled;
        scheduled = null;
        fn?.();
      };
      const controller = createDocumentBoundProgressController({
        delayMs: 400,
        scheduleTimer: (cb) => {
          scheduled = cb;
          return () => {
            if (scheduled === cb) {
              scheduled = null;
            }
          };
        },
        onCommit: (commit) => {
          commits.push({
            documentId: commit.documentId,
            progress: commit.progress,
            resolve: commit.resolve,
            reject: commit.reject,
          });
        },
      });

      controller.openDocument("doc-a", 0, true);
      controller.handleUserScroll(0.6, "forward");
      controller.flushPending();
      controller.handleUserScroll(0.9, "forward");
      controller.flushPending();

      controller.openDocument("doc-b", 0.1, true);
      controller.handleUserScroll(0.7, "forward");
      expect(scheduled).not.toBeNull();

      if (outcome === "resolve") {
        commits[0]?.resolve();
      } else {
        commits[0]?.reject();
      }
      expect(commits).toHaveLength(2);
      expect(commits[1]?.documentId).toBe("doc-a");
      expect(commits[1]?.progress).toBe(0.9);
      expect(scheduled).not.toBeNull();

      runScheduled();
      expect(commits).toHaveLength(3);
      expect(commits[2]?.documentId).toBe("doc-b");
      expect(commits[2]?.progress).toBe(0.7);
      commits[2]?.resolve();
      expect(controller.getState().pendingTarget).toBeNull();
      expect(controller.getState().persistedProgress).toBe(0.7);
    }
  });

  test("[criterion:READ-2] reopening Document A invalidates older detached writes so a newer explicit save is never reversed", () => {
    for (const outcome of ["resolve", "reject"] as const) {
      const commits: {
        readonly documentId: string;
        readonly progress: number;
        readonly resolve: () => void;
        readonly reject: () => void;
      }[] = [];
      const controller = createDocumentBoundProgressController({
        delayMs: 400,
        onCommit: (commit) => {
          commits.push({
            documentId: commit.documentId,
            progress: commit.progress,
            resolve: commit.resolve,
            reject: commit.reject,
          });
        },
      });

      controller.openDocument("doc-a", 0, true);
      controller.handleUserScroll(0.6, "forward");
      controller.flushPending();
      controller.handleUserScroll(0.9, "forward");
      controller.flushPending();

      controller.openDocument("doc-b", 0.1, true);
      controller.openDocument("doc-a", 0.6, true);
      controller.setSavedHere(0.2);
      expect(commits).toHaveLength(2);
      expect(commits[1]?.documentId).toBe("doc-a");
      expect(commits[1]?.progress).toBe(0.2);
      commits[1]?.resolve();

      if (outcome === "resolve") {
        commits[0]?.resolve();
      } else {
        commits[0]?.reject();
      }

      expect(commits).toHaveLength(2);
      expect(controller.getState().persistedProgress).toBe(0.2);
      expect(controller.getState().savedProgress).toBe(0.2);
    }
  });

  test("[criterion:READ-2] reconciles flushed and in-flight tentative progress when a subsequent confirmed scroll arrives", () => {
    const commits: {
      readonly progress: number;
      readonly resolve: () => void;
      readonly reject: () => void;
    }[] = [];
    let scheduled: (() => void) | null = null;
    const runScheduled = (): void => {
      const fn = scheduled;
      scheduled = null;
      fn?.();
    };
    const controller = createDocumentBoundProgressController({
      delayMs: 400,
      scheduleTimer: (callback) => {
        scheduled = callback;
        return () => {
          scheduled = null;
        };
      },
      onCommit: ({ progress, resolve, reject }) => {
        commits.push({ progress, resolve, reject });
      },
    });

    controller.openDocument("doc-tentative-flushed", 0.2, true);
    controller.handleUserScroll(0.8, "forward", { tentative: true });
    controller.flushPending();
    expect(commits).toHaveLength(1);
    expect(commits[0]?.progress).toBe(0.8);
    commits[0]?.resolve();
    expect(controller.getState().persistedProgress).toBe(0.8);

    controller.handleUserScroll(0.4, "backward");
    expect(controller.getState().savedProgress).toBe(0.2);
    expect(controller.getState().currentProgress).toBe(0.4);
    expect(controller.getState().pendingTarget).toBe(0.2);
    expect(scheduled).not.toBeNull();
    runScheduled();
    expect(commits).toHaveLength(2);
    expect(commits[1]?.progress).toBe(0.2);
    commits[1]?.resolve();
    expect(controller.getState().persistedProgress).toBe(0.2);
    expect(controller.getState().savedProgress).toBe(0.2);

    controller.openDocument("doc-tentative-inflight", 0.2, true);
    controller.handleUserScroll(0.8, "forward", { tentative: true });
    controller.flushPending();
    expect(commits).toHaveLength(3);
    expect(commits[2]?.progress).toBe(0.8);

    controller.handleUserScroll(0.4, "backward");
    expect(controller.getState().savedProgress).toBe(0.2);
    expect(controller.getState().pendingTarget).toBe(0.2);
    commits[2]?.resolve();
    expect(scheduled).not.toBeNull();
    runScheduled();
    expect(commits).toHaveLength(4);
    expect(commits[3]?.progress).toBe(0.2);
    commits[3]?.resolve();
    expect(controller.getState().persistedProgress).toBe(0.2);

    controller.openDocument("doc-tentative-confirmed-equal", 0.2, true);
    controller.handleUserScroll(0.5, "forward", { tentative: true });
    controller.flushPending();
    commits[4]?.resolve();
    controller.handleUserScroll(0.5, "forward", { supersedesTentative: true });
    controller.handleUserScroll(0.3, "backward");
    expect(controller.getState().savedProgress).toBe(0.5);
    expect(controller.getState().persistedProgress).toBe(0.5);
    expect(commits).toHaveLength(5);
  });
});
