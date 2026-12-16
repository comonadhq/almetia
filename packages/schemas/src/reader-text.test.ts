import { describe, expect, test } from "bun:test";
import { prepareHighlight } from "./highlights";
import {
  assertProjectionParity,
  buildAttachmentOffsetMap,
  buildHighlightAnchor,
  createHighlightResolutionIndex,
  DocumentProgressUpdateInputSchema,
  extractReaderToc,
  findReaderMatches,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
  segmentReaderBlock,
} from "./reader-text";

const SNAPSHOT_V1 = "11111111-1111-4111-8111-111111111111";
const SNAPSHOT_V2 = "22222222-2222-4222-8222-222222222222";
const DOC_ID = "33333333-3333-4333-8333-333333333333";

describe("reader-text shared Markdown projection, anchors, and Find", () => {
  test("projects headings, links, lists, blockquotes, code, and emoji with exact UTF-16 block slices [control:reader-anchor-roundtrip]", () => {
    const markdown = [
      "# Reading Notes 📖",
      "",
      "First **bold** line with a [shared link](https://example.com) and `inline` code.",
      "",
      "> A quiet commonplace quote 🚀 persists across devices.",
      "",
      "- First bullet",
      "1. Numbered point",
      "",
      "```ts",
      "const x = 42;",
      "```",
    ].join("\n");

    const projection = projectMarkdownToReaderText(markdown);
    expect(projection.blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "blockquote",
      "list_item",
      "list_item",
      "code",
    ]);

    for (const block of projection.blocks) {
      expect(
        projection.plainText.slice(block.startOffset, block.endOffset),
      ).toBe(block.text);
    }

    const emojiStart = projection.plainText.indexOf("🚀 persists");
    const emojiEnd = emojiStart + "🚀 persists".length;
    const anchorResult = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: projection.plainText,
      startOffset: emojiStart,
      endOffset: emojiEnd,
    });
    expect(anchorResult.ok).toBe(true);
    if (!anchorResult.ok) return;

    expect(
      projection.plainText.slice(
        anchorResult.value.startOffset,
        anchorResult.value.endOffset,
      ),
    ).toBe("🚀 persists");

    const resolved = resolveHighlightAnchor(
      projection.plainText,
      anchorResult.value,
      SNAPSHOT_V1,
    );
    expect(resolved).toEqual({
      status: "exact",
      startOffset: emojiStart,
      endOffset: emojiEnd,
      exact: "🚀 persists",
    });
  });

  test("assigns offset:<startOffset> locationStart so identical repeated passages produce distinct hashMaterial [control:reader-anchor-roundtrip]", () => {
    const text = "Repeat phrase once.\n\nRepeat phrase once.";
    const projection = projectMarkdownToReaderText(text);
    const firstStart = projection.plainText.indexOf("Repeat phrase once.");
    const secondStart = projection.plainText.lastIndexOf("Repeat phrase once.");

    const firstAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: projection.plainText,
      startOffset: firstStart,
      endOffset: firstStart + "Repeat phrase once.".length,
    });
    const secondAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: projection.plainText,
      startOffset: secondStart,
      endOffset: secondStart + "Repeat phrase once.".length,
    });
    expect(firstAnchor.ok && secondAnchor.ok).toBe(true);
    if (!firstAnchor.ok || !secondAnchor.ok) return;

    const firstPrepared = prepareHighlight({
      kind: "document",
      documentId: DOC_ID,
      text: "Repeat phrase once.",
      anchor: firstAnchor.value,
    });
    const secondPrepared = prepareHighlight({
      kind: "document",
      documentId: DOC_ID,
      text: "Repeat phrase once.",
      anchor: secondAnchor.value,
    });

    expect(firstPrepared.locationStart).toBe(`offset:${firstStart}`);
    expect(secondPrepared.locationStart).toBe(`offset:${secondStart}`);
    expect(firstPrepared.hashMaterial).not.toBe(secondPrepared.hashMaterial);
  });

  test("re-anchors edited Snapshots by prefix+suffix score and nearest-offset tie-breaker or marks unanchored [control:reader-reanchor-states]", () => {
    const v1 = projectMarkdownToReaderText(
      [
        "Alpha prelude: shared sentence lives here. Alpha epilogue.",
        "",
        "Beta prelude: shared sentence lives here. Beta epilogue.",
      ].join("\n"),
    );

    const betaStart = v1.plainText.lastIndexOf("shared sentence");
    const betaAnchorRes = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: v1.plainText,
      startOffset: betaStart,
      endOffset: betaStart + "shared sentence".length,
    });
    expect(betaAnchorRes.ok).toBe(true);
    if (!betaAnchorRes.ok) return;

    const v2Edited = projectMarkdownToReaderText(
      [
        "Brand new introduction shifts every character forward.",
        "",
        "Alpha prelude: shared sentence lives here. Alpha epilogue.",
        "",
        "Beta prelude: shared sentence lives here. Beta epilogue.",
      ].join("\n"),
    );

    const reanchored = resolveHighlightAnchor(
      v2Edited.plainText,
      betaAnchorRes.value,
      SNAPSHOT_V2,
    );
    expect(reanchored.status).toBe("reanchored");
    if (reanchored.status === "reanchored") {
      expect(reanchored.startOffset).toBe(
        v2Edited.plainText.lastIndexOf("shared sentence"),
      );
    }

    const tieText = "same token gap same token gap same token";
    const tieAnchor = {
      snapshotId: SNAPSHOT_V1,
      exact: "same token",
      prefix: "zzz",
      suffix: "qqq",
      startOffset: 16,
      endOffset: 26,
    };
    const nearest = resolveHighlightAnchor(tieText, tieAnchor, SNAPSHOT_V2);
    expect(nearest.status).toBe("reanchored");
    if (nearest.status === "reanchored") {
      expect(nearest.startOffset).toBe(15);
    }

    const removed = resolveHighlightAnchor(
      "Completely rewritten essay with none of the original words.",
      betaAnchorRes.value,
      SNAPSHOT_V2,
    );
    expect(removed).toEqual({
      status: "unanchored",
      exact: "shared sentence",
    });
  });

  test("finds every case-insensitive match across the full Document with exact UTF-16 offsets", () => {
    const plain =
      "Memory shapes memory. Even İstanbul MEMORY holds memory twice.";
    const matches = findReaderMatches(plain, "memory");
    expect(matches).toHaveLength(4);
    for (const match of matches) {
      expect(plain.slice(match.startOffset, match.endOffset)).toBe(match.text);
      expect(match.text.toLowerCase()).toBe("memory");
    }
    expect(findReaderMatches(plain, "   ")).toEqual([]);
  });

  test("applies consistent Unicode case folding in Find including Greek final sigma", () => {
    const matchesUpper = findReaderMatches("ΚΟΣΜΟΣ και κοσμος", "ΚΟΣΜΟΣ");
    expect(matchesUpper).toHaveLength(2);
    expect(matchesUpper[0]).toEqual({
      index: 0,
      startOffset: 0,
      endOffset: 6,
      text: "ΚΟΣΜΟΣ",
    });
    expect(matchesUpper[1]).toEqual({
      index: 1,
      startOffset: 11,
      endOffset: 17,
      text: "κοσμος",
    });

    const matchesLower = findReaderMatches("ΚΟΣΜΟΣ", "κοσμος");
    expect(matchesLower).toHaveLength(1);
    expect(matchesLower[0]?.text).toBe("ΚΟΣΜΟΣ");
  });

  test("never emits lone UTF-16 surrogates in prefix or suffix when emoji sits on the context slice boundary", () => {
    const text = `🚀${"a".repeat(47)}TARGET${"b".repeat(47)}🚀`;
    const startOffset = text.indexOf("TARGET");
    const endOffset = startOffset + "TARGET".length;
    const anchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: text,
      startOffset,
      endOffset,
      contextLength: 48,
    });
    expect(anchor.ok).toBe(true);
    if (!anchor.ok) return;
    expect(anchor.value.prefix.isWellFormed()).toBe(true);
    expect(anchor.value.suffix.isWellFormed()).toBe(true);
  });

  test("preserves literal Markdown operators inside inline code spans", () => {
    const md =
      "Compute `a * b * c` and `**bold**` and `_x_` and `~~y~~` with **real bold** and [`d * e`](https://example.com).";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "Compute a * b * c and **bold** and _x_ and ~~y~~ with real bold and d * e.",
    );
  });

  test("preserves backslash-escaped Markdown delimiters before emphasis stripping", () => {
    const md =
      "Compute \\*x\\* and \\_y\\_ and \\~\\~z\\~\\~ with *real italic* literally.";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "Compute *x* and _y_ and ~~z~~ with real italic literally.",
    );
  });

  test("restores inline code spans containing dollar replacement patterns verbatim", () => {
    const md = "Use `echo $$` and `$&` and `$'` and ``$` `` literally.";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "Use echo $$ and $& and $' and $`  literally.",
    );
  });

  test("preserves trailing hashes in heading text unless separated by whitespace as ATX closing hashes", () => {
    const projected = projectMarkdownToReaderText(
      ["# C#", "", "## F#", "", "### C# Guide ###", "", "# ###"].join("\n"),
    );
    expect(projected.blocks.map((block) => block.text)).toEqual([
      "C#",
      "F#",
      "C# Guide",
    ]);
  });

  test("preserves arithmetic asterisks and intraword underscores while stripping real Markdown emphasis", () => {
    const md =
      "Multiply 2 * 3 * 4 and inspect snake__case__name and foo_bar_baz with **bold**, __strong__, *italic*, _em_, ***both***, and ~~cut~~.";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "Multiply 2 * 3 * 4 and inspect snake__case__name and foo_bar_baz with bold, strong, italic, em, both, and cut.",
    );
  });

  test("emits zero-drift inline style spans for bold, italic, strike, code, safe links, and nested styles while blocking unsafe link hrefs [control:b04-reader-offset-parity]", () => {
    const md = [
      "# Heading 🧪 with **bold**",
      "",
      "Read **bold**, *italic*, ~~cut~~, `code()`, **[bold link](https://almetia.com/guide)**, **`bold code`**, [bad](javascript:void), and [proto](//evil.example) 👩‍🔬.",
    ].join("\n");
    const projected = projectMarkdownToReaderText(md);

    expect(projected.plainText).toBe(
      "Heading 🧪 with bold\n\nRead bold, italic, cut, code(), bold link, bold code, bad, and proto 👩‍🔬.",
    );

    const heading = projected.blocks[0];
    const para = projected.blocks[1];
    expect(heading).toBeDefined();
    expect(para).toBeDefined();
    if (heading === undefined || para === undefined) return;

    const headingSpans = heading.inlineSpans ?? [];
    expect(
      headingSpans.map((span) => ({
        text: projected.plainText.slice(span.startOffset, span.endOffset),
        bold: span.bold ?? false,
      })),
    ).toEqual([{ text: "bold", bold: true }]);

    const paraSpans = para.inlineSpans ?? [];
    expect(
      paraSpans.map((span) => ({
        text: projected.plainText.slice(span.startOffset, span.endOffset),
        bold: span.bold ?? false,
        italic: span.italic ?? false,
        strike: span.strike ?? false,
        code: span.code ?? false,
        href: span.href ?? null,
      })),
    ).toEqual([
      {
        text: "bold",
        bold: true,
        italic: false,
        strike: false,
        code: false,
        href: null,
      },
      {
        text: "italic",
        bold: false,
        italic: true,
        strike: false,
        code: false,
        href: null,
      },
      {
        text: "cut",
        bold: false,
        italic: false,
        strike: true,
        code: false,
        href: null,
      },
      {
        text: "code()",
        bold: false,
        italic: false,
        strike: false,
        code: true,
        href: null,
      },
      {
        text: "bold link",
        bold: true,
        italic: false,
        strike: false,
        code: false,
        href: "https://almetia.com/guide",
      },
      {
        text: "bold code",
        bold: true,
        italic: false,
        strike: false,
        code: true,
        href: null,
      },
    ]);
  });

  test("extracts titled, angle-bracket, uppercase-scheme, escaped, and balanced-parenthesis Reader link hrefs without shifting plainText offsets", () => {
    const md =
      '[guide](https://example.invalid/docs "Title"), [angled](<https://example.invalid/spec>), [upper](HTTPS://EXAMPLE.INVALID/path), [escaped](https://example.invalid/a\\_b), and [wiki](https://en.wikipedia.org/wiki/Foo_(bar))';
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "guide, angled, upper, escaped, and wiki)",
    );

    const spans = projected.blocks[0]?.inlineSpans ?? [];
    expect(
      spans.map((span) => ({
        text: projected.plainText.slice(span.startOffset, span.endOffset),
        href: span.href ?? null,
      })),
    ).toEqual([
      { text: "guide", href: "https://example.invalid/docs" },
      { text: "angled", href: "https://example.invalid/spec" },
      { text: "upper", href: "HTTPS://EXAMPLE.INVALID/path" },
      { text: "escaped", href: "https://example.invalid/a_b" },
      {
        text: "wiki",
        href: "https://en.wikipedia.org/wiki/Foo_(bar)",
      },
    ]);
  });

  test("projects thousands of inline code spans in a single block in linear time with exact spans", () => {
    const count = 4_000;
    const md = Array.from({ length: count }, (_, idx) => `\`c${idx}\``).join(
      " ",
    );
    const projected = projectMarkdownToReaderText(md);
    const block = projected.blocks[0];
    expect(block).toBeDefined();
    expect(block?.inlineSpans).toHaveLength(count);
    const lastSpan = block?.inlineSpans?.at(-1);
    expect(lastSpan).toBeDefined();
    if (lastSpan !== undefined) {
      expect(
        projected.plainText.slice(lastSpan.startOffset, lastSpan.endOffset),
      ).toBe(`c${count - 1}`);
      expect(lastSpan.code).toBe(true);
    }
  });

  test("projects deeply nested lists, fences, and indented code in linear time", () => {
    const depth = 4_096;
    const deepPlain = projectMarkdownToReaderText(`${"- ".repeat(depth)}x`);
    expect(deepPlain.blocks).toHaveLength(1);
    expect(deepPlain.blocks[0]?.kind).toBe("list_item");

    const deepFence = projectMarkdownToReaderText(
      [
        `${"- ".repeat(depth)}~~~ts`,
        `${"  ".repeat(depth)}const value = 1;`,
        `${"  ".repeat(depth)}~~~`,
      ].join("\n"),
    );
    expect(deepFence.blocks).toEqual([
      expect.objectContaining({
        kind: "code",
        language: "ts",
        text: "const value = 1;",
      }),
    ]);

    const deepIndented = projectMarkdownToReaderText(
      [
        `${"- ".repeat(depth)}    const a = 1;`,
        `${"  ".repeat(depth)}    const b = 2;`,
      ].join("\n"),
    );
    expect(deepIndented.blocks).toEqual([
      expect.objectContaining({
        kind: "code",
        text: "const a = 1;\nconst b = 2;",
      }),
    ]);

    const deepMixed = projectMarkdownToReaderText(
      `${"- > ".repeat(depth / 2)}x\n${"  ".repeat(depth / 2)}y`,
    );
    expect(deepMixed.blocks).toHaveLength(2);

    const deepBlanks = projectMarkdownToReaderText(
      `${"- ".repeat(depth * 2)}x${"\n".repeat(depth * 2)}tail`,
    );
    expect(deepBlanks.blocks).toHaveLength(2);
    expect(deepBlanks.blocks[0]?.kind).toBe("list_item");
    expect(deepBlanks.blocks[1]?.text).toBe("tail");

    const deepQuotedBlanks = projectMarkdownToReaderText(
      `> ${"- ".repeat(depth)}x\n${">\n".repeat(depth)}> tail`,
    );
    expect(deepQuotedBlanks.blocks).toHaveLength(1);
    expect(deepQuotedBlanks.blocks[0]?.kind).toBe("blockquote");

    const bareDeepBlanks = projectMarkdownToReaderText(
      `${"- ".repeat(depth)}1.\n${"\n".repeat(depth)}${"  ".repeat(depth)}    code`,
    );
    expect(bareDeepBlanks.blocks.at(-1)).toMatchObject({
      kind: "code",
      text: "code",
    });

    const bareTwoBlanksCloseList = projectMarkdownToReaderText(
      ["10.", "", "", "    ~~~ts", "    const x = 1;", "    ~~~"].join("\n"),
    );
    expect(bareTwoBlanksCloseList.blocks.at(-1)).toMatchObject({
      kind: "code",
      text: "~~~ts\nconst x = 1;\n~~~",
    });
  });

  test("emits zero-drift side-channel ReaderProjection.media and passes assertProjectionParity across external-to-media rewrites [criterion:B08-PROJ-1] [prop:b08-zero-drift-projection] [control:b08-zero-drift-projection]", () => {
    const mediaA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const mediaB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const mediaC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    const beforeExternal = [
      "Opening sentence.",
      "",
      "![](https://cdn.example.invalid/empty-alt.png)",
      "",
      "![FFT Butterfly](https://cdn.example.invalid/fft.png)",
      "",
      "Inline ![diagram](https://cdn.example.invalid/inline.png) inside prose.",
    ].join("\n");

    const afterRehost = [
      "Opening sentence.",
      "",
      `![](almetia-media:${mediaA})`,
      "",
      `![FFT Butterfly](almetia-media:${mediaB})`,
      "",
      `Inline ![diagram](almetia-media:${mediaC}) inside prose.`,
    ].join("\n");

    const beforeProj = projectMarkdownToReaderText(beforeExternal);
    const afterProj = projectMarkdownToReaderText(afterRehost);

    expect(() => assertProjectionParity(beforeProj, afterProj)).not.toThrow();
    expect(beforeProj.media).toEqual([]);
    expect(afterProj.media).toEqual([
      {
        id: "media-0",
        mediaId: mediaA,
        alt: "",
        anchorOffset: "Opening sentence.".length,
        blockId: null,
        afterBlockIndex: 0,
        placement: "block",
      },
      {
        id: "media-1",
        mediaId: mediaB,
        alt: "FFT Butterfly",
        anchorOffset: afterProj.blocks[1]?.startOffset ?? -1,
        blockId: "block-1",
        afterBlockIndex: 1,
        placement: "block",
      },
      {
        id: "media-2",
        mediaId: mediaC,
        alt: "diagram",
        anchorOffset:
          (afterProj.blocks[2]?.startOffset ?? -1) + "Inline ".length,
        blockId: "block-2",
        afterBlockIndex: 2,
        placement: "inline",
      },
    ]);

    const inlineBlock = afterProj.blocks[2];
    expect(inlineBlock).toBeDefined();
    if (inlineBlock !== undefined) {
      const segmented = segmentReaderBlock(inlineBlock, afterProj.media);
      expect(segmented.map((part) => part.kind)).toEqual([
        "text",
        "media",
        "text",
      ]);
      expect(segmented[0]?.kind === "text" ? segmented[0].text : "").toBe(
        "Inline ",
      );
      expect(
        segmented[1]?.kind === "media" ? segmented[1].slot.mediaId : "",
      ).toBe(mediaC);
      expect(segmented[2]?.kind === "text" ? segmented[2].text : "").toBe(
        " inside prose.",
      );
    }

    const shifted = projectMarkdownToReaderText("Changed text.");
    expect(() => assertProjectionParity(beforeProj, shifted)).toThrow();
  });

  test("maps iOS NSTextAttachment U+FFFC offsets back to exact plainText ranges via buildAttachmentOffsetMap [criterion:B08-PROJ-1]", () => {
    const map = buildAttachmentOffsetMap(20, [5, 12, 12]);
    expect(map.plainOffsetToNative(0)).toBe(0);
    expect(map.plainOffsetToNative(5)).toBe(6);
    expect(map.plainOffsetToNative(11)).toBe(12);
    expect(map.plainOffsetToNative(12)).toBe(15);
    expect(map.nativeRangeToPlainRange(0, 5)).toEqual({
      startOffset: 0,
      endOffset: 5,
    });
    expect(map.nativeRangeToPlainRange(5, 6)).toEqual({
      startOffset: 5,
      endOffset: 5,
    });
    expect(map.nativeRangeToPlainRange(6, 15)).toEqual({
      startOffset: 5,
      endOffset: 12,
    });
    expect(map.nativeRangeToPlainRange(15, 23)).toEqual({
      startOffset: 12,
      endOffset: 20,
    });
  });

  test("projects inline and display LaTeX math, sup/sub tags, and fenced code languages without corrupting currency or backslashes [criterion:B08-PROJ-1]", () => {
    const md = [
      "Runtime is $O(n * log(n)^{1+\\epsilon})$ with $a_1 + b_2$ and costs $5 and $10 today.",
      "",
      "Check [matrix multiplication in O(n<sup>9/4</sup>)](https://example.com) and D<sub>1</sub>.",
      "",
      "$$",
      "\\begin{aligned}",
      "= \\frac{1}{2} * 2 * 123 \\\\ = 123",
      "\\end{aligned}",
      "$$",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
    ].join("\n");

    const projected = projectMarkdownToReaderText(md);
    expect(projected.blocks.map((b) => b.kind)).toEqual([
      "paragraph",
      "paragraph",
      "math",
      "code",
    ]);

    const first = projected.blocks[0];
    expect(first?.text).toBe(
      "Runtime is O(n * log(n)^{1+\\epsilon}) with a_1 + b_2 and costs $5 and $10 today.",
    );
    const mathSpans = (first?.inlineSpans ?? []).filter(
      (span) => span.math !== undefined,
    );
    expect(
      mathSpans.map((span) => ({
        text: projected.plainText.slice(span.startOffset, span.endOffset),
        math: span.math,
        italic: span.italic ?? false,
      })),
    ).toEqual([
      {
        text: "O(n * log(n)^{1+\\epsilon})",
        math: "O(n * log(n)^{1+\\epsilon})",
        italic: false,
      },
      {
        text: "a_1 + b_2",
        math: "a_1 + b_2",
        italic: false,
      },
    ]);

    const second = projected.blocks[1];
    expect(second?.text).toBe("Check matrix multiplication in O(n9/4) and D1.");
    const supSpan = (second?.inlineSpans ?? []).find((span) => span.sup);
    const subSpan = (second?.inlineSpans ?? []).find((span) => span.sub);
    expect(
      supSpan !== undefined
        ? {
            text: projected.plainText.slice(
              supSpan.startOffset,
              supSpan.endOffset,
            ),
            href: supSpan.href,
          }
        : null,
    ).toEqual({ text: "9/4", href: "https://example.com" });
    expect(
      subSpan !== undefined
        ? projected.plainText.slice(subSpan.startOffset, subSpan.endOffset)
        : null,
    ).toBe("1");

    const mathBlock = projected.blocks[2];
    expect(mathBlock?.kind).toBe("math");
    expect(mathBlock?.text).toBe(
      "\\begin{aligned}\n= \\frac{1}{2} * 2 * 123 \\\\ = 123\n\\end{aligned}",
    );

    const mermaidBlock = projected.blocks[3];
    expect(mermaidBlock?.kind).toBe("code");
    expect(mermaidBlock?.language).toBe("mermaid");
    expect(mermaidBlock?.text).toBe("graph TD\n  A --> B");
  });

  test("terminates cleanly on unclosed $$ fences and keeps formatted inline image alt bounds exact", () => {
    const unclosedSolo = projectMarkdownToReaderText("$$\nhello");
    expect(unclosedSolo.blocks.length).toBeGreaterThan(0);
    expect(unclosedSolo.plainText).toContain("hello");

    const unclosedAfterProse = projectMarkdownToReaderText("Intro\n$$\nhello");
    expect(unclosedAfterProse.plainText).toContain("Intro");
    expect(unclosedAfterProse.plainText).toContain("hello");

    const formattedAlt = projectMarkdownToReaderText(
      "Before ![**bold alt** and `code`](almetia-media:11111111-1111-4111-8111-111111111111) after.",
    );
    const block = formattedAlt.blocks[0];
    expect(block?.text).toBe("Before bold alt and code after.");
    const slot = formattedAlt.media[0];
    expect(slot?.alt).toBe("bold alt and code");
    expect(slot?.placement).toBe("inline");
    if (block !== undefined && slot !== undefined) {
      expect(
        block.text.slice(
          slot.anchorOffset - block.startOffset,
          slot.anchorOffset - block.startOffset + slot.alt.length,
        ),
      ).toBe(slot.alt);
      const segments = segmentReaderBlock(block, formattedAlt.media);
      expect(segments.map((seg) => seg.kind)).toEqual([
        "text",
        "media",
        "text",
      ]);
      expect(segments[2]?.kind === "text" ? segments[2].text : "").toBe(
        " after.",
      );
    }

    const dollarUrl = projectMarkdownToReaderText(
      "[Sale](https://example.com/$sale$) and [$O(n)$](https://example.com/$cost$) with $f[i](x)$ and Price $5 [Deal](https://example.com/$deal$).",
    );
    const dollarSpans = dollarUrl.blocks[0]?.inlineSpans ?? [];
    expect(
      dollarSpans.some((span) => span.href === "https://example.com/$sale$"),
    ).toBe(true);
    expect(
      dollarSpans.some(
        (span) =>
          span.href === "https://example.com/$cost$" && span.math === "O(n)",
      ),
    ).toBe(true);
    expect(dollarSpans.some((span) => span.math === "f[i](x)")).toBe(true);
    expect(
      dollarSpans.some((span) => span.href === "https://example.com/$deal$"),
    ).toBe(true);

    const linkedImage = projectMarkdownToReaderText(
      "[![alt](almetia-media:11111111-1111-4111-8111-111111111111)](https://example.com/$sale$)",
    );
    expect(linkedImage.blocks[0]?.inlineSpans?.[0]?.href).toBe(
      "https://example.com/$sale$",
    );
  });

  test("[control:reader-u2028-u2029] parses headings, ordered lists, unordered lists, and code fences containing U+2028 or U+2029 without falling through or hanging [criterion:BUG-155-1]", () => {
    const md = [
      "# Title\u2028Line",
      "- Unordered\u2029Item",
      "1. _\u2028{",
      "```ts\u2028extra",
      "const x = 1;",
      "```",
    ].join("\n");

    const projected = projectMarkdownToReaderText(md);
    expect(
      projected.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
        ordered: block.ordered,
        level: block.level,
        language: block.language,
      })),
    ).toEqual([
      {
        kind: "heading",
        text: "Title\u2028Line",
        ordered: undefined,
        level: 1,
        language: undefined,
      },
      {
        kind: "list_item",
        text: "Unordered\u2029Item",
        ordered: false,
        level: undefined,
        language: undefined,
      },
      {
        kind: "list_item",
        text: "_\u2028{",
        ordered: true,
        level: undefined,
        language: undefined,
      },
      {
        kind: "code",
        text: "const x = 1;",
        ordered: undefined,
        level: undefined,
        language: "ts",
      },
    ]);

    const repeated = Array.from(
      { length: 200 },
      (_, idx) => `${idx + 1}. _\u2028{${idx}}\u2029end`,
    ).join("\n");
    const bulk = projectMarkdownToReaderText(repeated);
    expect(bulk.blocks.length).toBe(200);
    expect(bulk.blocks[0]?.kind).toBe("list_item");
    expect(bulk.blocks[199]?.text).toBe("_\u2028{199}\u2029end");
  });

  test("[control:reader-list-code-fence] parses unordered, ordered, and tight list-item fenced code blocks without treating their closer as a new opener and preserves legacy 7397a2a Highlight anchors [criterion:BUG-161-1]", () => {
    const unorderedMd = [
      "- first",
      "- ~~~html",
      "  <title>",
      "  ~~~",
      "- last",
      "",
      "See ![A](https://example.com/feed.png).",
    ].join("\n");

    const unordered = projectMarkdownToReaderText(unorderedMd);
    expect(
      unordered.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
        language: block.language,
        ordered: block.ordered,
        orderIndex: block.orderIndex,
      })),
    ).toEqual([
      {
        kind: "list_item",
        text: "first",
        language: undefined,
        ordered: false,
        orderIndex: undefined,
      },
      {
        kind: "code",
        text: "<title>",
        language: "html",
        ordered: undefined,
        orderIndex: undefined,
      },
      {
        kind: "list_item",
        text: "last",
        language: undefined,
        ordered: false,
        orderIndex: undefined,
      },
      {
        kind: "paragraph",
        text: "See A.",
        language: undefined,
        ordered: undefined,
        orderIndex: undefined,
      },
    ]);

    const orderedMd = [
      "10. ~~~html",
      "    <title>",
      "      <span>nested</span>",
      "    ~~~",
      "11. next",
    ].join("\n");
    const ordered = projectMarkdownToReaderText(orderedMd);
    expect(
      ordered.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
        language: block.language,
        ordered: block.ordered,
        orderIndex: block.orderIndex,
      })),
    ).toEqual([
      {
        kind: "code",
        text: "<title>\n  <span>nested</span>",
        language: "html",
        ordered: undefined,
        orderIndex: undefined,
      },
      {
        kind: "list_item",
        text: "next",
        language: undefined,
        ordered: true,
        orderIndex: 11,
      },
    ]);

    const tightMd = ["- first", "- ~~~", "  code", "  ~~~", "- last"].join(
      "\n",
    );
    const tight = projectMarkdownToReaderText(tightMd);
    expect(
      tight.blocks.map((block) => ({ kind: block.kind, text: block.text })),
    ).toEqual([
      { kind: "list_item", text: "first" },
      { kind: "code", text: "code" },
      { kind: "list_item", text: "last" },
    ]);

    const inlineBackticksInList = projectMarkdownToReaderText(
      "- ```inline``` item",
    );
    expect(inlineBackticksInList.blocks[0]?.kind).toBe("list_item");
    expect(inlineBackticksInList.blocks[0]?.text).toBe("inline item");

    const tabAndNestedCloser = projectMarkdownToReaderText(
      [
        "-\t~~~html",
        "\t<title>",
        "\t    ~~~",
        "\t~~~",
        "-",
        "  ```ts",
        "  const x = 1;",
        "  ```",
        "- tail",
      ].join("\n"),
    );
    expect(
      tabAndNestedCloser.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "code", language: "html", text: "<title>\n    ~~~" },
      { kind: "paragraph", language: undefined, text: "-" },
      { kind: "code", language: "ts", text: "  const x = 1;" },
      { kind: "list_item", language: undefined, text: "tail" },
    ]);

    const indentedCodeInListItem = projectMarkdownToReaderText(
      ["-     ~~~", "      code", "      ~~~", "", "Tail"].join("\n"),
    );
    expect(
      indentedCodeInListItem.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([
      { kind: "code", text: "~~~\ncode\n~~~" },
      { kind: "paragraph", text: "Tail" },
    ]);

    const spacedTildesInsideFence = projectMarkdownToReaderText(
      ["- ~~~", "  ~~~ ~~~", "  still code", "  ~~~", "- after"].join("\n"),
    );
    expect(
      spacedTildesInsideFence.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([
      { kind: "code", text: "~~~ ~~~\nstill code" },
      { kind: "list_item", text: "after" },
    ]);

    const orderedListContinuationFence = projectMarkdownToReaderText(
      [
        "10. intro",
        "",
        "    ~~~html",
        "    <title>",
        "    ~~~",
        "",
        "After",
      ].join("\n"),
    );
    expect(
      orderedListContinuationFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "code", language: "html", text: "    <title>" },
      { kind: "paragraph", language: undefined, text: "After" },
    ]);

    const listContinuationMultiline = projectMarkdownToReaderText(
      ["- intro", "", "  ```", "  foo", "  bar", "  ```"].join("\n"),
    );
    expect(
      listContinuationMultiline.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", text: "intro" },
      { kind: "code", text: "  foo\n  bar" },
    ]);
    const savedListContAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "intro\n\n  foo\n  bar",
      startOffset: "intro\n\n".length,
      endOffset: "intro\n\n  foo\n  bar".length,
    });
    expect(savedListContAnchor.ok).toBe(true);
    if (savedListContAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          listContinuationMultiline.plainText,
          savedListContAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const indentedTopLevelFence = projectMarkdownToReaderText(
      ["  ```", "  foo", "  bar", "  ```"].join("\n"),
    );
    expect(
      indentedTopLevelFence.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([{ kind: "code", text: "  foo\n  bar" }]);
    const savedTopLevelAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "  foo\n  bar",
      startOffset: 0,
      endOffset: "  foo\n  bar".length,
    });
    expect(savedTopLevelAnchor.ok).toBe(true);
    if (savedTopLevelAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          indentedTopLevelFence.plainText,
          savedTopLevelAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const parentListAfterNestedChild = projectMarkdownToReaderText(
      [
        "10. parent",
        "",
        "    - child",
        "",
        "    ~~~ts",
        "    const value = 1;",
        "    ~~~",
        "",
        "Tail",
      ].join("\n"),
    );
    expect(
      parentListAfterNestedChild.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "parent" },
      { kind: "list_item", language: undefined, text: "child" },
      { kind: "code", language: "ts", text: "    const value = 1;" },
      { kind: "paragraph", language: undefined, text: "Tail" },
    ]);

    const nestedMarkerIndentedCode = projectMarkdownToReaderText(
      ["- -     ~~~", "        code", "        ~~~", "", "Tail"].join("\n"),
    );
    expect(
      nestedMarkerIndentedCode.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([
      { kind: "code", text: "~~~\ncode\n~~~" },
      { kind: "paragraph", text: "Tail" },
    ]);

    const compactNestedListParentFence = projectMarkdownToReaderText(
      [
        "10. - ~~~ts",
        "      x",
        "      ~~~",
        "",
        "    ~~~ts",
        "    y",
        "    ~~~",
        "",
        "Tail",
      ].join("\n"),
    );
    expect(
      compactNestedListParentFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "code", language: "ts", text: "x" },
      { kind: "code", language: "ts", text: "    y" },
      { kind: "paragraph", language: undefined, text: "Tail" },
    ]);

    const bareMarkerBlankLineFence = projectMarkdownToReaderText(
      [
        "10.",
        "",
        "    ~~~ts",
        "    const x = 1;",
        "    const y = 2;",
        "    ~~~",
        "",
        "Tail",
      ].join("\n"),
    );
    expect(
      bareMarkerBlankLineFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "paragraph", language: undefined, text: "10." },
      {
        kind: "code",
        language: "ts",
        text: "    const x = 1;\n    const y = 2;",
      },
      { kind: "paragraph", language: undefined, text: "Tail" },
    ]);
    const savedBareMarkerAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "10.\n\n    const x = 1;\n    const y = 2;\n\nTail",
      startOffset: "10.\n\n".length,
      endOffset: "10.\n\n    const x = 1;\n    const y = 2;".length,
    });
    expect(savedBareMarkerAnchor.ok).toBe(true);
    if (savedBareMarkerAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          bareMarkerBlankLineFence.plainText,
          savedBareMarkerAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const bareMarkerTrailingSpacesAndIntro = projectMarkdownToReaderText(
      [
        "10.   ",
        "    intro",
        "    ~~~ts",
        "    const x = 1;",
        "    ~~~",
        "",
        "Tail",
      ].join("\n"),
    );
    expect(
      bareMarkerTrailingSpacesAndIntro.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "paragraph", language: undefined, text: "10. intro" },
      { kind: "code", language: "ts", text: "    const x = 1;" },
      { kind: "paragraph", language: undefined, text: "Tail" },
    ]);

    const bareMarkerDedentedProse = projectMarkdownToReaderText(
      [
        "10.",
        "Outdent",
        "    - ~~~md",
        "      Alpha  Beta",
        "      Gamma  Delta",
        "      ![photo](https://reader.example/outside.png)",
        "      ~~~",
      ].join("\n"),
    );
    expect(
      bareMarkerDedentedProse.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "paragraph", language: undefined, text: "10. Outdent" },
      { kind: "list_item", language: undefined, text: "~~~md" },
      {
        kind: "paragraph",
        language: undefined,
        text: "Alpha Beta Gamma Delta photo",
      },
    ]);
    const savedDedentedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "10. Outdent\n\n~~~md\n\nAlpha Beta Gamma Delta photo",
      startOffset: "10. Outdent\n\n~~~md\n\n".length,
      endOffset: "10. Outdent\n\n~~~md\n\nAlpha Beta Gamma Delta".length,
    });
    expect(savedDedentedAnchor.ok).toBe(true);
    if (savedDedentedAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          bareMarkerDedentedProse.plainText,
          savedDedentedAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const consecutiveBareMarkersFence = projectMarkdownToReaderText(
      [
        "10.",
        "    11.",
        "        ~~~ts",
        "        const x = 1;",
        "        const y = 2;",
        "        ~~~",
      ].join("\n"),
    );
    expect(
      consecutiveBareMarkersFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "paragraph", language: undefined, text: "10. 11." },
      {
        kind: "code",
        language: "ts",
        text: "        const x = 1;\n        const y = 2;",
      },
    ]);
    const savedNestedBareAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "10. 11.\n\n        const x = 1;\n        const y = 2;",
      startOffset: "10. 11.\n\n".length,
      endOffset: "10. 11.\n\n        const x = 1;\n        const y = 2;".length,
    });
    expect(savedNestedBareAnchor.ok).toBe(true);
    if (savedNestedBareAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          consecutiveBareMarkersFence.plainText,
          savedNestedBareAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const lazyContinuationBlankLineFence = projectMarkdownToReaderText(
      [
        "10. intro",
        "lazy continuation",
        "",
        "    ~~~ts",
        "    const value = 1;",
        "    ~~~",
      ].join("\n"),
    );
    expect(
      lazyContinuationBlankLineFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "paragraph", language: undefined, text: "lazy continuation" },
      { kind: "code", language: "ts", text: "    const value = 1;" },
    ]);

    const lazyContinuationImmediateFence = projectMarkdownToReaderText(
      [
        "10. intro",
        "    continued",
        "Outdent",
        "    ~~~ts",
        "    const x = 1;",
        "    const y = 2;",
        "    ~~~",
      ].join("\n"),
    );
    expect(
      lazyContinuationImmediateFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "paragraph", language: undefined, text: "continued Outdent" },
      {
        kind: "code",
        language: "ts",
        text: "    const x = 1;\n    const y = 2;",
      },
    ]);
    const savedLazyFenceAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText:
        "intro\n\ncontinued Outdent\n\n    const x = 1;\n    const y = 2;",
      startOffset: "intro\n\ncontinued Outdent\n\n".length,
      endOffset:
        "intro\n\ncontinued Outdent\n\n    const x = 1;\n    const y = 2;"
          .length,
    });
    expect(savedLazyFenceAnchor.ok).toBe(true);
    if (savedLazyFenceAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          lazyContinuationImmediateFence.plainText,
          savedLazyFenceAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");
    }

    const postBlankOutdentExitsList = projectMarkdownToReaderText(
      [
        "10. intro",
        "",
        "Outdent",
        "    - ~~~md",
        "      Alpha  Beta",
        "      ~~~",
      ].join("\n"),
    );
    expect(
      postBlankOutdentExitsList.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "paragraph", language: undefined, text: "Outdent" },
      { kind: "list_item", language: undefined, text: "~~~md" },
      { kind: "paragraph", language: undefined, text: "Alpha Beta" },
    ]);

    const listHeadingOutdentExitsList = projectMarkdownToReaderText(
      [
        "10. # Heading",
        "Outdent",
        "    - ~~~md",
        "      Alpha  Beta",
        "      ![photo](https://reader.example/outside.png)",
        "      ~~~",
      ].join("\n"),
    );
    expect(
      listHeadingOutdentExitsList.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "# Heading" },
      { kind: "paragraph", language: undefined, text: "Outdent" },
      { kind: "list_item", language: undefined, text: "~~~md" },
      { kind: "paragraph", language: undefined, text: "Alpha Beta photo" },
    ]);

    const listBlockquoteLazyFence = projectMarkdownToReaderText(
      [
        "10. > quote",
        "Outdent",
        "",
        "    ~~~ts",
        "    const x = 1;",
        "    ~~~",
      ].join("\n"),
    );
    expect(
      listBlockquoteLazyFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "> quote" },
      { kind: "paragraph", language: undefined, text: "Outdent" },
      { kind: "code", language: "ts", text: "    const x = 1;" },
    ]);

    for (const [prefix, expectedText] of [
      ["10. > - ## Sub", "> - ## Sub"],
      ["10. > -", "> -"],
      ["10. > - - -", "> - - -"],
      ["10. >\t  code", "> code"],
    ] as const) {
      const nestedQuoteListOutdent = projectMarkdownToReaderText(
        [
          prefix,
          "Outdent",
          "    - ~~~md",
          "      Alpha  Beta",
          "      ![photo](https://reader.example/outside.png)",
          "      ~~~",
        ].join("\n"),
      );
      expect(
        nestedQuoteListOutdent.blocks.map((block) => ({
          kind: block.kind,
          language: block.language,
          text: block.text,
        })),
      ).toEqual([
        {
          kind: "list_item",
          language: undefined,
          text: expectedText,
        },
        { kind: "paragraph", language: undefined, text: "Outdent" },
        { kind: "list_item", language: undefined, text: "~~~md" },
        { kind: "paragraph", language: undefined, text: "Alpha Beta photo" },
      ]);
    }

    for (const [prefix, expectedText] of [
      ["10. - * _", "- * _"],
      ["10. >\tcode", "> code"],
    ] as const) {
      const nestedContainerLazyFence = projectMarkdownToReaderText(
        [prefix, "lazy", "", "    ~~~ts", "    a  b", "    ~~~"].join("\n"),
      );
      expect(
        nestedContainerLazyFence.blocks.map((block) => ({
          kind: block.kind,
          language: block.language,
          text: block.text,
        })),
      ).toEqual([
        { kind: "list_item", language: undefined, text: expectedText },
        { kind: "paragraph", language: undefined, text: "lazy" },
        { kind: "code", language: "ts", text: "    a  b" },
      ]);
    }

    const blockquoteLazyContinuationFence = projectMarkdownToReaderText(
      [
        "10. intro",
        "",
        "    > quote",
        "lazy continuation",
        "",
        "    ~~~ts",
        "    const value = 1;",
        "    ~~~",
      ].join("\n"),
    );
    expect(
      blockquoteLazyContinuationFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "blockquote", language: undefined, text: "quote" },
      { kind: "paragraph", language: undefined, text: "lazy continuation" },
      { kind: "code", language: "ts", text: "    const value = 1;" },
    ]);

    const blockquoteIndentedContinuationFence = projectMarkdownToReaderText(
      [
        "10. intro",
        "",
        "    > quote",
        "    >     continued",
        "lazy continuation",
        "",
        "    ~~~ts",
        "    const value = 1;",
        "    ~~~",
      ].join("\n"),
    );
    expect(
      blockquoteIndentedContinuationFence.blocks.map((block) => ({
        kind: block.kind,
        language: block.language,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", language: undefined, text: "intro" },
      { kind: "blockquote", language: undefined, text: "quote continued" },
      { kind: "paragraph", language: undefined, text: "lazy continuation" },
      { kind: "code", language: "ts", text: "    const value = 1;" },
    ]);

    for (const quoteBody of [
      ["    > # Heading"],
      ["    > quote", "    >"],
      ["    > ~~~ts", "    > code", "    > ~~~"],
      ["    > Heading", "    > ======="],
      ["    > Heading", "    > --"],
      ["    > > Heading", "    > > ======="],
      ["    > 10. Heading", "    >     ======="],
      ["    > 10. intro", "    >     > nested quote", "    >     > ======="],
      ["    > 10. > nested heading", "    >     > ======="],
      ["    > 10. > > deep heading", "    >     > > ======="],
      ["    > 10. - > nested heading", "    >       > ======="],
      ["    > 10. > - heading", "    >     >   ======="],
      [`    ${"> ".repeat(17)}nested heading`, `    ${"> ".repeat(17)}=======`],
      ["    > 10. intro", "    >     ~~~ts", "    >     code", "    >     ~~~"],
      ["    Heading", "    ======="],
    ] as const) {
      const nonParagraphQuoteOutdent = projectMarkdownToReaderText(
        [
          "10. intro",
          "",
          ...quoteBody,
          "Outdent",
          "    - ~~~md",
          "      Alpha  Beta",
          "      ![photo](https://reader.example/outside.png)",
          "      ~~~",
        ].join("\n"),
      );
      expect(nonParagraphQuoteOutdent.blocks.at(-2)?.kind).toBe("list_item");
      expect(nonParagraphQuoteOutdent.blocks.at(-1)?.kind).toBe("paragraph");
    }

    for (const topLevelListLines of [
      ["10. Heading", "    ======="],
      ["10. > nested heading", "    > ======="],
      ["10. > ~~~ts", "    > code"],
    ] as const) {
      const listMarkerSetextOutdent = projectMarkdownToReaderText(
        [
          ...topLevelListLines,
          "Outdent",
          "    - ~~~md",
          "      Alpha  Beta",
          "      ![photo](https://reader.example/outside.png)",
          "      ~~~",
        ].join("\n"),
      );
      expect(listMarkerSetextOutdent.blocks.at(-2)?.kind).toBe("list_item");
      expect(listMarkerSetextOutdent.blocks.at(-1)?.kind).toBe("paragraph");
    }

    for (const openQuoteBody of [
      ["    > Heading", "    >     ======="],
      ["    > > Heading", "    > ======="],
      ["    > ======="],
      ["    > Heading", "    > =======", "    > Body"],
      ["    > 10. intro", "    >", "    >     para"],
      ["    > 10. intro", "    >     > nested quote"],
      ["    > 10. > nested para"],
    ] as const) {
      const stillOpenQuoteLazy = projectMarkdownToReaderText(
        [
          "10. intro",
          "",
          ...openQuoteBody,
          "lazy continuation",
          "",
          "    ~~~ts",
          "    const value = 1;",
          "    ~~~",
        ].join("\n"),
      );
      expect(stillOpenQuoteLazy.blocks.at(-1)).toMatchObject({
        kind: "code",
        language: "ts",
        text: "    const value = 1;",
      });
    }

    const nonInterruptingMediaRef =
      "almetia-media:11111111-1111-4111-8111-111111111111";
    for (const nonInterruptingParagraphCase of [
      [
        "before",
        "9. ~~~md",
        "   Alpha  Beta",
        `   ![photo](${nonInterruptingMediaRef})`,
        "   ~~~",
      ].join("\n"),
      [
        "before",
        "01. ~~~md",
        `    ![photo](${nonInterruptingMediaRef})`,
        "    ~~~",
      ].join("\n"),
      [
        "before",
        "- 9. ~~~md",
        `     ![photo](${nonInterruptingMediaRef})`,
        "     ~~~",
      ].join("\n"),
      [
        "before",
        "9.     Alpha",
        `       ![photo](${nonInterruptingMediaRef})`,
      ].join("\n"),
      [
        "1. item",
        "",
        "   before",
        "   9. ~~~md",
        "      Alpha",
        `      ![photo](${nonInterruptingMediaRef})`,
        "      ~~~",
      ].join("\n"),
      [
        "before",
        "9. item",
        "    ~~~md",
        `    ![photo](${nonInterruptingMediaRef})`,
        "    ~~~",
      ].join("\n"),
    ]) {
      const projected = projectMarkdownToReaderText(
        nonInterruptingParagraphCase,
      );
      expect(projected.media.map((entry) => entry.alt)).toEqual(["photo"]);
    }

    for (const interruptingFenceCase of [
      [
        "before",
        "1. ~~~md",
        `   ![photo](${nonInterruptingMediaRef})`,
        "   ~~~",
      ].join("\n"),
      [
        "before",
        "- - ~~~md",
        `    ![photo](${nonInterruptingMediaRef})`,
        "    ~~~",
      ].join("\n"),
      [
        "1. item",
        "2. ~~~md",
        `   ![photo](${nonInterruptingMediaRef})`,
        "   ~~~",
      ].join("\n"),
      [
        "> quote",
        "9. ~~~md",
        `   ![photo](${nonInterruptingMediaRef})`,
        "   ~~~",
      ].join("\n"),
    ]) {
      const projected = projectMarkdownToReaderText(interruptingFenceCase);
      expect(projected.media).toEqual([]);
      expect(projected.blocks.at(-1)?.kind).toBe("code");
    }

    const topLevelIndentedFence = projectMarkdownToReaderText(
      ["    ~~~ts", "    const x = 1;", "    const y = 2;", "    ~~~"].join(
        "\n",
      ),
    );
    expect(topLevelIndentedFence.blocks).toEqual([
      expect.objectContaining({
        kind: "code",
        text: "~~~ts\nconst x = 1;\nconst y = 2;\n~~~",
      }),
    ]);
    const legacyTopLevelIndentedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "    const x = 1;\n    const y = 2;",
      startOffset: 0,
      endOffset: "    const x = 1;\n    const y = 2;".length,
    });
    expect(legacyTopLevelIndentedAnchor.ok).toBe(true);
    if (legacyTopLevelIndentedAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        topLevelIndentedFence.plainText,
        legacyTopLevelIndentedAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;");
      }
    }

    const topLevelIndentedAfterBlank = projectMarkdownToReaderText(
      [
        "Intro paragraph.",
        "",
        "    ~~~ts",
        `    ![photo](${nonInterruptingMediaRef})`,
        "    ~~~",
      ].join("\n"),
    );
    expect(topLevelIndentedAfterBlank.media).toEqual([]);
    expect(topLevelIndentedAfterBlank.blocks.at(-1)).toMatchObject({
      kind: "code",
      text: `~~~ts\n![photo](${nonInterruptingMediaRef})\n~~~`,
    });

    for (const setextIndentedCode of [
      [
        "Heading",
        "====",
        "    ~~~ts",
        `    ![in](${nonInterruptingMediaRef})`,
        "    ~~~",
      ].join("\n"),
      ["Heading", "-", `    ![in](${nonInterruptingMediaRef})`].join("\n"),
      [
        "10. Heading",
        "    ====",
        `        ![in](${nonInterruptingMediaRef})`,
      ].join("\n"),
    ]) {
      const projected = projectMarkdownToReaderText(setextIndentedCode);
      expect(projected.media).toEqual([]);
      expect(projected.blocks.at(-1)?.kind).toBe("code");
    }

    const lazySetextThenIndented = projectMarkdownToReaderText(
      ["- item", "Heading", "====", "    code"].join("\n"),
    );
    expect(lazySetextThenIndented.blocks.at(-1)?.kind).toBe("paragraph");

    const listSetextThenContinuationFence = projectMarkdownToReaderText(
      [
        "10. Heading",
        "    =======",
        "",
        "    ~~~ts",
        "    const value = 1;",
        "    ~~~",
      ].join("\n"),
    );
    expect(listSetextThenContinuationFence.blocks.at(-1)).toMatchObject({
      kind: "code",
      language: "ts",
      text: "    const value = 1;",
    });

    const markerInlineMultiline = projectMarkdownToReaderText(
      ["- ~~~ts", "  const x = 1;", "  const y = 2;", "  ~~~", "- tail"].join(
        "\n",
      ),
    );
    const legacyMarkerInlinePlain =
      "~~~ts\n\nconst x = 1; const y = 2;\n\n- tail";
    const legacyMarkerInlineAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyMarkerInlinePlain,
      startOffset: "~~~ts\n\n".length,
      endOffset: "~~~ts\n\nconst x = 1; const y = 2;".length,
    });
    expect(legacyMarkerInlineAnchor.ok).toBe(true);
    if (legacyMarkerInlineAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        markerInlineMultiline.plainText,
        legacyMarkerInlineAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;");
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe("const x = 1;\nconst y = 2;".length);
      }
    }

    const legacyFenceAndTailAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyMarkerInlinePlain,
      startOffset: "~~~ts\n\n".length,
      endOffset: legacyMarkerInlinePlain.length,
    });
    expect(legacyFenceAndTailAnchor.ok).toBe(true);
    if (legacyFenceAndTailAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        markerInlineMultiline.plainText,
        legacyFenceAndTailAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;\n\ntail");
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(31);
      }
    }

    const threeLineFence = projectMarkdownToReaderText(
      [
        "- ~~~ts",
        "  const x = 1;",
        "  const y = 2;",
        "  const z = 3;",
        "  ~~~",
      ].join("\n"),
    );
    const legacyThreeLinePlain =
      "~~~ts\n\nconst x = 1; const y = 2; const z = 3;";
    const legacyFirstTwoLinesAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyThreeLinePlain,
      startOffset: 7,
      endOffset: 32,
    });
    expect(legacyFirstTwoLinesAnchor.ok).toBe(true);
    if (legacyFirstTwoLinesAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        threeLineFence.plainText,
        legacyFirstTwoLinesAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(25);
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;");
      }
    }
    const legacyLastTwoLinesAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyThreeLinePlain,
      startOffset: 20,
      endOffset: legacyThreeLinePlain.length,
    });
    expect(legacyLastTwoLinesAnchor.ok).toBe(true);
    if (legacyLastTwoLinesAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        threeLineFence.plainText,
        legacyLastTwoLinesAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(13);
        expect(resolved.endOffset).toBe(38);
        expect(resolved.exact).toBe("const y = 2;\nconst z = 3;");
      }
    }

    const codeAndProseFoo = projectMarkdownToReaderText(
      ["- ~~~ts", "  Foo", "  x", "  ~~~", "", "Foo"].join("\n"),
    );
    const legacyCodeAndProseFooPlain = "~~~ts\n\nFoo x\n\n\nFoo";
    const legacyCodeFooAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyCodeAndProseFooPlain,
      startOffset: 7,
      endOffset: 10,
    });
    expect(legacyCodeFooAnchor.ok).toBe(true);
    if (legacyCodeFooAnchor.ok) {
      const resolvedCodeFoo = resolveHighlightAnchor(
        codeAndProseFoo.plainText,
        legacyCodeFooAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolvedCodeFoo.status).toBe("reanchored");
      if (resolvedCodeFoo.status !== "unanchored") {
        expect(resolvedCodeFoo.startOffset).toBe(0);
        expect(resolvedCodeFoo.endOffset).toBe(3);
      }
    }
    const legacyProseFooAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyCodeAndProseFooPlain,
      startOffset: 15,
      endOffset: 18,
    });
    expect(legacyProseFooAnchor.ok).toBe(true);
    if (legacyProseFooAnchor.ok) {
      const resolvedProseFoo = resolveHighlightAnchor(
        codeAndProseFoo.plainText,
        legacyProseFooAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolvedProseFoo.status).toBe("reanchored");
      if (resolvedProseFoo.status !== "unanchored") {
        expect(resolvedProseFoo.startOffset).toBe(7);
        expect(resolvedProseFoo.endOffset).toBe(10);
      }
    }

    const proseBeforeCodeFoo = projectMarkdownToReaderText(
      ["Foo", "", "- ~~~ts", "  Foo", "  x", "  ~~~"].join("\n"),
    );
    const legacyProseBeforeCodeFooPlain = "Foo\n\n~~~ts\n\nFoo x";
    const legacyLeadingProseFooAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyProseBeforeCodeFooPlain,
      startOffset: 0,
      endOffset: 3,
    });
    expect(legacyLeadingProseFooAnchor.ok).toBe(true);
    if (legacyLeadingProseFooAnchor.ok) {
      const resolvedLeading = resolveHighlightAnchor(
        proseBeforeCodeFoo.plainText,
        legacyLeadingProseFooAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolvedLeading.status).toBe("exact");
      if (resolvedLeading.status !== "unanchored") {
        expect(resolvedLeading.startOffset).toBe(0);
        expect(resolvedLeading.endOffset).toBe(3);
      }
    }
    const legacyTrailingCodeFooAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyProseBeforeCodeFooPlain,
      startOffset: 12,
      endOffset: 15,
    });
    expect(legacyTrailingCodeFooAnchor.ok).toBe(true);
    if (legacyTrailingCodeFooAnchor.ok) {
      const resolvedTrailing = resolveHighlightAnchor(
        proseBeforeCodeFoo.plainText,
        legacyTrailingCodeFooAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolvedTrailing.status).toBe("reanchored");
      if (resolvedTrailing.status !== "unanchored") {
        expect(resolvedTrailing.startOffset).toBe(5);
        expect(resolvedTrailing.endOffset).toBe(8);
      }
    }

    const inlineFormattedFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  echo **hello**", "  ~~~", "- tail"].join("\n"),
    );
    const legacyInlineFormattedPlain = "~~~sh\n\necho hello\n\n- tail";
    const legacyInlineFormattedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyInlineFormattedPlain,
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\necho hello".length,
    });
    expect(legacyInlineFormattedAnchor.ok).toBe(true);
    if (legacyInlineFormattedAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        inlineFormattedFence.plainText,
        legacyInlineFormattedAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe("echo **hello**".length);
        expect(resolved.exact).toBe("echo **hello**");
      }
    }

    const richInlineFence = projectMarkdownToReaderText(
      [
        "- ~~~sh",
        "  echo **hello**",
        "  echo _world_ and `cmd` [link](https://example.com)",
        "  ~~~",
        "- tail",
      ].join("\n"),
    );
    const legacyRichInlinePlain =
      "~~~sh\n\necho hello echo world and cmd link\n\n- tail";
    const legacyRichWholeAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyRichInlinePlain,
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\necho hello echo world and cmd link".length,
    });
    expect(legacyRichWholeAnchor.ok).toBe(true);
    if (legacyRichWholeAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        richInlineFence.plainText,
        legacyRichWholeAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe(
          "echo **hello**\necho _world_ and `cmd` [link](https://example.com)",
        );
      }
    }
    const legacyRichPartialAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyRichInlinePlain,
      startOffset: "~~~sh\n\necho ".length,
      endOffset: "~~~sh\n\necho hello echo world".length,
    });
    expect(legacyRichPartialAnchor.ok).toBe(true);
    if (legacyRichPartialAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        richInlineFence.plainText,
        legacyRichPartialAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("**hello**\necho _world_");
      }
    }

    const soleInlineFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  echo \\*hello\\*", "  ~~~"].join("\n"),
    );
    const legacySoleInlineAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\necho *hello*",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\necho *hello*".length,
    });
    expect(legacySoleInlineAnchor.ok).toBe(true);
    if (legacySoleInlineAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleInlineFence.plainText,
        legacySoleInlineAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("echo \\*hello\\*");
      }
    }

    const soleFenceTrailingEmptyImg = projectMarkdownToReaderText(
      [
        "- ~~~sh",
        "  echo **hello** ![](https://example.com/x.png)",
        "  ~~~",
      ].join("\n"),
    );
    const legacyTrailingImgAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\necho hello",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\necho hello".length,
    });
    expect(legacyTrailingImgAnchor.ok).toBe(true);
    if (legacyTrailingImgAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFenceTrailingEmptyImg.plainText,
        legacyTrailingImgAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(14);
        expect(resolved.exact).toBe("echo **hello**");
      }
    }

    const soleFenceLeadingEmptyImg = projectMarkdownToReaderText(
      [
        "- ~~~sh",
        "  ![](https://example.com/x.png) echo **hello**",
        "  ~~~",
      ].join("\n"),
    );
    if (legacyTrailingImgAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFenceLeadingEmptyImg.plainText,
        legacyTrailingImgAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(31);
        expect(resolved.endOffset).toBe(45);
        expect(resolved.exact).toBe("echo **hello**");
      }
    }

    const soleFenceBoldOnly = projectMarkdownToReaderText(
      ["- ~~~sh", "  **hello**", "  ~~~"].join("\n"),
    );
    const legacySoleBoldAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\nhello",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\nhello".length,
    });
    expect(legacySoleBoldAnchor.ok).toBe(true);
    if (legacySoleBoldAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFenceBoldOnly.plainText,
        legacySoleBoldAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(9);
        expect(resolved.exact).toBe("**hello**");
      }
    }

    const soleFenceImageUrlOverlap = projectMarkdownToReaderText(
      ["- ~~~sh", "  ![](https://hello.test/x) **hello**", "  ~~~"].join("\n"),
    );
    if (legacySoleBoldAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFenceImageUrlOverlap.plainText,
        legacySoleBoldAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(26);
        expect(resolved.endOffset).toBe(35);
        expect(resolved.exact).toBe("**hello**");
      }
    }

    const soleFenceLinkUrlOverlap = projectMarkdownToReaderText(
      ["- ~~~sh", "  [hello](https://hello.test/x)", "  ~~~"].join("\n"),
    );
    if (legacySoleBoldAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFenceLinkUrlOverlap.plainText,
        legacySoleBoldAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(29);
        expect(resolved.exact).toBe("[hello](https://hello.test/x)");
      }
    }

    const soleFencePlainImageUrlOverlap = projectMarkdownToReaderText(
      ["- ~~~sh", "  ![](https://hello.test/x) hello", "  ~~~"].join("\n"),
    );
    if (legacySoleBoldAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleFencePlainImageUrlOverlap.plainText,
        legacySoleBoldAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(26);
        expect(resolved.endOffset).toBe(31);
        expect(resolved.exact).toBe("hello");
      }
    }

    const multiBlankFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  foo", "", "", "  bar", "  ~~~", "- tail"].join("\n"),
    );
    const legacyMultiBlankAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\nfoo\n\nbar\n\n- tail",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\nfoo\n\nbar".length,
    });
    expect(legacyMultiBlankAnchor.ok).toBe(true);
    if (legacyMultiBlankAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        multiBlankFence.plainText,
        legacyMultiBlankAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe("foo\n\n\nbar".length);
        expect(resolved.exact).toBe("foo\n\n\nbar");
      }
    }

    const indentedBlankFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  foo", "", "    bar", "  ~~~", "- tail"].join("\n"),
    );
    if (legacyMultiBlankAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        indentedBlankFence.plainText,
        legacyMultiBlankAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe("foo\n\n  bar".length);
        expect(resolved.exact).toBe("foo\n\n  bar");
      }
    }

    const soleMultiBlankFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  foo", "", "", "  bar", "  ~~~"].join("\n"),
    );
    const legacySoleMultiBlankAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\nfoo\n\nbar",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\nfoo\n\nbar".length,
    });
    expect(legacySoleMultiBlankAnchor.ok).toBe(true);
    if (legacySoleMultiBlankAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        soleMultiBlankFence.plainText,
        legacySoleMultiBlankAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe("foo\n\n\nbar".length);
        expect(resolved.exact).toBe("foo\n\n\nbar");
      }
    }

    const deletedMultiBlankAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior foo\n\nbar after.",
      startOffset: 6,
      endOffset: 14,
    });
    expect(deletedMultiBlankAnchor.ok).toBe(true);
    if (deletedMultiBlankAnchor.ok) {
      const unrelatedMultiBlank = projectMarkdownToReaderText(
        "~~~\nOther foo\n\n\nbar aside.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedMultiBlank.plainText,
          deletedMultiBlankAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const inlineCodeVsProseHello = projectMarkdownToReaderText(
      ["- ~~~sh", "  echo **hello**", "  ~~~", "", "hello"].join("\n"),
    );
    const legacyCodeHelloAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\necho hello\n\n\nhello",
      startOffset: "~~~sh\n\necho ".length,
      endOffset: "~~~sh\n\necho hello".length,
    });
    expect(legacyCodeHelloAnchor.ok).toBe(true);
    if (legacyCodeHelloAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        inlineCodeVsProseHello.plainText,
        legacyCodeHelloAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBeLessThan(14);
        expect(resolved.endOffset).toBeLessThanOrEqual(14);
      }
    }

    const deletedInlineProseAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior echo hello after.",
      startOffset: 6,
      endOffset: 16,
    });
    expect(deletedInlineProseAnchor.ok).toBe(true);
    if (deletedInlineProseAnchor.ok) {
      const unrelatedFormattedCode = projectMarkdownToReaderText(
        "~~~\nSome echo **hello** after.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedFormattedCode.plainText,
          deletedInlineProseAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    for (const blockCase of [
      {
        markdown: ["- ~~~md", "  # heading", "  body", "  ~~~", "- tail"].join(
          "\n",
        ),
        legacyPlain: "~~~md\n\nheading\n\nbody\n\n- tail",
        selection: "heading\n\nbody",
        expectedExact: "heading\nbody",
      },
      {
        markdown: [
          "- ~~~md",
          "  # **heading**",
          "  _body_",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nheading\n\nbody\n\n- tail",
        selection: "heading\n\nbody",
        expectedExact: "**heading**\n_body_",
      },
      {
        markdown: [
          "- ~~~md",
          "  > quote one",
          "  > quote two",
          "  body",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nquote one quote two\n\nbody\n\n- tail",
        selection: "quote one quote two\n\nbody",
        expectedExact: "quote one\n> quote two\nbody",
      },
      {
        markdown: [
          "- ~~~md",
          "  - first item",
          "  - second item",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nfirst item\n\nsecond item\n\n- tail",
        selection: "first item\n\nsecond item",
        expectedExact: "first item\n- second item",
      },
      {
        markdown: [
          "- ~~~md",
          "  1. first item",
          "  2. second item",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nfirst item\n\nsecond item\n\n- tail",
        selection: "first item\n\nsecond item",
        expectedExact: "first item\n2. second item",
      },
      {
        markdown: [
          "- ~~~md",
          "  first",
          "  ---",
          "  second",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nfirst\n\nsecond\n\n- tail",
        selection: "first\n\nsecond",
        expectedExact: "first\n---\nsecond",
      },
      {
        markdown: [
          "- ~~~md",
          "  $$",
          "  x + 1",
          "  $$",
          "  after",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\nx + 1\n\nafter\n\n- tail",
        selection: "x + 1\n\nafter",
        expectedExact: "x + 1\n$$\nafter",
      },
      {
        markdown: [
          "- ~~~md",
          "  ```ts",
          "  const a = 1;",
          "  ```",
          "  after",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~md\n\n  const a = 1;\n\nafter\n\n- tail",
        selection: "  const a = 1;\n\nafter",
        expectedExact: "const a = 1;\n```\nafter",
      },
      {
        markdown: [
          "- ~~~~md",
          "  ```",
          "  foo",
          "  bar",
          "  ```",
          "  after",
          "  ~~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~~md\n\n  foo\n  bar\n\nafter\n\n- tail",
        selection: "  foo\n  bar\n\nafter",
        expectedExact: "foo\nbar\n```\nafter",
      },
      {
        markdown: [
          "- ~~~~md",
          "  ```",
          "  foo",
          "  bar",
          "  ```",
          "  after",
          "  ~~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~~md\n\n  foo\n  bar\n\nafter\n\n- tail",
        selection: "  foo\n  bar",
        expectedExact: "foo\nbar",
      },
      {
        markdown: [
          "- ~~~~md",
          "  $$",
          "  first",
          "  second",
          "  $$",
          "  after",
          "  ~~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "~~~~md\n\nfirst\n  second\n\nafter\n\n- tail",
        selection: "first\n  second\n\nafter",
        expectedExact: "first\nsecond\n$$\nafter",
      },
      {
        markdown: [
          "10. ~~~~md",
          "    ```",
          "    foo",
          "      bar",
          "    ```",
          "    after",
          "    ~~~~",
          "11. tail",
        ].join("\n"),
        legacyPlain: "~~~~md\n\n    foo\n      bar\n\nafter\n\n11. tail",
        selection: "    foo\n      bar\n\nafter",
        expectedExact: "foo\n  bar\n```\nafter",
      },
      {
        markdown: [
          "- ~~~~md",
          "  ```",
          "  let value = 1;",
          "    let value = 2;",
          "  ```",
          "  after",
          "  ~~~~",
          "- tail",
        ].join("\n"),
        legacyPlain:
          "~~~~md\n\n  let value = 1;\n    let value = 2;\n\nafter\n\n- tail",
        selection: "let value = 1;\n    let value",
        expectedExact: "let value = 1;\n  let value",
      },
      {
        markdown: [
          "Intro paragraph.",
          "",
          "- ~~~~md",
          "  ```",
          "  let value = 1;",
          "    let value = 2;",
          "  ```",
          "  after",
          "  ~~~~",
          "- tail",
        ].join("\n"),
        legacyPlain:
          "Intro paragraph.\n\n~~~~md\n\n  let value = 1;\n    let value = 2;\n\nafter\n\n- tail",
        selection: "let value = 1;\n    let value",
        expectedExact: "let value = 1;\n  let value",
      },
      {
        markdown: ["- ~~~md", "  # heading", "  body", "  ~~~"].join("\n"),
        legacyPlain: "~~~md\n\nheading\n\nbody",
        selection: "heading\n\nbody",
        expectedExact: "heading\nbody",
      },
      {
        markdown: ["-     hello", "      world", "- tail"].join("\n"),
        legacyPlain: "hello\n\nworld\n\ntail",
        selection: "hello\n\nworld",
        expectedExact: "hello\nworld",
      },
      {
        markdown: ["-     hello", "      world", "      third", "- tail"].join(
          "\n",
        ),
        legacyPlain: "hello\n\nworld third\n\ntail",
        selection: "hello\n\nworld third",
        expectedExact: "hello\nworld\nthird",
      },
      {
        markdown: ["-     **hello**", "      _world_", "- tail"].join("\n"),
        legacyPlain: "hello\n\nworld\n\ntail",
        selection: "hello\n\nworld",
        expectedExact: "**hello**\n_world_",
      },
      {
        markdown: ["-     - hello", "      world", "- tail"].join("\n"),
        legacyPlain: "- hello\n\nworld\n\ntail",
        selection: "- hello\n\nworld",
        expectedExact: "- hello\nworld",
      },
      {
        markdown: ["-     hello", "      world"].join("\n"),
        legacyPlain: "hello\n\nworld",
        selection: "hello\n\nworld",
        expectedExact: "hello\nworld",
      },
      {
        markdown: [
          "Intro paragraph.",
          "",
          "- -     hello",
          "        world",
          "- tail",
        ].join("\n"),
        legacyPlain: "Intro paragraph.\n\n- hello\n\nworld\n\ntail",
        selection: "hello\n\nworld",
        expectedExact: "hello\nworld",
      },
    ]) {
      const projected = projectMarkdownToReaderText(blockCase.markdown);
      const start = blockCase.legacyPlain.indexOf(blockCase.selection);
      const legacyAnchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: blockCase.legacyPlain,
        startOffset: start,
        endOffset: start + blockCase.selection.length,
      });
      expect(legacyAnchor.ok).toBe(true);
      if (legacyAnchor.ok) {
        const resolved = resolveHighlightAnchor(
          projected.plainText,
          legacyAnchor.value,
          SNAPSHOT_V1,
        );
        expect(resolved.status).toBe("reanchored");
        if (resolved.status !== "unanchored") {
          expect(resolved.exact).toBe(blockCase.expectedExact);
          expect(
            projected.plainText.slice(resolved.startOffset, resolved.endOffset),
          ).toBe(blockCase.expectedExact);
        }
      }
    }

    const deletedBlockProseAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior heading\n\nbody after.",
      startOffset: "Prior ".length,
      endOffset: "Prior heading\n\nbody".length,
    });
    expect(deletedBlockProseAnchor.ok).toBe(true);
    if (deletedBlockProseAnchor.ok) {
      const unrelatedBlockCode = projectMarkdownToReaderText(
        ["~~~md", "Other", "# heading", "body", "aside.", "~~~"].join("\n"),
      );
      expect(
        resolveHighlightAnchor(
          unrelatedBlockCode.plainText,
          deletedBlockProseAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          unrelatedBlockCode.plainText,
          deletedBlockProseAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const deletedSharedStopwordsPlain = [
      "Prior guidance describes the rules for the",
      "Safety limit",
      "Proceed only on green.",
      "and explains the outcome.",
    ].join("\n\n");
    const deletedSharedStopwordsStart =
      deletedSharedStopwordsPlain.indexOf("Safety limit");
    const deletedSharedStopwordsSelection =
      "Safety limit\n\nProceed only on green.";
    const deletedSharedStopwordsAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: deletedSharedStopwordsPlain,
      startOffset: deletedSharedStopwordsStart,
      endOffset:
        deletedSharedStopwordsStart + deletedSharedStopwordsSelection.length,
    });
    expect(deletedSharedStopwordsAnchor.ok).toBe(true);
    if (deletedSharedStopwordsAnchor.ok) {
      const unrelatedStopwordFence = projectMarkdownToReaderText(
        [
          "An unrelated code example runs on the",
          "",
          "```md",
          "# Safety limit",
          "Proceed only on green.",
          "```",
          "",
          "and then exits.",
        ].join("\n"),
      );
      expect(
        resolveHighlightAnchor(
          unrelatedStopwordFence.plainText,
          deletedSharedStopwordsAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          unrelatedStopwordFence.plainText,
          deletedSharedStopwordsAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const deletedInlineStopwordAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText:
        "Prior guidance describes the rules for the echo hello and explains the outcome.",
      startOffset: "Prior guidance describes the rules for the ".length,
      endOffset: "Prior guidance describes the rules for the echo hello".length,
    });
    expect(deletedInlineStopwordAnchor.ok).toBe(true);
    if (deletedInlineStopwordAnchor.ok) {
      const unrelatedInlineStopwordCode = projectMarkdownToReaderText(
        "~~~\nAn unrelated code example runs on the echo **hello** and then exits.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedInlineStopwordCode.plainText,
          deletedInlineStopwordAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const deletedCodeStopwordPlain = [
      "Earlier code notes end with the",
      "# Safety limit\nProceed only on green.",
      "and describe fallback rules.",
    ].join("\n\n");
    const deletedCodeStopwordStart =
      deletedCodeStopwordPlain.indexOf("# Safety limit");
    const deletedCodeStopwordSel = "# Safety limit\nProceed only on green.";
    const deletedCodeStopwordAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: deletedCodeStopwordPlain,
      startOffset: deletedCodeStopwordStart,
      endOffset: deletedCodeStopwordStart + deletedCodeStopwordSel.length,
    });
    expect(deletedCodeStopwordAnchor.ok).toBe(true);
    if (deletedCodeStopwordAnchor.ok) {
      const unrelatedProjectedProse = projectMarkdownToReaderText(
        [
          "An unrelated release uses the",
          "",
          "# Safety limit",
          "",
          "Proceed only on green.",
          "",
          "and prints details.",
        ].join("\n"),
      );
      expect(
        resolveHighlightAnchor(
          unrelatedProjectedProse.plainText,
          deletedCodeStopwordAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          unrelatedProjectedProse.plainText,
          deletedCodeStopwordAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const deletedIndentedListAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior notes end with the\n\nhello\n\nworld\n\nand exit.",
      startOffset: "Prior notes end with the\n\n".length,
      endOffset: "Prior notes end with the\n\nhello\n\nworld".length,
    });
    expect(deletedIndentedListAnchor.ok).toBe(true);
    if (deletedIndentedListAnchor.ok) {
      const unrelatedCode = projectMarkdownToReaderText(
        "An unrelated note uses the\n\n```\nhello\nworld\n```\n\nand stops.",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedCode.plainText,
          deletedIndentedListAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          unrelatedCode.plainText,
          deletedIndentedListAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const indentedShadowAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "hello\n\nworld\n\ntail\n\nhello\n\nworld\n\nother",
      startOffset: 0,
      endOffset: "hello".length,
    });
    expect(indentedShadowAnchor.ok).toBe(true);
    if (indentedShadowAnchor.ok) {
      const indentedShadowDoc = projectMarkdownToReaderText(
        [
          "-     hello",
          "      **world**",
          "- tail",
          "",
          "hello",
          "",
          "world",
          "",
          "other",
        ].join("\n"),
      );
      const resolvedV1 = resolveHighlightAnchor(
        indentedShadowDoc.plainText,
        indentedShadowAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolvedV1.status).toBe("exact");
      if (resolvedV1.status !== "unanchored") {
        expect(resolvedV1.startOffset).toBe(0);
        expect(resolvedV1.endOffset).toBe("hello".length);
      }
      const resolvedV2 = resolveHighlightAnchor(
        indentedShadowDoc.plainText,
        indentedShadowAnchor.value,
        SNAPSHOT_V2,
      );
      expect(resolvedV2.status).toBe("reanchored");
      if (resolvedV2.status !== "unanchored") {
        expect(resolvedV2.startOffset).toBe(0);
        expect(resolvedV2.endOffset).toBe("hello".length);
      }
    }

    const nestedFenceWithDuplicateProseDoc = projectMarkdownToReaderText(
      [
        "- ~~~~md",
        "  ```",
        "  hello",
        "  ~~~",
        "  world",
        "  ~~~",
        "  ```",
        "  ~~~~",
        "- tail",
        "",
        "hello",
        "",
        "world",
        "",
        "other",
      ].join("\n"),
    );
    const legacyNestedFenceDuplicatePlain =
      "~~~~md\n\n  hello\n  ~~~\n  world\n  ~~~\n\n- tail\n\nhello\n\nworld\n\nother";
    const nestedFenceWorldAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyNestedFenceDuplicatePlain,
      startOffset: 24,
      endOffset: 29,
    });
    expect(nestedFenceWorldAnchor.ok).toBe(true);
    if (nestedFenceWorldAnchor.ok) {
      for (const snap of [SNAPSHOT_V1, SNAPSHOT_V2] as const) {
        const resolved = resolveHighlightAnchor(
          nestedFenceWithDuplicateProseDoc.plainText,
          nestedFenceWorldAnchor.value,
          snap,
        );
        expect(resolved.status).toBe("reanchored");
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(14);
          expect(resolved.endOffset).toBe(19);
        }
      }
    }
    const nestedFenceMultiAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyNestedFenceDuplicatePlain,
      startOffset: legacyNestedFenceDuplicatePlain.indexOf(
        "hello\n  ~~~\n  world",
      ),
      endOffset:
        legacyNestedFenceDuplicatePlain.indexOf("hello\n  ~~~\n  world") +
        "hello\n  ~~~\n  world".length,
    });
    expect(nestedFenceMultiAnchor.ok).toBe(true);
    if (nestedFenceMultiAnchor.ok) {
      for (const snap of [SNAPSHOT_V1, SNAPSHOT_V2] as const) {
        const resolved = resolveHighlightAnchor(
          nestedFenceWithDuplicateProseDoc.plainText,
          nestedFenceMultiAnchor.value,
          snap,
        );
        expect(resolved.status).toBe("reanchored");
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(4);
          expect(resolved.endOffset).toBe(19);
        }
      }
    }

    const twoLevelNestedFenceDoc = projectMarkdownToReaderText(
      [
        "- - ~~~~md",
        "    ```",
        "    hello",
        "    ~~~",
        "    world",
        "    ~~~",
        "    ```",
        "    ~~~~",
        "- tail",
        "",
        "hello",
        "",
        "world",
        "",
        "other",
      ].join("\n"),
    );
    const legacyTwoLevelNestedFencePlain =
      "- ~~~~md\n\n    hello\n    ~~~\n    world\n    ~~~\n\n- tail\n\nhello\n\nworld\n\nother";
    for (const [sel, expectedStart, expectedEnd] of [
      ["world", 14, 19],
      ["hello", 4, 9],
      ["hello\n    ~~~\n    world", 4, 19],
    ] as const) {
      const idx = legacyTwoLevelNestedFencePlain.indexOf(sel);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: legacyTwoLevelNestedFencePlain,
        startOffset: idx,
        endOffset: idx + sel.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        for (const snap of [SNAPSHOT_V1, SNAPSHOT_V2] as const) {
          const resolved = resolveHighlightAnchor(
            twoLevelNestedFenceDoc.plainText,
            anchor.value,
            snap,
          );
          expect(resolved.status).toBe("reanchored");
          if (resolved.status !== "unanchored") {
            expect(resolved.startOffset).toBe(expectedStart);
            expect(resolved.endOffset).toBe(expectedEnd);
          }
        }
      }
    }

    for (const openerSpanCase of [
      {
        markdown: [
          "- intro",
          "- ~~~sh",
          "  echo hello",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "intro\n\n~~~sh\n\necho hello\n\ntail",
        selection: "intro\n\n~~~sh\n\necho hello",
        expectedExact: "intro\n\necho hello",
      },
      {
        markdown: [
          "- intro",
          "- ~~~ts",
          "  const x = 1;",
          "  const y = 2;",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "intro\n\n~~~ts\n\nconst x = 1; const y = 2;\n\ntail",
        selection: "intro\n\n~~~ts\n\nconst x = 1; const y = 2;",
        expectedExact: "intro\n\nconst x = 1;\nconst y = 2;",
      },
      {
        markdown: [
          "- intro",
          "- ~~~sh",
          "  echo **hello**",
          "  ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "intro\n\n~~~sh\n\necho hello\n\ntail",
        selection: "intro\n\n~~~sh\n\necho hello",
        expectedExact: "intro\n\necho **hello**",
      },
      {
        markdown: [
          "- intro",
          "- - ~~~sh",
          "    echo hello",
          "    ~~~",
          "- tail",
        ].join("\n"),
        legacyPlain: "intro\n\n- ~~~sh\n\necho hello\n\ntail",
        selection: "intro\n\n- ~~~sh\n\necho hello",
        expectedExact: "intro\n\necho hello",
      },
      {
        markdown: ["- ~~~sh", "  echo hello", "  ~~~", "- tail"].join("\n"),
        legacyPlain: "~~~sh\n\necho hello\n\ntail",
        selection: "~~~sh\n\necho hello",
        expectedExact: "echo hello",
      },
    ]) {
      const projected = projectMarkdownToReaderText(openerSpanCase.markdown);
      const start = openerSpanCase.legacyPlain.indexOf(
        openerSpanCase.selection,
      );
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: openerSpanCase.legacyPlain,
        startOffset: start,
        endOffset: start + openerSpanCase.selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const index = createHighlightResolutionIndex(projected.plainText);
        const resolved = resolveHighlightAnchor(
          projected.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIndexed = resolveHighlightAnchor(
          projected.plainText,
          anchor.value,
          SNAPSHOT_V1,
          index,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIndexed).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.exact).toBe(openerSpanCase.expectedExact);
        }
      }
    }

    const partialOpenerDoc = projectMarkdownToReaderText(
      [
        "- intro",
        "- ~~~sh",
        "  echo hello",
        "  ~~~",
        "- tail",
        "",
        "intro",
        "",
        "echo hello",
        "",
        "other tail",
      ].join("\n"),
    );
    const partialOpenerLegacyPlain =
      "intro\n\n~~~sh\n\necho hello\n\n- tail\n\nintro\n\necho hello\n\nother tail";
    const partialOpenerIndex = createHighlightResolutionIndex(
      partialOpenerDoc.plainText,
    );
    for (const [selection, expectedStart, expectedEnd, expectedExact] of [
      ["intro\n\n~~~s", 0, 5, "intro"],
      ["~~sh\n\necho hello", 7, 17, "echo hello"],
      ["intro\n\n~", 0, 5, "intro"],
      ["sh\n\necho hello", 7, 17, "echo hello"],
      ["~~~sh\n\necho hello", 7, 17, "echo hello"],
    ] as const) {
      const start = partialOpenerLegacyPlain.indexOf(selection);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: partialOpenerLegacyPlain,
        startOffset: start,
        endOffset: start + selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const resolved = resolveHighlightAnchor(
          partialOpenerDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIndexed = resolveHighlightAnchor(
          partialOpenerDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
          partialOpenerIndex,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIndexed).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(expectedStart);
          expect(resolved.endOffset).toBe(expectedEnd);
          expect(resolved.exact).toBe(expectedExact);
        }
      }
    }

    const openerOnlyAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: partialOpenerLegacyPlain,
      startOffset: partialOpenerLegacyPlain.indexOf("~~~s"),
      endOffset: partialOpenerLegacyPlain.indexOf("~~~s") + "~~~s".length,
    });
    expect(openerOnlyAnchor.ok).toBe(true);
    if (openerOnlyAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          partialOpenerDoc.plainText,
          openerOnlyAnchor.value,
          SNAPSHOT_V1,
          partialOpenerIndex,
        ).status,
      ).toBe("unanchored");
    }

    const literalAndLegacyOpenerDoc = projectMarkdownToReaderText(
      [
        "before",
        "",
        "\\~\\~\\~literal",
        "",
        "- ~~~sh",
        "  echo hello",
        "  ~~~",
        "",
        "After words",
      ].join("\n"),
    );
    const literalAndLegacyPlain =
      "before\n\n~~~literal\n\n~~~sh\n\necho hello\n\nAfter words";
    const literalAndLegacyAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: literalAndLegacyPlain,
      startOffset: 0,
      endOffset: "before\n\n~~~literal\n\n~~~sh\n\necho hello".length,
    });
    expect(literalAndLegacyAnchor.ok).toBe(true);
    if (literalAndLegacyAnchor.ok) {
      const idx = createHighlightResolutionIndex(
        literalAndLegacyOpenerDoc.plainText,
      );
      const resolved = resolveHighlightAnchor(
        literalAndLegacyOpenerDoc.plainText,
        literalAndLegacyAnchor.value,
        SNAPSHOT_V1,
      );
      const resolvedIdx = resolveHighlightAnchor(
        literalAndLegacyOpenerDoc.plainText,
        literalAndLegacyAnchor.value,
        SNAPSHOT_V1,
        idx,
      );
      expect(resolved.status).toBe("reanchored");
      expect(resolvedIdx).toEqual(resolved);
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(30);
        expect(resolved.exact).toBe("before\n\n~~~literal\n\necho hello");
      }
    }

    const twoListFencesDoc = projectMarkdownToReaderText(
      [
        "- intro",
        "- ~~~sh",
        "  echo hello",
        "  ~~~",
        "",
        "- ~~~ts",
        "  const world = 1;",
        "  ~~~",
        "- tail",
      ].join("\n"),
    );
    const twoListFencesLegacyPlain =
      "intro\n\n~~~sh\n\necho hello\n\n\n- ~~~ts\n  const world = 1;\n\ntail";
    const twoListFencesIndex = createHighlightResolutionIndex(
      twoListFencesDoc.plainText,
    );
    for (const [selection, expectedStart, expectedEnd, expectedExact] of [
      [
        "intro\n\n~~~sh\n\necho hello\n\n\n- ~~~ts\n  const world = 1;",
        0,
        35,
        "intro\n\necho hello\n\nconst world = 1;",
      ],
      [
        "echo hello\n\n\n- ~~~ts\n  const world = 1;",
        7,
        35,
        "echo hello\n\nconst world = 1;",
      ],
      ["~ts\n  const world = 1;", 19, 35, "const world = 1;"],
    ] as const) {
      const start = twoListFencesLegacyPlain.indexOf(selection);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: twoListFencesLegacyPlain,
        startOffset: start,
        endOffset: start + selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const resolved = resolveHighlightAnchor(
          twoListFencesDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIdx = resolveHighlightAnchor(
          twoListFencesDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
          twoListFencesIndex,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIdx).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(expectedStart);
          expect(resolved.endOffset).toBe(expectedEnd);
          expect(resolved.exact).toBe(expectedExact);
        }
      }
    }

    for (const truncatedCase of [
      {
        markdown: `- intro\n- ~~~${"x".repeat(46)}sh\n  echo hello\n  ~~~\n- tail`,
        legacyPlain: `intro\n\n~~~${"x".repeat(46)}sh\n\necho hello\n\n- tail`,
        selection: "sh\n\necho hello",
        expectedStart: 7,
        expectedEnd: 17,
        expectedExact: "echo hello",
      },
      {
        markdown: `- intro\n- ~~~sh${"x".repeat(55)}\n  echo hello\n  ~~~\n- tail`,
        legacyPlain: `intro\n\n~~~sh${"x".repeat(55)}\n\necho hello\n\n- tail`,
        selection: "intro\n\n~~~s",
        expectedStart: 0,
        expectedEnd: 5,
        expectedExact: "intro",
      },
      {
        markdown: `- intro\n- ~~~sh${"x".repeat(45)}\n  echo hello\n  ~~~\n- tail`,
        legacyPlain: `intro\n\n~~~sh${"x".repeat(45)}\n\necho hello\n\n- tail`,
        selection: "intro\n\n~~~s",
        expectedStart: 0,
        expectedEnd: 5,
        expectedExact: "intro",
      },
      {
        markdown: `- intro\n- ~~~${"x".repeat(46)}sh\n  echo hello\n  ~~~`,
        legacyPlain: `intro\n\n~~~${"x".repeat(46)}sh\n\necho hello`,
        selection: "sh\n\necho hello",
        expectedStart: 7,
        expectedEnd: 17,
        expectedExact: "echo hello",
      },
    ]) {
      const projected = projectMarkdownToReaderText(truncatedCase.markdown);
      const index = createHighlightResolutionIndex(projected.plainText);
      const start = truncatedCase.legacyPlain.indexOf(truncatedCase.selection);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: truncatedCase.legacyPlain,
        startOffset: start,
        endOffset: start + truncatedCase.selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const resolved = resolveHighlightAnchor(
          projected.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIdx = resolveHighlightAnchor(
          projected.plainText,
          anchor.value,
          SNAPSHOT_V1,
          index,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIdx).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(truncatedCase.expectedStart);
          expect(resolved.endOffset).toBe(truncatedCase.expectedEnd);
          expect(resolved.exact).toBe(truncatedCase.expectedExact);
        }
        expect(
          resolveHighlightAnchor(projected.plainText, anchor.value, SNAPSHOT_V2)
            .status,
        ).toBe("unanchored");
      }
    }

    for (const backtickOrLongTildeCase of [
      {
        markdown: "intro\n\n- ```ts\n  echo hello\n  ```",
        legacyPlain: "intro\n\n`ts\n\necho hello",
        selections: [
          ["intro\n\n`ts\n\necho hello", 0, 17, "intro\n\necho hello"],
          ["intro\n\n`t", 0, 5, "intro"],
          ["`ts\n\necho hello", 7, 17, "echo hello"],
          ["ts\n\necho hello", 7, 17, "echo hello"],
        ] as const,
      },
      {
        markdown: "intro\n\n- ````ts\n  echo hello\n  ````",
        legacyPlain: "intro\n\n``ts\n\necho hello",
        selections: [
          ["intro\n\n``ts\n\necho hello", 0, 17, "intro\n\necho hello"],
          ["`ts\n\necho hello", 7, 17, "echo hello"],
        ] as const,
      },
      {
        markdown: "intro\n\n- ```\n  echo hello\n  ```",
        legacyPlain: "intro\n\n`\n\necho hello",
        selections: [
          ["intro\n\n`\n\necho hello", 0, 17, "intro\n\necho hello"],
        ] as const,
      },
      {
        markdown: "intro\n\n- ~~~~~sh\n  echo hello\n  ~~~~~",
        legacyPlain: "intro\n\n~sh\n\necho hello",
        selections: [
          ["intro\n\n~sh\n\necho hello", 0, 17, "intro\n\necho hello"],
        ] as const,
      },
      {
        markdown: "intro\n\n- ~~~~~~sh\n  echo hello\n  ~~~~~~",
        legacyPlain: "intro\n\n~~sh\n\necho hello",
        selections: [
          ["intro\n\n~~sh\n\necho hello", 0, 17, "intro\n\necho hello"],
        ] as const,
      },
      {
        markdown: [
          "intro",
          "",
          "- ```sh",
          "  echo hello",
          "  ```",
          "",
          "- ```ts",
          "  const world = 1;",
          "  ```",
          "",
          "tail",
        ].join("\n"),
        legacyPlain:
          "intro\n\n`sh\n\necho hello\n\n\n- ```ts\n  const world = 1;\n\ntail",
        selections: [
          [
            "intro\n\n`sh\n\necho hello\n\n\n- ```ts\n  const world = 1;",
            0,
            35,
            "intro\n\necho hello\n\nconst world = 1;",
          ],
        ] as const,
      },
      {
        markdown: `intro\n\n- \`\`\`${"a".repeat(50)}\n  echo hello\n  \`\`\``,
        legacyPlain: `intro\n\n\`${"a".repeat(50)}\n\necho hello`,
        selections: [[`intro\n\n\`${"a".repeat(5)}`, 0, 5, "intro"]] as const,
      },
      {
        markdown: `intro\n\n- \`\`\`${"a".repeat(44)}\n  echo hello\n  \`\`\``,
        legacyPlain: `intro\n\n\`${"a".repeat(44)}\n\necho hello`,
        selections: [
          [`\`${"a".repeat(44)}\n\necho hello`, 7, 17, "echo hello"],
        ] as const,
      },
    ]) {
      const projected = projectMarkdownToReaderText(
        backtickOrLongTildeCase.markdown,
      );
      const index = createHighlightResolutionIndex(projected.plainText);
      for (const [
        selection,
        expectedStart,
        expectedEnd,
        expectedExact,
      ] of backtickOrLongTildeCase.selections) {
        const start = backtickOrLongTildeCase.legacyPlain.indexOf(selection);
        const anchor = buildHighlightAnchor({
          snapshotId: SNAPSHOT_V1,
          plainText: backtickOrLongTildeCase.legacyPlain,
          startOffset: start,
          endOffset: start + selection.length,
        });
        expect(anchor.ok).toBe(true);
        if (anchor.ok) {
          const resolved = resolveHighlightAnchor(
            projected.plainText,
            anchor.value,
            SNAPSHOT_V1,
          );
          const resolvedIdx = resolveHighlightAnchor(
            projected.plainText,
            anchor.value,
            SNAPSHOT_V1,
            index,
          );
          expect(resolved.status).toBe("reanchored");
          expect(resolvedIdx).toEqual(resolved);
          if (resolved.status !== "unanchored") {
            expect(resolved.startOffset).toBe(expectedStart);
            expect(resolved.endOffset).toBe(expectedEnd);
            expect(resolved.exact).toBe(expectedExact);
          }
          expect(
            resolveHighlightAnchor(
              projected.plainText,
              anchor.value,
              SNAPSHOT_V2,
            ).status,
          ).toBe("unanchored");
        }
      }
    }

    const sharedBefore =
      "Shared context before the selected text. Shared context before the selected text.";
    const sharedAfter =
      "Shared context after the selected text. Shared context after the selected text.";
    const rankingDoc = projectMarkdownToReaderText(
      [
        sharedBefore,
        "Before words",
        "\\~\\~\\~sh",
        "echo hello",
        sharedAfter,
        sharedBefore,
        "Before words",
        "\\~note",
        "- ~~~sh\n  echo hello\n  ~~~",
        sharedAfter,
      ].join("\n\n"),
    );
    const rankingLegacyPlain = [
      sharedBefore,
      "Before words",
      "~~~sh",
      "echo hello",
      sharedAfter,
      sharedBefore,
      "Before words",
      "~note",
      "~~~sh",
      "echo hello",
      `\n${sharedAfter}`,
    ].join("\n\n");
    const rankingAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: rankingLegacyPlain,
      startOffset: 280,
      endOffset: 318,
    });
    expect(rankingAnchor.ok).toBe(true);
    if (rankingAnchor.ok) {
      const rankingIndex = createHighlightResolutionIndex(rankingDoc.plainText);
      const resolved = resolveHighlightAnchor(
        rankingDoc.plainText,
        rankingAnchor.value,
        SNAPSHOT_V1,
      );
      const resolvedIdx = resolveHighlightAnchor(
        rankingDoc.plainText,
        rankingAnchor.value,
        SNAPSHOT_V1,
        rankingIndex,
      );
      expect(resolved.status).toBe("reanchored");
      expect(resolvedIdx).toEqual(resolved);
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(280);
        expect(resolved.endOffset).toBe(311);
        expect(resolved.exact).toBe("Before words\n\n~note\n\necho hello");
      }
      expect(
        resolveHighlightAnchor(
          rankingDoc.plainText,
          rankingAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const partialTrappedCodeDoc = projectMarkdownToReaderText(
      [
        "Intro words",
        "- ~~~sh\n  echo hello\n  ~~~",
        "- ~~~ts\n  **world** ending\n  ~~~",
        "After words",
      ].join("\n\n"),
    );
    const partialTrappedCodeLegacyPlain =
      "Intro words\n\n~~~sh\n\necho hello\n\n\n- ~~~ts\n  **world** ending\n\nAfter words";
    const partialTrappedCodeIndex = createHighlightResolutionIndex(
      partialTrappedCodeDoc.plainText,
    );
    for (const [selection, expectedStart, expectedEnd, expectedExact] of [
      ["~ts\n  **world**", 25, 34, "**world**"],
      ["**world**", 25, 34, "**world**"],
      [
        "echo hello\n\n\n- ~~~ts\n  **world**",
        13,
        34,
        "echo hello\n\n**world**",
      ],
      ["echo hello\n\n\n- ~~~t", 13, 23, "echo hello"],
      ["**world** ending\n\nAfter", 25, 48, "**world** ending\n\nAfter"],
    ] as const) {
      const start = partialTrappedCodeLegacyPlain.indexOf(selection);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: partialTrappedCodeLegacyPlain,
        startOffset: start,
        endOffset: start + selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const resolved = resolveHighlightAnchor(
          partialTrappedCodeDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIdx = resolveHighlightAnchor(
          partialTrappedCodeDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
          partialTrappedCodeIndex,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIdx).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(expectedStart);
          expect(resolved.endOffset).toBe(expectedEnd);
          expect(resolved.exact).toBe(expectedExact);
        }
      }
    }

    const manyLiteralsDoc = projectMarkdownToReaderText(
      [
        "Intro words",
        "\\~\\~\\~sh",
        "\\~a",
        "\\~b",
        "\\~c",
        "\\~d",
        "- ~~~sh\n  echo hello\n  ~~~",
        "- ~~~ts\n  const world = 1;\n  ~~~",
        "After words",
      ].join("\n\n"),
    );
    const manyLiteralsLegacyPlain = [
      "Intro words",
      "~~~sh",
      "~a",
      "~b",
      "~c",
      "~d",
      "~~~sh",
      "echo hello",
      "\n- ~~~ts\n  const world = 1;",
      "After words",
    ].join("\n\n");
    const manyLiteralsAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: manyLiteralsLegacyPlain,
      startOffset: 0,
      endOffset: 82,
    });
    expect(manyLiteralsAnchor.ok).toBe(true);
    if (manyLiteralsAnchor.ok) {
      const manyLiteralsIndex = createHighlightResolutionIndex(
        manyLiteralsDoc.plainText,
      );
      const resolved = resolveHighlightAnchor(
        manyLiteralsDoc.plainText,
        manyLiteralsAnchor.value,
        SNAPSHOT_V1,
      );
      const resolvedIdx = resolveHighlightAnchor(
        manyLiteralsDoc.plainText,
        manyLiteralsAnchor.value,
        SNAPSHOT_V1,
        manyLiteralsIndex,
      );
      expect(resolved.status).toBe("reanchored");
      expect(resolvedIdx).toEqual(resolved);
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(64);
        expect(resolved.exact).toBe(
          "Intro words\n\n~~~sh\n\n~a\n\n~b\n\n~c\n\n~d\n\necho hello\n\nconst world = 1;",
        );
      }
      expect(
        resolveHighlightAnchor(
          manyLiteralsDoc.plainText,
          manyLiteralsAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const manyLiteralsMultilineDoc = projectMarkdownToReaderText(
      [
        "Intro words",
        "\\~\\~\\~sh",
        "\\~a",
        "\\~b",
        "\\~c",
        "\\~d",
        "- ~~~sh\n  line one\n  line two\n  ~~~",
        "- ~~~ts\n  const world = 1;\n  ~~~",
        "After words",
      ].join("\n\n"),
    );
    const manyLiteralsMultilineLegacyPlain = [
      "Intro words",
      "~~~sh",
      "~a",
      "~b",
      "~c",
      "~d",
      "~~~sh",
      "line one line two",
      "\n- ~~~ts\n  const world = 1;",
      "After words",
    ].join("\n\n");
    const manyLiteralsMultilineAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: manyLiteralsMultilineLegacyPlain,
      startOffset: 0,
      endOffset: manyLiteralsMultilineLegacyPlain.indexOf("\n\nAfter words"),
    });
    expect(manyLiteralsMultilineAnchor.ok).toBe(true);
    if (manyLiteralsMultilineAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        manyLiteralsMultilineDoc.plainText,
        manyLiteralsMultilineAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe(
          "Intro words\n\n~~~sh\n\n~a\n\n~b\n\n~c\n\n~d\n\nline one\nline two\n\nconst world = 1;",
        );
      }
    }

    const padA = "A".repeat(50);
    const padZ = "Z".repeat(50);
    const primaryBypassDoc = projectMarkdownToReaderText(
      [
        padA,
        "\\~\\~\\~sh",
        "echo hello",
        padZ,
        padA,
        "- ~~~sh\n  echo hello\n  ~~~",
        padZ,
      ].join("\n\n"),
    );
    const primaryBypassLegacyPlain = [
      padA,
      "~~~sh",
      "echo hello",
      padZ,
      padA,
      "~~~sh",
      "echo hello",
      `\n${padZ}`,
    ].join("\n\n");
    const primaryBypassAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: primaryBypassLegacyPlain,
      startOffset: 175,
      endOffset: 192,
    });
    expect(primaryBypassAnchor.ok).toBe(true);
    if (primaryBypassAnchor.ok) {
      const idx = createHighlightResolutionIndex(primaryBypassDoc.plainText);
      const resolved = resolveHighlightAnchor(
        primaryBypassDoc.plainText,
        primaryBypassAnchor.value,
        SNAPSHOT_V1,
      );
      const resolvedIdx = resolveHighlightAnchor(
        primaryBypassDoc.plainText,
        primaryBypassAnchor.value,
        SNAPSHOT_V1,
        idx,
      );
      expect(resolved.status).toBe("reanchored");
      expect(resolvedIdx).toEqual(resolved);
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(175);
        expect(resolved.endOffset).toBe(185);
        expect(resolved.exact).toBe("echo hello");
      }
    }

    const shiftedLiteralDoc = projectMarkdownToReaderText(
      [
        ...Array.from({ length: 14 }, (_, i) => `- ~~~sh\n  line${i}\n  ~~~`),
        padA,
        "\\~\\~\\~sh",
        "echo hello",
        padZ,
        padA,
        "- ~~~sh\n  echo hello\n  ~~~",
        padZ,
      ].join("\n\n"),
    );
    const shiftedLiteralLegacyPlain = [
      ...Array.from({ length: 14 }, (_, i) => `~~~sh\n\nline${i}`),
      `\n${padA}`,
      "~~~sh",
      "echo hello",
      padZ,
      padA,
      "~~~sh",
      "echo hello",
      `\n${padZ}`,
    ].join("\n\n");
    const literalStart = shiftedLiteralLegacyPlain.indexOf(
      "~~~sh\n\necho hello",
    );
    const shiftedLiteralAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: shiftedLiteralLegacyPlain,
      startOffset: literalStart,
      endOffset: literalStart + "~~~sh\n\necho hello".length,
    });
    expect(shiftedLiteralAnchor.ok).toBe(true);
    if (shiftedLiteralAnchor.ok) {
      const expectedStart = shiftedLiteralDoc.plainText.indexOf(
        "~~~sh\n\necho hello",
      );
      const resolved = resolveHighlightAnchor(
        shiftedLiteralDoc.plainText,
        shiftedLiteralAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(expectedStart);
        expect(resolved.exact).toBe("~~~sh\n\necho hello");
      }
    }

    const orderedTrappedFenceDoc = projectMarkdownToReaderText(
      [
        "- ~~~sh\n  a\n  ~~~",
        "   preface\n2. ~~~ts\n   **world** ending\n   ~~~",
        "After words",
      ].join("\n\n"),
    );
    const orderedTrappedFenceLegacyPlain =
      "~~~sh\n\na\n\n\n   preface\n2. ~~~ts\n   **world** ending\n\nAfter words";
    const orderedTrappedFenceIndex = createHighlightResolutionIndex(
      orderedTrappedFenceDoc.plainText,
    );
    for (const [selection, expectedStart, expectedEnd, expectedExact] of [
      ["~ts\n   **world**", 12, 21, "**world**"],
      ["preface\n2. ~~~ts\n   **world**", 3, 21, "preface\n\n**world**"],
      [
        "a\n\n\n   preface\n2. ~~~ts\n   **world** ending",
        0,
        28,
        "a\n\npreface\n\n**world** ending",
      ],
    ] as const) {
      const start = orderedTrappedFenceLegacyPlain.indexOf(selection);
      const anchor = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: orderedTrappedFenceLegacyPlain,
        startOffset: start,
        endOffset: start + selection.length,
      });
      expect(anchor.ok).toBe(true);
      if (anchor.ok) {
        const resolved = resolveHighlightAnchor(
          orderedTrappedFenceDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
        );
        const resolvedIdx = resolveHighlightAnchor(
          orderedTrappedFenceDoc.plainText,
          anchor.value,
          SNAPSHOT_V1,
          orderedTrappedFenceIndex,
        );
        expect(resolved.status).toBe("reanchored");
        expect(resolvedIdx).toEqual(resolved);
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(expectedStart);
          expect(resolved.endOffset).toBe(expectedEnd);
          expect(resolved.exact).toBe(expectedExact);
        }
      }
    }

    const decoyPre =
      "A repeated preface with the same word sequence in every passage.";
    const decoyPost =
      "A repeated afterword with the same word sequence in every passage.";
    const earlyShifters = Array.from(
      { length: 50 },
      (_, i) => `- ~~~${"z".repeat(68)}${i}\n  x\n  ~~~`,
    );
    const decoyPassage = [
      decoyPre,
      "Intro words",
      "False middle",
      "echo hello",
      "const world = 1;",
      decoyPost,
    ].join("\n\n");
    const decoyShiftedDoc = projectMarkdownToReaderText(
      [
        ...earlyShifters,
        decoyPre,
        "Intro words",
        "\\~\\~\\~sh",
        "\\~tag1",
        "\\~tag2",
        "\\~tag3",
        "\\~\\~\\~sh",
        "\\~tag5",
        "\\~tag6",
        "- ~~~sh\n  echo hello\n  ~~~",
        "- ~~~ts\n  const world = 1;\n  ~~~",
        decoyPost,
        ...Array<string>(38).fill(decoyPassage),
      ].join("\n\n"),
    );
    const decoyShiftedAnchor = {
      snapshotId: SNAPSHOT_V1,
      exact:
        "Intro words\n\n~~~sh\n\n~tag1\n\n~tag2\n\n~tag3\n\n~~~sh\n\n~tag5\n\n~tag6\n\n~~~sh\n\necho hello\n\n\n- ~~~ts\n  const world = 1;",
      prefix: " with the same word sequence in every passage.\n\n",
      suffix: "\n\nA repeated afterword with the same word sequen",
      startOffset: 4056,
      endOffset: 4164,
    };
    const decoyShiftedIndex = createHighlightResolutionIndex(
      decoyShiftedDoc.plainText,
    );
    const decoyResolved = resolveHighlightAnchor(
      decoyShiftedDoc.plainText,
      decoyShiftedAnchor,
      SNAPSHOT_V1,
    );
    const decoyResolvedIdx = resolveHighlightAnchor(
      decoyShiftedDoc.plainText,
      decoyShiftedAnchor,
      SNAPSHOT_V1,
      decoyShiftedIndex,
    );
    expect(decoyResolved.status).toBe("reanchored");
    expect(decoyResolvedIdx).toEqual(decoyResolved);
    if (decoyResolved.status !== "unanchored") {
      expect(decoyResolved.startOffset).toBe(216);
      expect(decoyResolved.endOffset).toBe(306);
      expect(decoyResolved.exact).toBe(
        "Intro words\n\n~~~sh\n\n~tag1\n\n~tag2\n\n~tag3\n\n~~~sh\n\n~tag5\n\n~tag6\n\necho hello\n\nconst world = 1;",
      );
    }
    expect(
      resolveHighlightAnchor(
        decoyShiftedDoc.plainText,
        decoyShiftedAnchor,
        SNAPSHOT_V2,
      ).status,
    ).toBe("unanchored");

    const literalAfterTwoFencesDoc = projectMarkdownToReaderText(
      [
        "- ~~~sh\n  echo hello\n  ~~~",
        "- ~~~ts\n  preceding\n  ~~~",
        "\\~\\~\\~sh",
        "echo hello",
      ].join("\n\n"),
    );
    const literalAfterTwoFencesLegacyPlain =
      "~~~sh\n\necho hello\n\n\n- ~~~ts\n  preceding\n\n~~~sh\n\necho hello";
    const literalAfterTwoFencesAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: literalAfterTwoFencesLegacyPlain,
      startOffset: 41,
      endOffset: 58,
    });
    expect(literalAfterTwoFencesAnchor.ok).toBe(true);
    if (literalAfterTwoFencesAnchor.ok) {
      const idx = createHighlightResolutionIndex(
        literalAfterTwoFencesDoc.plainText,
      );
      const resolved = resolveHighlightAnchor(
        literalAfterTwoFencesDoc.plainText,
        literalAfterTwoFencesAnchor.value,
        SNAPSHOT_V1,
      );
      const resolvedIdx = resolveHighlightAnchor(
        literalAfterTwoFencesDoc.plainText,
        literalAfterTwoFencesAnchor.value,
        SNAPSHOT_V1,
        idx,
      );
      expect(resolved.status).toBe("reanchored");
      expect(resolvedIdx).toEqual(resolved);
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(23);
        expect(resolved.endOffset).toBe(40);
        expect(resolved.exact).toBe("~~~sh\n\necho hello");
      }
    }

    const deletedLeadingOpenerAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior notes\n\n~~~sh\n\necho hello\n\nOther tail.",
      startOffset: "Prior notes\n\n".length,
      endOffset: "Prior notes\n\n~~~sh\n\necho hello".length,
    });
    expect(deletedLeadingOpenerAnchor.ok).toBe(true);
    if (deletedLeadingOpenerAnchor.ok) {
      const refreshedNoFence = projectMarkdownToReaderText(
        "~~~~\nPrior notes\n\necho hello\n\nOther tail.\n~~~~",
      );
      expect(
        resolveHighlightAnchor(
          refreshedNoFence.plainText,
          deletedLeadingOpenerAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    for (const spaces of [" ", "  ", "   "]) {
      for (const sep of ["\n", "\n\n"]) {
        const oldPlain = `Before words\n\n${spaces}~~~sh${sep}echo hello\n\nAfter words`;
        const selection = `${spaces}~~~sh${sep}echo hello`;
        const start = oldPlain.indexOf(selection);
        const anchor = buildHighlightAnchor({
          snapshotId: SNAPSHOT_V1,
          plainText: oldPlain,
          startOffset: start,
          endOffset: start + selection.length,
        });
        expect(anchor.ok).toBe(true);
        if (anchor.ok) {
          const refreshed = projectMarkdownToReaderText(
            "~~~~\nBefore words\n\necho hello\n\nAfter words\n~~~~",
          );
          expect(
            resolveHighlightAnchor(
              refreshed.plainText,
              anchor.value,
              SNAPSHOT_V2,
            ).status,
          ).toBe("unanchored");
        }
      }
    }

    const deletedOpenerSpanAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior notes\n\nintro\n\n~~~sh\n\necho hello\n\nOther tail.",
      startOffset: "Prior notes\n\n".length,
      endOffset: "Prior notes\n\nintro\n\n~~~sh\n\necho hello".length,
    });
    expect(deletedOpenerSpanAnchor.ok).toBe(true);
    if (deletedOpenerSpanAnchor.ok) {
      const unchangedLiteralFenceDoc = projectMarkdownToReaderText(
        "~~~~\nPrior notes\n\nintro\n\n~~~sh\n\necho hello\n\nOther tail.\n~~~~",
      );
      expect(
        resolveHighlightAnchor(
          unchangedLiteralFenceDoc.plainText,
          deletedOpenerSpanAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("exact");

      for (const refreshedDoc of [
        projectMarkdownToReaderText(
          "~~~~\nPrior notes\n\nintro\n\necho hello\n\nOther tail.\n~~~~",
        ),
        projectMarkdownToReaderText(
          "Prior notes\n\nintro\n\necho hello\n\nOther tail.",
        ),
        projectMarkdownToReaderText(
          "Different notes\n\nintro\n\necho hello\n\nOther tail.",
        ),
      ]) {
        expect(
          resolveHighlightAnchor(
            refreshedDoc.plainText,
            deletedOpenerSpanAnchor.value,
            SNAPSHOT_V2,
          ).status,
        ).toBe("unanchored");
      }
    }

    const nestedListNoIntroDoc = projectMarkdownToReaderText(
      [
        "- -     hello",
        "        world",
        "- tail",
        "",
        "hello",
        "",
        "world",
        "",
        "other",
      ].join("\n"),
    );
    const nestedListNoIntroAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "- hello\n\nworld\n\ntail\n\nhello\n\nworld\n\nother",
      startOffset: "- ".length,
      endOffset: "- hello\n\nworld".length,
    });
    expect(nestedListNoIntroAnchor.ok).toBe(true);
    if (nestedListNoIntroAnchor.ok) {
      for (const snap of [SNAPSHOT_V1, SNAPSHOT_V2] as const) {
        const resolved = resolveHighlightAnchor(
          nestedListNoIntroDoc.plainText,
          nestedListNoIntroAnchor.value,
          snap,
        );
        expect(resolved.status).toBe("reanchored");
        if (resolved.status !== "unanchored") {
          expect(resolved.startOffset).toBe(0);
          expect(resolved.endOffset).toBe("hello\nworld".length);
        }
      }
    }

    const proseVsUnrelatedFenceAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Quick\n\nhello\n\nand slow.",
      startOffset: "Quick\n\n".length,
      endOffset: "Quick\n\nhello".length,
    });
    expect(proseVsUnrelatedFenceAnchor.ok).toBe(true);
    if (proseVsUnrelatedFenceAnchor.ok) {
      const updatedDoc = projectMarkdownToReaderText(
        "Quick\n\nhello\n\nnext.\n\nOther\n\n```\nhello\nand slow extra\n```\n\nend",
      );
      const resolved = resolveHighlightAnchor(
        updatedDoc.plainText,
        proseVsUnrelatedFenceAnchor.value,
        SNAPSHOT_V2,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe("Quick\n\n".length);
        expect(resolved.endOffset).toBe("Quick\n\nhello".length);
      }
    }

    const truncatedPrefixToken = "x".repeat(48);
    const truncatedPrefixFence = projectMarkdownToReaderText(
      ["- ~~~sh", `  ${truncatedPrefixToken} echo **hello**`, "  ~~~"].join(
        "\n",
      ),
    );
    const legacyTruncatedPrefixPlain = `~~~sh\n\n${truncatedPrefixToken} echo hello`;
    const legacyTruncatedPrefixAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyTruncatedPrefixPlain,
      startOffset: `~~~sh\n\n${truncatedPrefixToken} `.length,
      endOffset: legacyTruncatedPrefixPlain.length,
    });
    expect(legacyTruncatedPrefixAnchor.ok).toBe(true);
    if (legacyTruncatedPrefixAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        truncatedPrefixFence.plainText,
        legacyTruncatedPrefixAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(49);
        expect(resolved.endOffset).toBe(63);
        expect(resolved.exact).toBe("echo **hello**");
      }
    }

    const truncatedSuffixFence = projectMarkdownToReaderText(
      ["- ~~~sh", `  echo **hello** ${truncatedPrefixToken}`, "  ~~~"].join(
        "\n",
      ),
    );
    const legacyTruncatedSuffixPlain = `~~~sh\n\necho hello ${truncatedPrefixToken}`;
    const legacyTruncatedSuffixAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyTruncatedSuffixPlain,
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\necho hello".length,
    });
    expect(legacyTruncatedSuffixAnchor.ok).toBe(true);
    if (legacyTruncatedSuffixAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        truncatedSuffixFence.plainText,
        legacyTruncatedSuffixAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(14);
        expect(resolved.exact).toBe("echo **hello**");
      }
    }

    const punctuationMultilineFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  ()", "  {}", "  ~~~", "- tail"].join("\n"),
    );
    const legacyPunctuationFenceAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\n() {}\n\n- tail",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\n() {}".length,
    });
    expect(legacyPunctuationFenceAnchor.ok).toBe(true);
    if (legacyPunctuationFenceAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        punctuationMultilineFence.plainText,
        legacyPunctuationFenceAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(5);
        expect(resolved.exact).toBe("()\n{}");
      }
    }

    const punctuationEscapedFence = projectMarkdownToReaderText(
      ["- ~~~sh", "  \\*\\*", "  ~~~", "- tail"].join("\n"),
    );
    const legacyPunctuationEscapedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~sh\n\n**\n\n- tail",
      startOffset: "~~~sh\n\n".length,
      endOffset: "~~~sh\n\n**".length,
    });
    expect(legacyPunctuationEscapedAnchor.ok).toBe(true);
    if (legacyPunctuationEscapedAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        punctuationEscapedFence.plainText,
        legacyPunctuationEscapedAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(0);
        expect(resolved.endOffset).toBe(4);
        expect(resolved.exact).toBe("\\*\\*");
      }
    }

    const deletedPunctuationAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior () {} after.",
      startOffset: 6,
      endOffset: 11,
    });
    expect(deletedPunctuationAnchor.ok).toBe(true);
    if (deletedPunctuationAnchor.ok) {
      const unrelatedPunctuationCode = projectMarkdownToReaderText(
        "~~~\nOther ()\n{} aside.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedPunctuationCode.plainText,
          deletedPunctuationAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const markerInlineIndented = projectMarkdownToReaderText(
      [
        "- ~~~ts",
        "  function f() {",
        "    return 1;",
        "  }",
        "  ~~~",
        "- tail",
      ].join("\n"),
    );
    const legacyIndentedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "~~~ts\n\nfunction f() { return 1; }\n\n- tail",
      startOffset: "~~~ts\n\n".length,
      endOffset: "~~~ts\n\nfunction f() { return 1; }".length,
    });
    expect(legacyIndentedAnchor.ok).toBe(true);
    if (legacyIndentedAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        markerInlineIndented.plainText,
        legacyIndentedAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.exact).toBe("function f() {\n  return 1;\n}");
      }
    }

    const duplicateMarkerInline = projectMarkdownToReaderText(
      [
        "- first",
        "- ~~~ts",
        "  const x = 1;",
        "  const y = 2;",
        "  ~~~",
        "- middle",
        "- ~~~ts",
        "  const x = 1;",
        "  const y = 2;",
        "  ~~~",
        "- last",
      ].join("\n"),
    );
    const legacyDupPlain =
      "first\n\n~~~ts\n\nconst x = 1; const y = 2;\n\n- middle\n\n~~~ts\n\nconst x = 1; const y = 2;\n\n- last";
    const secondDupStart = legacyDupPlain.lastIndexOf(
      "const x = 1; const y = 2;",
    );
    const legacySecondDupAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyDupPlain,
      startOffset: secondDupStart,
      endOffset: secondDupStart + "const x = 1; const y = 2;".length,
    });
    expect(legacySecondDupAnchor.ok).toBe(true);
    if (legacySecondDupAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        duplicateMarkerInline.plainText,
        legacySecondDupAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        const expectedSecondStart = duplicateMarkerInline.plainText.lastIndexOf(
          "const x = 1;\nconst y = 2;",
        );
        expect(resolved.startOffset).toBe(expectedSecondStart);
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;");
      }
    }

    const midWordFlattenedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "a b",
      startOffset: 0,
      endOffset: 3,
    });
    expect(midWordFlattenedAnchor.ok).toBe(true);
    if (midWordFlattenedAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          "bar\nbaz",
          midWordFlattenedAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
    }

    const deletedProseFlattenedAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: projectMarkdownToReaderText("- removed words").plainText,
      startOffset: 0,
      endOffset: "removed words".length,
    });
    expect(deletedProseFlattenedAnchor.ok).toBe(true);
    if (deletedProseFlattenedAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          "Some removed\nwords remain.",
          deletedProseFlattenedAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          "Some removed  words remain.",
          deletedProseFlattenedAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const proseAndFenceSameText = projectMarkdownToReaderText(
      [
        "const x = 1; const y = 2;",
        "",
        "- spacer",
        "",
        "- ~~~ts",
        "  const x = 1;",
        "  const y = 2;",
        "  ~~~",
        "- end",
      ].join("\n"),
    );
    const legacyProseAndFencePlain =
      "const x = 1; const y = 2;\n\nspacer\n\n~~~ts\n\nconst x = 1; const y = 2;\n\n- end";
    const legacyFenceOccStart = legacyProseAndFencePlain.lastIndexOf(
      "const x = 1; const y = 2;",
    );
    const legacyFenceOccAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: legacyProseAndFencePlain,
      startOffset: legacyFenceOccStart,
      endOffset: legacyFenceOccStart + "const x = 1; const y = 2;".length,
    });
    expect(legacyFenceOccAnchor.ok).toBe(true);
    if (legacyFenceOccAnchor.ok) {
      const resolved = resolveHighlightAnchor(
        proseAndFenceSameText.plainText,
        legacyFenceOccAnchor.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).toBe("reanchored");
      if (resolved.status !== "unanchored") {
        expect(resolved.startOffset).toBe(35);
        expect(resolved.endOffset).toBe(60);
        expect(resolved.exact).toBe("const x = 1;\nconst y = 2;");
      }
    }

    const listIndentedCodeContinuation = projectMarkdownToReaderText(
      ["- intro", "", "      code", "      ~~~", "", "Tail"].join("\n"),
    );
    expect(
      listIndentedCodeContinuation.blocks.map((block) => ({
        kind: block.kind,
        text: block.text,
      })),
    ).toEqual([
      { kind: "list_item", text: "intro" },
      { kind: "code", text: "code\n~~~" },
      { kind: "paragraph", text: "Tail" },
    ]);

    const legacyPlainText7397a2a =
      "first\n\n~~~html\n\n<title>\n\n- last\n\nSee ![A](https://example.com/feed.png).";
    for (const [passage, expectedText] of [
      ["first", "first"],
      ["<title>", "<title>"],
      ["last", "last"],
      ["- last", "last"],
      ["See ![A](https://example.com/feed.png).", "See A."],
    ] as const) {
      const startOffset = legacyPlainText7397a2a.indexOf(passage);
      const built = buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: legacyPlainText7397a2a,
        startOffset,
        endOffset: startOffset + passage.length,
      });
      expect(built.ok).toBe(true);
      if (!built.ok) continue;
      const resolved = resolveHighlightAnchor(
        unordered.plainText,
        built.value,
        SNAPSHOT_V1,
      );
      expect(resolved.status).not.toBe("unanchored");
      expect(resolved.exact).toBe(expectedText);
    }

    const unrelatedLegacy = resolveHighlightAnchor(
      "alpha removed omega",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 4,
        endOffset: 13,
        exact: "- removed",
        prefix: "foo ",
        suffix: " bar",
      },
      SNAPSHOT_V1,
    );
    expect(unrelatedLegacy.status).toBe("unanchored");

    const deletedEmptyContextReplacedSnapshot = resolveHighlightAnchor(
      "Some removed wording remains.",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: "",
      },
      SNAPSHOT_V2,
    );
    expect(deletedEmptyContextReplacedSnapshot.status).toBe("unanchored");

    const deletedEmptyContextSameSnapshotPartial = resolveHighlightAnchor(
      "Some removed wording remains.",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: "",
      },
      SNAPSHOT_V1,
    );
    expect(deletedEmptyContextSameSnapshotPartial.status).toBe("unanchored");

    const deletedEmptyContextExactReplacedSnapshot = resolveHighlightAnchor(
      "removed",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: "",
      },
      SNAPSHOT_V2,
    );
    expect(deletedEmptyContextExactReplacedSnapshot.status).toBe("unanchored");

    const punctuationOnlyReplacedSnapshot = resolveHighlightAnchor(
      "unremoved.",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: ".",
      },
      SNAPSHOT_V2,
    );
    expect(punctuationOnlyReplacedSnapshot.status).toBe("unanchored");

    const astralWordReplacedSnapshot = resolveHighlightAnchor(
      "𐐀removed foo",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: " foo",
      },
      SNAPSHOT_V2,
    );
    expect(astralWordReplacedSnapshot.status).toBe("unanchored");

    const combiningMarkWordReplacedSnapshot = resolveHighlightAnchor(
      "cafe\u0301removed foo",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 0,
        endOffset: 9,
        exact: "- removed",
        prefix: "",
        suffix: " foo",
      },
      SNAPSHOT_V2,
    );
    expect(combiningMarkWordReplacedSnapshot.status).toBe("unanchored");

    const validCandidateBeatsInvalidCandidate = resolveHighlightAnchor(
      "unremoved. Context remains.\n\nOld removed. Context remains.",
      {
        snapshotId: SNAPSHOT_V1,
        startOffset: 2,
        endOffset: 11,
        exact: "- removed",
        prefix: "",
        suffix: ". Context remains.",
      },
      SNAPSHOT_V2,
    );
    expect(validCandidateBeatsInvalidCandidate.status).toBe("reanchored");
    if (validCandidateBeatsInvalidCandidate.status === "reanchored") {
      expect(validCandidateBeatsInvalidCandidate.startOffset).toBe(33);
      expect(validCandidateBeatsInvalidCandidate.endOffset).toBe(40);
    }

    const deletedProseAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior removed words after.",
      startOffset: 6,
      endOffset: 19,
    });
    expect(deletedProseAnchor.ok).toBe(true);
    if (deletedProseAnchor.ok) {
      const unrelatedCode = projectMarkdownToReaderText(
        "~~~\nSome removed\nwords\nafter.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          unrelatedCode.plainText,
          deletedProseAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          unrelatedCode.plainText,
          deletedProseAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
      const swappedUnrelatedCode = projectMarkdownToReaderText(
        "~~~\nPrior\nremoved\nwords other.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          swappedUnrelatedCode.plainText,
          deletedProseAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      const sharedEdgeLetterCode = projectMarkdownToReaderText(
        "~~~\nOther removed\nwords aside.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          sharedEdgeLetterCode.plainText,
          deletedProseAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          sharedEdgeLetterCode.plainText,
          deletedProseAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const deletedEchoHelloAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Prior echo hello after.",
      startOffset: 6,
      endOffset: 16,
    });
    expect(deletedEchoHelloAnchor.ok).toBe(true);
    if (deletedEchoHelloAnchor.ok) {
      const sharedEdgeLetterInlineCode = projectMarkdownToReaderText(
        "~~~\nOther echo **hello** aside.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          sharedEdgeLetterInlineCode.plainText,
          deletedEchoHelloAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          sharedEdgeLetterInlineCode.plainText,
          deletedEchoHelloAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const surrogateEdgeBase = "\u{10400}bar echo hello bar\u{10400}.";
    const surrogateEdgeAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: surrogateEdgeBase,
      startOffset: "\u{10400}bar ".length,
      endOffset: "\u{10400}bar echo hello".length,
    });
    expect(surrogateEdgeAnchor.ok).toBe(true);
    if (surrogateEdgeAnchor.ok) {
      const surrogateEdgeCode = projectMarkdownToReaderText(
        "~~~\n\u{1D400}bar echo **hello** bar\u{10401}.\n~~~",
      );
      expect(
        resolveHighlightAnchor(
          surrogateEdgeCode.plainText,
          surrogateEdgeAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          surrogateEdgeCode.plainText,
          surrogateEdgeAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const longTokenPrefixBase = `${"x".repeat(47)} echo hello after.`;
    const longTokenPrefixAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: longTokenPrefixBase,
      startOffset: 48,
      endOffset: 58,
    });
    expect(longTokenPrefixAnchor.ok).toBe(true);
    if (longTokenPrefixAnchor.ok) {
      const mismatchedLongTokenCode = projectMarkdownToReaderText(
        `~~~\ny${"x".repeat(47)} echo **hello** after.\n~~~`,
      );
      expect(
        resolveHighlightAnchor(
          mismatchedLongTokenCode.plainText,
          longTokenPrefixAnchor.value,
          SNAPSHOT_V1,
        ).status,
      ).toBe("unanchored");
      expect(
        resolveHighlightAnchor(
          mismatchedLongTokenCode.plainText,
          longTokenPrefixAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const longTokenSuffixBase = `Prior echo hello ${"x".repeat(47)}`;
    const longTokenSuffixAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: longTokenSuffixBase,
      startOffset: "Prior ".length,
      endOffset: "Prior echo hello".length,
    });
    expect(longTokenSuffixAnchor.ok).toBe(true);
    if (longTokenSuffixAnchor.ok) {
      const mismatchedSuffixCode = projectMarkdownToReaderText(
        `~~~\nPrior echo **hello** ${"x".repeat(47)}y\n~~~`,
      );
      expect(
        resolveHighlightAnchor(
          mismatchedSuffixCode.plainText,
          longTokenSuffixAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }

    const offsetLongPrefixBase = `A ${"x".repeat(47)} echo hello after.`;
    const offsetLongPrefixAnchor = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: offsetLongPrefixBase,
      startOffset: `A ${"x".repeat(47)} `.length,
      endOffset: `A ${"x".repeat(47)} echo hello`.length,
    });
    expect(offsetLongPrefixAnchor.ok).toBe(true);
    if (offsetLongPrefixAnchor.ok) {
      const mismatchedOffsetPrefixCode = projectMarkdownToReaderText(
        `~~~\ny${"x".repeat(47)} echo **hello** after.\n~~~`,
      );
      expect(
        resolveHighlightAnchor(
          mismatchedOffsetPrefixCode.plainText,
          offsetLongPrefixAnchor.value,
          SNAPSHOT_V2,
        ).status,
      ).toBe("unanchored");
    }
  });

  test("reuses HighlightResolutionIndex across exact, migrated, and missing anchors with identical results", () => {
    const markdown = [
      "Intro paragraph before the fence.",
      "",
      "- ~~~sh",
      "  echo **hello**",
      "  echo _world_",
      "  ~~~",
      "- tail",
    ].join("\n");
    const projected = projectMarkdownToReaderText(markdown);
    const index = createHighlightResolutionIndex(projected.plainText);
    const legacyPlain =
      "Intro paragraph before the fence.\n\n~~~sh\n\necho hello echo world\n\n- tail";

    const anchors = [
      buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: projected.plainText,
        startOffset: 0,
        endOffset: "Intro paragraph".length,
      }),
      buildHighlightAnchor({
        snapshotId: SNAPSHOT_V1,
        plainText: legacyPlain,
        startOffset: "Intro paragraph before the fence.\n\n~~~sh\n\n".length,
        endOffset:
          "Intro paragraph before the fence.\n\n~~~sh\n\necho hello echo world"
            .length,
      }),
    ];
    for (const built of anchors) {
      expect(built.ok).toBe(true);
      if (!built.ok) continue;
      expect(
        resolveHighlightAnchor(
          projected.plainText,
          built.value,
          SNAPSHOT_V2,
          index,
        ),
      ).toEqual(
        resolveHighlightAnchor(projected.plainText, built.value, SNAPSHOT_V2),
      );
    }

    const missing = {
      snapshotId: SNAPSHOT_V1,
      exact: "absent sentence",
      prefix: "Prior ",
      suffix: " after.",
      startOffset: 0,
      endOffset: 15,
    };
    expect(
      resolveHighlightAnchor(projected.plainText, missing, SNAPSHOT_V2, index),
    ).toEqual({ status: "unanchored", exact: "absent sentence" });

    const mismatchedIndex = createHighlightResolutionIndex("unrelated text");
    if (anchors[1]?.ok) {
      expect(
        resolveHighlightAnchor(
          projected.plainText,
          anchors[1].value,
          SNAPSHOT_V1,
          mismatchedIndex,
        ),
      ).toEqual(
        resolveHighlightAnchor(
          projected.plainText,
          anchors[1].value,
          SNAPSHOT_V1,
        ),
      );
    }
  });

  test("rejects non-finite and out-of-range Document progress payloads", () => {
    expect(
      DocumentProgressUpdateInputSchema.safeParse({
        documentId: DOC_ID,
        readingProgress: 0.45,
      }).success,
    ).toBe(true);
    expect(
      DocumentProgressUpdateInputSchema.safeParse({
        documentId: DOC_ID,
        readingProgress: Number.NaN,
      }).success,
    ).toBe(false);
    expect(
      DocumentProgressUpdateInputSchema.safeParse({
        documentId: DOC_ID,
        readingProgress: -0.1,
      }).success,
    ).toBe(false);
    expect(
      DocumentProgressUpdateInputSchema.safeParse({
        documentId: DOC_ID,
        readingProgress: 1.1,
      }).success,
    ).toBe(false);
  });

  test("[criterion:READ-8] rejects ambiguous equal-score cross-Snapshot re-anchor ties and extracts ordered TOC headings", () => {
    const projected = projectMarkdownToReaderText(
      [
        "# Opening Chapter 📖",
        "",
        "Intro paragraph.",
        "",
        "## Deep Dive",
        "",
        "Repeated phrase appears here.",
        "",
        "### Nested Section",
        "",
        "Repeated phrase appears here.",
      ].join("\n"),
    );

    const toc = extractReaderToc(projected.blocks);
    expect(toc).toEqual([
      {
        id: projected.blocks[0]?.id ?? "",
        text: "Opening Chapter 📖",
        level: 1,
        startOffset: projected.blocks[0]?.startOffset ?? -1,
        endOffset: projected.blocks[0]?.endOffset ?? -1,
      },
      {
        id: projected.blocks[2]?.id ?? "",
        text: "Deep Dive",
        level: 2,
        startOffset: projected.blocks[2]?.startOffset ?? -1,
        endOffset: projected.blocks[2]?.endOffset ?? -1,
      },
      {
        id: projected.blocks[4]?.id ?? "",
        text: "Nested Section",
        level: 3,
        startOffset: projected.blocks[4]?.startOffset ?? -1,
        endOffset: projected.blocks[4]?.endOffset ?? -1,
      },
    ]);

    const ambiguousAnchor = {
      snapshotId: SNAPSHOT_V1,
      exact: "Repeated phrase",
      prefix: "Completely replaced prefix ",
      suffix: " completely replaced suffix",
      startOffset: projected.plainText.indexOf("Repeated phrase"),
      endOffset:
        projected.plainText.indexOf("Repeated phrase") +
        "Repeated phrase".length,
    };

    const strictTie = resolveHighlightAnchor(
      projected.plainText,
      ambiguousAnchor,
      SNAPSHOT_V2,
      undefined,
      { requireUnambiguous: true },
    );
    expect(strictTie).toEqual({
      status: "unanchored",
      exact: "Repeated phrase",
    });

    const sameSnapshotMatch = resolveHighlightAnchor(
      projected.plainText,
      ambiguousAnchor,
      SNAPSHOT_V1,
      undefined,
      { requireUnambiguous: true },
    );
    expect(sameSnapshotMatch.status).toBe("exact");

    const uniqueAnchor = {
      snapshotId: SNAPSHOT_V1,
      exact: "Repeated phrase",
      prefix: "Nested Section\n\n",
      suffix: " appears here.",
      startOffset: 0,
      endOffset: "Repeated phrase".length,
    };
    const strictUnique = resolveHighlightAnchor(
      projected.plainText,
      uniqueAnchor,
      SNAPSHOT_V2,
      undefined,
      { requireUnambiguous: true },
    );
    expect(strictUnique.status).toBe("reanchored");
    if (strictUnique.status === "reanchored") {
      expect(strictUnique.startOffset).toBe(
        projected.plainText.lastIndexOf("Repeated phrase"),
      );
    }
  });
});
