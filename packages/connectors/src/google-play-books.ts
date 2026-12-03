import { parseHTML } from "linkedom";
import { z } from "zod";
import {
  inflateZipEntry,
  MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  parseZipCentralDirectory,
} from "./attachments";
import {
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeBookKey,
  normalizeHighlightText,
} from "./canonical";
import { parseInstapaperExport } from "./instapaper";
import { parsePocketExport } from "./pocket";

export const MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES = 15 * 1024 * 1024;
const MAX_OOXML_ELEMENTS = 100_000;
const MAX_OOXML_DEPTH = 64;

function isStrictBase64(compact: string): boolean {
  if (compact.length === 0 || compact.length % 4 !== 0) return false;
  let bodyEnd = compact.length;
  if (compact.endsWith("==")) {
    bodyEnd -= 2;
  } else if (compact.endsWith("=")) {
    bodyEnd -= 1;
  }
  for (let i = 0; i < bodyEnd; i += 1) {
    const c = compact.charCodeAt(i);
    const valid =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 47;
    if (!valid) return false;
  }
  return true;
}

export const GooglePlayBooksFormatSchema = z.enum(["html", "markdown", "docx"]);
export type GooglePlayBooksFormat = z.infer<typeof GooglePlayBooksFormatSchema>;

export const GooglePlayBooksImportPayloadSchema = z
  .strictObject({
    format: GooglePlayBooksFormatSchema,
    filename: z.string().trim().min(1).max(255).optional(),
    contentText: z.string().optional(),
    contentBase64: z.string().optional(),
  })
  .refine(
    (value) =>
      value.format === "docx"
        ? typeof value.contentBase64 === "string" &&
          value.contentBase64.trim().length > 0
        : typeof value.contentText === "string",
    {
      message:
        "Provide contentBase64 for docx format or contentText for html/markdown format",
    },
  );
export type GooglePlayBooksImportPayload = z.infer<
  typeof GooglePlayBooksImportPayloadSchema
>;

interface ExtractedHighlightEntry {
  readonly text: string;
  readonly note: string | null;
  readonly chapter: string | null;
  readonly locationStart: string | null;
  readonly highlightedAt: string | null;
}

function cleanBookTitle(raw: string): string {
  const stripped = raw
    .replace(/^notes\s+from\s+/i, "")
    .replace(/^["“'‘]+|["”'’]+$/g, "")
    .trim();
  return stripped.length > 0 ? stripped : raw.trim();
}

function titleFromFilename(filename?: string): string {
  if (!filename) return "Google Play Books Notes";
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const withoutExt = base.replace(/\.[^.]+$/, "").trim();
  return cleanBookTitle(withoutExt) || "Google Play Books Notes";
}

function parseOptionalDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 6 || trimmed.length > 64) return null;
  if (!/\d{4}/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function buildPlayBooksBatch(
  title: string,
  author: string | null,
  rawEntries: readonly ExtractedHighlightEntry[],
): CanonicalImportBatch {
  const cleanedTitle = cleanBookTitle(title) || "Google Play Books Notes";
  const bookKey = `gpb:${normalizeBookKey(cleanedTitle, author)}`;
  const seenHashes = new Set<string>();
  const highlights: CanonicalHighlight[] = [];

  for (const entry of rawEntries) {
    const text = normalizeHighlightText(entry.text);
    if (text.length === 0) continue;
    const locationStart = entry.locationStart?.trim() || null;
    const contentHash = computeHighlightHash(bookKey, text, locationStart);
    if (seenHashes.has(contentHash)) continue;
    seenHashes.add(contentHash);
    highlights.push({
      externalId: null,
      text,
      note: entry.note?.trim() || null,
      color: "yellow",
      locationStart,
      locationEnd: null,
      chapter: entry.chapter?.trim() || null,
      tags: [],
      contentHash,
      highlightedAt: entry.highlightedAt,
    });
  }

  return {
    sourceKind: "google_play_books",
    sourceName: "Google Play Books",
    documents:
      highlights.length > 0
        ? [
            {
              externalId: bookKey,
              kind: "book",
              title: cleanedTitle.slice(0, 500),
              author: author?.trim() || null,
              canonicalUrl: null,
              asin: null,
              readingStatus: "archived",
              brainStatus: "evergreen",
              htmlContent: null,
              tags: [],
              highlights,
            },
          ]
        : [],
  };
}

function extractEntryFromCellLines(
  lines: readonly string[],
  pageCell: string | null,
  chapter: string | null,
): ExtractedHighlightEntry | null {
  const cleaned = lines
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
  const first = cleaned[0];
  if (first === undefined) return null;

  let highlightedAt: string | null = null;
  const noteParts: string[] = [];
  for (let i = 1; i < cleaned.length; i += 1) {
    const line = cleaned[i];
    if (line === undefined) continue;
    const iso = parseOptionalDate(line);
    if (iso !== null && highlightedAt === null) {
      highlightedAt = iso;
      continue;
    }
    noteParts.push(line.replace(/^note:\s*/i, ""));
  }

  const pageRaw = pageCell?.replace(/\s+/g, " ").trim() ?? "";
  const locationStart =
    pageRaw.length > 0
      ? /^\d+$/.test(pageRaw)
        ? `Page ${pageRaw}`
        : pageRaw.slice(0, 128)
      : null;

  return {
    text: first,
    note: noteParts.length > 0 ? noteParts.join("\n") : null,
    chapter,
    locationStart,
    highlightedAt,
  };
}

interface HtmlNodeLike {
  readonly nodeType: number;
  readonly nodeName?: string;
  readonly nodeValue?: string | null;
  readonly childNodes?: Iterable<HtmlNodeLike>;
}

function extractHtmlTextWithBreaks(root: HtmlNodeLike): string {
  const parts: string[] = [];
  const stack: HtmlNodeLike[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue);
      continue;
    }
    if (node.nodeType === 1 && node.nodeName?.toLowerCase() === "br") {
      parts.push(" ");
      continue;
    }
    if (node.childNodes !== undefined) {
      const children: HtmlNodeLike[] = [];
      for (const child of node.childNodes) {
        children.push(child);
      }
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

export function parseGooglePlayBooksHtml(
  html: string,
  filename?: string,
): CanonicalImportBatch {
  const { document: doc } = parseHTML(html);
  const h1Text = (doc.querySelector("h1")?.textContent ?? "").trim();
  const titleTag = (doc.querySelector("title")?.textContent ?? "").trim();
  const title = h1Text || titleTag || titleFromFilename(filename);

  let author: string | null = null;
  let currentChapter: string | null = null;
  const entries: ExtractedHighlightEntry[] = [];

  const body = doc.body ?? doc.documentElement;
  if (body !== null) {
    for (const child of body.children) {
      const tag = child.tagName.toLowerCase();
      if (tag === "h1") continue;
      if (tag === "h2" || tag === "h3") {
        const heading = (child.textContent ?? "").replace(/\s+/g, " ").trim();
        if (heading.length > 0) currentChapter = heading;
        continue;
      }
      if (
        tag === "p" &&
        author === null &&
        entries.length === 0 &&
        currentChapter === null
      ) {
        const candidate = (child.textContent ?? "")
          .replace(/^by\s+/i, "")
          .replace(/\s+/g, " ")
          .trim();
        if (candidate.length > 0 && candidate.length <= 160) {
          author = candidate;
          continue;
        }
      }
      if (tag === "table") {
        const rows = child.querySelectorAll("tr");
        for (const row of rows) {
          if (row.closest("thead") !== null) continue;
          const cells = [...row.querySelectorAll("td, th")];
          if (cells.every((cell) => cell.tagName.toLowerCase() === "th")) {
            continue;
          }
          const mainCell = cells[0];
          if (mainCell === undefined) continue;
          const paragraphs: string[] = [];
          for (const p of mainCell.querySelectorAll("p")) {
            const pText = extractHtmlTextWithBreaks(p);
            if (pText.length > 0) paragraphs.push(pText);
          }
          const lines =
            paragraphs.length > 0
              ? paragraphs
              : [extractHtmlTextWithBreaks(mainCell)].filter(
                  (t) => t.length > 0,
                );
          const pageCell = cells[1]?.textContent ?? null;
          const entry = extractEntryFromCellLines(
            lines,
            pageCell,
            currentChapter,
          );
          if (entry !== null) entries.push(entry);
        }
        continue;
      }
      if (tag === "blockquote") {
        const text = extractHtmlTextWithBreaks(child);
        if (text.length > 0) {
          entries.push({
            text,
            note: null,
            chapter: currentChapter,
            locationStart: null,
            highlightedAt: null,
          });
        }
      }
    }
  }

  return buildPlayBooksBatch(title, author, entries);
}

function splitMarkdownTableRow(line: string): string[] | null {
  if (!line.startsWith("|")) return null;
  const rawCells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      rawCells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  rawCells.push(current.trim());
  if (rawCells[0] === "") rawCells.shift();
  if (rawCells[rawCells.length - 1] === "") rawCells.pop();
  return rawCells.length > 0 ? rawCells : null;
}

function isMarkdownTableSeparator(cells: readonly string[]): boolean {
  return (
    cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()))
  );
}

function cleanMarkdownCellText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseGooglePlayBooksMarkdown(
  markdown: string,
  filename?: string,
): CanonicalImportBatch {
  const lines = markdown
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n");
  let title = titleFromFilename(filename);
  let author: string | null = null;
  let currentChapter: string | null = null;
  const entries: ExtractedHighlightEntry[] = [];

  let quoteLines: string[] = [];
  let noteLines: string[] = [];
  let pendingLocation: string | null = null;
  let pendingDate: string | null = null;

  const flushQuote = () => {
    const text = quoteLines.join(" ").trim();
    if (text.length > 0) {
      entries.push({
        text,
        note: noteLines.length > 0 ? noteLines.join("\n").trim() : null,
        chapter: currentChapter,
        locationStart: pendingLocation,
        highlightedAt: pendingDate,
      });
    }
    quoteLines = [];
    noteLines = [];
    pendingLocation = null;
    pendingDate = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx] ?? "";
    const line = rawLine.trim();
    if (line.length === 0) {
      flushQuote();
      continue;
    }
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1?.[1]) {
      flushQuote();
      title = cleanBookTitle(h1[1]);
      continue;
    }
    const h2 = /^#{2,3}\s+(.+)$/.exec(line);
    if (h2?.[1]) {
      flushQuote();
      currentChapter = h2[1].trim();
      continue;
    }
    if (line.startsWith("|")) {
      flushQuote();
      const cells = splitMarkdownTableRow(line);
      if (cells === null || isMarkdownTableSeparator(cells)) {
        continue;
      }
      const nextCells = splitMarkdownTableRow((lines[idx + 1] ?? "").trim());
      if (nextCells !== null && isMarkdownTableSeparator(nextCells)) {
        continue;
      }
      const mainCell = cells[0] ?? "";
      const mainLines = mainCell
        .split(/<br\s*\/?>/gi)
        .map((part) => cleanMarkdownCellText(part))
        .filter((part) => part.length > 0);
      const pageCell =
        cells[1] !== undefined ? cleanMarkdownCellText(cells[1]) : null;
      const entry = extractEntryFromCellLines(
        mainLines,
        pageCell,
        currentChapter,
      );
      if (entry !== null) {
        entries.push(entry);
      }
      continue;
    }
    if (
      author === null &&
      entries.length === 0 &&
      quoteLines.length === 0 &&
      currentChapter === null
    ) {
      if (
        !line.startsWith(">") &&
        !line.startsWith("-") &&
        !line.startsWith("*") &&
        !line.startsWith("|") &&
        !line.startsWith("#") &&
        !/^https?:\/\//i.test(line)
      ) {
        const candidate = line.replace(/^by\s+/iu, "").trim();
        if (
          candidate.length >= 2 &&
          candidate.length <= 160 &&
          /^[\p{L}\p{M}\p{N} .,'’‘&()-]+$/u.test(candidate)
        ) {
          author = candidate;
          continue;
        }
      }
    }
    if (line.startsWith(">")) {
      const body = line.replace(/^>\s?/, "").trim();
      if (body.length === 0) continue;
      if (/^note:\s*/i.test(body)) {
        noteLines.push(body.replace(/^note:\s*/i, "").trim());
      } else if (/^page\s+\S+/i.test(body)) {
        pendingLocation = body.slice(0, 128);
      } else {
        const iso = parseOptionalDate(body);
        if (iso !== null && quoteLines.length > 0 && pendingDate === null) {
          pendingDate = iso;
        } else {
          quoteLines.push(body);
        }
      }
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet?.[1]) {
      flushQuote();
      entries.push({
        text: bullet[1].trim(),
        note: null,
        chapter: currentChapter,
        locationStart: null,
        highlightedAt: null,
      });
    }
  }
  flushQuote();

  return buildPlayBooksBatch(title, author, entries);
}

export function decodeStrictBase64(raw: string): Buffer {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length === 0) {
    throw new Error("Empty base64 DOCX payload");
  }
  const maxEncodedChars =
    Math.ceil((MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES * 4) / 3) + 4;
  if (compact.length > maxEncodedChars) {
    throw new Error("DOCX payload exceeds 15 MB raw byte limit");
  }
  if (!isStrictBase64(compact)) {
    throw new Error("Invalid base64 encoding for DOCX payload");
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.length > MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES) {
    throw new Error("DOCX payload exceeds 15 MB raw byte limit");
  }
  return buf;
}

function findXmlTagEnd(xml: string, startIndex: number): number {
  let quote = 0;
  for (let i = startIndex; i < xml.length; i += 1) {
    const ch = xml.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      continue;
    }
    if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    }
  }
  return -1;
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]+)|#(\d+));/g,
    (match, named?: string, hex?: string, dec?: string) => {
      if (named !== undefined) {
        return XML_NAMED_ENTITIES[named] ?? match;
      }
      const codePoint =
        hex !== undefined
          ? Number.parseInt(hex, 16)
          : dec !== undefined
            ? Number.parseInt(dec, 10)
            : Number.NaN;
      if (Number.isNaN(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return match;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function parseOoxmlDocument(
  xml: string,
  filename?: string,
): CanonicalImportBatch {
  if (/<!DOCTYPE\b/i.test(xml) || /<!ENTITY\b/i.test(xml)) {
    throw new Error("Unsupported DOCTYPE or ENTITY declaration in DOCX XML");
  }

  let title = titleFromFilename(filename);
  let titleCaptured = false;
  let author: string | null = null;
  let currentChapter: string | null = null;
  const entries: ExtractedHighlightEntry[] = [];

  let elementCount = 0;
  let depth = 0;
  let bodyDepth = 0;
  let tableDepth = 0;
  let rowDepth = 0;
  let cellDepth = 0;
  let paragraphDepth = 0;
  let textDepth = 0;
  const hasExplicitBody =
    xml.includes("<w:body>") || /<w:body\s[^>]*[^/]>/.test(xml);

  let currentRowCells: string[][] = [];
  let currentCellLines: string[] = [];
  let currentParagraphParts: string[] = [];
  let currentParagraphStyle = "";

  const len = xml.length;
  let pos = 0;
  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;
    if (textDepth > 0 && lt > pos && (!hasExplicitBody || bodyDepth > 0)) {
      currentParagraphParts.push(decodeXmlEntities(xml.slice(pos, lt)));
    }
    if (xml.startsWith("<!--", lt)) {
      const commentEnd = xml.indexOf("-->", lt + 4);
      pos = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const cdataEnd = xml.indexOf("]]>", lt + 9);
      const end = cdataEnd === -1 ? len : cdataEnd;
      if (textDepth > 0 && (!hasExplicitBody || bodyDepth > 0)) {
        currentParagraphParts.push(xml.slice(lt + 9, end));
      }
      pos = cdataEnd === -1 ? len : cdataEnd + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const piEnd = xml.indexOf("?>", lt + 2);
      pos = piEnd === -1 ? len : piEnd + 2;
      continue;
    }
    const gt = findXmlTagEnd(xml, lt + 1);
    if (gt === -1) break;
    pos = gt + 1;

    const tagBody = xml.slice(lt + 1, gt).trim();
    if (tagBody.length === 0 || tagBody.startsWith("!")) continue;
    const isClosing = tagBody.startsWith("/");
    const selfClosing = !isClosing && tagBody.endsWith("/");
    const nameStart = isClosing ? 1 : 0;
    let nameEnd = nameStart;
    while (nameEnd < tagBody.length) {
      const ch = tagBody.charCodeAt(nameEnd);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) break;
      nameEnd += 1;
    }
    const tagName = tagBody.slice(nameStart, nameEnd);
    if (!/^[A-Za-z_][\w:.-]*$/.test(tagName)) continue;

    if (isClosing) {
      depth = Math.max(0, depth - 1);
      if (tagName === "w:body") {
        bodyDepth = Math.max(0, bodyDepth - 1);
      } else if (tagName === "w:t") {
        textDepth = Math.max(0, textDepth - 1);
      } else if (tagName === "w:p") {
        if (paragraphDepth === 1 && (!hasExplicitBody || bodyDepth > 0)) {
          const text = currentParagraphParts
            .join("")
            .replace(/\s+/g, " ")
            .trim();
          if (text.length > 0) {
            if (tableDepth > 0 && cellDepth > 0) {
              currentCellLines.push(text);
            } else if (tableDepth === 0) {
              const style = currentParagraphStyle.toLowerCase();
              if (
                !titleCaptured &&
                (style === "title" ||
                  style === "heading1" ||
                  /^notes\s+from\s+/i.test(text))
              ) {
                title = cleanBookTitle(text);
                titleCaptured = true;
              } else if (style.startsWith("heading")) {
                currentChapter = text;
              } else if (
                author === null &&
                entries.length === 0 &&
                currentChapter === null &&
                text.length <= 160
              ) {
                author = text.replace(/^by\s+/i, "").trim();
              }
            }
          }
          currentParagraphParts = [];
          currentParagraphStyle = "";
        }
        paragraphDepth = Math.max(0, paragraphDepth - 1);
      } else if (tagName === "w:tc") {
        if (cellDepth === 1 && rowDepth === 1) {
          currentRowCells.push(currentCellLines);
          currentCellLines = [];
        }
        cellDepth = Math.max(0, cellDepth - 1);
      } else if (tagName === "w:tr") {
        if (rowDepth === 1 && tableDepth === 1) {
          const mainLines = currentRowCells[0];
          if (mainLines !== undefined && mainLines.length > 0) {
            const pageCell = currentRowCells[1]?.join(" ") ?? null;
            const entry = extractEntryFromCellLines(
              mainLines,
              pageCell,
              currentChapter,
            );
            if (entry !== null) entries.push(entry);
          }
          currentRowCells = [];
        }
        rowDepth = Math.max(0, rowDepth - 1);
      } else if (tagName === "w:tbl") {
        tableDepth = Math.max(0, tableDepth - 1);
      }
      continue;
    }

    elementCount += 1;
    if (elementCount > MAX_OOXML_ELEMENTS) {
      throw new Error("DOCX XML exceeds maximum element limit");
    }
    if (!selfClosing) {
      depth += 1;
      if (depth > MAX_OOXML_DEPTH) {
        throw new Error("DOCX XML exceeds maximum nesting depth");
      }
    }

    if (tagName === "w:pStyle" && paragraphDepth === 1) {
      const styleMatch = /\bw:val=(?:"([^"]+)"|'([^']+)')/.exec(tagBody);
      const val = styleMatch?.[1] ?? styleMatch?.[2];
      if (val !== undefined) {
        currentParagraphStyle = decodeXmlEntities(val);
      }
      continue;
    }

    if (
      paragraphDepth === 1 &&
      (!hasExplicitBody || bodyDepth > 0) &&
      (tagName === "w:br" || tagName === "w:cr" || tagName === "w:tab")
    ) {
      currentParagraphParts.push(" ");
      continue;
    }

    if (selfClosing) continue;

    if (tagName === "w:body") {
      bodyDepth += 1;
    } else if (tagName === "w:tbl" && (!hasExplicitBody || bodyDepth > 0)) {
      tableDepth += 1;
    } else if (tagName === "w:tr" && tableDepth === 1) {
      rowDepth += 1;
      if (rowDepth === 1) currentRowCells = [];
    } else if (tagName === "w:tc" && rowDepth === 1) {
      cellDepth += 1;
      if (cellDepth === 1) currentCellLines = [];
    } else if (tagName === "w:p" && (!hasExplicitBody || bodyDepth > 0)) {
      paragraphDepth += 1;
      if (paragraphDepth === 1) {
        currentParagraphParts = [];
        currentParagraphStyle = "";
      }
    } else if (tagName === "w:t" && paragraphDepth === 1) {
      textDepth += 1;
    }
  }

  return buildPlayBooksBatch(title, author, entries);
}

export function parseGooglePlayBooksDocx(
  bytes: Uint8Array,
  filename?: string,
): CanonicalImportBatch {
  const buf = Buffer.from(bytes);
  if (buf.length > MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES) {
    throw new Error("DOCX payload exceeds 15 MB raw byte limit");
  }
  const cd = parseZipCentralDirectory(buf);
  if (!cd.ok) {
    throw new Error(cd.message.replace(/^EPUB/, "DOCX"));
  }
  const docEntry = cd.entries.find((e) => e.name === "word/document.xml");
  if (docEntry === undefined) {
    throw new Error("DOCX archive is missing word/document.xml");
  }
  const inflated = inflateZipEntry(
    buf,
    docEntry,
    MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  );
  if (!inflated.ok) {
    throw new Error(inflated.message.replace(/^EPUB/, "DOCX"));
  }
  const xml = inflated.data.toString("utf8");
  return parseOoxmlDocument(xml, filename);
}

export function parseGooglePlayBooksExport(raw: unknown): CanonicalImportBatch {
  const payload = GooglePlayBooksImportPayloadSchema.parse(raw);
  switch (payload.format) {
    case "html":
      return parseGooglePlayBooksHtml(
        payload.contentText ?? "",
        payload.filename,
      );
    case "markdown":
      return parseGooglePlayBooksMarkdown(
        payload.contentText ?? "",
        payload.filename,
      );
    case "docx":
      return parseGooglePlayBooksDocx(
        decodeStrictBase64(payload.contentBase64 ?? ""),
        payload.filename,
      );
    default: {
      const exhaustive: never = payload.format;
      return exhaustive;
    }
  }
}

export type AdapterExportInput =
  | ({ readonly adapter: "google_play_books" } & GooglePlayBooksImportPayload)
  | {
      readonly adapter: "pocket";
      readonly format: "html" | "csv";
      readonly contentText: string;
    }
  | {
      readonly adapter: "instapaper";
      readonly format: "csv" | "html";
      readonly contentText: string;
    };

export function parseAdapterExport(
  input: AdapterExportInput,
): CanonicalImportBatch {
  switch (input.adapter) {
    case "google_play_books": {
      const { adapter: _adapter, ...rest } = input;
      return parseGooglePlayBooksExport(rest);
    }
    case "pocket":
      return parsePocketExport({
        format: input.format,
        contentText: input.contentText,
      });
    case "instapaper":
      return parseInstapaperExport({
        format: input.format,
        contentText: input.contentText,
      });
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}
