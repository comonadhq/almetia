import { posix as posixPath } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { DocumentKind } from "@almetia/schemas";
import { DOMParser } from "linkedom";
import { htmlToCleanMarkdown } from "./newsletter";

export const MAX_EMAIL_ATTACHMENTS = 5 as const;
export const MAX_EMAIL_ATTACHMENT_WIRE_BYTES = 10 * 1024 * 1024;
export const MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES = 20 * 1024 * 1024;
export const MAX_EPUB_ENTRIES = 500 as const;
export const MAX_EPUB_ENTRY_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_PAGES = 500 as const;
export const MAX_PDF_OBJECTS = 10_000 as const;

export type SupportedAttachmentFormat =
  "html" | "markdown" | "text" | "pdf" | "epub";

export interface EmailAttachmentInput {
  readonly filename: string;
  readonly contentType?: string | null | undefined;
  readonly bytes: Uint8Array;
}

export interface ExtractedAttachmentDocument {
  readonly ok: true;
  readonly format: SupportedAttachmentFormat;
  readonly documentKind: DocumentKind;
  readonly title: string;
  readonly author: string | null;
  readonly markdownBody: string;
  readonly wordCount: number;
}

export type AttachmentFailureCode =
  | "unsupported_format"
  | "too_large"
  | "bomb_detected"
  | "path_traversal"
  | "corrupt"
  | "empty";

export interface FailedAttachmentExtraction {
  readonly ok: false;
  readonly code: AttachmentFailureCode;
  readonly message: string;
}

export type AttachmentExtractionResult =
  ExtractedAttachmentDocument | FailedAttachmentExtraction;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).filter((w) => w.length > 0).length;
}

function stripFilenameExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const cleaned = base.replace(/\.[^.]+$/, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 300) : "Untitled attachment";
}

function normalizePlainText(raw: string): string {
  return raw
    .replace(/\0/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
}

export function detectAttachmentFormat(
  filename: string,
  contentType?: string | null,
): SupportedAttachmentFormat | null {
  const lowerName = filename.trim().toLowerCase();
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  if (lowerName.endsWith(".pdf") || mime === "application/pdf") {
    return "pdf";
  }
  if (
    lowerName.endsWith(".epub") ||
    mime === "application/epub+zip" ||
    mime === "application/epub"
  ) {
    return "epub";
  }
  if (
    lowerName.endsWith(".html") ||
    lowerName.endsWith(".htm") ||
    mime === "text/html" ||
    mime === "application/xhtml+xml"
  ) {
    return "html";
  }
  if (
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".markdown") ||
    mime === "text/markdown" ||
    mime === "text/x-markdown"
  ) {
    return "markdown";
  }
  if (lowerName.endsWith(".txt") || mime === "text/plain") {
    return "text";
  }
  return null;
}

function isZlibRangeError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  if (typeof error === "object" && error !== null) {
    const code = Reflect.get(error, "code");
    if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
      return true;
    }
    const msg = Reflect.get(error, "message");
    if (
      typeof msg === "string" &&
      /maxOutputLength|Cannot create a Buffer larger|range/i.test(msg)
    ) {
      return true;
    }
  }
  return false;
}

function extractHtmlTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const raw = match?.[1]?.replace(/\s+/g, " ").trim();
  return raw && raw.length > 0 ? raw.slice(0, 300) : null;
}

function decodePdfLiteralString(
  src: string,
  startIndex: number,
): {
  readonly text: string;
  readonly nextIndex: number;
} {
  let out = "";
  let depth = 1;
  let i = startIndex + 1;

  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === undefined) break;
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) {
        i += 1;
        break;
      }
      if (next === "\r" && src[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (next === "\n" || next === "\r") {
        i += 2;
        continue;
      }
      if (next === "n") {
        out += "\n";
        i += 2;
        continue;
      }
      if (next === "r") {
        out += "\r";
        i += 2;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i += 2;
        continue;
      }
      if (next === "b") {
        out += "\b";
        i += 2;
        continue;
      }
      if (next === "f") {
        out += "\f";
        i += 2;
        continue;
      }
      if (next === "(" || next === ")" || next === "\\") {
        out += next;
        i += 2;
        continue;
      }
      if (next >= "0" && next <= "7") {
        let oct = next;
        let step = 2;
        while (step < 4) {
          const d = src[i + step];
          if (d !== undefined && d >= "0" && d <= "7") {
            oct += d;
            step += 1;
          } else {
            break;
          }
        }
        out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth > 0) out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return { text: out, nextIndex: i };
}

function decodePdfHexString(hexRaw: string): string {
  const cleaned = hexRaw.replace(/\s+/g, "");
  if (cleaned.length === 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) return "";
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
      out += String.fromCharCode(code);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function extractTextFromPdfContentStream(streamText: string): string {
  const lines: string[] = [];
  let inText = false;
  let currentLine = "";
  let i = 0;

  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, " ").trim();
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
    currentLine = "";
  };

  while (i < streamText.length) {
    const ch = streamText[i];
    if (ch === undefined) break;

    if (ch === "%") {
      const nl = streamText.indexOf("\n", i);
      i = nl === -1 ? streamText.length : nl + 1;
      continue;
    }

    if (!inText) {
      if (
        ch === "B" &&
        streamText[i + 1] === "T" &&
        (i === 0 || /\s/.test(streamText[i - 1] ?? "")) &&
        (i + 2 >= streamText.length || /\s/.test(streamText[i + 2] ?? ""))
      ) {
        inText = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (
      ch === "E" &&
      streamText[i + 1] === "T" &&
      (i === 0 || /\s/.test(streamText[i - 1] ?? "")) &&
      (i + 2 >= streamText.length || /\s/.test(streamText[i + 2] ?? ""))
    ) {
      flushLine();
      inText = false;
      i += 2;
      continue;
    }

    if (ch === "(") {
      const decoded = decodePdfLiteralString(streamText, i);
      currentLine += decoded.text;
      i = decoded.nextIndex;
      continue;
    }

    if (ch === "<" && streamText[i + 1] !== "<") {
      const close = streamText.indexOf(">", i + 1);
      if (close !== -1) {
        currentLine += decodePdfHexString(streamText.slice(i + 1, close));
        i = close + 1;
        continue;
      }
    }

    if (ch === "[") {
      i += 1;
      while (i < streamText.length && streamText[i] !== "]") {
        const inner = streamText[i];
        if (inner === "(") {
          const decoded = decodePdfLiteralString(streamText, i);
          currentLine += decoded.text;
          i = decoded.nextIndex;
        } else if (inner === "<" && streamText[i + 1] !== "<") {
          const close = streamText.indexOf(">", i + 1);
          if (close === -1) break;
          currentLine += decodePdfHexString(streamText.slice(i + 1, close));
          i = close + 1;
        } else if (
          inner === "-" ||
          inner === "+" ||
          (inner !== undefined && inner >= "0" && inner <= "9")
        ) {
          let end = i + 1;
          while (
            end < streamText.length &&
            /[0-9.]/.test(streamText[end] ?? "")
          ) {
            end += 1;
          }
          const num = Number.parseFloat(streamText.slice(i, end));
          if (
            Number.isFinite(num) &&
            num < -120 &&
            !currentLine.endsWith(" ")
          ) {
            currentLine += " ";
          }
          i = end;
        } else {
          i += 1;
        }
      }
      if (streamText[i] === "]") i += 1;
      continue;
    }

    if (
      (ch === "T" &&
        (streamText[i + 1] === "*" ||
          streamText[i + 1] === "d" ||
          streamText[i + 1] === "D" ||
          streamText[i + 1] === "m")) ||
      ch === "'"
    ) {
      const prev = streamText[i - 1];
      const step = ch === "'" ? 1 : 2;
      const next = streamText[i + step];
      if (
        (i === 0 || /[\s)\]>]/.test(prev ?? "")) &&
        (next === undefined || /[\s([<]/.test(next))
      ) {
        flushLine();
        i += step;
        continue;
      }
    }

    i += 1;
  }

  flushLine();
  return lines.join("\n");
}

function extractPdfAttachment(
  bytes: Uint8Array,
  filename: string,
): AttachmentExtractionResult {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin = buf.toString("latin1");
  const headerIdx = latin.indexOf("%PDF-");
  if (headerIdx === -1 || headerIdx > 1024) {
    return {
      ok: false,
      code: "corrupt",
      message: "Invalid PDF header",
    };
  }

  if (/\/Encrypt\b/.test(latin)) {
    return {
      ok: false,
      code: "corrupt",
      message: "Encrypted PDF attachments are not supported",
    };
  }

  let objectCount = 0;
  const objRegex = /\b\d+\s+\d+\s+obj\b/g;
  while (objRegex.exec(latin) !== null) {
    objectCount += 1;
    if (objectCount > MAX_PDF_OBJECTS) {
      return {
        ok: false,
        code: "bomb_detected",
        message: `PDF exceeds maximum of ${String(MAX_PDF_OBJECTS)} objects`,
      };
    }
  }

  let pageCount = 0;
  const pageRegex = /\/Type\s*\/Page(?![a-zA-Z0-9_])/g;
  while (pageRegex.exec(latin) !== null) {
    pageCount += 1;
    if (pageCount > MAX_PDF_PAGES) {
      return {
        ok: false,
        code: "bomb_detected",
        message: `PDF exceeds maximum of ${String(MAX_PDF_PAGES)} pages`,
      };
    }
  }

  let totalDecompressed = 0;
  const extractedSections: string[] = [];
  const streamTokenRe = /\bstream(?:\r\n|\n)/g;
  let match: RegExpExecArray | null = streamTokenRe.exec(latin);

  while (match !== null) {
    const streamStart = match.index + match[0].length;
    const dictWindowStart = Math.max(0, match.index - 2048);
    const dictSlice = latin.slice(dictWindowStart, match.index);
    const lastDictStart = dictSlice.lastIndexOf("<<");
    const dictText =
      lastDictStart === -1 ? dictSlice : dictSlice.slice(lastDictStart);

    const directLengthMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dictText);
    let streamEnd = -1;
    if (directLengthMatch?.[1] !== undefined) {
      const declaredLen = Number.parseInt(directLengthMatch[1], 10);
      if (
        Number.isFinite(declaredLen) &&
        declaredLen >= 0 &&
        streamStart + declaredLen <= buf.length
      ) {
        streamEnd = streamStart + declaredLen;
      }
    }
    if (streamEnd === -1) {
      const endMarker = latin.indexOf("endstream", streamStart);
      if (endMarker === -1) break;
      streamEnd = endMarker;
      if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0a) {
        streamEnd -= 1;
      }
      if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0d) {
        streamEnd -= 1;
      }
    }

    const rawStream = buf.subarray(streamStart, streamEnd);
    const isFlate = /\/FlateDecode\b/.test(dictText);
    const remainingBudget =
      MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES - totalDecompressed;
    if (remainingBudget <= 0) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF decompressed content exceeds 20 MB limit",
      };
    }

    let decodedBuf: Buffer | null = null;
    if (isFlate) {
      try {
        decodedBuf = inflateSync(rawStream, {
          maxOutputLength: remainingBudget,
        });
      } catch (err) {
        if (isZlibRangeError(err)) {
          return {
            ok: false,
            code: "bomb_detected",
            message: "PDF decompressed content exceeds 20 MB limit",
          };
        }
        try {
          decodedBuf = inflateRawSync(rawStream, {
            maxOutputLength: remainingBudget,
          });
        } catch (rawErr) {
          if (isZlibRangeError(rawErr)) {
            return {
              ok: false,
              code: "bomb_detected",
              message: "PDF decompressed content exceeds 20 MB limit",
            };
          }
          decodedBuf = null;
        }
      }
    } else if (!/\/Filter\b/.test(dictText)) {
      if (rawStream.length > remainingBudget) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF content exceeds 20 MB limit",
        };
      }
      decodedBuf = Buffer.from(rawStream);
    }

    if (decodedBuf !== null) {
      totalDecompressed += decodedBuf.length;
      if (totalDecompressed > MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF decompressed content exceeds 20 MB limit",
        };
      }
      const streamStr = decodedBuf.toString("latin1");
      if (streamStr.includes("BT")) {
        const text = extractTextFromPdfContentStream(streamStr);
        if (text.length > 0) {
          extractedSections.push(text);
        }
      }
    }

    streamTokenRe.lastIndex = Math.max(
      streamEnd,
      match.index + match[0].length,
    );
    match = streamTokenRe.exec(latin);
  }

  const markdownBody = normalizePlainText(extractedSections.join("\n\n"));
  if (markdownBody.length === 0) {
    return {
      ok: false,
      code: "empty",
      message: "No extractable text found in PDF attachment",
    };
  }

  const titleMatch = /\/Title\s*\(([^)]{1,300})\)/.exec(latin);
  const title = titleMatch?.[1]?.trim() || stripFilenameExtension(filename);

  return {
    ok: true,
    format: "pdf",
    documentKind: "pdf",
    title,
    author: null,
    markdownBody,
    wordCount: countWords(markdownBody),
  };
}

interface ZipCentralEntry {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function isSafeArchiveEntryPath(rawPath: string): boolean {
  if (rawPath.length === 0 || rawPath.includes("\0")) return false;
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(rawPath)) return false;
  if (rawPath.includes("\\")) return false;
  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (seg === "..") return false;
  }
  return true;
}

function parseZipCentralDirectory(
  buf: Buffer,
):
  | { readonly ok: true; readonly entries: readonly ZipCentralEntry[] }
  | FailedAttachmentExtraction {
  const minEocd = 22;
  if (buf.length < minEocd) {
    return { ok: false, code: "corrupt", message: "EPUB archive is truncated" };
  }

  const searchStart = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - minEocd; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    return {
      ok: false,
      code: "corrupt",
      message: "EPUB ZIP end-of-central-directory record not found",
    };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    return {
      ok: false,
      code: "bomb_detected",
      message: "ZIP64 EPUB archives are not supported",
    };
  }
  if (totalEntries > MAX_EPUB_ENTRIES) {
    return {
      ok: false,
      code: "bomb_detected",
      message: `EPUB exceeds maximum of ${String(MAX_EPUB_ENTRIES)} archive entries`,
    };
  }
  if (cdOffset + cdSize > buf.length) {
    return {
      ok: false,
      code: "corrupt",
      message: "EPUB central directory exceeds archive bounds",
    };
  }

  const entries: ZipCentralEntry[] = [];
  let declaredTotal = 0;
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      return {
        ok: false,
        code: "corrupt",
        message: "Truncated EPUB central directory entry",
      };
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      return {
        ok: false,
        code: "corrupt",
        message: "Invalid EPUB central directory signature",
      };
    }

    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) {
      return {
        ok: false,
        code: "corrupt",
        message: "EPUB central directory header overflows bounds",
      };
    }

    const name = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    if (!isSafeArchiveEntryPath(name)) {
      return {
        ok: false,
        code: "path_traversal",
        message: `Unsafe EPUB archive entry path: ${name}`,
      };
    }
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      uncompressedSize > MAX_EPUB_ENTRY_BYTES
    ) {
      return {
        ok: false,
        code: "bomb_detected",
        message: `EPUB entry exceeds ${String(MAX_EPUB_ENTRY_BYTES)} byte limit`,
      };
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB declared decompressed size exceeds 20 MB limit",
      };
    }

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = headerEnd;
  }

  return { ok: true, entries };
}

function inflateZipEntry(
  buf: Buffer,
  entry: ZipCentralEntry,
  remainingBudget: number,
): { readonly ok: true; readonly data: Buffer } | FailedAttachmentExtraction {
  const limit = Math.min(MAX_EPUB_ENTRY_BYTES, remainingBudget);
  if (limit <= 0) {
    return {
      ok: false,
      code: "bomb_detected",
      message: "EPUB decompressed size exceeds 20 MB limit",
    };
  }
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) {
    return {
      ok: false,
      code: "corrupt",
      message: "Invalid EPUB local file header",
    };
  }
  const localNameLen = buf.readUInt16LE(offset + 26);
  const localExtraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    return {
      ok: false,
      code: "corrupt",
      message: "EPUB entry payload overflows archive bounds",
    };
  }
  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    if (slice.length > limit) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB entry exceeds decompressed limit",
      };
    }
    return { ok: true, data: Buffer.from(slice) };
  }
  if (entry.compressionMethod === 8) {
    try {
      const inflated = inflateRawSync(slice, { maxOutputLength: limit });
      if (inflated.length > limit) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "EPUB entry exceeds decompressed limit",
        };
      }
      return { ok: true, data: inflated };
    } catch (err) {
      if (isZlibRangeError(err)) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "EPUB decompressed content exceeds limit",
        };
      }
      return {
        ok: false,
        code: "corrupt",
        message: "Failed to inflate EPUB entry",
      };
    }
  }
  return {
    ok: false,
    code: "corrupt",
    message: `Unsupported EPUB compression method ${String(entry.compressionMethod)}`,
  };
}

function resolveOpfRelativePath(
  opfDir: string,
  rawHref: string,
): string | null {
  const withoutFragment = rawHref.split("#")[0]?.split("?")[0]?.trim() ?? "";
  if (withoutFragment.length === 0) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    return null;
  }
  if (
    decoded.startsWith("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return null;
  }
  const joined =
    opfDir.length > 0 && opfDir !== "."
      ? posixPath.normalize(`${opfDir}/${decoded}`)
      : posixPath.normalize(decoded);
  if (!isSafeArchiveEntryPath(joined)) return null;
  return joined;
}

function extractEpubAttachment(
  bytes: Uint8Array,
  filename: string,
): AttachmentExtractionResult {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parsedZip = parseZipCentralDirectory(buf);
  if (!parsedZip.ok) return parsedZip;

  const entryMap = new Map<string, ZipCentralEntry>();
  for (const entry of parsedZip.entries) {
    entryMap.set(entry.name, entry);
  }

  let totalDecompressed = 0;
  const readEntryUtf8 = (
    name: string,
  ):
    | { readonly ok: true; readonly text: string }
    | FailedAttachmentExtraction => {
    const entry = entryMap.get(name);
    if (entry === undefined) {
      return {
        ok: false,
        code: "corrupt",
        message: `Missing EPUB archive entry: ${name}`,
      };
    }
    const inflated = inflateZipEntry(
      buf,
      entry,
      MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES - totalDecompressed,
    );
    if (!inflated.ok) return inflated;
    totalDecompressed += inflated.data.length;
    if (totalDecompressed > MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB decompressed size exceeds 20 MB limit",
      };
    }
    return { ok: true, text: inflated.data.toString("utf8") };
  };

  const containerRes = readEntryUtf8("META-INF/container.xml");
  if (!containerRes.ok) return containerRes;

  const parser = new DOMParser();
  const containerDoc = parser.parseFromString(containerRes.text, "text/xml");
  const rootfiles = Array.from(containerDoc.getElementsByTagName("rootfile"));
  const opfPathRaw = rootfiles[0]?.getAttribute("full-path")?.trim() ?? "";
  if (!isSafeArchiveEntryPath(opfPathRaw)) {
    return {
      ok: false,
      code: opfPathRaw.length > 0 ? "path_traversal" : "corrupt",
      message: "Invalid EPUB container rootfile path",
    };
  }

  const opfRes = readEntryUtf8(opfPathRaw);
  if (!opfRes.ok) return opfRes;

  const opfDoc = parser.parseFromString(opfRes.text, "text/xml");
  const titleNode =
    Array.from(opfDoc.getElementsByTagName("dc:title"))[0] ??
    Array.from(opfDoc.getElementsByTagName("title"))[0];
  const creatorNode =
    Array.from(opfDoc.getElementsByTagName("dc:creator"))[0] ??
    Array.from(opfDoc.getElementsByTagName("creator"))[0];
  const title =
    titleNode?.textContent?.trim().slice(0, 300) ||
    stripFilenameExtension(filename);
  const author = creatorNode?.textContent?.trim().slice(0, 200) || null;

  const manifestMap = new Map<string, { href: string; mediaType: string }>();
  for (const item of Array.from(opfDoc.getElementsByTagName("item"))) {
    const id = item.getAttribute("id")?.trim();
    const href = item.getAttribute("href")?.trim();
    const mediaType = (item.getAttribute("media-type") ?? "")
      .trim()
      .toLowerCase();
    if (id && href) {
      manifestMap.set(id, { href, mediaType });
    }
  }

  const spineIds: string[] = [];
  for (const itemref of Array.from(opfDoc.getElementsByTagName("itemref"))) {
    const idref = itemref.getAttribute("idref")?.trim();
    if (idref) spineIds.push(idref);
  }

  const opfDir = posixPath.dirname(opfPathRaw);
  const chapterMarkdowns: string[] = [];

  for (const idref of spineIds) {
    const manifestItem = manifestMap.get(idref);
    if (manifestItem === undefined) continue;
    const isHtml =
      manifestItem.mediaType === "" ||
      manifestItem.mediaType.includes("html") ||
      manifestItem.mediaType.includes("xml");
    if (!isHtml) continue;

    const resolvedPath = resolveOpfRelativePath(opfDir, manifestItem.href);
    if (resolvedPath === null) {
      return {
        ok: false,
        code: "path_traversal",
        message: `Unsafe EPUB spine path: ${manifestItem.href}`,
      };
    }
    const chapterRes = readEntryUtf8(resolvedPath);
    if (!chapterRes.ok) return chapterRes;
    const chapterMd = htmlToCleanMarkdown(chapterRes.text);
    if (chapterMd.length > 0) {
      chapterMarkdowns.push(chapterMd);
    }
  }

  const markdownBody = normalizePlainText(chapterMarkdowns.join("\n\n"));
  if (markdownBody.length === 0) {
    return {
      ok: false,
      code: "empty",
      message: "No extractable chapters found in EPUB attachment",
    };
  }

  return {
    ok: true,
    format: "epub",
    documentKind: "epub",
    title,
    author,
    markdownBody,
    wordCount: countWords(markdownBody),
  };
}

/** Extracts HTML, Markdown, plain text, PDF, or EPUB email attachments inline within strict byte and bomb bounds. */
export function extractEmailAttachment(
  input: EmailAttachmentInput,
): AttachmentExtractionResult {
  if (input.bytes.byteLength === 0) {
    return {
      ok: false,
      code: "empty",
      message: "Attachment is empty",
    };
  }
  if (input.bytes.byteLength > MAX_EMAIL_ATTACHMENT_WIRE_BYTES) {
    return {
      ok: false,
      code: "too_large",
      message: `Attachment exceeds ${String(MAX_EMAIL_ATTACHMENT_WIRE_BYTES)} byte wire limit`,
    };
  }

  const format = detectAttachmentFormat(input.filename, input.contentType);
  if (format === null) {
    return {
      ok: false,
      code: "unsupported_format",
      message: `Unsupported attachment format: ${input.filename}`,
    };
  }

  switch (format) {
    case "html": {
      const html = Buffer.from(
        input.bytes.buffer,
        input.bytes.byteOffset,
        input.bytes.byteLength,
      ).toString("utf8");
      const markdownBody = normalizePlainText(htmlToCleanMarkdown(html));
      if (markdownBody.length === 0) {
        return {
          ok: false,
          code: "empty",
          message: "HTML attachment produced no readable text",
        };
      }
      return {
        ok: true,
        format: "html",
        documentKind: "web",
        title: extractHtmlTitle(html) ?? stripFilenameExtension(input.filename),
        author: null,
        markdownBody,
        wordCount: countWords(markdownBody),
      };
    }
    case "markdown":
    case "text": {
      const raw = Buffer.from(
        input.bytes.buffer,
        input.bytes.byteOffset,
        input.bytes.byteLength,
      ).toString("utf8");
      const markdownBody = normalizePlainText(raw);
      if (markdownBody.length === 0) {
        return {
          ok: false,
          code: "empty",
          message: "Text attachment is empty",
        };
      }
      return {
        ok: true,
        format,
        documentKind: "web",
        title: stripFilenameExtension(input.filename),
        author: null,
        markdownBody,
        wordCount: countWords(markdownBody),
      };
    }
    case "pdf":
      return extractPdfAttachment(input.bytes, input.filename);
    case "epub":
      return extractEpubAttachment(input.bytes, input.filename);
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}
