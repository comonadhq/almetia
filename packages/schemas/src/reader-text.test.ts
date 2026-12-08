import { describe, expect, test } from "bun:test";
import { prepareHighlight } from "./highlights";
import {
  buildHighlightAnchor,
  DocumentProgressUpdateInputSchema,
  findReaderMatches,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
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
      "Compute \\*x\\* and \\_y\\_ and \\~\\~z\\~\\~ and \\<tag> and \\&copy; and \\=== with *real italic* literally.";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.plainText).toBe(
      "Compute *x* and _y_ and ~~z~~ and <tag> and &copy; and === with real italic literally.",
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

  test("strips spaced nested blockquote markers cleanly across multiline captions", () => {
    const md =
      "> > ![A B\n> > \\# C](http://fixture.almetia.test/assets/feed.png)";
    const projected = projectMarkdownToReaderText(md);
    expect(projected.blocks.map((block) => block.kind)).toEqual(["blockquote"]);
    expect(projected.plainText).toBe("A B # C");
  });

  test("strips nested blockquote markers inside list items while preserving escaped leading brackets", () => {
    const md = [
      "- > ![A B \\# C](http://fixture.almetia.test/assets/feed.png)",
      "1. > > Ordered quote",
      "- \\> Escaped angle",
    ].join("\n");
    const projected = projectMarkdownToReaderText(md);
    expect(projected.blocks.map((block) => block.text)).toEqual([
      "A B # C",
      "Ordered quote",
      "> Escaped angle",
    ]);
  });

  test("re-anchors legacy same-snapshot Highlights to the original occurrence when Reader projection removes nested quote markers", () => {
    const legacySingleLine = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "> a a",
      startOffset: 2,
      endOffset: 3,
    });
    expect(legacySingleLine.ok).toBe(true);
    if (!legacySingleLine.ok) return;

    const projectedSingle = projectMarkdownToReaderText("> > a a");
    expect(projectedSingle.plainText).toBe("a a");
    const resolvedSingle = resolveHighlightAnchor(
      projectedSingle.plainText,
      legacySingleLine.value,
      SNAPSHOT_V1,
    );
    expect(resolvedSingle).toEqual({
      status: "reanchored",
      startOffset: 0,
      endOffset: 1,
      exact: "a",
      score: 3,
    });

    const legacyMultiline = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "> a > a",
      startOffset: 2,
      endOffset: 3,
    });
    expect(legacyMultiline.ok).toBe(true);
    if (!legacyMultiline.ok) return;

    const projectedMulti = projectMarkdownToReaderText("> > a\n> > a");
    expect(projectedMulti.plainText).toBe("a a");
    const resolvedMulti = resolveHighlightAnchor(
      projectedMulti.plainText,
      legacyMultiline.value,
      SNAPSHOT_V1,
    );
    expect(resolvedMulti).toEqual({
      status: "reanchored",
      startOffset: 0,
      endOffset: 1,
      exact: "a",
      score: 3,
    });

    const legacySecond = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "> a > a",
      startOffset: 6,
      endOffset: 7,
    });
    expect(legacySecond.ok).toBe(true);
    if (!legacySecond.ok) return;

    const resolvedSecond = resolveHighlightAnchor(
      projectedMulti.plainText,
      legacySecond.value,
      SNAPSHOT_V1,
    );
    expect(resolvedSecond).toEqual({
      status: "reanchored",
      startOffset: 2,
      endOffset: 3,
      exact: "a",
      score: 3,
    });

    const legacyEscaped = buildHighlightAnchor({
      snapshotId: SNAPSHOT_V1,
      plainText: "Use \\<tag> a a",
      startOffset: 11,
      endOffset: 12,
    });
    expect(legacyEscaped.ok).toBe(true);
    if (!legacyEscaped.ok) return;

    const projectedEscaped = projectMarkdownToReaderText("Use \\<tag> a a");
    expect(projectedEscaped.plainText).toBe("Use <tag> a a");
    expect(
      resolveHighlightAnchor(
        projectedEscaped.plainText,
        legacyEscaped.value,
        SNAPSHOT_V1,
      ),
    ).toEqual({
      status: "reanchored",
      startOffset: 10,
      endOffset: 11,
      exact: "a",
      score: 13,
    });
  });
});
