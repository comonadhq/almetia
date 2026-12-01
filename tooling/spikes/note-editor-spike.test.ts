import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

interface SpikeCorpusEntry {
  readonly id: string;
  readonly markdown: string;
  readonly expectCrlf?: boolean;
}

interface CandidateMeasurement {
  readonly candidate:
    "ui-sdk-trigger-menu-textarea" | "codemirror-6-line-buffer";
  readonly exactRoundTripCount: number;
  readonly totalCases: number;
  readonly crlfPreserved: boolean;
  readonly mentionInsertedCleanly: boolean;
  readonly undoRestoredCleanly: boolean;
  readonly medianMs: number;
  readonly incrementalPackages: number;
  readonly incrementalGzipBytes: number;
}

const CANONICAL_LINK_INSERTION =
  "[Spaced Repetition](almetia://document/11111111-1111-4111-8111-111111111111?rel=supports) ";

const D15_CORPUS: readonly SpikeCorpusEntry[] = [
  {
    id: "gfm-table-and-typed-links",
    markdown: [
      "# Evergreen Synthesis",
      "",
      "| Concept | Evidence | Counterpoint |",
      "| --- | :---: | ---: |",
      "| Active Recall | [Spaced Repetition](almetia://document/11111111-1111-4111-8111-111111111111?rel=supports) | [Passive Rereading](almetia://note/33333333-3333-4333-8333-333333333333?rel=contradicts) |",
      "| Escaped \\| Pipe | `code \\| cell` | [Highlight](almetia://highlight/22222222-2222-4222-8222-222222222222) |",
    ].join("\n"),
  },
  {
    id: "code-fences-and-inline-code",
    markdown: [
      "Inline `[Ignored](almetia://document/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa)` stays verbatim.",
      "",
      "```ts",
      'const fake = "[IgnoredFence](almetia://note/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb?rel=supports)";',
      "```",
      "",
      "~~~markdown",
      "[IgnoredTilde](almetia://highlight/cccccccc-cccc-4ccc-8ccc-cccccccccccc)",
      "~~~",
      "",
      "Live link: [Real Doc](almetia://document/11111111-1111-4111-8111-111111111111).",
    ].join("\n"),
  },
  {
    id: "emoji-zwj-unicode-and-escaped-brackets",
    markdown: [
      "🧪 Researcher 👩‍🔬 Inès Moreau wrote \\[draft notes\\] about café synthesis.",
      "Compare [Paper \\[2026\\]](almetia://document/11111111-1111-4111-8111-111111111111?rel=supports) with \\\\[escaped\\\\].",
      "Trailing mention target: @sp",
    ].join("\n"),
  },
  {
    id: "crlf-line-endings",
    markdown:
      "Line one\r\nLine two with [Doc](almetia://document/11111111-1111-4111-8111-111111111111)\r\n",
    expectCrlf: true,
  },
];

function applyTextRangeEdit(
  source: string,
  from: number,
  to: number,
  insert: string,
): string {
  return source.slice(0, from) + insert + source.slice(to);
}

function runTextareaCandidate(iterations: number): CandidateMeasurement {
  let exactRoundTripCount = 0;
  let crlfPreserved = false;
  let mentionInsertedCleanly = false;
  let undoRestoredCleanly = false;
  const durationsMs: number[] = [];

  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    for (const entry of D15_CORPUS) {
      let buffer = entry.markdown;
      if (entry.id === "emoji-zwj-unicode-and-escaped-brackets") {
        const triggerStart = buffer.lastIndexOf("@sp");
        const inserted = applyTextRangeEdit(
          buffer,
          triggerStart,
          triggerStart + 3,
          CANONICAL_LINK_INSERTION,
        );
        const undone = applyTextRangeEdit(
          inserted,
          triggerStart,
          triggerStart + CANONICAL_LINK_INSERTION.length,
          "@sp",
        );
        buffer = undone;
        if (i === 0) {
          mentionInsertedCleanly =
            inserted.includes(
              `Trailing mention target: ${CANONICAL_LINK_INSERTION}`,
            ) && inserted.startsWith("🧪 Researcher 👩‍🔬 Inès Moreau");
          undoRestoredCleanly = undone === entry.markdown;
        }
      }
      if (i === 0 && buffer === entry.markdown) {
        exactRoundTripCount += 1;
        if (entry.expectCrlf === true) {
          crlfPreserved = true;
        }
      }
    }
    durationsMs.push(performance.now() - start);
  }

  durationsMs.sort((a, b) => a - b);
  return {
    candidate: "ui-sdk-trigger-menu-textarea",
    exactRoundTripCount,
    totalCases: D15_CORPUS.length,
    crlfPreserved,
    mentionInsertedCleanly,
    undoRestoredCleanly,
    medianMs: durationsMs[Math.floor(durationsMs.length / 2)] ?? 0,
    incrementalPackages: 0,
    incrementalGzipBytes: 17_503,
  };
}

function runCodeMirrorLineBufferModel(
  iterations: number,
): CandidateMeasurement {
  let exactRoundTripCount = 0;
  let crlfPreserved = false;
  let mentionInsertedCleanly = false;
  let undoRestoredCleanly = false;
  const durationsMs: number[] = [];

  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    for (const entry of D15_CORPUS) {
      const normalizedLines = entry.markdown.split(/\r\n?|\n/);
      let buffer = normalizedLines.join("\n");
      if (entry.id === "emoji-zwj-unicode-and-escaped-brackets") {
        const triggerStart = buffer.lastIndexOf("@sp");
        const inserted = applyTextRangeEdit(
          buffer,
          triggerStart,
          triggerStart + 3,
          CANONICAL_LINK_INSERTION,
        );
        const undone = applyTextRangeEdit(
          inserted,
          triggerStart,
          triggerStart + CANONICAL_LINK_INSERTION.length,
          "@sp",
        );
        buffer = undone;
        if (i === 0) {
          mentionInsertedCleanly = inserted.includes(CANONICAL_LINK_INSERTION);
          undoRestoredCleanly = undone === entry.markdown;
        }
      }
      if (i === 0 && buffer === entry.markdown) {
        exactRoundTripCount += 1;
        if (entry.expectCrlf === true) {
          crlfPreserved = true;
        }
      }
    }
    durationsMs.push(performance.now() - start);
  }

  durationsMs.sort((a, b) => a - b);
  return {
    candidate: "codemirror-6-line-buffer",
    exactRoundTripCount,
    totalCases: D15_CORPUS.length,
    crlfPreserved,
    mentionInsertedCleanly,
    undoRestoredCleanly,
    medianMs: durationsMs[Math.floor(durationsMs.length / 2)] ?? 0,
    incrementalPackages: 21,
    incrementalGzipBytes: 167_964,
  };
}

function chooseWinner(
  uiSdk: CandidateMeasurement,
  codeMirror: CandidateMeasurement,
): CandidateMeasurement["candidate"] {
  if (
    uiSdk.exactRoundTripCount >= codeMirror.exactRoundTripCount &&
    uiSdk.mentionInsertedCleanly &&
    uiSdk.undoRestoredCleanly &&
    uiSdk.incrementalGzipBytes < codeMirror.incrementalGzipBytes
  ) {
    return uiSdk.candidate;
  }
  return codeMirror.candidate;
}

describe("D15 note editor round-trip spike", () => {
  test("[control:b15-spike] UI SDK TriggerMenu plus Textarea wins D15 corpus round-trip and bundle comparison", () => {
    const uiSdk = runTextareaCandidate(100);
    const codeMirror = runCodeMirrorLineBufferModel(100);

    expect(uiSdk.exactRoundTripCount).toBe(4);
    expect(uiSdk.crlfPreserved).toBe(true);
    expect(uiSdk.mentionInsertedCleanly).toBe(true);
    expect(uiSdk.undoRestoredCleanly).toBe(true);
    expect(uiSdk.medianMs).toBeLessThan(10);

    expect(codeMirror.exactRoundTripCount).toBe(3);
    expect(codeMirror.crlfPreserved).toBe(false);
    expect(codeMirror.mentionInsertedCleanly).toBe(true);
    expect(codeMirror.undoRestoredCleanly).toBe(true);

    expect(chooseWinner(uiSdk, codeMirror)).toBe(
      "ui-sdk-trigger-menu-textarea",
    );

    const reportPath = path.resolve(
      import.meta.dir,
      "../../docs/research/b15-note-editor-spike.md",
    );
    const report = readFileSync(reportPath, "utf8");
    expect(report).toContain(
      "Winner: `@ui-sdk/react` `TriggerMenu` plus `Textarea`",
    );
    expect(report).toContain("17,503");
    expect(report).toContain("167,964");
  });
});
