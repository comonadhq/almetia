import {
  type CanonicalDocument,
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeBookKey,
  normalizeHighlightText,
} from "./canonical";

interface RawClipping {
  readonly title: string;
  readonly author: string | null;
  readonly kind: "highlight" | "note" | "bookmark";
  readonly locStart: number | null;
  readonly locEnd: number | null;
  readonly text: string;
  readonly addedAt: string | null;
}

function parseTitleAndAuthor(line: string): {
  title: string;
  author: string | null;
} {
  const cleaned = line.replace(/^\uFEFF/, "").trim();
  const match = /^(.*)\(([^()]+)\)\s*$/.exec(cleaned);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return { title: match[1].trim(), author: match[2].trim() };
  }
  return { title: cleaned, author: null };
}

function parseMetaLine(line: string): {
  kind: "highlight" | "note" | "bookmark";
  locStart: number | null;
  locEnd: number | null;
  addedAt: string | null;
} {
  const lower = line.toLowerCase();
  const kind: "highlight" | "note" | "bookmark" = lower.includes("your note")
    ? "note"
    : lower.includes("your bookmark")
      ? "bookmark"
      : "highlight";

  const locMatch = /location\s+(\d+)(?:-(\d+))?/i.exec(line);
  const locStart = locMatch?.[1] !== undefined ? Number(locMatch[1]) : null;
  const locEnd = locMatch?.[2] !== undefined ? Number(locMatch[2]) : locStart;

  const addedMatch = /added on\s+(.+)$/i.exec(line);
  const addedAt = addedMatch?.[1] !== undefined ? addedMatch[1].trim() : null;

  return { kind, locStart, locEnd, addedAt };
}

function rangesOverlap(
  aStart: number | null,
  aEnd: number | null,
  bStart: number | null,
  bEnd: number | null,
): boolean {
  if (aStart === null || bStart === null) return false;
  const aHi = aEnd ?? aStart;
  const bHi = bEnd ?? bStart;
  return aStart <= bHi && bStart <= aHi;
}

export function parseKindleClippings(rawText: string): CanonicalImportBatch {
  const blocks = rawText
    .replace(/\r\n/g, "\n")
    .split("==========")
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const parsedEntries: RawClipping[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const headerLine = lines[0];
    const metaLine = lines[1];
    if (headerLine === undefined || metaLine === undefined) continue;
    const { title, author } = parseTitleAndAuthor(headerLine);
    if (title.length === 0) continue;
    const meta = parseMetaLine(metaLine);
    const bodyText = normalizeHighlightText(lines.slice(2).join("\n"));
    if (meta.kind === "bookmark" || bodyText.length === 0) continue;

    parsedEntries.push({
      title,
      author,
      kind: meta.kind,
      locStart: meta.locStart,
      locEnd: meta.locEnd,
      text: bodyText,
      addedAt: meta.addedAt,
    });
  }

  const byBook = new Map<
    string,
    { title: string; author: string | null; entries: RawClipping[] }
  >();
  for (const entry of parsedEntries) {
    const key = normalizeBookKey(entry.title, entry.author);
    const existing = byBook.get(key);
    if (existing === undefined) {
      byBook.set(key, {
        title: entry.title,
        author: entry.author,
        entries: [entry],
      });
    } else {
      existing.entries.push(entry);
    }
  }

  const documents: CanonicalDocument[] = [];
  for (const [bookKey, group] of byBook.entries()) {
    const highlightsList: {
      text: string;
      note: string | null;
      locStart: number | null;
      locEnd: number | null;
      addedAt: string | null;
    }[] = [];

    const notesList: RawClipping[] = [];
    for (const entry of group.entries) {
      if (entry.kind === "note") {
        notesList.push(entry);
        continue;
      }
      // Deduplicate overlapping partial highlight edits by keeping the longer superset.
      const existingIdx = highlightsList.findIndex(
        (h) =>
          rangesOverlap(h.locStart, h.locEnd, entry.locStart, entry.locEnd) &&
          (entry.text.includes(h.text) || h.text.includes(entry.text)),
      );
      if (existingIdx !== -1) {
        const prev = highlightsList[existingIdx];
        if (prev !== undefined && entry.text.length >= prev.text.length) {
          highlightsList[existingIdx] = {
            text: entry.text,
            note: prev.note,
            locStart: entry.locStart,
            locEnd: entry.locEnd,
            addedAt: entry.addedAt ?? prev.addedAt,
          };
        }
      } else {
        highlightsList.push({
          text: entry.text,
          note: null,
          locStart: entry.locStart,
          locEnd: entry.locEnd,
          addedAt: entry.addedAt,
        });
      }
    }

    // Attach notes whose location falls within a highlight range.
    for (const note of notesList) {
      const match = highlightsList.find((h) =>
        rangesOverlap(h.locStart, h.locEnd, note.locStart, note.locEnd),
      );
      if (match !== undefined) {
        match.note =
          match.note === null ? note.text : `${match.note}\n${note.text}`;
      }
    }

    const seenHashes = new Set<string>();
    const canonicalHighlights: CanonicalHighlight[] = [];
    for (const h of highlightsList) {
      const locationStart = h.locStart !== null ? String(h.locStart) : null;
      const locationEnd = h.locEnd !== null ? String(h.locEnd) : null;
      const contentHash = computeHighlightHash(bookKey, h.text, locationStart);
      if (seenHashes.has(contentHash)) continue;
      seenHashes.add(contentHash);
      canonicalHighlights.push({
        externalId: null,
        text: h.text,
        note: h.note,
        color: null,
        locationStart,
        locationEnd,
        chapter: null,
        tags: [],
        contentHash,
        highlightedAt: h.addedAt,
      });
    }

    documents.push({
      externalId: bookKey,
      kind: "book",
      title: group.title,
      author: group.author,
      canonicalUrl: null,
      asin: null,
      readingStatus: "archived",
      brainStatus: "evergreen",
      htmlContent: null,
      tags: [],
      highlights: canonicalHighlights,
    });
  }

  return {
    sourceKind: "kindle_usb",
    sourceName: "Kindle My Clippings.txt",
    documents,
  };
}
