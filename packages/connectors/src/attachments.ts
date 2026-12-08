import { posix as posixPath } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { MAX_MEDIA_PER_DOCUMENT, type DocumentKind } from "@almetia/schemas";
import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { DOMParser } from "linkedom";
import type { CanonicalEmbeddedMedia } from "./canonical";
import { verifyRehostImageBytes } from "./image-verify";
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
  readonly embeddedMedia?: readonly CanonicalEmbeddedMedia[];
}

export type AttachmentFailureCode =
  | "unsupported_format"
  | "unsupported_encoding"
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

const MAX_CMAP_ENTRIES = 65_536;
const MAX_CMAP_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_PDF_PAGE_TREE_DEPTH = 64;
const MAX_PDF_FORM_DEPTH = 16;
const MAX_PDF_FORM_INVOCATIONS = 1_000;
const MAX_PDF_RESOURCE_ENTRIES = 50_000;

interface PdfCMapEntry {
  readonly text: string;
  readonly utf8Bytes: number;
}

interface PdfToUnicodeCMap {
  readonly map: ReadonlyMap<string, PdfCMapEntry>;
  readonly codeLengths: readonly number[];
}

interface PdfDecodedTextBudget {
  remainingBytes: number;
}

type PdfScopedMap<V> = readonly ReadonlyMap<string, V>[];

function extendScopedMap<V>(
  parent: PdfScopedMap<V>,
  own: ReadonlyMap<string, V>,
): PdfScopedMap<V> {
  if (own.size === 0) return parent;
  if (parent.length === 0) return [own];
  return [own, ...parent];
}

function lookupScopedMap<V>(
  layers: PdfScopedMap<V>,
  key: string,
): V | undefined {
  for (const layer of layers) {
    const found = layer.get(key);
    if (found !== undefined) return found;
  }
  return undefined;
}

interface PdfResolvedResources {
  readonly fonts: ReadonlyMap<string, PdfFontDecoder>;
  readonly xObjects: ReadonlyMap<string, string>;
}

const EMPTY_PDF_RESOURCES: PdfResolvedResources = {
  fonts: new Map(),
  xObjects: new Map(),
};

interface PdfResourceCaches {
  readonly cmapCache: Map<string, PdfToUnicodeCMap | null>;
  readonly fontDecoderCache: Map<string, PdfFontDecoder>;
  readonly fontDictCache: Map<string, ReadonlyMap<string, PdfFontDecoder>>;
  readonly xObjectDictCache: Map<string, ReadonlyMap<string, string>>;
  readonly resourcesCache: Map<string, PdfResolvedResources>;
  entriesRemaining: number;
  cmapEntriesRemaining: number;
  cmapBytesRemaining: number;
}

interface PdfFormExpansionState {
  readonly objects: ReadonlyMap<string, PdfIndirectObject>;
  readonly resourceCaches: PdfResourceCaches;
  readonly streamBudget: PdfDecodedTextBudget;
  invocationsRemaining: number;
}

interface PdfFormExpansionContext {
  readonly state: PdfFormExpansionState;
  readonly xObjectLayers: PdfScopedMap<string>;
  readonly activeForms: ReadonlySet<string>;
  readonly depth: number;
}

type DecodePdfStringResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly mappedCount: number;
      readonly unmappedCount: number;
    }
  | { readonly ok: false; readonly reason: "budget_exceeded" };

type ExtractPdfStreamResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly mappedCount: number;
      readonly unmappedCount: number;
    }
  | { readonly ok: false; readonly reason: "budget_exceeded" }
  | {
      readonly ok: false;
      readonly reason: "stream_error";
      readonly error: FailedAttachmentExtraction;
    };

type PdfFontDecoder =
  | { readonly kind: "cmap"; readonly cmap: PdfToUnicodeCMap }
  | {
      readonly kind: "simple_table";
      readonly table: readonly (string | null)[];
    }
  | { readonly kind: "unmapped_cid" }
  | { readonly kind: "standard" };

function buildSimpleEncodingTable(
  overrides: Readonly<Record<number, string | null>>,
  latin1High: boolean,
): readonly (string | null)[] {
  const table: (string | null)[] = Array.from({ length: 256 }, () => null);
  table[0x09] = "\t";
  table[0x0a] = "\n";
  table[0x0d] = "\r";
  for (let code = 0x20; code <= 0x7e; code += 1) {
    table[code] = String.fromCharCode(code);
  }
  if (latin1High) {
    for (let code = 0xa0; code <= 0xff; code += 1) {
      table[code] = String.fromCharCode(code);
    }
  }
  for (const [rawCode, ch] of Object.entries(overrides)) {
    const idx = Number.parseInt(rawCode, 10);
    if (idx >= 0 && idx <= 255) {
      table[idx] = ch;
    }
  }
  return table;
}

const WIN_ANSI_TABLE = buildSimpleEncodingTable(
  {
    0x80: "\u20AC",
    0x82: "\u201A",
    0x83: "\u0192",
    0x84: "\u201E",
    0x85: "\u2026",
    0x86: "\u2020",
    0x87: "\u2021",
    0x88: "\u02C6",
    0x89: "\u2030",
    0x8a: "\u0160",
    0x8b: "\u2039",
    0x8c: "\u0152",
    0x8e: "\u017D",
    0x91: "\u2018",
    0x92: "\u2019",
    0x93: "\u201C",
    0x94: "\u201D",
    0x95: "\u2022",
    0x96: "\u2013",
    0x97: "\u2014",
    0x98: "\u02DC",
    0x99: "\u2122",
    0x9a: "\u0161",
    0x9b: "\u203A",
    0x9c: "\u0153",
    0x9e: "\u017E",
    0x9f: "\u0178",
  },
  true,
);

const PDF_DOC_ENCODING_TABLE = buildSimpleEncodingTable(
  {
    0x80: "\u2022",
    0x81: "\u2020",
    0x82: "\u2021",
    0x83: "\u2026",
    0x84: "\u2014",
    0x85: "\u2013",
    0x86: "\u0192",
    0x87: "\u2044",
    0x88: "\u2039",
    0x89: "\u203A",
    0x8a: "\u2212",
    0x8b: "\u2030",
    0x8c: "\u201E",
    0x8d: "\u201C",
    0x8e: "\u201D",
    0x8f: "\u2018",
    0x90: "\u2019",
    0x91: "\u201A",
    0x92: "\u2122",
    0x93: "fi",
    0x94: "fl",
    0x95: "\u0141",
    0x96: "\u0152",
    0x97: "\u0160",
    0x98: "\u0178",
    0x99: "\u017D",
    0x9a: "\u0131",
    0x9b: "\u0142",
    0x9c: "\u0153",
    0x9d: "\u0161",
    0x9e: "\u017E",
    0xa0: "\u20AC",
  },
  true,
);

const MAC_ROMAN_TABLE = buildSimpleEncodingTable(
  {
    0x80: "\u00C4",
    0x81: "\u00C5",
    0x82: "\u00C7",
    0x83: "\u00C9",
    0x84: "\u00D1",
    0x85: "\u00D6",
    0x86: "\u00DC",
    0x87: "\u00E1",
    0x88: "\u00E0",
    0x89: "\u00E2",
    0x8a: "\u00E4",
    0x8b: "\u00E3",
    0x8c: "\u00E5",
    0x8d: "\u00E7",
    0x8e: "\u00E9",
    0x8f: "\u00E8",
    0x90: "\u00EA",
    0x91: "\u00EB",
    0x92: "\u00ED",
    0x93: "\u00EC",
    0x94: "\u00EE",
    0x95: "\u00EF",
    0x96: "\u00F1",
    0x97: "\u00F3",
    0x98: "\u00F2",
    0x99: "\u00F4",
    0x9a: "\u00F6",
    0x9b: "\u00F5",
    0x9c: "\u00FA",
    0x9d: "\u00F9",
    0x9e: "\u00FB",
    0x9f: "\u00FC",
    0xa0: "\u2020",
    0xa1: "\u00B0",
    0xa2: "\u00A2",
    0xa3: "\u00A3",
    0xa4: "\u00A7",
    0xa5: "\u2022",
    0xa6: "\u00B6",
    0xa7: "\u00DF",
    0xa8: "\u00AE",
    0xa9: "\u00A9",
    0xaa: "\u2122",
    0xab: "\u00B4",
    0xac: "\u00A8",
    0xae: "\u00C6",
    0xaf: "\u00D8",
    0xb1: "\u00B1",
    0xb4: "\u00A5",
    0xb5: "\u00B5",
    0xbb: "\u00AA",
    0xbc: "\u00BA",
    0xbe: "\u00E6",
    0xbf: "\u00F8",
    0xc0: "\u00BF",
    0xc1: "\u00A1",
    0xc2: "\u00AC",
    0xc4: "\u0192",
    0xc7: "\u00AB",
    0xc8: "\u00BB",
    0xc9: "\u2026",
    0xca: "\u00A0",
    0xcb: "\u00C0",
    0xcc: "\u00C3",
    0xcd: "\u00D5",
    0xce: "\u0152",
    0xcf: "\u0153",
    0xd0: "\u2013",
    0xd1: "\u2014",
    0xd2: "\u201C",
    0xd3: "\u201D",
    0xd4: "\u2018",
    0xd5: "\u2019",
    0xd6: "\u00F7",
    0xd8: "\u00FF",
    0xd9: "\u0178",
    0xda: "\u2044",
    0xdb: "\u20AC",
    0xdc: "\u2039",
    0xdd: "\u203A",
    0xde: "fi",
    0xdf: "fl",
    0xe0: "\u2021",
    0xe1: "\u00B7",
    0xe2: "\u201A",
    0xe3: "\u201E",
    0xe4: "\u2030",
    0xe5: "\u00C2",
    0xe6: "\u00CA",
    0xe7: "\u00C1",
    0xe8: "\u00CB",
    0xe9: "\u00C8",
    0xea: "\u00CD",
    0xeb: "\u00CE",
    0xec: "\u00CF",
    0xed: "\u00CC",
    0xee: "\u00D3",
    0xef: "\u00D4",
    0xf1: "\u00D2",
    0xf2: "\u00DA",
    0xf3: "\u00DB",
    0xf4: "\u00D9",
    0xf5: "\u0131",
    0xf6: "\u02C6",
    0xf7: "\u02DC",
    0xf8: "\u00AF",
    0xf9: "\u02D8",
    0xfa: "\u02D9",
    0xfb: "\u02DA",
    0xfc: "\u00B8",
    0xfd: "\u02DD",
    0xfe: "\u02DB",
    0xff: "\u02C7",
  },
  false,
);

const STANDARD_ENCODING_TABLE = buildSimpleEncodingTable(
  {
    0x27: "\u2019",
    0x60: "\u2018",
    0xa1: "\u00A1",
    0xa2: "\u00A2",
    0xa3: "\u00A3",
    0xa4: "\u2044",
    0xa5: "\u00A5",
    0xa6: "\u0192",
    0xa7: "\u00A7",
    0xa8: "\u00A4",
    0xa9: "'",
    0xaa: "\u201C",
    0xab: "\u00AB",
    0xac: "\u2039",
    0xad: "\u203A",
    0xae: "fi",
    0xaf: "fl",
    0xb1: "\u2013",
    0xb2: "\u2020",
    0xb3: "\u2021",
    0xb4: "\u00B7",
    0xb6: "\u00B6",
    0xb7: "\u2022",
    0xb8: "\u201A",
    0xb9: "\u201E",
    0xba: "\u201D",
    0xbb: "\u00BB",
    0xbc: "\u2026",
    0xbd: "\u2030",
    0xbf: "\u00BF",
    0xc1: "`",
    0xc2: "\u00B4",
    0xc3: "\u02C6",
    0xc4: "\u02DC",
    0xc5: "\u00AF",
    0xc6: "\u02D8",
    0xc7: "\u02D9",
    0xc8: "\u00A8",
    0xca: "\u02DA",
    0xcb: "\u00B8",
    0xcd: "\u02DD",
    0xce: "\u02DB",
    0xcf: "\u02C7",
    0xd0: "\u2014",
    0xe1: "\u00C6",
    0xe3: "\u00AA",
    0xe8: "\u0141",
    0xe9: "\u00D8",
    0xea: "\u0152",
    0xeb: "\u00BA",
    0xf1: "\u00E6",
    0xf5: "\u0131",
    0xf8: "\u0142",
    0xf9: "\u00F8",
    0xfa: "\u0153",
    0xfb: "\u00DF",
  },
  false,
);

const NAMED_SIMPLE_ENCODINGS: Readonly<
  Record<string, readonly (string | null)[]>
> = {
  WinAnsiEncoding: WIN_ANSI_TABLE,
  MacRomanEncoding: MAC_ROMAN_TABLE,
  StandardEncoding: STANDARD_ENCODING_TABLE,
  PDFDocEncoding: PDF_DOC_ENCODING_TABLE,
};

const ADOBE_GLYPH_MAP: Readonly<Record<string, string>> = {
  space: " ",
  nbspace: "\u00A0",
  nonbreakingspace: "\u00A0",
  exclam: "!",
  quotedbl: '"',
  numbersign: "#",
  dollar: "$",
  percent: "%",
  ampersand: "&",
  quotesingle: "'",
  parenleft: "(",
  parenright: ")",
  asterisk: "*",
  plus: "+",
  comma: ",",
  hyphen: "-",
  minus: "-",
  sfthyphen: "\u00AD",
  period: ".",
  slash: "/",
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  colon: ":",
  semicolon: ";",
  less: "<",
  equal: "=",
  greater: ">",
  question: "?",
  at: "@",
  bracketleft: "[",
  backslash: "\\",
  bracketright: "]",
  asciicircum: "^",
  underscore: "_",
  grave: "`",
  braceleft: "{",
  bar: "|",
  braceright: "}",
  asciitilde: "~",
  fi: "fi",
  fl: "fl",
  ff: "ff",
  ffi: "ffi",
  ffl: "ffl",
  endash: "\u2013",
  emdash: "\u2014",
  quoteleft: "\u2018",
  quoteright: "\u2019",
  quotesinglbase: "\u201A",
  quotedblleft: "\u201C",
  quotedblright: "\u201D",
  quotedblbase: "\u201E",
  guilsinglleft: "\u2039",
  guilsinglright: "\u203A",
  guillemotleft: "\u00AB",
  guillemotright: "\u00BB",
  bullet: "\u2022",
  ellipsis: "\u2026",
  Euro: "\u20AC",
  trademark: "\u2122",
  copyright: "\u00A9",
  registered: "\u00AE",
  dagger: "\u2020",
  daggerdbl: "\u2021",
  perthousand: "\u2030",
  section: "\u00A7",
  paragraph: "\u00B6",
  degree: "\u00B0",
  plusminus: "\u00B1",
  multiply: "\u00D7",
  divide: "\u00F7",
  cent: "\u00A2",
  sterling: "\u00A3",
  yen: "\u00A5",
  currency: "\u00A4",
  brokenbar: "\u00A6",
  periodcentered: "\u00B7",
  exclamdown: "\u00A1",
  questiondown: "\u00BF",
  logicalnot: "\u00AC",
  mu: "\u00B5",
  fraction: "\u2044",
  florin: "\u0192",
  ordfeminine: "\u00AA",
  ordmasculine: "\u00BA",
  macron: "\u00AF",
  cedilla: "\u00B8",
  dieresis: "\u00A8",
  acute: "\u00B4",
  circumflex: "\u02C6",
  tilde: "\u02DC",
  ring: "\u02DA",
  caron: "\u02C7",
  breve: "\u02D8",
  dotaccent: "\u02D9",
  hungarumlaut: "\u02DD",
  ogonek: "\u02DB",
  Agrave: "\u00C0",
  Aacute: "\u00C1",
  Acircumflex: "\u00C2",
  Atilde: "\u00C3",
  Adieresis: "\u00C4",
  Aring: "\u00C5",
  AE: "\u00C6",
  Ccedilla: "\u00C7",
  Egrave: "\u00C8",
  Eacute: "\u00C9",
  Ecircumflex: "\u00CA",
  Edieresis: "\u00CB",
  Igrave: "\u00CC",
  Iacute: "\u00CD",
  Icircumflex: "\u00CE",
  Idieresis: "\u00CF",
  Eth: "\u00D0",
  Ntilde: "\u00D1",
  Ograve: "\u00D2",
  Oacute: "\u00D3",
  Ocircumflex: "\u00D4",
  Otilde: "\u00D5",
  Odieresis: "\u00D6",
  Oslash: "\u00D8",
  Ugrave: "\u00D9",
  Uacute: "\u00DA",
  Ucircumflex: "\u00DB",
  Udieresis: "\u00DC",
  Yacute: "\u00DD",
  Thorn: "\u00DE",
  germandbls: "\u00DF",
  agrave: "\u00E0",
  aacute: "\u00E1",
  acircumflex: "\u00E2",
  atilde: "\u00E3",
  adieresis: "\u00E4",
  aring: "\u00E5",
  ae: "\u00E6",
  ccedilla: "\u00E7",
  egrave: "\u00E8",
  eacute: "\u00E9",
  ecircumflex: "\u00EA",
  edieresis: "\u00EB",
  igrave: "\u00EC",
  iacute: "\u00ED",
  icircumflex: "\u00EE",
  idieresis: "\u00EF",
  eth: "\u00F0",
  ntilde: "\u00F1",
  ograve: "\u00F2",
  oacute: "\u00F3",
  ocircumflex: "\u00F4",
  otilde: "\u00F5",
  odieresis: "\u00F6",
  oslash: "\u00F8",
  ugrave: "\u00F9",
  uacute: "\u00FA",
  ucircumflex: "\u00FB",
  udieresis: "\u00FC",
  yacute: "\u00FD",
  thorn: "\u00FE",
  ydieresis: "\u00FF",
  Scaron: "\u0160",
  scaron: "\u0161",
  Zcaron: "\u017D",
  zcaron: "\u017E",
  OE: "\u0152",
  oe: "\u0153",
  Ydieresis: "\u0178",
  Lslash: "\u0141",
  lslash: "\u0142",
  dotlessi: "\u0131",
};

function resolveAdobeGlyphName(rawName: string): string | null {
  if (rawName.length === 0 || rawName === ".notdef") return null;
  const baseName = rawName.split(".")[0] ?? "";
  if (baseName.length === 0) return null;
  if (/^[A-Za-z]$/.test(baseName)) return baseName;
  const mapped = ADOBE_GLYPH_MAP[baseName];
  if (mapped !== undefined) return mapped;
  const uniMatch = /^uni([0-9A-Fa-f]{4}(?:[0-9A-Fa-f]{4})*)$/.exec(baseName);
  if (uniMatch?.[1] !== undefined) {
    const decoded = decodeUtf16BeHex(uniMatch[1]);
    return decoded.length > 0 ? decoded : null;
  }
  const uMatch = /^u([0-9A-Fa-f]{4,6})$/.exec(baseName);
  if (uMatch?.[1] !== undefined) {
    const cp = Number.parseInt(uMatch[1], 16);
    if (
      Number.isFinite(cp) &&
      cp >= 0x20 &&
      cp <= 0x10ffff &&
      !(cp >= 0xd800 && cp <= 0xdfff)
    ) {
      return String.fromCodePoint(cp);
    }
  }
  return null;
}

function resolveSimpleFontEncoding(
  fontDict: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
): PdfFontDecoder {
  if (
    /\/BaseFont\s*\/(?:Symbol|ZapfDingbats)(?![a-zA-Z0-9_.-])/.test(fontDict)
  ) {
    return { kind: "unmapped_cid" };
  }

  const encMatch = /\/Encoding(?![a-zA-Z0-9_.-])\s*/.exec(fontDict);
  if (encMatch === null) {
    return { kind: "standard" };
  }
  const tail = fontDict.slice(encMatch.index + encMatch[0].length);
  if (tail.startsWith("/")) {
    const nameMatch = /^\/([^\s/<>()[\]{}%]+)/.exec(tail);
    const encName = nameMatch?.[1] ?? "";
    const table = NAMED_SIMPLE_ENCODINGS[encName];
    return table !== undefined
      ? { kind: "simple_table", table }
      : { kind: "unmapped_cid" };
  }

  const encEntry = findDictEntryValue(fontDict, "Encoding");
  let encDictText: string | null = null;
  if (encEntry?.kind === "dict") {
    encDictText = encEntry.text;
  } else if (encEntry?.kind === "ref") {
    encDictText = objects.get(encEntry.key)?.dictText ?? null;
  }
  if (encDictText === null) {
    return { kind: "unmapped_cid" };
  }

  let baseTable: readonly (string | null)[] = STANDARD_ENCODING_TABLE;
  const baseMatch =
    /\/BaseEncoding(?![a-zA-Z0-9_.-])\s*\/([^\s/<>()[\]{}%]+)/.exec(
      encDictText,
    );
  if (baseMatch?.[1] !== undefined) {
    const named = NAMED_SIMPLE_ENCODINGS[baseMatch[1]];
    if (named === undefined) {
      return { kind: "unmapped_cid" };
    }
    baseTable = named;
  }

  const diffMatch = /\/Differences(?![a-zA-Z0-9_.-])\s*/.exec(encDictText);
  if (diffMatch === null) {
    return { kind: "simple_table", table: baseTable };
  }

  const diffTail = encDictText.slice(diffMatch.index + diffMatch[0].length);
  let diffArrayBody: string | null = null;
  if (diffTail.startsWith("[")) {
    const end = diffTail.indexOf("]");
    if (end !== -1) {
      diffArrayBody = diffTail.slice(1, end);
    }
  } else {
    const refMatch = /^(\d+)\s+(\d+)\s+R\b/.exec(diffTail);
    if (refMatch?.[1] !== undefined && refMatch[2] !== undefined) {
      const refObj = objects.get(`${refMatch[1]} ${refMatch[2]}`);
      const trimmed = refObj?.dictText.trim() ?? "";
      if (trimmed.startsWith("[")) {
        const end = trimmed.indexOf("]");
        if (end !== -1) {
          diffArrayBody = trimmed.slice(1, end);
        }
      }
    }
  }
  if (diffArrayBody === null) {
    return { kind: "unmapped_cid" };
  }

  const patched = [...baseTable];
  const tokenRe = /(\d+)|\/([^\s/<>()[\]{}%]+)/g;
  let currentCode = -1;
  let tok = tokenRe.exec(diffArrayBody);
  while (tok !== null) {
    if (tok[1] !== undefined) {
      currentCode = Number.parseInt(tok[1], 10);
    } else if (tok[2] !== undefined && currentCode >= 0 && currentCode <= 255) {
      patched[currentCode] = resolveAdobeGlyphName(tok[2]);
      currentCode += 1;
    }
    tok = tokenRe.exec(diffArrayBody);
  }
  return { kind: "simple_table", table: patched };
}

interface PdfIndirectObject {
  readonly key: string;
  readonly dictText: string;
  readonly streamBytes: Buffer | null;
  readonly streamError: FailedAttachmentExtraction | null;
}

function decodePdfLiteralBytes(
  src: string,
  startIndex: number,
): {
  readonly bytes: Buffer;
  readonly nextIndex: number;
} {
  const byteValues: number[] = [];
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
        byteValues.push(0x0a);
        i += 2;
        continue;
      }
      if (next === "r") {
        byteValues.push(0x0d);
        i += 2;
        continue;
      }
      if (next === "t") {
        byteValues.push(0x09);
        i += 2;
        continue;
      }
      if (next === "b") {
        byteValues.push(0x08);
        i += 2;
        continue;
      }
      if (next === "f") {
        byteValues.push(0x0c);
        i += 2;
        continue;
      }
      if (next === "(" || next === ")" || next === "\\") {
        byteValues.push(next.charCodeAt(0) & 0xff);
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
        byteValues.push(Number.parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      byteValues.push(next.charCodeAt(0) & 0xff);
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      byteValues.push(0x28);
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth > 0) byteValues.push(0x29);
      i += 1;
      continue;
    }
    byteValues.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }

  return { bytes: Buffer.from(byteValues), nextIndex: i };
}

function decodePdfHexBytes(hexRaw: string): Buffer {
  const cleaned = hexRaw.replace(/\s+/g, "");
  if (cleaned.length === 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    return Buffer.alloc(0);
  }
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  return Buffer.from(padded, "hex");
}

function decodeUtf16BeHex(hexRaw: string): string {
  const cleaned = hexRaw.replace(/\s+/g, "");
  if (cleaned.length === 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) return "";
  const padded = cleaned.length % 2 === 1 ? `0${cleaned}` : cleaned;
  if (padded.length === 2) {
    return String.fromCharCode(Number.parseInt(padded, 16));
  }
  const normalized = padded.length % 4 === 2 ? `00${padded}` : padded;
  let out = "";
  for (let i = 0; i + 3 < normalized.length; i += 4) {
    const unit = Number.parseInt(normalized.slice(i, i + 4), 16);
    out += String.fromCharCode(unit);
  }
  return out;
}

function incrementUtf16BeHex(baseHex: string, delta: number): string {
  const cleaned = baseHex.replace(/\s+/g, "");
  if (cleaned.length === 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) return "";
  const padded = cleaned.length % 2 === 1 ? `0${cleaned}` : cleaned;
  if (padded.length <= 4) {
    const baseCode = Number.parseInt(padded, 16);
    const nextCode = baseCode + delta;
    if (nextCode < 0 || nextCode > 0xffff) return "";
    return String.fromCharCode(nextCode);
  }
  const prefix = decodeUtf16BeHex(padded.slice(0, -4));
  const lastUnit = Number.parseInt(padded.slice(-4), 16) + delta;
  if (lastUnit < 0 || lastUnit > 0xffff) return "";
  return prefix + String.fromCharCode(lastUnit);
}

type ParseCMapResult =
  | { readonly ok: true; readonly cmap: PdfToUnicodeCMap | null }
  | { readonly ok: false; readonly reason: "budget_exceeded" };

function parseToUnicodeCMap(
  cmapText: string,
  caches: PdfResourceCaches,
): ParseCMapResult {
  const map = new Map<string, PdfCMapEntry>();
  const lengths = new Set<number>();

  const setMapped = (key: string, decoded: string): boolean => {
    if (decoded.length === 0) return true;
    const utf8Bytes = Buffer.byteLength(decoded, "utf8");
    const existing = map.get(key);
    const entryDelta = existing === undefined ? 1 : 0;
    const byteDelta = utf8Bytes - (existing?.utf8Bytes ?? 0);
    if (
      entryDelta > caches.cmapEntriesRemaining ||
      byteDelta > caches.cmapBytesRemaining
    ) {
      return false;
    }
    caches.cmapEntriesRemaining -= entryDelta;
    caches.cmapBytesRemaining -= byteDelta;
    map.set(key, { text: decoded, utf8Bytes });
    return true;
  };

  const csRe = /begincodespacerange([\s\S]*?)endcodespacerange/g;
  let csMatch = csRe.exec(cmapText);
  while (csMatch !== null) {
    const body = csMatch[1] ?? "";
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pair = pairRe.exec(body);
    while (pair !== null) {
      const startHex = pair[1] ?? "";
      if (startHex.length >= 2 && startHex.length % 2 === 0) {
        lengths.add(startHex.length / 2);
      }
      pair = pairRe.exec(body);
    }
    csMatch = csRe.exec(cmapText);
  }

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let charMatch = bfCharRe.exec(cmapText);
  while (charMatch !== null) {
    const body = charMatch[1] ?? "";
    const entryRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let entry = entryRe.exec(body);
    while (entry !== null) {
      const srcHex = (entry[1] ?? "").toUpperCase();
      const dstHex = entry[2] ?? "";
      if (srcHex.length >= 2 && srcHex.length % 2 === 0) {
        const decoded = decodeUtf16BeHex(dstHex);
        if (decoded.length > 0) {
          if (!setMapped(srcHex, decoded)) {
            return { ok: false, reason: "budget_exceeded" };
          }
          lengths.add(srcHex.length / 2);
        }
      }
      entry = entryRe.exec(body);
    }
    charMatch = bfCharRe.exec(cmapText);
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  let rangeMatch = bfRangeRe.exec(cmapText);
  while (rangeMatch !== null) {
    const body = rangeMatch[1] ?? "";
    const entryRe =
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
    let entry = entryRe.exec(body);
    while (entry !== null) {
      const startHex = entry[1] ?? "";
      const endHex = entry[2] ?? "";
      const dstStartHex = entry[3];
      const dstArrayRaw = entry[4];
      if (
        startHex.length >= 2 &&
        startHex.length <= 8 &&
        startHex.length === endHex.length &&
        startHex.length % 2 === 0
      ) {
        const startCode = Number.parseInt(startHex, 16);
        const endCode = Number.parseInt(endHex, 16);
        const span = endCode - startCode + 1;
        if (span > 0) {
          const byteLen = startHex.length / 2;
          lengths.add(byteLen);
          if (dstStartHex !== undefined) {
            if (span > caches.cmapEntriesRemaining) {
              return { ok: false, reason: "budget_exceeded" };
            }
            for (let offset = 0; offset < span; offset += 1) {
              const key = (startCode + offset)
                .toString(16)
                .toUpperCase()
                .padStart(startHex.length, "0");
              const decoded = incrementUtf16BeHex(dstStartHex, offset);
              if (decoded.length > 0 && !setMapped(key, decoded)) {
                return { ok: false, reason: "budget_exceeded" };
              }
            }
          } else if (dstArrayRaw !== undefined) {
            const itemRe = /<([0-9a-fA-F]+)>/g;
            let item = itemRe.exec(dstArrayRaw);
            let offset = 0;
            while (item !== null && offset < span) {
              const dstHex = item[1];
              if (dstHex !== undefined) {
                const key = (startCode + offset)
                  .toString(16)
                  .toUpperCase()
                  .padStart(startHex.length, "0");
                const decoded = decodeUtf16BeHex(dstHex);
                if (decoded.length > 0 && !setMapped(key, decoded)) {
                  return { ok: false, reason: "budget_exceeded" };
                }
                offset += 1;
              }
              item = itemRe.exec(dstArrayRaw);
            }
          }
        }
      }
      entry = entryRe.exec(body);
    }
    rangeMatch = bfRangeRe.exec(cmapText);
  }

  if (map.size === 0) return { ok: true, cmap: null };
  const codeLengths = Array.from(lengths)
    .filter((len) => len >= 1 && len <= 4)
    .sort((a, b) => b - a);
  if (codeLengths.length === 0) return { ok: true, cmap: null };
  return { ok: true, cmap: { map, codeLengths } };
}

function extractBalancedPdfDict(src: string, openIndex: number): string | null {
  if (src[openIndex] !== "<" || src[openIndex + 1] !== "<") return null;
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "(") {
      const skipped = decodePdfLiteralBytes(src, i);
      i = skipped.nextIndex;
      continue;
    }
    if (ch === "%") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "<" && src[i + 1] === "<") {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === ">" && src[i + 1] === ">") {
      depth -= 1;
      i += 2;
      if (depth === 0) {
        return src.slice(openIndex, i);
      }
      continue;
    }
    i += 1;
  }
  return null;
}

function findDictEntryValue(
  dictText: string,
  entryName: string,
):
  | { readonly kind: "ref"; readonly key: string }
  | { readonly kind: "dict"; readonly text: string }
  | null {
  const re = new RegExp(`/${entryName}(?![a-zA-Z0-9_.-])\\s*`, "g");
  const match = re.exec(dictText);
  if (match === null) return null;
  const valueStart = match.index + match[0].length;
  if (dictText[valueStart] === "<" && dictText[valueStart + 1] === "<") {
    const nested = extractBalancedPdfDict(dictText, valueStart);
    return nested !== null ? { kind: "dict", text: nested } : null;
  }
  const refMatch = /^(\d+)\s+(\d+)\s+R\b/.exec(dictText.slice(valueStart));
  if (refMatch?.[1] !== undefined && refMatch[2] !== undefined) {
    return { kind: "ref", key: `${refMatch[1]} ${refMatch[2]}` };
  }
  return null;
}

function resolveFontDecoderFromDict(
  fontDict: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  caches: PdfResourceCaches,
): PdfFontDecoder | null {
  const isCidFont =
    /\/Subtype\s*\/(?:Type0|CIDFontType0|CIDFontType2)\b/.test(fontDict) ||
    /\/Encoding\s*\/Identity-[HV]\b/.test(fontDict);

  const toUnicodeRef = findDictEntryValue(fontDict, "ToUnicode");
  if (toUnicodeRef?.kind === "ref") {
    const cmapObj = objects.get(toUnicodeRef.key);
    if (cmapObj?.streamError !== null && cmapObj?.streamError !== undefined) {
      return { kind: "unmapped_cid" };
    }
    let cmap = caches.cmapCache.get(toUnicodeRef.key);
    if (cmap === undefined) {
      if (cmapObj?.streamBytes !== null && cmapObj?.streamBytes !== undefined) {
        const parsed = parseToUnicodeCMap(
          cmapObj.streamBytes.toString("latin1"),
          caches,
        );
        if (!parsed.ok) {
          return null;
        }
        cmap = parsed.cmap;
      } else {
        cmap = null;
      }
      caches.cmapCache.set(toUnicodeRef.key, cmap);
    }
    if (cmap !== null) {
      return { kind: "cmap", cmap };
    }
    if (isCidFont) {
      return { kind: "unmapped_cid" };
    }
  }

  if (isCidFont) {
    return { kind: "unmapped_cid" };
  }
  return resolveSimpleFontEncoding(fontDict, objects);
}

function parseFontMapFromFontDict(
  fontDictText: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  caches: PdfResourceCaches,
): Map<string, PdfFontDecoder> | null {
  const out = new Map<string, PdfFontDecoder>();
  const inner =
    fontDictText.startsWith("<<") && fontDictText.endsWith(">>")
      ? fontDictText.slice(2, -2)
      : fontDictText;

  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "%") {
      const nl = inner.indexOf("\n", i);
      i = nl === -1 ? inner.length : nl + 1;
      continue;
    }
    if (ch === "/") {
      let nameEnd = i + 1;
      while (
        nameEnd < inner.length &&
        /[^\s/<>()[\]{}%]/.test(inner[nameEnd] ?? "")
      ) {
        nameEnd += 1;
      }
      const fontName = inner.slice(i + 1, nameEnd);
      let cursor = nameEnd;
      while (cursor < inner.length && /\s/.test(inner[cursor] ?? "")) {
        cursor += 1;
      }
      if (inner[cursor] === "<" && inner[cursor + 1] === "<") {
        const inlineDict = extractBalancedPdfDict(inner, cursor);
        if (inlineDict !== null) {
          if (caches.entriesRemaining <= 0) return null;
          caches.entriesRemaining -= 1;
          const decoder = resolveFontDecoderFromDict(
            inlineDict,
            objects,
            caches,
          );
          if (decoder === null) return null;
          out.set(fontName, decoder);
          i = cursor + inlineDict.length;
          continue;
        }
      }
      const refMatch = /^(\d+)\s+(\d+)\s+R\b/.exec(inner.slice(cursor));
      if (refMatch?.[1] !== undefined && refMatch[2] !== undefined) {
        const targetKey = `${refMatch[1]} ${refMatch[2]}`;
        const targetObj = objects.get(targetKey);
        if (targetObj !== undefined) {
          if (caches.entriesRemaining <= 0) return null;
          caches.entriesRemaining -= 1;
          let decoder = caches.fontDecoderCache.get(targetKey);
          if (decoder === undefined) {
            const resolved = resolveFontDecoderFromDict(
              targetObj.dictText,
              objects,
              caches,
            );
            if (resolved === null) return null;
            decoder = resolved;
            caches.fontDecoderCache.set(targetKey, decoder);
          }
          out.set(fontName, decoder);
        }
        i = cursor + refMatch[0].length;
        continue;
      }
      i = nameEnd;
      continue;
    }
    i += 1;
  }
  return out;
}

function decodePdfStringBytes(
  bytes: Buffer,
  decoder: PdfFontDecoder | undefined,
  isHex: boolean,
  budget: PdfDecodedTextBudget,
): DecodePdfStringResult {
  if (bytes.length === 0) {
    return { ok: true, text: "", mappedCount: 0, unmappedCount: 0 };
  }

  if (decoder?.kind === "unmapped_cid") {
    return {
      ok: true,
      text: "",
      mappedCount: 0,
      unmappedCount: Math.max(1, Math.ceil(bytes.length / 2)),
    };
  }

  if (decoder?.kind === "cmap") {
    const { map, codeLengths } = decoder.cmap;
    const parts: string[] = [];
    let mappedCount = 0;
    let unmappedCount = 0;
    let offset = 0;
    while (offset < bytes.length) {
      let matched = false;
      for (const len of codeLengths) {
        if (offset + len > bytes.length) continue;
        const hexKey = bytes
          .subarray(offset, offset + len)
          .toString("hex")
          .toUpperCase();
        const mapped = map.get(hexKey);
        if (mapped !== undefined) {
          if (mapped.utf8Bytes > budget.remainingBytes) {
            return { ok: false, reason: "budget_exceeded" };
          }
          budget.remainingBytes -= mapped.utf8Bytes;
          parts.push(mapped.text);
          mappedCount += mapped.text.length;
          offset += len;
          matched = true;
          break;
        }
      }
      if (!matched) {
        unmappedCount += 1;
        offset += 1;
      }
    }
    return { ok: true, text: parts.join(""), mappedCount, unmappedCount };
  }

  if (decoder?.kind === "simple_table") {
    const parts: string[] = [];
    let mappedCount = 0;
    let unmappedCount = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i] ?? 0;
      const mapped = decoder.table[b] ?? null;
      if (mapped === null) {
        unmappedCount += 1;
      } else {
        const chunkBytes = Buffer.byteLength(mapped, "utf8");
        if (chunkBytes > budget.remainingBytes) {
          return { ok: false, reason: "budget_exceeded" };
        }
        budget.remainingBytes -= chunkBytes;
        parts.push(mapped);
        mappedCount += mapped.length;
      }
    }
    return { ok: true, text: parts.join(""), mappedCount, unmappedCount };
  }

  if (isHex && bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const parts: string[] = [];
    let mappedCount = 0;
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
      const ch = String.fromCharCode(code);
      const charBytes = code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      if (charBytes > budget.remainingBytes) {
        return { ok: false, reason: "budget_exceeded" };
      }
      budget.remainingBytes -= charBytes;
      parts.push(ch);
      mappedCount += 1;
    }
    return { ok: true, text: parts.join(""), mappedCount, unmappedCount: 0 };
  }

  const parts: string[] = [];
  let mappedCount = 0;
  let unmappedCount = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    const isControl =
      (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f;
    if (isControl) {
      unmappedCount += 1;
    } else {
      const charBytes = b < 0x80 ? 1 : 2;
      if (charBytes > budget.remainingBytes) {
        return { ok: false, reason: "budget_exceeded" };
      }
      budget.remainingBytes -= charBytes;
      parts.push(String.fromCharCode(b));
      mappedCount += 1;
    }
  }
  return { ok: true, text: parts.join(""), mappedCount, unmappedCount };
}

function extractTextFromPdfContentStream(
  streamText: string,
  fontLayers: PdfScopedMap<PdfFontDecoder>,
  budget: PdfDecodedTextBudget,
  formContext?: PdfFormExpansionContext,
  initialFontDecoder?: PdfFontDecoder,
): ExtractPdfStreamResult {
  const lines: string[] = [];
  const graphicsFontStack: (PdfFontDecoder | undefined)[] = [];
  let inText = false;
  let currentLine = "";
  let pendingString: {
    readonly bytes: Buffer;
    readonly isHex: boolean;
  } | null = null;
  let activeFontDecoder: PdfFontDecoder | undefined = initialFontDecoder;
  let mappedCount = 0;
  let unmappedCount = 0;
  let i = 0;

  const isPdfOpBoundary = (c: string | undefined): boolean =>
    c === undefined || /[\s()<>[\]{}/%]/.test(c);

  const flushLine = (): boolean => {
    const trimmed = currentLine.replace(/[ \t]+/g, " ").trim();
    if (trimmed.length > 0) {
      if (lines.length > 0) {
        if (budget.remainingBytes < 1) {
          return false;
        }
        budget.remainingBytes -= 1;
      }
      lines.push(trimmed);
    }
    currentLine = "";
    return true;
  };

  const appendDecoded = (bytes: Buffer, isHex: boolean): boolean => {
    const res = decodePdfStringBytes(bytes, activeFontDecoder, isHex, budget);
    if (!res.ok) {
      return false;
    }
    currentLine += res.text;
    mappedCount += res.mappedCount;
    unmappedCount += res.unmappedCount;
    return true;
  };

  while (i < streamText.length) {
    const ch = streamText[i];
    if (ch === undefined) break;

    if (ch === "%") {
      const nl = streamText.indexOf("\n", i);
      i = nl === -1 ? streamText.length : nl + 1;
      continue;
    }

    if (!inText && ch === "(") {
      i = decodePdfLiteralBytes(streamText, i).nextIndex;
      continue;
    }

    if (ch === "/") {
      const sliceFromI = streamText.slice(i);
      const tfMatch =
        /^\/([^\s/<>()[\]{}%]+)\s+[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s+Tf(?![a-zA-Z0-9_])/.exec(
          sliceFromI,
        );
      if (tfMatch?.[1] !== undefined) {
        activeFontDecoder = lookupScopedMap(fontLayers, tfMatch[1]);
        i += tfMatch[0].length;
        continue;
      }

      if (!inText && formContext !== undefined) {
        const doMatch = /^\/([^\s/<>()[\]{}%]+)\s+Do(?![a-zA-Z0-9_])/.exec(
          sliceFromI,
        );
        if (doMatch?.[1] !== undefined) {
          const xObjKey = lookupScopedMap(
            formContext.xObjectLayers,
            doMatch[1],
          );
          i += doMatch[0].length;
          if (xObjKey !== undefined && !formContext.activeForms.has(xObjKey)) {
            const formObj = formContext.state.objects.get(xObjKey);
            if (
              formObj !== undefined &&
              /\/Subtype\s*\/Form(?![a-zA-Z0-9_])/.test(formObj.dictText)
            ) {
              if (formObj.streamError !== null) {
                return {
                  ok: false,
                  reason: "stream_error",
                  error: formObj.streamError,
                };
              }
              if (formObj.streamBytes !== null) {
                if (
                  formContext.depth >= MAX_PDF_FORM_DEPTH ||
                  formContext.state.invocationsRemaining <= 0 ||
                  formObj.streamBytes.length >
                    formContext.state.streamBudget.remainingBytes
                ) {
                  return { ok: false, reason: "budget_exceeded" };
                }
                formContext.state.invocationsRemaining -= 1;
                formContext.state.streamBudget.remainingBytes -=
                  formObj.streamBytes.length;

                const formStreamStr = formObj.streamBytes.toString("latin1");
                if (!formStreamStr.includes("begincmap")) {
                  if (!flushLine()) {
                    return { ok: false, reason: "budget_exceeded" };
                  }
                  const formRes = resolveDirectResources(
                    formObj.dictText,
                    formContext.state.objects,
                    formContext.state.resourceCaches,
                  );
                  if (formRes === null) {
                    return { ok: false, reason: "budget_exceeded" };
                  }
                  const childFonts = extendScopedMap(fontLayers, formRes.fonts);
                  const childXObjects = extendScopedMap(
                    formContext.xObjectLayers,
                    formRes.xObjects,
                  );
                  const nextActive = new Set(formContext.activeForms);
                  nextActive.add(xObjKey);

                  const nested = extractTextFromPdfContentStream(
                    formStreamStr,
                    childFonts,
                    budget,
                    {
                      state: formContext.state,
                      xObjectLayers: childXObjects,
                      activeForms: nextActive,
                      depth: formContext.depth + 1,
                    },
                    activeFontDecoder,
                  );
                  if (!nested.ok) {
                    return nested;
                  }
                  mappedCount += nested.mappedCount;
                  unmappedCount += nested.unmappedCount;
                  if (nested.text.length > 0) {
                    if (lines.length > 0) {
                      if (budget.remainingBytes < 1) {
                        return { ok: false, reason: "budget_exceeded" };
                      }
                      budget.remainingBytes -= 1;
                    }
                    lines.push(nested.text);
                  }
                }
              }
            }
          }
          continue;
        }
      }
    }

    if (!inText) {
      if (
        ch === "q" &&
        isPdfOpBoundary(streamText[i - 1]) &&
        isPdfOpBoundary(streamText[i + 1])
      ) {
        if (graphicsFontStack.length < 1_024) {
          graphicsFontStack.push(activeFontDecoder);
        }
        i += 1;
        continue;
      }
      if (
        ch === "Q" &&
        isPdfOpBoundary(streamText[i - 1]) &&
        isPdfOpBoundary(streamText[i + 1])
      ) {
        if (graphicsFontStack.length > 0) {
          activeFontDecoder = graphicsFontStack.pop();
        }
        i += 1;
        continue;
      }
      if (
        ch === "B" &&
        streamText[i + 1] === "T" &&
        isPdfOpBoundary(streamText[i - 1]) &&
        isPdfOpBoundary(streamText[i + 2])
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
      isPdfOpBoundary(streamText[i - 1]) &&
      isPdfOpBoundary(streamText[i + 2])
    ) {
      pendingString = null;
      if (!flushLine()) {
        return { ok: false, reason: "budget_exceeded" };
      }
      inText = false;
      i += 2;
      continue;
    }

    if (ch === "<" && streamText[i + 1] === "<") {
      const skippedDict = extractBalancedPdfDict(streamText, i);
      if (skippedDict !== null) {
        i += skippedDict.length;
        continue;
      }
    }

    if (ch === "(") {
      const decoded = decodePdfLiteralBytes(streamText, i);
      pendingString = { bytes: decoded.bytes, isHex: false };
      i = decoded.nextIndex;
      continue;
    }

    if (ch === "<" && streamText[i + 1] !== "<") {
      const close = streamText.indexOf(">", i + 1);
      if (close !== -1) {
        pendingString = {
          bytes: decodePdfHexBytes(streamText.slice(i + 1, close)),
          isHex: true,
        };
        i = close + 1;
        continue;
      }
    }

    if (ch === "[") {
      pendingString = null;
      i += 1;
      while (i < streamText.length && streamText[i] !== "]") {
        const inner = streamText[i];
        if (inner === "(") {
          const decoded = decodePdfLiteralBytes(streamText, i);
          if (!appendDecoded(decoded.bytes, false)) {
            return { ok: false, reason: "budget_exceeded" };
          }
          i = decoded.nextIndex;
        } else if (inner === "<" && streamText[i + 1] !== "<") {
          const close = streamText.indexOf(">", i + 1);
          if (close === -1) break;
          if (
            !appendDecoded(
              decodePdfHexBytes(streamText.slice(i + 1, close)),
              true,
            )
          ) {
            return { ok: false, reason: "budget_exceeded" };
          }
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
            currentLine.length > 0 &&
            !currentLine.endsWith(" ")
          ) {
            if (budget.remainingBytes < 1) {
              return { ok: false, reason: "budget_exceeded" };
            }
            budget.remainingBytes -= 1;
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
      ch === "T" &&
      streamText[i + 1] === "j" &&
      isPdfOpBoundary(streamText[i - 1]) &&
      isPdfOpBoundary(streamText[i + 2])
    ) {
      if (pendingString !== null) {
        const operand = pendingString;
        pendingString = null;
        if (!appendDecoded(operand.bytes, operand.isHex)) {
          return { ok: false, reason: "budget_exceeded" };
        }
      }
      i += 2;
      continue;
    }

    if (
      (ch === "'" || ch === '"') &&
      isPdfOpBoundary(streamText[i - 1]) &&
      isPdfOpBoundary(streamText[i + 1])
    ) {
      if (!flushLine()) {
        return { ok: false, reason: "budget_exceeded" };
      }
      if (pendingString !== null) {
        const operand = pendingString;
        pendingString = null;
        if (!appendDecoded(operand.bytes, operand.isHex)) {
          return { ok: false, reason: "budget_exceeded" };
        }
      }
      i += 1;
      continue;
    }

    if (
      ch === "T" &&
      (streamText[i + 1] === "*" ||
        streamText[i + 1] === "d" ||
        streamText[i + 1] === "D" ||
        streamText[i + 1] === "m") &&
      isPdfOpBoundary(streamText[i - 1]) &&
      isPdfOpBoundary(streamText[i + 2])
    ) {
      pendingString = null;
      if (!flushLine()) {
        return { ok: false, reason: "budget_exceeded" };
      }
      i += 2;
      continue;
    }

    i += 1;
  }

  if (!flushLine()) {
    return { ok: false, reason: "budget_exceeded" };
  }
  return { ok: true, text: lines.join("\n"), mappedCount, unmappedCount };
}

const MAX_PDF_STREAM_FILTERS = 8;

function isPdfWhitespaceByte(code: number): boolean {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20
  );
}

function parseHexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function decodePdfAsciiHex(
  input: Buffer,
  maxOutputBytes: number,
): { readonly ok: true; readonly bytes: Buffer } | FailedAttachmentExtraction {
  const out: number[] = [];
  let highNibble = -1;
  for (let i = 0; i < input.length; i += 1) {
    const code = input[i];
    if (code === undefined) break;
    if (isPdfWhitespaceByte(code)) continue;
    if (code === 0x3e) break;
    const digit = parseHexDigit(code);
    if (digit === -1) {
      return {
        ok: false,
        code: "corrupt",
        message: "Malformed ASCIIHexDecode PDF stream",
      };
    }
    if (highNibble === -1) {
      highNibble = digit;
    } else {
      if (out.length >= maxOutputBytes) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF decompressed content exceeds 20 MB limit",
        };
      }
      out.push((highNibble << 4) | digit);
      highNibble = -1;
    }
  }
  if (highNibble !== -1) {
    if (out.length >= maxOutputBytes) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF decompressed content exceeds 20 MB limit",
      };
    }
    out.push(highNibble << 4);
  }
  return { ok: true, bytes: Buffer.from(out) };
}

function decodePdfAscii85(
  input: Buffer,
  maxOutputBytes: number,
): { readonly ok: true; readonly bytes: Buffer } | FailedAttachmentExtraction {
  const out: number[] = [];
  const tuple: number[] = [];
  let i = 0;
  while (i < input.length) {
    const code = input[i];
    if (code === undefined) break;
    if (isPdfWhitespaceByte(code)) {
      i += 1;
      continue;
    }
    if (code === 0x7e) {
      let nextIdx = i + 1;
      while (
        nextIdx < input.length &&
        isPdfWhitespaceByte(input[nextIdx] ?? 0)
      ) {
        nextIdx += 1;
      }
      if (input[nextIdx] !== 0x3e) {
        return {
          ok: false,
          code: "corrupt",
          message: "Malformed ASCII85Decode EOD marker",
        };
      }
      break;
    }
    if (code === 0x7a) {
      if (tuple.length !== 0) {
        return {
          ok: false,
          code: "corrupt",
          message: "Malformed ASCII85Decode zero-tuple placement",
        };
      }
      if (out.length + 4 > maxOutputBytes) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF decompressed content exceeds 20 MB limit",
        };
      }
      out.push(0, 0, 0, 0);
      i += 1;
      continue;
    }
    if (code < 0x21 || code > 0x75) {
      return {
        ok: false,
        code: "corrupt",
        message: "Malformed ASCII85Decode character",
      };
    }
    tuple.push(code - 0x21);
    if (tuple.length === 5) {
      let val = 0;
      for (const d of tuple) {
        val = val * 85 + d;
      }
      if (val > 0xffffffff) {
        return {
          ok: false,
          code: "corrupt",
          message: "ASCII85Decode tuple overflow",
        };
      }
      if (out.length + 4 > maxOutputBytes) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF decompressed content exceeds 20 MB limit",
        };
      }
      out.push(
        (val >>> 24) & 0xff,
        (val >>> 16) & 0xff,
        (val >>> 8) & 0xff,
        val & 0xff,
      );
      tuple.length = 0;
    }
    i += 1;
  }

  if (tuple.length === 1) {
    return {
      ok: false,
      code: "corrupt",
      message: "Truncated ASCII85Decode final tuple",
    };
  }
  if (tuple.length > 1) {
    const emitCount = tuple.length - 1;
    while (tuple.length < 5) {
      tuple.push(84);
    }
    let val = 0;
    for (const d of tuple) {
      val = val * 85 + d;
    }
    if (val > 0xffffffff) {
      return {
        ok: false,
        code: "corrupt",
        message: "ASCII85Decode final tuple overflow",
      };
    }
    if (out.length + emitCount > maxOutputBytes) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF decompressed content exceeds 20 MB limit",
      };
    }
    const bytes4 = [
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff,
    ];
    for (let k = 0; k < emitCount; k += 1) {
      out.push(bytes4[k] ?? 0);
    }
  }
  return { ok: true, bytes: Buffer.from(out) };
}

function decodePdfFlate(
  input: Buffer,
  maxOutputBytes: number,
): { readonly ok: true; readonly bytes: Buffer } | FailedAttachmentExtraction {
  try {
    return {
      ok: true,
      bytes: inflateSync(input, { maxOutputLength: maxOutputBytes }),
    };
  } catch (err) {
    if (isZlibRangeError(err)) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF decompressed content exceeds 20 MB limit",
      };
    }
    try {
      return {
        ok: true,
        bytes: inflateRawSync(input, { maxOutputLength: maxOutputBytes }),
      };
    } catch (rawErr) {
      if (isZlibRangeError(rawErr)) {
        return {
          ok: false,
          code: "bomb_detected",
          message: "PDF decompressed content exceeds 20 MB limit",
        };
      }
      return {
        ok: false,
        code: "corrupt",
        message: "Corrupt FlateDecode PDF stream",
      };
    }
  }
}

function parsePdfTopLevelFilterEntry(
  dictText: string,
):
  | { readonly ok: true; readonly filters: readonly string[] }
  | FailedAttachmentExtraction {
  const inner =
    dictText.startsWith("<<") && dictText.endsWith(">>")
      ? dictText.slice(2, -2)
      : dictText;
  let dictDepth = 0;
  let i = 0;

  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "%") {
      const nl = inner.indexOf("\n", i);
      i = nl === -1 ? inner.length : nl + 1;
      continue;
    }
    if (ch === "(") {
      i = decodePdfLiteralBytes(inner, i).nextIndex;
      continue;
    }
    if (ch === "<" && inner[i + 1] === "<") {
      dictDepth += 1;
      i += 2;
      continue;
    }
    if (ch === ">" && inner[i + 1] === ">") {
      dictDepth = Math.max(0, dictDepth - 1);
      i += 2;
      continue;
    }
    if (
      dictDepth === 0 &&
      ch === "/" &&
      inner.startsWith("/Filter", i) &&
      !/[a-zA-Z0-9_.-]/.test(inner[i + 7] ?? "")
    ) {
      let cursor = i + 7;
      while (cursor < inner.length) {
        const c = inner[cursor];
        if (c === "%") {
          const nl = inner.indexOf("\n", cursor);
          cursor = nl === -1 ? inner.length : nl + 1;
          continue;
        }
        if (c !== undefined && /\s/.test(c)) {
          cursor += 1;
          continue;
        }
        break;
      }

      if (inner[cursor] === "/") {
        let nameEnd = cursor + 1;
        while (
          nameEnd < inner.length &&
          /[^\s/<>()[\]{}%]/.test(inner[nameEnd] ?? "")
        ) {
          nameEnd += 1;
        }
        const name = inner.slice(cursor + 1, nameEnd);
        if (name.length === 0) {
          return {
            ok: false,
            code: "unsupported_encoding",
            message: "Malformed PDF /Filter name",
          };
        }
        return { ok: true, filters: [name] };
      }

      if (inner[cursor] === "[") {
        const filters: string[] = [];
        let arrCursor = cursor + 1;
        while (arrCursor < inner.length) {
          const c = inner[arrCursor];
          if (c === "%") {
            const nl = inner.indexOf("\n", arrCursor);
            arrCursor = nl === -1 ? inner.length : nl + 1;
            continue;
          }
          if (c !== undefined && /\s/.test(c)) {
            arrCursor += 1;
            continue;
          }
          if (c === "]") {
            return { ok: true, filters };
          }
          if (c === "/") {
            let nameEnd = arrCursor + 1;
            while (
              nameEnd < inner.length &&
              /[^\s/<>()[\]{}%]/.test(inner[nameEnd] ?? "")
            ) {
              nameEnd += 1;
            }
            const name = inner.slice(arrCursor + 1, nameEnd);
            if (name.length === 0) {
              return {
                ok: false,
                code: "unsupported_encoding",
                message: "Malformed PDF /Filter array entry",
              };
            }
            filters.push(name);
            if (filters.length > MAX_PDF_STREAM_FILTERS) {
              return {
                ok: false,
                code: "bomb_detected",
                message: "PDF stream filter chain exceeds safe length",
              };
            }
            arrCursor = nameEnd;
            continue;
          }
          return {
            ok: false,
            code: "unsupported_encoding",
            message: "Unsupported PDF /Filter array token",
          };
        }
        return {
          ok: false,
          code: "corrupt",
          message: "Unterminated PDF /Filter array",
        };
      }

      return {
        ok: false,
        code: "unsupported_encoding",
        message: "Unsupported PDF /Filter value",
      };
    }
    i += 1;
  }

  return { ok: true, filters: [] };
}

function hasUnsupportedDecodePredictor(dictText: string): boolean {
  const predictorMatch = /\/Predictor\s+(\d+)/.exec(dictText);
  if (predictorMatch?.[1] === undefined) return false;
  return Number.parseInt(predictorMatch[1], 10) > 1;
}

function decompressPdfStream(
  rawStream: Buffer,
  dictText: string,
  remainingBudget: number,
):
  | {
      readonly ok: true;
      readonly bytes: Buffer | null;
      readonly error: FailedAttachmentExtraction | null;
    }
  | FailedAttachmentExtraction {
  if (remainingBudget <= 0) {
    return {
      ok: false,
      code: "bomb_detected",
      message: "PDF decompressed content exceeds 20 MB limit",
    };
  }

  const parsedFilters = parsePdfTopLevelFilterEntry(dictText);
  if (!parsedFilters.ok) {
    if (parsedFilters.code === "bomb_detected") {
      return parsedFilters;
    }
    return { ok: true, bytes: null, error: parsedFilters };
  }

  if (parsedFilters.filters.length === 0) {
    if (rawStream.length > remainingBudget) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF content exceeds 20 MB limit",
      };
    }
    return { ok: true, bytes: Buffer.from(rawStream), error: null };
  }

  let current = rawStream;
  for (const filter of parsedFilters.filters) {
    if (filter === "FlateDecode" || filter === "Fl") {
      if (hasUnsupportedDecodePredictor(dictText)) {
        return {
          ok: true,
          bytes: null,
          error: {
            ok: false,
            code: "unsupported_encoding",
            message: "Unsupported PDF FlateDecode predictor",
          },
        };
      }
      const flateRes = decodePdfFlate(current, remainingBudget);
      if (!flateRes.ok) {
        if (flateRes.code === "bomb_detected") return flateRes;
        return { ok: true, bytes: null, error: flateRes };
      }
      current = flateRes.bytes;
      continue;
    }

    if (filter === "ASCIIHexDecode" || filter === "AHx") {
      const hexRes = decodePdfAsciiHex(current, remainingBudget);
      if (!hexRes.ok) {
        if (hexRes.code === "bomb_detected") return hexRes;
        return { ok: true, bytes: null, error: hexRes };
      }
      current = hexRes.bytes;
      continue;
    }

    if (filter === "ASCII85Decode" || filter === "A85") {
      const a85Res = decodePdfAscii85(current, remainingBudget);
      if (!a85Res.ok) {
        if (a85Res.code === "bomb_detected") return a85Res;
        return { ok: true, bytes: null, error: a85Res };
      }
      current = a85Res.bytes;
      continue;
    }

    return {
      ok: true,
      bytes: null,
      error: {
        ok: false,
        code: "unsupported_encoding",
        message: `Unsupported PDF stream filter /${filter}`,
      },
    };
  }

  return { ok: true, bytes: current, error: null };
}

function extractRefsFromArrayBody(arrBody: string): string[] {
  const refs: string[] = [];
  const refRe = /(\d+)\s+(\d+)\s+R\b/g;
  let ref = refRe.exec(arrBody);
  while (ref !== null) {
    if (ref[1] !== undefined && ref[2] !== undefined) {
      refs.push(`${ref[1]} ${ref[2]}`);
    }
    ref = refRe.exec(arrBody);
  }
  return refs;
}

function collectEntryRefs(
  dictText: string,
  entryName: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
): string[] {
  const re = new RegExp(`/${entryName}(?![a-zA-Z0-9_.-])\\s*`);
  const match = re.exec(dictText);
  if (match === null) return [];
  const start = match.index + match[0].length;
  const tail = dictText.slice(start);
  if (tail.startsWith("[")) {
    const end = tail.indexOf("]");
    if (end === -1) return [];
    return extractRefsFromArrayBody(tail.slice(1, end));
  }
  const single = /^(\d+)\s+(\d+)\s+R\b/.exec(tail);
  if (single?.[1] !== undefined && single[2] !== undefined) {
    const refKey = `${single[1]} ${single[2]}`;
    const refObj = objects.get(refKey);
    if (refObj !== undefined && refObj.streamBytes === null) {
      const trimmed = refObj.dictText.trim();
      if (trimmed.startsWith("[")) {
        const end = trimmed.indexOf("]");
        if (end !== -1) {
          return extractRefsFromArrayBody(trimmed.slice(1, end));
        }
      }
    }
    return [refKey];
  }
  return [];
}

interface OrderedPdfPage {
  readonly contentKeys: readonly string[];
  readonly fontLayers: PdfScopedMap<PdfFontDecoder>;
  readonly xObjectLayers: PdfScopedMap<string>;
}

function parseXObjectMapFromDict(
  xObjectDictText: string,
  caches: PdfResourceCaches,
): Map<string, string> | null {
  const out = new Map<string, string>();
  const inner =
    xObjectDictText.startsWith("<<") && xObjectDictText.endsWith(">>")
      ? xObjectDictText.slice(2, -2)
      : xObjectDictText;

  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "%") {
      const nl = inner.indexOf("\n", i);
      i = nl === -1 ? inner.length : nl + 1;
      continue;
    }
    if (ch === "/") {
      let nameEnd = i + 1;
      while (
        nameEnd < inner.length &&
        /[^\s/<>()[\]{}%]/.test(inner[nameEnd] ?? "")
      ) {
        nameEnd += 1;
      }
      const xObjName = inner.slice(i + 1, nameEnd);
      let cursor = nameEnd;
      while (cursor < inner.length && /\s/.test(inner[cursor] ?? "")) {
        cursor += 1;
      }
      const refMatch = /^(\d+)\s+(\d+)\s+R\b/.exec(inner.slice(cursor));
      if (refMatch?.[1] !== undefined && refMatch[2] !== undefined) {
        if (caches.entriesRemaining <= 0) return null;
        caches.entriesRemaining -= 1;
        out.set(xObjName, `${refMatch[1]} ${refMatch[2]}`);
        i = cursor + refMatch[0].length;
        continue;
      }
      i = nameEnd;
      continue;
    }
    i += 1;
  }
  return out;
}

function resolveFontMapEntry(
  resDictText: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  caches: PdfResourceCaches,
): ReadonlyMap<string, PdfFontDecoder> | null {
  const fontEntry = findDictEntryValue(resDictText, "Font");
  if (fontEntry === null) return EMPTY_PDF_RESOURCES.fonts;
  if (fontEntry.kind === "ref") {
    const cached = caches.fontDictCache.get(fontEntry.key);
    if (cached !== undefined) return cached;
    const fontDictText = objects.get(fontEntry.key)?.dictText ?? null;
    if (fontDictText === null) {
      caches.fontDictCache.set(fontEntry.key, EMPTY_PDF_RESOURCES.fonts);
      return EMPTY_PDF_RESOURCES.fonts;
    }
    const parsed = parseFontMapFromFontDict(fontDictText, objects, caches);
    if (parsed === null) return null;
    caches.fontDictCache.set(fontEntry.key, parsed);
    return parsed;
  }
  return parseFontMapFromFontDict(fontEntry.text, objects, caches);
}

function resolveXObjectMapEntry(
  resDictText: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  caches: PdfResourceCaches,
): ReadonlyMap<string, string> | null {
  const xObjEntry = findDictEntryValue(resDictText, "XObject");
  if (xObjEntry === null) return EMPTY_PDF_RESOURCES.xObjects;
  if (xObjEntry.kind === "ref") {
    const cached = caches.xObjectDictCache.get(xObjEntry.key);
    if (cached !== undefined) return cached;
    const xObjDictText = objects.get(xObjEntry.key)?.dictText ?? null;
    if (xObjDictText === null) {
      caches.xObjectDictCache.set(xObjEntry.key, EMPTY_PDF_RESOURCES.xObjects);
      return EMPTY_PDF_RESOURCES.xObjects;
    }
    const parsed = parseXObjectMapFromDict(xObjDictText, caches);
    if (parsed === null) return null;
    caches.xObjectDictCache.set(xObjEntry.key, parsed);
    return parsed;
  }
  return parseXObjectMapFromDict(xObjEntry.text, caches);
}

function resolveDirectResources(
  ownerDict: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  caches: PdfResourceCaches,
): PdfResolvedResources | null {
  const resEntry = findDictEntryValue(ownerDict, "Resources");
  if (resEntry === null) return EMPTY_PDF_RESOURCES;
  if (resEntry.kind === "ref") {
    const cached = caches.resourcesCache.get(resEntry.key);
    if (cached !== undefined) return cached;
    const resDictText = objects.get(resEntry.key)?.dictText ?? null;
    if (resDictText === null) {
      caches.resourcesCache.set(resEntry.key, EMPTY_PDF_RESOURCES);
      return EMPTY_PDF_RESOURCES;
    }
    const fonts = resolveFontMapEntry(resDictText, objects, caches);
    if (fonts === null) return null;
    const xObjects = resolveXObjectMapEntry(resDictText, objects, caches);
    if (xObjects === null) return null;
    const resolved: PdfResolvedResources = { fonts, xObjects };
    caches.resourcesCache.set(resEntry.key, resolved);
    return resolved;
  }

  const fonts = resolveFontMapEntry(resEntry.text, objects, caches);
  if (fonts === null) return null;
  const xObjects = resolveXObjectMapEntry(resEntry.text, objects, caches);
  if (xObjects === null) return null;
  return { fonts, xObjects };
}

function collectOrderedPdfPages(
  latin: string,
  objects: ReadonlyMap<string, PdfIndirectObject>,
  orderedObjects: readonly PdfIndirectObject[],
  caches: PdfResourceCaches,
):
  | { readonly ok: true; readonly pages: readonly OrderedPdfPage[] }
  | FailedAttachmentExtraction {
  let catalogObj: PdfIndirectObject | undefined;
  const rootRe = /\/Root\s+(\d+)\s+(\d+)\s+R\b/g;
  let rootMatch = rootRe.exec(latin);
  while (rootMatch !== null) {
    if (rootMatch[1] !== undefined && rootMatch[2] !== undefined) {
      const candidate = objects.get(`${rootMatch[1]} ${rootMatch[2]}`);
      if (
        candidate !== undefined &&
        findDictEntryValue(candidate.dictText, "Pages") !== null
      ) {
        catalogObj = candidate;
      }
    }
    rootMatch = rootRe.exec(latin);
  }
  if (catalogObj === undefined) {
    for (let idx = orderedObjects.length - 1; idx >= 0; idx -= 1) {
      const candidate = orderedObjects[idx];
      if (
        candidate !== undefined &&
        /\/Type\s*\/Catalog(?![a-zA-Z0-9_])/.test(candidate.dictText)
      ) {
        catalogObj = objects.get(candidate.key);
        break;
      }
    }
  }

  let pagesRootKey: string | null = null;
  if (catalogObj !== undefined) {
    const pagesEntry = findDictEntryValue(catalogObj.dictText, "Pages");
    if (pagesEntry?.kind === "ref") {
      pagesRootKey = pagesEntry.key;
    }
  }
  if (pagesRootKey === null) {
    for (let idx = orderedObjects.length - 1; idx >= 0; idx -= 1) {
      const candidate = orderedObjects[idx];
      if (
        candidate !== undefined &&
        /\/Type\s*\/Pages(?![a-zA-Z0-9_])/.test(candidate.dictText) &&
        findDictEntryValue(candidate.dictText, "Parent") === null
      ) {
        pagesRootKey = candidate.key;
        break;
      }
    }
  }

  if (pagesRootKey === null) {
    return { ok: true, pages: [] };
  }

  const pages: OrderedPdfPage[] = [];
  const visited = new Set<string>();
  const stack: {
    readonly key: string;
    readonly depth: number;
    readonly inheritedFonts: PdfScopedMap<PdfFontDecoder>;
    readonly inheritedXObjects: PdfScopedMap<string>;
  }[] = [
    {
      key: pagesRootKey,
      depth: 0,
      inheritedFonts: [],
      inheritedXObjects: [],
    },
  ];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.depth > MAX_PDF_PAGE_TREE_DEPTH) {
      return {
        ok: false,
        code: "bomb_detected",
        message: `PDF page tree exceeds maximum depth of ${String(MAX_PDF_PAGE_TREE_DEPTH)}`,
      };
    }
    if (visited.has(frame.key)) continue;
    visited.add(frame.key);

    const node = objects.get(frame.key);
    if (node === undefined) continue;

    const ownRes = resolveDirectResources(node.dictText, objects, caches);
    if (ownRes === null) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF resource dictionaries exceed maximum entry limit",
      };
    }
    const mergedFonts = extendScopedMap(frame.inheritedFonts, ownRes.fonts);
    const mergedXObjects = extendScopedMap(
      frame.inheritedXObjects,
      ownRes.xObjects,
    );

    const isPagesNode =
      /\/Type\s*\/Pages(?![a-zA-Z0-9_])/.test(node.dictText) ||
      (/\/Kids(?![a-zA-Z0-9_.-])/.test(node.dictText) &&
        !/\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(node.dictText));

    if (isPagesNode) {
      const kids = collectEntryRefs(node.dictText, "Kids", objects);
      for (let idx = kids.length - 1; idx >= 0; idx -= 1) {
        const kidKey = kids[idx];
        if (kidKey !== undefined) {
          stack.push({
            key: kidKey,
            depth: frame.depth + 1,
            inheritedFonts: mergedFonts,
            inheritedXObjects: mergedXObjects,
          });
        }
      }
      continue;
    }

    if (/\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(node.dictText)) {
      if (pages.length >= MAX_PDF_PAGES) {
        return {
          ok: false,
          code: "bomb_detected",
          message: `PDF exceeds maximum of ${String(MAX_PDF_PAGES)} pages`,
        };
      }
      pages.push({
        contentKeys: collectEntryRefs(node.dictText, "Contents", objects),
        fontLayers: mergedFonts,
        xObjectLayers: mergedXObjects,
      });
    }
  }

  return { ok: true, pages };
}

function parsePdfDirectIntEntry(dictText: string, name: string): number | null {
  const re = new RegExp(
    `/${name}(?![a-zA-Z0-9_.-])\\s+(\\d+)\\b(?!\\s+\\d+\\s+R)`,
  );
  const match = re.exec(dictText);
  if (match?.[1] === undefined) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function expandPdfObjectStream(
  obj: PdfIndirectObject,
  maxObjectsRemaining: number,
):
  | { readonly ok: true; readonly expanded: readonly PdfIndirectObject[] }
  | FailedAttachmentExtraction {
  if (obj.streamError !== null) {
    return obj.streamError;
  }
  if (obj.streamBytes === null) {
    return {
      ok: false,
      code: "corrupt",
      message: "PDF object stream has no readable bytes",
    };
  }
  const count = parsePdfDirectIntEntry(obj.dictText, "N");
  const first = parsePdfDirectIntEntry(obj.dictText, "First");
  if (count === null || first === null || first > obj.streamBytes.length) {
    return {
      ok: false,
      code: "corrupt",
      message: "Malformed PDF object stream header",
    };
  }
  if (count > maxObjectsRemaining) {
    return {
      ok: false,
      code: "bomb_detected",
      message: `PDF exceeds maximum of ${String(MAX_PDF_OBJECTS)} objects`,
    };
  }
  if (count === 0) {
    return { ok: true, expanded: [] };
  }

  const headerText = obj.streamBytes
    .subarray(0, first)
    .toString("latin1")
    .replace(/%[^\r\n]*/g, " ");
  const headerNums: number[] = [];
  const intRe = /\d+/g;
  let intMatch = intRe.exec(headerText);
  while (intMatch !== null && headerNums.length < count * 2) {
    headerNums.push(Number.parseInt(intMatch[0], 10));
    intMatch = intRe.exec(headerText);
  }
  if (headerNums.length < count * 2) {
    return {
      ok: false,
      code: "corrupt",
      message: "Truncated PDF object stream index",
    };
  }

  const bodyLen = obj.streamBytes.length - first;
  const indexEntries: {
    readonly objNum: number;
    readonly relOffset: number;
    readonly order: number;
  }[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    const objNum = headerNums[idx * 2];
    const relOffset = headerNums[idx * 2 + 1];
    if (
      objNum === undefined ||
      relOffset === undefined ||
      objNum <= 0 ||
      relOffset < 0 ||
      relOffset > bodyLen
    ) {
      return {
        ok: false,
        code: "corrupt",
        message: "Invalid PDF object stream offset",
      };
    }
    indexEntries.push({ objNum, relOffset, order: idx });
  }

  const byOffset = [...indexEntries].sort(
    (a, b) => a.relOffset - b.relOffset || a.order - b.order,
  );
  const expandedByOrder: (PdfIndirectObject | undefined)[] = Array.from({
    length: count,
  });
  for (let idx = 0; idx < byOffset.length; idx += 1) {
    const entry = byOffset[idx];
    if (entry === undefined) continue;
    const start = first + entry.relOffset;
    const nextEntry = byOffset[idx + 1];
    const end =
      nextEntry !== undefined
        ? first + nextEntry.relOffset
        : obj.streamBytes.length;
    const body = obj.streamBytes.subarray(start, end).toString("latin1").trim();
    const dictText = body.startsWith("<<")
      ? (extractBalancedPdfDict(body, 0) ?? body)
      : body;
    expandedByOrder[entry.order] = {
      key: `${String(entry.objNum)} 0`,
      dictText,
      streamBytes: null,
      streamError: null,
    };
  }

  const expanded: PdfIndirectObject[] = [];
  for (const item of expandedByOrder) {
    if (item !== undefined) expanded.push(item);
  }
  return { ok: true, expanded };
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
  let objectCount = 0;
  const objects = new Map<string, PdfIndirectObject>();
  const orderedObjects: PdfIndirectObject[] = [];
  const objHeaderRe = /\b(\d+)\s+(\d+)\s+obj\b/g;
  let objMatch = objHeaderRe.exec(latin);

  while (objMatch !== null) {
    objectCount += 1;
    if (objectCount > MAX_PDF_OBJECTS) {
      return {
        ok: false,
        code: "bomb_detected",
        message: `PDF exceeds maximum of ${String(MAX_PDF_OBJECTS)} objects`,
      };
    }

    const objKey = `${objMatch[1] ?? "0"} ${objMatch[2] ?? "0"}`;
    const bodyStart = objMatch.index + objMatch[0].length;
    const endObjPos = latin.indexOf("endobj", bodyStart);
    const streamSearchLimit = endObjPos === -1 ? latin.length : endObjPos;
    const streamMarkerMatch = /\bstream(?:\r\n|\n)/.exec(
      latin.slice(bodyStart, streamSearchLimit),
    );

    let dictText = "";
    let streamBytes: Buffer | null = null;
    let streamError: FailedAttachmentExtraction | null = null;
    let nextCursor = endObjPos === -1 ? latin.length : endObjPos + 6;

    if (streamMarkerMatch !== null) {
      const headerPart = latin.slice(
        bodyStart,
        bodyStart + streamMarkerMatch.index,
      );
      const dictOpen = headerPart.indexOf("<<");
      dictText =
        dictOpen !== -1
          ? (extractBalancedPdfDict(headerPart, dictOpen) ?? headerPart)
          : headerPart;

      const streamStart =
        bodyStart + streamMarkerMatch.index + streamMarkerMatch[0].length;
      const directLengthMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(
        dictText,
      );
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
        const endStreamMarker = latin.indexOf("endstream", streamStart);
        if (endStreamMarker !== -1) {
          streamEnd = endStreamMarker;
          if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0a) {
            streamEnd -= 1;
          }
          if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0d) {
            streamEnd -= 1;
          }
        }
      }

      if (streamEnd !== -1) {
        const rawStream = buf.subarray(streamStart, streamEnd);
        const decompressed = decompressPdfStream(
          rawStream,
          dictText,
          MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES - totalDecompressed,
        );
        if (!decompressed.ok) {
          return decompressed;
        }
        streamBytes = decompressed.bytes;
        streamError = decompressed.error;
        if (streamBytes !== null) {
          totalDecompressed += streamBytes.length;
          if (totalDecompressed > MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES) {
            return {
              ok: false,
              code: "bomb_detected",
              message: "PDF decompressed content exceeds 20 MB limit",
            };
          }
        }
        const afterStream = latin.indexOf("endobj", streamEnd);
        nextCursor = afterStream === -1 ? streamEnd : afterStream + 6;
      }
    } else {
      const bodyPart = latin.slice(bodyStart, streamSearchLimit);
      const dictOpen = bodyPart.indexOf("<<");
      dictText =
        dictOpen !== -1
          ? (extractBalancedPdfDict(bodyPart, dictOpen) ?? bodyPart)
          : bodyPart;
    }

    const record: PdfIndirectObject = {
      key: objKey,
      dictText,
      streamBytes,
      streamError,
    };
    objects.set(objKey, record);
    orderedObjects.push(record);

    if (/\/Type\s*\/ObjStm(?![a-zA-Z0-9_])/.test(dictText)) {
      const expandedRes = expandPdfObjectStream(
        record,
        MAX_PDF_OBJECTS - objectCount,
      );
      if (!expandedRes.ok) {
        return expandedRes;
      }
      for (const compressedObj of expandedRes.expanded) {
        objectCount += 1;
        if (objectCount > MAX_PDF_OBJECTS) {
          return {
            ok: false,
            code: "bomb_detected",
            message: `PDF exceeds maximum of ${String(MAX_PDF_OBJECTS)} objects`,
          };
        }
        if (/\/Encrypt\b/.test(compressedObj.dictText)) {
          return {
            ok: false,
            code: "corrupt",
            message: "Encrypted PDF attachments are not supported",
          };
        }
        if (/\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(compressedObj.dictText)) {
          pageCount += 1;
          if (pageCount > MAX_PDF_PAGES) {
            return {
              ok: false,
              code: "bomb_detected",
              message: `PDF exceeds maximum of ${String(MAX_PDF_PAGES)} pages`,
            };
          }
        }
        objects.set(compressedObj.key, compressedObj);
        orderedObjects.push(compressedObj);
      }
    }

    objHeaderRe.lastIndex = Math.max(nextCursor, bodyStart);
    objMatch = objHeaderRe.exec(latin);
  }

  const resourceCaches: PdfResourceCaches = {
    cmapCache: new Map(),
    fontDecoderCache: new Map(),
    fontDictCache: new Map(),
    xObjectDictCache: new Map(),
    resourcesCache: new Map(),
    entriesRemaining: MAX_PDF_RESOURCE_ENTRIES,
    cmapEntriesRemaining: MAX_CMAP_ENTRIES,
    cmapBytesRemaining: MAX_CMAP_TOTAL_BYTES,
  };

  const orderedPagesResult = collectOrderedPdfPages(
    latin,
    objects,
    orderedObjects,
    resourceCaches,
  );
  if (!orderedPagesResult.ok) {
    return orderedPagesResult;
  }

  const extractedSections: string[] = [];
  const decodedBudget: PdfDecodedTextBudget = {
    remainingBytes: MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  };
  const streamBudget: PdfDecodedTextBudget = {
    remainingBytes: MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  };
  const formExpansionState: PdfFormExpansionState = {
    objects,
    resourceCaches,
    streamBudget,
    invocationsRemaining: MAX_PDF_FORM_INVOCATIONS,
  };
  let totalMappedChars = 0;
  let totalUnmappedGlyphs = 0;

  const appendExtractedSection = (
    streamStr: string,
    fontLayers: PdfScopedMap<PdfFontDecoder>,
    xObjectLayers?: PdfScopedMap<string>,
  ): FailedAttachmentExtraction | null => {
    const extracted = extractTextFromPdfContentStream(
      streamStr,
      fontLayers,
      decodedBudget,
      xObjectLayers !== undefined
        ? {
            state: formExpansionState,
            xObjectLayers,
            activeForms: new Set(),
            depth: 0,
          }
        : undefined,
    );
    if (!extracted.ok) {
      if (extracted.reason === "stream_error") {
        return extracted.error;
      }
      return {
        ok: false,
        code: "bomb_detected",
        message: "PDF decoded text exceeds 20 MB limit",
      };
    }
    totalMappedChars += extracted.mappedCount;
    totalUnmappedGlyphs += extracted.unmappedCount;
    if (extracted.text.length > 0) {
      if (extractedSections.length > 0) {
        if (decodedBudget.remainingBytes < 2) {
          return {
            ok: false,
            code: "bomb_detected",
            message: "PDF decoded text exceeds 20 MB limit",
          };
        }
        decodedBudget.remainingBytes -= 2;
      }
      extractedSections.push(extracted.text);
    }
    return null;
  };

  if (orderedPagesResult.pages.length > 0) {
    for (const page of orderedPagesResult.pages) {
      const pageStreamParts: string[] = [];
      for (const contentKey of page.contentKeys) {
        const obj = objects.get(contentKey);
        if (obj === undefined) continue;
        if (/\/Subtype\s*\/Image(?![a-zA-Z0-9_])/.test(obj.dictText)) continue;
        if (obj.streamError !== null) {
          return obj.streamError;
        }
        if (obj.streamBytes === null) continue;
        if (obj.streamBytes.length > streamBudget.remainingBytes) {
          return {
            ok: false,
            code: "bomb_detected",
            message: "PDF decompressed content exceeds 20 MB limit",
          };
        }
        streamBudget.remainingBytes -= obj.streamBytes.length;
        const streamStr = obj.streamBytes.toString("latin1");
        if (streamStr.includes("begincmap")) continue;
        pageStreamParts.push(streamStr);
      }
      if (pageStreamParts.length === 0) continue;
      const combined = pageStreamParts.join("\n");
      if (!combined.includes("BT") && !/\bDo(?![a-zA-Z0-9_])/.test(combined)) {
        continue;
      }
      const err = appendExtractedSection(
        combined,
        page.fontLayers,
        page.xObjectLayers,
      );
      if (err !== null) return err;
    }
  } else {
    const streamFontLayers = new Map<string, PdfScopedMap<PdfFontDecoder>>();
    const fallbackLayers: ReadonlyMap<string, PdfFontDecoder>[] = [];
    const seenFallbackMaps = new Set<ReadonlyMap<string, PdfFontDecoder>>();

    const addFallbackMap = (map: ReadonlyMap<string, PdfFontDecoder>) => {
      if (map.size > 0 && !seenFallbackMaps.has(map)) {
        seenFallbackMaps.add(map);
        fallbackLayers.push(map);
      }
    };

    for (const obj of orderedObjects) {
      if (
        /\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(obj.dictText) ||
        /\/Subtype\s*\/Form(?![a-zA-Z0-9_])/.test(obj.dictText)
      ) {
        const ownRes = resolveDirectResources(
          obj.dictText,
          objects,
          resourceCaches,
        );
        if (ownRes === null) {
          return {
            ok: false,
            code: "bomb_detected",
            message: "PDF resource dictionaries exceed maximum entry limit",
          };
        }
        addFallbackMap(ownRes.fonts);
        if (ownRes.fonts.size > 0) {
          const layers: PdfScopedMap<PdfFontDecoder> = [ownRes.fonts];
          if (/\/Subtype\s*\/Form(?![a-zA-Z0-9_])/.test(obj.dictText)) {
            streamFontLayers.set(obj.key, layers);
          }
          for (const contentKey of collectEntryRefs(
            obj.dictText,
            "Contents",
            objects,
          )) {
            streamFontLayers.set(contentKey, layers);
          }
        }
      } else if (/\/Font(?![a-zA-Z0-9_.-])/.test(obj.dictText)) {
        const resolved = resolveFontMapEntry(
          obj.dictText,
          objects,
          resourceCaches,
        );
        if (resolved === null) {
          return {
            ok: false,
            code: "bomb_detected",
            message: "PDF resource dictionaries exceed maximum entry limit",
          };
        }
        addFallbackMap(resolved);
      }
    }

    for (const obj of orderedObjects) {
      if (
        /\/Subtype\s*\/Image(?![a-zA-Z0-9_])/.test(obj.dictText) ||
        /\/Type\s*\/(?:XRef|ObjStm|Metadata)(?![a-zA-Z0-9_])/.test(
          obj.dictText,
        ) ||
        /\/Length[123](?![a-zA-Z0-9_])/.test(obj.dictText)
      ) {
        continue;
      }
      if (obj.streamError !== null) {
        return obj.streamError;
      }
      if (obj.streamBytes === null) continue;
      const streamStr = obj.streamBytes.toString("latin1");
      if (streamStr.includes("begincmap") || !streamStr.includes("BT"))
        continue;
      const fontLayers = streamFontLayers.get(obj.key) ?? fallbackLayers;
      const err = appendExtractedSection(streamStr, fontLayers);
      if (err !== null) return err;
    }
  }

  const markdownBody = normalizePlainText(extractedSections.join("\n\n"));
  if (
    totalUnmappedGlyphs > 0 &&
    (markdownBody.length === 0 || totalUnmappedGlyphs > totalMappedChars)
  ) {
    return {
      ok: false,
      code: "unsupported_encoding",
      message: "PDF font encoding could not be mapped to readable Unicode text",
    };
  }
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

export interface ZipCentralEntry {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export function isSafeArchiveEntryPath(rawPath: string): boolean {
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

export function parseZipCentralDirectory(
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

export function inflateZipEntry(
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

const EPUB_CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container";
const EPUB_OPF_NS = "http://www.idpf.org/2007/opf";
const EPUB_DC_NS = "http://purl.org/dc/elements/1.1/";
const EPUB_XHTML_NS = "http://www.w3.org/1999/xhtml";
const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";
const MAX_EPUB_XML_DEPTH = 128;
const MAX_EPUB_XML_NODES = 100_000;
const MAX_EPUB_XML_NS_BINDINGS = 4_096;

const EPUB_HTML_VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

interface XmlNodeLike {
  readonly nodeType: number;
  readonly tagName?: string;
  readonly nodeValue?: string | null;
  readonly textContent?: string | null;
  readonly childNodes?: Iterable<XmlNodeLike>;
  readonly attributes?: Iterable<{
    readonly name: string;
    readonly value: string;
  }>;
  getAttribute?: (name: string) => string | null;
}

type FindXmlElementsResult =
  | { readonly ok: true; readonly elements: readonly XmlNodeLike[] }
  | FailedAttachmentExtraction;

type XmlWalkFrame =
  | {
      readonly kind: "enter";
      readonly node: XmlNodeLike;
      readonly depth: number;
    }
  | {
      readonly kind: "exit";
      readonly previous: readonly (readonly [string, string | undefined])[];
    };

function findXmlElementsByLocalNameNs(
  root: XmlNodeLike,
  expectedLocalName: string,
  expectedNamespace: string,
): FindXmlElementsResult {
  const matches: XmlNodeLike[] = [];
  const targetLocal = expectedLocalName.toLowerCase();
  const activeNs = new Map<string, string>();
  const stack: XmlWalkFrame[] = [{ kind: "enter", node: root, depth: 0 }];
  let nodesVisited = 0;
  let nsBindingsSeen = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;

    if (frame.kind === "exit") {
      for (let i = frame.previous.length - 1; i >= 0; i -= 1) {
        const entry = frame.previous[i];
        if (entry === undefined) continue;
        const [key, prevVal] = entry;
        if (prevVal === undefined) {
          activeNs.delete(key);
        } else {
          activeNs.set(key, prevVal);
        }
      }
      continue;
    }

    const { node, depth } = frame;
    if (depth > MAX_EPUB_XML_DEPTH) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB XML nesting depth exceeds safe limit",
      };
    }
    nodesVisited += 1;
    if (nodesVisited > MAX_EPUB_XML_NODES) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB XML node count exceeds safe limit",
      };
    }

    let previous: [string, string | undefined][] | null = null;
    if (node.nodeType === 1) {
      if (node.attributes !== undefined) {
        for (const attr of node.attributes) {
          if (attr.name === "xmlns" || attr.name.startsWith("xmlns:")) {
            nsBindingsSeen += 1;
            if (nsBindingsSeen > MAX_EPUB_XML_NS_BINDINGS) {
              return {
                ok: false,
                code: "bomb_detected",
                message: "EPUB XML namespace declarations exceed safe limit",
              };
            }
            const key = attr.name === "xmlns" ? "" : attr.name.slice(6);
            previous ??= [];
            previous.push([key, activeNs.get(key)]);
            activeNs.set(key, attr.value.trim());
          }
        }
      }

      const rawTag = node.tagName ?? "";
      const colonIdx = rawTag.indexOf(":");
      const prefix = colonIdx === -1 ? "" : rawTag.slice(0, colonIdx);
      const localName = colonIdx === -1 ? rawTag : rawTag.slice(colonIdx + 1);
      const resolvedNs = activeNs.get(prefix) ?? "";

      if (
        localName.toLowerCase() === targetLocal &&
        (resolvedNs === expectedNamespace ||
          (resolvedNs === "" && prefix === ""))
      ) {
        matches.push(node);
      }
    }

    if (previous !== null && previous.length > 0) {
      stack.push({ kind: "exit", previous });
    }

    if (node.childNodes !== undefined) {
      const children = Array.from(node.childNodes);
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (child !== undefined) {
          stack.push({ kind: "enter", node: child, depth: depth + 1 });
        }
      }
    }
  }

  return { ok: true, elements: matches };
}

type EpubXhtmlFrame =
  | {
      readonly kind: "enter";
      readonly node: XmlNodeLike;
      readonly depth: number;
      readonly insideEpubSwitch?: boolean;
    }
  | {
      readonly kind: "exit";
      readonly closeTag: string | null;
      readonly previous: readonly (readonly [string, string | undefined])[];
    };

const EPUB_XML_PREDEFINED_ENTITIES = new Set([
  "amp",
  "lt",
  "gt",
  "quot",
  "apos",
]);

function decodeEpubXhtmlNamedEntitiesForXml(rawXml: string): string {
  if (!rawXml.includes("&")) return rawXml;
  return rawXml.replace(
    /(<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<!(?:DOCTYPE|doctype)\b[^[>]*(?:\[[\s\S]*?\])?[^>]*>|<\?[\s\S]*?\?>)|&([A-Za-z][A-Za-z0-9]*);/g,
    (
      full,
      protectedSeg: string | undefined,
      entityName: string | undefined,
    ) => {
      if (
        protectedSeg !== undefined ||
        entityName === undefined ||
        EPUB_XML_PREDEFINED_ENTITIES.has(entityName)
      ) {
        return full;
      }
      const decoded = decodeNamedCharacterReference(entityName);
      if (decoded === false) {
        return full;
      }
      return Array.from(decoded)
        .map((ch) => `&#x${(ch.codePointAt(0) ?? 0).toString(16)};`)
        .join("");
    },
  );
}

function escapeEpubXhtmlTextToHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeEpubXhtmlAttrToHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeEpubXhtmlChapter(
  rawXml: string,
  parser: DOMParser,
): { readonly ok: true; readonly html: string } | FailedAttachmentExtraction {
  if (!/\bxmlns(?::[^\s=/>"']+)?\s*=/i.test(rawXml)) {
    return { ok: true, html: rawXml };
  }
  const xmlWithDecodedEntities = decodeEpubXhtmlNamedEntitiesForXml(rawXml);
  const doc = parser.parseFromString(xmlWithDecodedEntities, "text/xml");
  const root: XmlNodeLike | null = doc.documentElement ?? doc;
  if (root === null) {
    return { ok: true, html: rawXml };
  }

  const activeNs = new Map<string, string>();
  const restorePrevious = (
    previous: readonly (readonly [string, string | undefined])[] | null,
  ) => {
    if (previous === null) return;
    for (let i = previous.length - 1; i >= 0; i -= 1) {
      const entry = previous[i];
      if (entry === undefined) continue;
      const [key, prevVal] = entry;
      if (prevVal === undefined) {
        activeNs.delete(key);
      } else {
        activeNs.set(key, prevVal);
      }
    }
  };

  const out: string[] = [];
  const stack: EpubXhtmlFrame[] = [{ kind: "enter", node: root, depth: 0 }];
  let nodesVisited = 0;
  let nsBindingsSeen = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;

    if (frame.kind === "exit") {
      if (frame.closeTag !== null) {
        out.push(`</${frame.closeTag}>`);
      }
      restorePrevious(frame.previous);
      continue;
    }

    const { node, depth } = frame;
    if (depth > MAX_EPUB_XML_DEPTH) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB XML nesting depth exceeds safe limit",
      };
    }
    nodesVisited += 1;
    if (nodesVisited > MAX_EPUB_XML_NODES) {
      return {
        ok: false,
        code: "bomb_detected",
        message: "EPUB XML node count exceeds safe limit",
      };
    }

    if (node.nodeType === 3 || node.nodeType === 4) {
      if (frame.insideEpubSwitch !== true) {
        out.push(escapeEpubXhtmlTextToHtml(node.nodeValue ?? ""));
      }
      continue;
    }

    if (node.nodeType !== 1) {
      if (node.childNodes !== undefined) {
        const children = Array.from(node.childNodes);
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i];
          if (child !== undefined) {
            stack.push({ kind: "enter", node: child, depth: depth + 1 });
          }
        }
      }
      continue;
    }

    let previous: [string, string | undefined][] | null = null;
    const attrParts: string[] = [];
    if (node.attributes !== undefined) {
      for (const attr of node.attributes) {
        if (attr.name === "xmlns" || attr.name.startsWith("xmlns:")) {
          nsBindingsSeen += 1;
          if (nsBindingsSeen > MAX_EPUB_XML_NS_BINDINGS) {
            return {
              ok: false,
              code: "bomb_detected",
              message: "EPUB XML namespace declarations exceed safe limit",
            };
          }
          const key = attr.name === "xmlns" ? "" : attr.name.slice(6);
          previous ??= [];
          previous.push([key, activeNs.get(key)]);
          activeNs.set(key, attr.value.trim());
          continue;
        }
        if (/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(attr.name)) {
          attrParts.push(
            ` ${attr.name.toLowerCase()}="${escapeEpubXhtmlAttrToHtml(attr.value)}"`,
          );
        }
      }
    }

    const rawTag = node.tagName ?? "";
    const colonIdx = rawTag.indexOf(":");
    const prefix = colonIdx === -1 ? "" : rawTag.slice(0, colonIdx);
    const localName = colonIdx === -1 ? rawTag : rawTag.slice(colonIdx + 1);
    const resolvedNs = activeNs.get(prefix) ?? "";
    const isXhtml =
      resolvedNs === EPUB_XHTML_NS || (prefix === "" && !activeNs.has(""));
    const lowerLocal = localName.toLowerCase();

    if (frame.insideEpubSwitch === true) {
      if (resolvedNs === EPUB_OPS_NS && lowerLocal === "default") {
        stack.push({
          kind: "exit",
          closeTag: null,
          previous: previous ?? [],
        });
        if (node.childNodes !== undefined) {
          const children = Array.from(node.childNodes);
          for (let i = children.length - 1; i >= 0; i -= 1) {
            const child = children[i];
            if (child !== undefined) {
              stack.push({ kind: "enter", node: child, depth: depth + 1 });
            }
          }
        }
        continue;
      }
      restorePrevious(previous);
      continue;
    }

    if (resolvedNs === EPUB_OPS_NS && lowerLocal === "switch") {
      stack.push({
        kind: "exit",
        closeTag: null,
        previous: previous ?? [],
      });
      if (node.childNodes !== undefined) {
        const children = Array.from(node.childNodes);
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i];
          if (child !== undefined) {
            stack.push({
              kind: "enter",
              node: child,
              depth: depth + 1,
              insideEpubSwitch: true,
            });
          }
        }
      }
      continue;
    }

    if (
      !isXhtml ||
      lowerLocal === "script" ||
      lowerLocal === "style" ||
      !/^[a-z][a-z0-9-]*$/.test(lowerLocal)
    ) {
      restorePrevious(previous);
      continue;
    }

    const isVoid = EPUB_HTML_VOID_ELEMENTS.has(lowerLocal);
    out.push(`<${lowerLocal}${attrParts.join("")}>`);
    stack.push({
      kind: "exit",
      closeTag: isVoid ? null : lowerLocal,
      previous: previous ?? [],
    });

    if (node.childNodes !== undefined) {
      const children = Array.from(node.childNodes);
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (child !== undefined) {
          stack.push({ kind: "enter", node: child, depth: depth + 1 });
        }
      }
    }
  }

  return { ok: true, html: out.join("") };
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
  const readEntryBytes = (
    name: string,
  ):
    | { readonly ok: true; readonly data: Buffer }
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
    return { ok: true, data: inflated.data };
  };

  const readEntryUtf8 = (
    name: string,
  ):
    | { readonly ok: true; readonly text: string }
    | FailedAttachmentExtraction => {
    const bytesRes = readEntryBytes(name);
    if (!bytesRes.ok) return bytesRes;
    return { ok: true, text: bytesRes.data.toString("utf8") };
  };

  const containerRes = readEntryUtf8("META-INF/container.xml");
  if (!containerRes.ok) return containerRes;

  const parser = new DOMParser();
  const containerDoc = parser.parseFromString(containerRes.text, "text/xml");
  const rootfilesRes = findXmlElementsByLocalNameNs(
    containerDoc,
    "rootfile",
    EPUB_CONTAINER_NS,
  );
  if (!rootfilesRes.ok) return rootfilesRes;
  const opfPathRaw =
    rootfilesRes.elements[0]?.getAttribute?.("full-path")?.trim() ?? "";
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
  const titleNodesRes = findXmlElementsByLocalNameNs(
    opfDoc,
    "title",
    EPUB_DC_NS,
  );
  if (!titleNodesRes.ok) return titleNodesRes;
  const creatorNodesRes = findXmlElementsByLocalNameNs(
    opfDoc,
    "creator",
    EPUB_DC_NS,
  );
  if (!creatorNodesRes.ok) return creatorNodesRes;
  const titleNode = titleNodesRes.elements[0];
  const creatorNode = creatorNodesRes.elements[0];
  const title =
    titleNode?.textContent?.trim().slice(0, 300) ||
    stripFilenameExtension(filename);
  const author = creatorNode?.textContent?.trim().slice(0, 200) || null;

  const itemsRes = findXmlElementsByLocalNameNs(opfDoc, "item", EPUB_OPF_NS);
  if (!itemsRes.ok) return itemsRes;
  const manifestMap = new Map<string, { href: string; mediaType: string }>();
  for (const item of itemsRes.elements) {
    const id = item.getAttribute?.("id")?.trim();
    const href = item.getAttribute?.("href")?.trim();
    const mediaType = (item.getAttribute?.("media-type") ?? "")
      .trim()
      .toLowerCase();
    if (id && href) {
      manifestMap.set(id, { href, mediaType });
    }
  }

  const itemrefsRes = findXmlElementsByLocalNameNs(
    opfDoc,
    "itemref",
    EPUB_OPF_NS,
  );
  if (!itemrefsRes.ok) return itemrefsRes;
  const spineIds: string[] = [];
  for (const itemref of itemrefsRes.elements) {
    const idref = itemref.getAttribute?.("idref")?.trim();
    if (idref) spineIds.push(idref);
  }

  const opfDir = posixPath.dirname(opfPathRaw);
  const chapterMarkdowns: string[] = [];
  const embeddedMediaByPlaceholder = new Map<string, CanonicalEmbeddedMedia>();
  const validatedEpubAssets = new Map<string, Uint8Array | null>();

  const encodeEpubAssetPlaceholder = (assetPath: string): string => {
    const encodedAssetPath = encodeURIComponent(assetPath).replace(
      /[()]/g,
      (ch) => (ch === "(" ? "%28" : "%29"),
    );
    return `almetia-epub-asset:${encodedAssetPath}`;
  };

  const loadValidatedEpubAssetBytes = (
    assetPath: string,
  ): Uint8Array | null => {
    const cached = validatedEpubAssets.get(assetPath);
    if (cached !== undefined) {
      return cached;
    }
    const assetBytesRes = readEntryBytes(assetPath);
    if (!assetBytesRes.ok) {
      validatedEpubAssets.set(assetPath, null);
      return null;
    }
    const assetCopy = new Uint8Array(assetBytesRes.data.byteLength);
    assetCopy.set(assetBytesRes.data);
    if (!verifyRehostImageBytes(assetCopy).ok) {
      validatedEpubAssets.set(assetPath, null);
      return null;
    }
    validatedEpubAssets.set(assetPath, assetCopy);
    return assetCopy;
  };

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
    const normalizedChapterRes = normalizeEpubXhtmlChapter(
      chapterRes.text,
      parser,
    );
    if (!normalizedChapterRes.ok) return normalizedChapterRes;
    const chapterDir = posixPath.dirname(resolvedPath);
    const resolveEpubChapterAssetPath = (rawSrc: string): string | null => {
      const trimmed = rawSrc.trim();
      if (
        trimmed.length === 0 ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
        trimmed.startsWith("//")
      ) {
        return null;
      }
      const strippedQuery = trimmed.split(/[?#]/)[0] ?? "";
      const assetPath = resolveOpfRelativePath(chapterDir, strippedQuery);
      return assetPath !== null && entryMap.has(assetPath) ? assetPath : null;
    };
    const chapterMd = htmlToCleanMarkdown(
      normalizedChapterRes.html,
      undefined,
      {
        canResolveImageSrc: (rawSrc) => {
          const assetPath = resolveEpubChapterAssetPath(rawSrc);
          if (assetPath === null) {
            return false;
          }
          const placeholderUri = encodeEpubAssetPlaceholder(assetPath);
          if (
            !embeddedMediaByPlaceholder.has(placeholderUri) &&
            embeddedMediaByPlaceholder.size >= MAX_MEDIA_PER_DOCUMENT
          ) {
            return false;
          }
          return loadValidatedEpubAssetBytes(assetPath) !== null;
        },
        resolveImageSrc: (rawSrc) => {
          const assetPath = resolveEpubChapterAssetPath(rawSrc);
          if (assetPath === null) {
            return null;
          }
          const placeholderUri = encodeEpubAssetPlaceholder(assetPath);
          if (embeddedMediaByPlaceholder.has(placeholderUri)) {
            return placeholderUri;
          }
          if (embeddedMediaByPlaceholder.size >= MAX_MEDIA_PER_DOCUMENT) {
            return null;
          }
          const validBytes = loadValidatedEpubAssetBytes(assetPath);
          if (validBytes === null) {
            return null;
          }
          embeddedMediaByPlaceholder.set(placeholderUri, {
            placeholderUri,
            bytes: validBytes,
            sourceUrl: null,
          });
          return placeholderUri;
        },
      },
    );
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

  const embeddedMedia = Array.from(embeddedMediaByPlaceholder.values());
  return {
    ok: true,
    format: "epub",
    documentKind: "epub",
    title,
    author,
    markdownBody,
    wordCount: countWords(markdownBody),
    ...(embeddedMedia.length > 0 ? { embeddedMedia } : {}),
  };
}

function parseCharsetFromContentType(
  contentType?: string | null,
): string | null {
  if (!contentType) return null;
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(
    contentType,
  );
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return raw.length > 0 ? raw : null;
}

function sniffHtmlMetaCharset(bytes: Uint8Array): string | null {
  const head = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, 2048),
  ).toString("latin1");
  const direct =
    /<meta\b[^>]*\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"';/>]+))/i.exec(
      head,
    );
  const directRaw = (direct?.[1] ?? direct?.[2] ?? direct?.[3] ?? "").trim();
  if (directRaw.length > 0) return directRaw;

  for (const tagMatch of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = tagMatch[0];
    if (
      !/\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type\b)/i.test(
        tag,
      )
    ) {
      continue;
    }
    const contentMatch =
      /\bcontent\s*=\s*(?:"[^"]*;\s*charset\s*=\s*([^"\s;]+)|'[^']*;\s*charset\s*=\s*([^'\s;]+))/i.exec(
        tag,
      );
    const httpRaw = (contentMatch?.[1] ?? contentMatch?.[2] ?? "").trim();
    if (httpRaw.length > 0) return httpRaw;
  }
  return null;
}

type SupportedTextDecoderEncoding = NonNullable<
  ConstructorParameters<typeof TextDecoder>[0]
>;

const SUPPORTED_TEXT_CHARSETS: ReadonlyMap<
  string,
  SupportedTextDecoderEncoding
> = new Map<string, SupportedTextDecoderEncoding>([
  ["utf-8", "utf-8"],
  ["utf8", "utf-8"],
  ["unicode11utf8", "utf-8"],
  ["ascii", "windows-1252"],
  ["us-ascii", "windows-1252"],
  ["iso-8859-1", "windows-1252"],
  ["iso88591", "windows-1252"],
  ["latin1", "windows-1252"],
  ["latin-1", "windows-1252"],
  ["l1", "windows-1252"],
  ["windows-1252", "windows-1252"],
  ["cp1252", "windows-1252"],
  ["x-cp1252", "windows-1252"],
  ["iso-8859-2", "iso-8859-2"],
  ["iso-8859-3", "iso-8859-3"],
  ["iso-8859-4", "iso-8859-4"],
  ["iso-8859-5", "iso-8859-5"],
  ["iso-8859-6", "iso-8859-6"],
  ["iso-8859-7", "iso-8859-7"],
  ["iso-8859-8", "iso-8859-8"],
  ["iso-8859-10", "iso-8859-10"],
  ["iso-8859-13", "iso-8859-13"],
  ["iso-8859-14", "iso-8859-14"],
  ["iso-8859-15", "iso-8859-15"],
  ["latin9", "iso-8859-15"],
  ["iso-8859-16", "iso-8859-16"],
  ["windows-1250", "windows-1250"],
  ["windows-1251", "windows-1251"],
  ["windows-1253", "windows-1253"],
  ["windows-1254", "windows-1254"],
  ["windows-1255", "windows-1255"],
  ["windows-1256", "windows-1256"],
  ["windows-1257", "windows-1257"],
  ["windows-1258", "windows-1258"],
  ["koi8-r", "koi8-r"],
  ["koi8-u", "koi8-u"],
  ["macintosh", "macintosh"],
  ["mac", "macintosh"],
  ["utf-16le", "utf-16le"],
  ["utf16le", "utf-16le"],
  ["utf-16", "utf-16le"],
  ["utf-16be", "utf-16be"],
  ["utf16be", "utf-16be"],
  ["shift_jis", "shift-jis"],
  ["shift-jis", "shift-jis"],
  ["sjis", "shift-jis"],
  ["euc-jp", "euc-jp"],
  ["iso-2022-jp", "iso-2022-jp"],
  ["gbk", "gbk"],
  ["gb2312", "gbk"],
  ["gb18030", "gb18030"],
  ["big5", "big5"],
  ["euc-kr", "euc-kr"],
]);

function decodeTextAttachmentBytes(
  bytes: Uint8Array,
  contentType: string | null | undefined,
  allowHtmlMetaSniff: boolean,
): { readonly ok: true; readonly text: string } | FailedAttachmentExtraction {
  if (
    bytes.byteLength >= 4 &&
    ((bytes[0] === 0x00 &&
      bytes[1] === 0x00 &&
      bytes[2] === 0xfe &&
      bytes[3] === 0xff) ||
      (bytes[0] === 0xff &&
        bytes[1] === 0xfe &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x00))
  ) {
    return {
      ok: false,
      code: "unsupported_encoding",
      message: "UTF-32 text attachments are not supported",
    };
  }

  let declaredRaw: string | null = null;
  let resolvedEncoding: SupportedTextDecoderEncoding | null = null;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    resolvedEncoding = "utf-8";
  } else if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    resolvedEncoding = "utf-16le";
  } else if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    resolvedEncoding = "utf-16be";
  } else {
    declaredRaw =
      parseCharsetFromContentType(contentType) ??
      (allowHtmlMetaSniff ? sniffHtmlMetaCharset(bytes) : null);
    if (declaredRaw === null) {
      resolvedEncoding = "utf-8";
    } else {
      resolvedEncoding =
        SUPPORTED_TEXT_CHARSETS.get(declaredRaw.toLowerCase()) ?? null;
    }
  }

  if (resolvedEncoding === null) {
    return {
      ok: false,
      code: "unsupported_encoding",
      message: `Unsupported attachment charset "${declaredRaw ?? ""}"`,
    };
  }

  try {
    const decoder = new TextDecoder(resolvedEncoding, { fatal: true });
    return { ok: true, text: decoder.decode(bytes) };
  } catch {
    return {
      ok: false,
      code: "unsupported_encoding",
      message: `Unable to decode attachment using charset "${declaredRaw ?? resolvedEncoding}"`,
    };
  }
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
      const decoded = decodeTextAttachmentBytes(
        input.bytes,
        input.contentType,
        true,
      );
      if (!decoded.ok) return decoded;
      const html = decoded.text;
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
      const decoded = decodeTextAttachmentBytes(
        input.bytes,
        input.contentType,
        false,
      );
      if (!decoded.ok) return decoded;
      const markdownBody = normalizePlainText(decoded.text);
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
