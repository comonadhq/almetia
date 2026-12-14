import { describe, expect, test } from "bun:test";
import { chunkMarkdown, type TextChunk } from "./chunker";

const TSVECTOR_MAX_POSITIONS = 16_383;

function wordsOf(text: string): readonly string[] {
  return text.split(/\s+/).filter((word) => word.length > 0);
}

function expectValidAnchors(
  chunks: readonly TextChunk[],
  normalized: string,
): void {
  chunks.forEach((chunk, index) => {
    expect(chunk.chunkIndex).toBe(index);
    expect(chunk.anchor.charStart).toBeGreaterThanOrEqual(0);
    expect(chunk.anchor.charStart).toBeLessThanOrEqual(chunk.anchor.charEnd);
    expect(chunk.anchor.charEnd).toBeLessThanOrEqual(normalized.length);
    expect(normalized.slice(chunk.anchor.charStart, chunk.anchor.charEnd)).toBe(
      chunk.content,
    );
  });
  for (let index = 1; index < chunks.length; index += 1) {
    const previous = chunks[index - 1];
    const current = chunks[index];
    if (previous === undefined || current === undefined) continue;
    expect(current.anchor.charEnd).toBeGreaterThan(previous.anchor.charEnd);
  }
}

function expectWholeWords(chunks: readonly TextChunk[], source: string): void {
  const sourceWords = new Set(wordsOf(source));
  for (const chunk of chunks) {
    for (const word of wordsOf(chunk.content)) {
      expect(sourceWords.has(word)).toBe(true);
    }
  }
}

function numberedWords(count: number, prefix: string): string {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${index.toString(36)}`,
  ).join(" ");
}

describe("chunkMarkdown", () => {
  test("repeats a word-aligned tail of at most 160 chars from chunk N in chunk N+1 so a boundary phrase stays intact", () => {
    const paragraphs = Array.from(
      { length: 6 },
      (_, index) => `${numberedWords(140, `p${index}w`)}.`,
    );
    paragraphs[2] = `${numberedWords(130, "p2w")} quick brown fox jumps.`;
    paragraphs[3] = `over the lazy dog ${numberedWords(130, "p3w")}.`;
    const markdown = paragraphs.join("\n\n");

    const chunks = chunkMarkdown(markdown);

    expect(chunks.length).toBeGreaterThan(2);
    expectValidAnchors(chunks, markdown);
    expectWholeWords(chunks, markdown);
    const boundaryPhrase = "quick brown fox jumps.\n\nover the lazy dog";
    const crossing = chunks.find((chunk) =>
      chunk.content.includes(boundaryPhrase),
    );
    expect(crossing).toBeDefined();
    expect(crossing?.chunkIndex).toBeGreaterThan(0);
    for (let index = 1; index < chunks.length; index += 1) {
      const previous = chunks[index - 1];
      const current = chunks[index];
      if (previous === undefined || current === undefined) continue;
      const overlap = previous.anchor.charEnd - current.anchor.charStart;
      expect(overlap).toBeGreaterThan(0);
      expect(overlap).toBeLessThanOrEqual(160);
      expect(current.content.length).toBeLessThanOrEqual(1200 + 160);
    }
  });

  test("keeps chunk zero free of overlap and starts every later chunk on a word boundary", () => {
    const markdown = Array.from({ length: 5 }, (_, index) =>
      numberedWords(180, `s${index}x`),
    ).join("\n\n");

    const chunks = chunkMarkdown(markdown);

    expect(chunks[0]?.anchor.charStart).toBe(0);
    for (const chunk of chunks.slice(1)) {
      const before = markdown[chunk.anchor.charStart - 1];
      expect(before === " " || before === "\n").toBe(true);
    }
  });

  test("disables overlap when overlapChars <= 0 and caps it at half of maxChars when overlapChars >= maxChars", () => {
    const markdown = Array.from({ length: 4 }, (_, index) =>
      numberedWords(60, `o${index}y`),
    ).join("\n\n");

    const noOverlap = chunkMarkdown(markdown, 400, 0);
    for (let index = 1; index < noOverlap.length; index += 1) {
      const previous = noOverlap[index - 1];
      const current = noOverlap[index];
      if (previous === undefined || current === undefined) continue;
      expect(current.anchor.charStart).toBeGreaterThan(previous.anchor.charEnd);
    }

    const huge = chunkMarkdown(markdown, 400, 5_000);
    expect(huge.length).toBeGreaterThan(1);
    for (const chunk of huge) {
      expect(chunk.content.length).toBeLessThanOrEqual(400 + 200);
    }
    expectValidAnchors(huge, markdown);
  });

  test("splits a 20,000-char single paragraph at whitespace into bounded chunks that cover text past char 12,000", () => {
    const paragraph = numberedWords(3_000, "t");
    expect(paragraph.length).toBeGreaterThan(12_000);

    const chunks = chunkMarkdown(paragraph);

    expect(chunks.length).toBeGreaterThan(10);
    expectValidAnchors(chunks, paragraph);
    expectWholeWords(chunks, paragraph);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(1200 + 160);
    }
    const lastWord = wordsOf(paragraph).at(-1);
    expect(chunks.at(-1)?.content.endsWith(lastWord ?? "missing")).toBe(true);
    expect(chunks.at(-1)?.anchor.charEnd).toBe(paragraph.length);
  });

  test("hard-cuts a whitespace-free run longer than maxChars with overlap and without breaking a surrogate pair", () => {
    const run = `${"a".repeat(1199)}😀${"b".repeat(1500)}`;

    const chunks = chunkMarkdown(run);

    expectValidAnchors(chunks, run);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.map((chunk) => chunk.content).join("")).toContain("😀");
    for (let index = 1; index < chunks.length; index += 1) {
      const previous = chunks[index - 1];
      const current = chunks[index];
      if (previous === undefined || current === undefined) continue;
      const overlap = previous.anchor.charEnd - current.anchor.charStart;
      expect(overlap).toBeGreaterThan(0);
      expect(overlap).toBeLessThanOrEqual(160);
    }
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(1200 + 160);
      expect(
        chunk.content.includes("\ud83d") && !chunk.content.includes("😀"),
      ).toBe(false);
    }
  });

  test("splits a 2 MiB single-line transcript into bounded chunks below the tsvector position cap", () => {
    const sentence =
      "speaker one says the transcript keeps going without any blank line at all ";
    const transcript = sentence
      .repeat(Math.ceil((2 * 1024 * 1024) / sentence.length))
      .trim();
    expect(transcript.length).toBeGreaterThanOrEqual(2 * 1024 * 1024 - 1);

    const chunks = chunkMarkdown(transcript);

    expect(chunks.length).toBeGreaterThan(1_700);
    let lastEnd = 0;
    chunks.forEach((chunk, index) => {
      expect(chunk.chunkIndex).toBe(index);
      expect(chunk.content.length).toBeLessThanOrEqual(1200 + 160);
      expect(wordsOf(chunk.content).length).toBeLessThan(
        TSVECTOR_MAX_POSITIONS,
      );
      expect(chunk.anchor.charEnd).toBeGreaterThan(lastEnd);
      expect(chunk.anchor.charStart).toBeLessThanOrEqual(lastEnd);
      lastEnd = chunk.anchor.charEnd;
    });
    expect(lastEnd).toBe(transcript.length);
  });

  test("keeps headings as chunk anchors and starts a new chunk at each heading", () => {
    const markdown = `# Alpha\n\nfirst body\n\n## Beta\n\nsecond body`;

    const chunks = chunkMarkdown(markdown);

    expect(chunks.map((chunk) => chunk.anchor.heading)).toEqual([
      "Alpha",
      "Beta",
    ]);
    expect(chunks[0]?.content).toBe("# Alpha\n\nfirst body");
    expect(chunks[1]?.content).toBe(
      "# Alpha\n\nfirst body\n\n## Beta\n\nsecond body",
    );
    expect(chunks[1]?.anchor.charStart).toBe(0);
  });

  test("returns no chunks for blank input", () => {
    expect(chunkMarkdown(" \r\n\n\t ")).toEqual([]);
  });
});
