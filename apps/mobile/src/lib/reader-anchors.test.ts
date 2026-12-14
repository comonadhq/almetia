import { describe, expect, test } from "bun:test";
import {
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import {
  buildSelectionSpikeProbes,
  createReadingProgressDebouncer,
  createScrollJumpRequest,
  createSelectionSpikeDocument,
  evaluateSelectionSubstrates,
  mapNativeSelection,
  mapWebViewDomSelection,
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
});
