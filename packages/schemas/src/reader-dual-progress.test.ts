import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  buildAttachmentOffsetMap,
  canMoveResumeHere,
  clampReadingProgress,
  createInitialDualProgressState,
  EXPLICIT_PERSIST_EPSILON,
  extractReaderToc,
  isMeaningfulPersistDelta,
  isResumeDiverged,
  PASSIVE_PERSIST_DELTA,
  projectMarkdownToReaderText,
  RESUME_DIVERGENCE_PERCENT_POINTS,
  reduceDualProgress,
  resolveHighlightAnchor,
  segmentReaderBlock,
  toProgressPercent,
} from "./index";

describe("shared dual reading progress [criterion:READ-1] [control:reading-s2-shared-dual]", () => {
  test("exports dual-progress reducer and helpers from @almetia/schemas with zero DOM dependencies", () => {
    expect(RESUME_DIVERGENCE_PERCENT_POINTS).toBe(5);
    expect(PASSIVE_PERSIST_DELTA).toBe(0.01);
    expect(EXPLICIT_PERSIST_EPSILON).toBe(0.0001);
    expect(clampReadingProgress(Number.NaN)).toBe(0);
    expect(clampReadingProgress(1.5)).toBe(1);
    expect(clampReadingProgress(-0.25)).toBe(0);
    expect(toProgressPercent(0.505)).toBe(51);

    let state = createInitialDualProgressState(0.2, true);
    const jump = reduceDualProgress(state, {
      kind: "programmatic_scroll",
      progress: 0.72,
    });
    expect(jump.flushMode).toBe("none");
    expect(jump.state.currentProgress).toBe(0.72);
    expect(jump.state.savedProgress).toBe(0.2);
    expect(isResumeDiverged(jump.state)).toBe(true);
    expect(canMoveResumeHere(jump.state)).toBe(true);
    state = jump.state;

    const rewind = reduceDualProgress(state, {
      kind: "explicit_resume",
      progress: 0.1,
    });
    expect(rewind.flushMode).toBe("immediate");
    expect(rewind.state.savedProgress).toBe(0.1);
    expect(rewind.state.pendingSource).toBe("explicit");
    expect(isMeaningfulPersistDelta(0.1, 0.2, "explicit")).toBe(true);
  });

  test("[criterion:READ-8] [control:reading-s2-schema-reanchor] extracts ordered TOC headings and rejects ambiguous cross-Snapshot equal-score ties", () => {
    const projection = projectMarkdownToReaderText(
      "# Intro\n\nRepeated sentence.\n\n## Details\n\nRepeated sentence.",
    );
    const toc = extractReaderToc(projection.blocks);
    expect(toc.map((item) => item.text)).toEqual(["Intro", "Details"]);
    const resolved = resolveHighlightAnchor(
      projection.plainText,
      {
        snapshotId: "snap-old",
        startOffset: 0,
        endOffset: 18,
        exact: "Repeated sentence.",
        prefix: "",
        suffix: "",
      },
      "snap-new",
      undefined,
      { requireUnambiguous: true },
    );
    expect(resolved.status).toBe("unanchored");

    const readerTextSource = readFileSync(
      path.resolve(import.meta.dir, "./reader-text.ts"),
      "utf8",
    );
    expect(readerTextSource).not.toContain(".toSorted(");
    const block = projection.blocks[0];
    expect(block).toBeDefined();
    if (block !== undefined) {
      expect(segmentReaderBlock(block, projection.media)).toHaveLength(1);
    }
    const map = buildAttachmentOffsetMap(20, [10, 2]);
    expect(map.plainOffsetToNative(5)).toBe(6);
  });
});
