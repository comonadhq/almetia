import { describe, expect, test } from "bun:test";
import {
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import {
  applyManualReaderScrollJump,
  buildReaderRouteScrollKey,
  buildSelectionSpikeProbes,
  clearReaderScrollRequests,
  createInitialReaderScrollState,
  createReadingProgressDebouncer,
  createScrollJumpRequest,
  createSelectionSpikeDocument,
  evaluateSelectionSubstrates,
  getActiveReaderScrollRequest,
  mapNativeSelection,
  mapWebViewDomSelection,
  reconcileReaderScrollState,
  resolveFocusedPinDocumentId,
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
});
