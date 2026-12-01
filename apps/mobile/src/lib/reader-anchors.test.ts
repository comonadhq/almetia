import { describe, expect, test } from "bun:test";
import {
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import {
  buildSelectionSpikeProbes,
  createScrollJumpRequest,
  createSelectionSpikeDocument,
  evaluateSelectionSubstrates,
  mapNativeSelection,
  mapWebViewDomSelection,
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
});
