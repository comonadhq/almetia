import { createHash } from "node:crypto";
import { FEED_SUMMARY_MIN_WORDS } from "@almetia/schemas";
import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { DOMParser, parseHTML } from "linkedom";
import { parse, postprocess, preprocess } from "micromark";
import {
  escapeMarkdownImageDestination,
  htmlToCleanMarkdown,
} from "./newsletter";

export interface ParsedFeedEntry {
  readonly entryKey: string;
  readonly title: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly publishedAt: string | null;
  readonly markdownBody: string;
  readonly wordCount: number;
  readonly needsFullFetch: boolean;
}

export interface ParsedFeedDocument {
  readonly format: "rss" | "atom";
  readonly title: string;
  readonly siteUrl: string | null;
  readonly entries: readonly ParsedFeedEntry[];
}

export interface DiscoveredFeedLink {
  readonly url: string;
  readonly title: string | null;
  readonly type: "rss" | "atom";
}

export interface ParsedOpmlFeed {
  readonly xmlUrl: string;
  readonly title: string;
  readonly htmlUrl: string | null;
  readonly folder: string | null;
}

interface XmlElementLike {
  readonly tagName: string;
  readonly textContent: string | null;
  readonly innerHTML?: string;
  readonly parentElement?: XmlElementLike | null;
  readonly children?: Iterable<XmlElementLike>;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): Iterable<XmlElementLike>;
  querySelector?(selector: string): XmlElementLike | null;
  querySelectorAll?(selector: string): Iterable<XmlElementLike>;
}

const ATOM_NAMESPACE = "http://www.w3.org/2005/Atom";
const MRSS_NAMESPACES = new Set([
  "http://search.yahoo.com/mrss/",
  "http://search.yahoo.com/mrss",
  "https://search.yahoo.com/mrss/",
  "https://search.yahoo.com/mrss",
]);

function isMediaRssElement(
  el: XmlElementLike,
  localNames: readonly string[],
): boolean {
  const { prefix, localName } = splitQualifiedName(el.tagName);
  if (!localNames.includes(localName)) return false;
  const ns = resolveElementNamespace(el, prefix);
  if (ns !== null) {
    return MRSS_NAMESPACES.has(ns);
  }
  return prefix.toLowerCase() === "media";
}

function isRssEnclosureElement(el: XmlElementLike): boolean {
  const { prefix, localName } = splitQualifiedName(el.tagName);
  if (prefix.length > 0 || localName !== "enclosure") return false;
  return resolveElementNamespace(el, "") === null;
}

function splitQualifiedName(tagName: string): {
  readonly prefix: string;
  readonly localName: string;
} {
  const colonIdx = tagName.indexOf(":");
  if (colonIdx === -1) {
    return { prefix: "", localName: tagName.toLowerCase() };
  }
  return {
    prefix: tagName.slice(0, colonIdx),
    localName: tagName.slice(colonIdx + 1).toLowerCase(),
  };
}

function decodeLinkedomXmlAttr(value: string): string {
  return value.replace(/&(amp|lt|gt);/g, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      default:
        return match;
    }
  });
}

function getXmlAttr(el: XmlElementLike, name: string): string | null {
  const raw = el.getAttribute(name);
  return raw === null ? null : decodeLinkedomXmlAttr(raw);
}

function resolveElementNamespace(
  el: XmlElementLike,
  prefix: string,
): string | null {
  const attrName = prefix.length > 0 ? `xmlns:${prefix}` : "xmlns";
  let current: XmlElementLike | null | undefined = el;
  while (current !== null && current !== undefined) {
    const value = getXmlAttr(current, attrName);
    if (value !== null) {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    current = current.parentElement;
  }
  return null;
}

function isAtomElement(
  el: XmlElementLike,
  localNames: readonly string[],
  allowUnqualifiedDefault: boolean,
): boolean {
  const { prefix, localName } = splitQualifiedName(el.tagName);
  if (!localNames.includes(localName)) return false;
  const ns = resolveElementNamespace(el, prefix);
  if (ns === ATOM_NAMESPACE) return true;
  return allowUnqualifiedDefault && prefix.length === 0 && ns === null;
}

function directAtomChildren(
  parent: XmlElementLike,
  localNames: readonly string[],
  allowUnqualifiedDefault: boolean,
): XmlElementLike[] {
  const matches: XmlElementLike[] = [];
  const children = parent.children ? Array.from(parent.children) : [];
  for (const child of children) {
    if (isAtomElement(child, localNames, allowUnqualifiedDefault)) {
      matches.push(child);
    }
  }
  return matches;
}

function firstAtomChildText(
  parent: XmlElementLike,
  localNames: readonly string[],
  allowUnqualifiedDefault: boolean,
): string | null {
  const [first] = directAtomChildren(
    parent,
    localNames,
    allowUnqualifiedDefault,
  );
  if (first !== undefined) {
    const text = (first.textContent ?? "").trim();
    if (text.length > 0) return text;
  }
  return null;
}

function normalizeHttpUrl(
  raw: string | null | undefined,
  baseUrl?: string,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function getAttrInsensitive(
  el: XmlElementLike,
  names: readonly string[],
): string | null {
  for (const name of names) {
    const value = getXmlAttr(el, name);
    if (value !== null && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function directChildrenByTag(
  parent: XmlElementLike,
  names: readonly string[],
): XmlElementLike[] {
  const lowered = new Set(names.map((name) => name.toLowerCase()));
  const matches: XmlElementLike[] = [];
  const children = parent.children ? Array.from(parent.children) : [];
  for (const child of children) {
    if (lowered.has(child.tagName.toLowerCase())) {
      matches.push(child);
    }
  }
  return matches;
}

function firstChildText(
  parent: XmlElementLike,
  names: readonly string[],
): string | null {
  const [first] = directChildrenByTag(parent, names);
  if (first !== undefined) {
    const text = (first.textContent ?? "").trim();
    if (text.length > 0) return text;
  }
  for (const name of names) {
    const nodes = Array.from(parent.getElementsByTagName(name));
    for (const node of nodes) {
      const text = (node.textContent ?? "").trim();
      if (text.length > 0) return text;
    }
  }
  return null;
}

function parseIsoTimestamp(raw: string | null): string | null {
  if (raw === null) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).filter((word) => word.length > 0).length;
}

type EntryBodyFormat = "auto" | "text" | "html";

function normalizeEntryBody(
  rawHtmlOrText: string | null,
  format: EntryBodyFormat = "auto",
  baseUrl?: string,
): string {
  if (rawHtmlOrText === null) return "";
  const trimmed = rawHtmlOrText.trim();
  if (trimmed.length === 0) return "";
  if (format === "html") {
    return htmlToCleanMarkdown(trimmed, baseUrl);
  }
  if (format === "auto" && looksLikeHtmlFragment(trimmed)) {
    return htmlToCleanMarkdown(trimmed, baseUrl);
  }
  return trimmed.replace(/\r\n/g, "\n").trim();
}

const MAX_INLINE_ENTRY_KEY_LENGTH = 512;

function boundEntryIdentifier(kind: "guid" | "url", raw: string): string {
  if (raw.length <= MAX_INLINE_ENTRY_KEY_LENGTH) {
    return raw;
  }
  const digest = createHash("sha256")
    .update(`${kind}\0${raw}`, "utf8")
    .digest("hex");
  return `${kind}-sha256:${digest}`;
}

function deriveEntryKey(
  guid: string | null,
  url: string | null,
  title: string,
  publishedAt: string | null,
): string {
  if (guid !== null && guid.length > 0) {
    return boundEntryIdentifier("guid", guid);
  }
  if (url !== null && url.length > 0) {
    return boundEntryIdentifier("url", url);
  }
  const digest = createHash("sha256")
    .update(`${title}\0${publishedAt ?? ""}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `synthetic:${digest}`;
}

function defaultFeedTitle(feedUrl: string): string {
  try {
    return new URL(feedUrl).hostname;
  } catch {
    return "Untitled Feed";
  }
}

function resolveElementBaseUrl(
  el: XmlElementLike,
  documentBaseUrl: string,
  fallbackBaseUrl?: string,
): string | undefined {
  const chain: XmlElementLike[] = [];
  let current: XmlElementLike | null | undefined = el;
  while (current !== null && current !== undefined) {
    chain.push(current);
    current = current.parentElement;
  }
  chain.reverse();
  let sawXmlBase = false;
  let base: string | undefined = documentBaseUrl;
  for (const node of chain) {
    const xmlBase = getAttrInsensitive(node, ["xml:base"]);
    if (xmlBase === null) continue;
    sawXmlBase = true;
    const next = normalizeHttpUrl(xmlBase, base);
    base = next ?? undefined;
  }
  if (!sawXmlBase && fallbackBaseUrl !== undefined) {
    return fallbackBaseUrl;
  }
  return base;
}

function pickAtomLink(
  parent: XmlElementLike,
  baseUrl: string,
  allowUnqualifiedDefault: boolean,
): string | null {
  const links = directAtomChildren(parent, ["link"], allowUnqualifiedDefault);
  let fallback: string | null = null;
  for (const link of links) {
    const effectiveBase = resolveElementBaseUrl(link, baseUrl);
    const href = normalizeHttpUrl(
      getAttrInsensitive(link, ["href"]),
      effectiveBase,
    );
    if (href === null) continue;
    const rel = (
      getAttrInsensitive(link, ["rel"]) ?? "alternate"
    ).toLowerCase();
    if (rel === "alternate") return href;
    if (rel !== "self" && rel !== "enclosure" && fallback === null) {
      fallback = href;
    }
  }
  return fallback;
}

interface ExtractedAtomContent {
  readonly format: "text" | "html";
  readonly value: string;
}

function isAtomHtmlType(rawType: string): boolean {
  const mediaType = rawType.split(";")[0]?.trim().toLowerCase() ?? "text";
  return (
    mediaType === "html" ||
    mediaType === "xhtml" ||
    mediaType === "text/html" ||
    mediaType === "application/xhtml+xml"
  );
}

function extractAtomContent(
  node: XmlElementLike | undefined,
): ExtractedAtomContent | null {
  if (node === undefined) return null;
  const rawType = getAttrInsensitive(node, ["type"]) ?? "text";
  const format = isAtomHtmlType(rawType) ? "html" : "text";
  if (
    rawType.split(";")[0]?.trim().toLowerCase() === "xhtml" &&
    typeof node.innerHTML === "string"
  ) {
    const inner = node.innerHTML.trim();
    if (inner.length > 0) return { format: "html", value: inner };
  }
  const text = (node.textContent ?? "").trim();
  return text.length > 0 ? { format, value: text } : null;
}

function parseXmlRoot(xml: string): XmlElementLike | null {
  const parser = new DOMParser();
  const parsed: unknown = parser.parseFromString(xml, "text/xml");
  if (parsed === null || typeof parsed !== "object") return null;
  const root: unknown =
    "documentElement" in parsed ? parsed.documentElement : null;
  if (
    root === null ||
    root === undefined ||
    typeof root !== "object" ||
    !("tagName" in root) ||
    typeof root.tagName !== "string" ||
    !("getAttribute" in root) ||
    typeof root.getAttribute !== "function" ||
    !("getElementsByTagName" in root) ||
    typeof root.getElementsByTagName !== "function"
  ) {
    return null;
  }
  return root as XmlElementLike;
}

function extractFeedEntryMediaImageUrls(
  element: XmlElementLike,
  documentBaseUrl: string,
  options: {
    readonly format: "rss" | "atom";
    readonly allowUnqualifiedAtomDefault: boolean;
    readonly fallbackBaseUrl?: string;
  },
): readonly string[] {
  const urls = new Set<string>();
  const addSafe = (raw: string | null, effectiveBase: string | undefined) => {
    const normalized = normalizeHttpUrl(raw, effectiveBase);
    if (normalized !== null) {
      urls.add(normalized);
    }
  };
  const visit = (parent: XmlElementLike, depth: number) => {
    if (depth > 3) return;
    const children = parent.children ? Array.from(parent.children) : [];
    for (const child of children) {
      const childBase = resolveElementBaseUrl(
        child,
        documentBaseUrl,
        options.fallbackBaseUrl,
      );
      if (isMediaRssElement(child, ["group"])) {
        visit(child, depth + 1);
      } else if (isMediaRssElement(child, ["thumbnail"])) {
        addSafe(getXmlAttr(child, "url"), childBase);
      } else if (isMediaRssElement(child, ["content"])) {
        const medium = (getXmlAttr(child, "medium") ?? "").trim().toLowerCase();
        const type = (getXmlAttr(child, "type") ?? "").trim().toLowerCase();
        if (medium === "image" || type.startsWith("image/")) {
          addSafe(getXmlAttr(child, "url"), childBase);
        }
        visit(child, depth + 1);
      } else if (depth === 0) {
        if (options.format === "rss" && isRssEnclosureElement(child)) {
          const type = (getXmlAttr(child, "type") ?? "").trim().toLowerCase();
          if (type.startsWith("image/")) {
            addSafe(
              getXmlAttr(child, "url") ?? getXmlAttr(child, "href"),
              childBase,
            );
          }
        } else if (
          isAtomElement(
            child,
            ["link"],
            options.format === "atom" && options.allowUnqualifiedAtomDefault,
          )
        ) {
          const rel = (getXmlAttr(child, "rel") ?? "").trim().toLowerCase();
          const type = (getXmlAttr(child, "type") ?? "").trim().toLowerCase();
          if (rel === "enclosure" && type.startsWith("image/")) {
            addSafe(
              getXmlAttr(child, "href") ?? getXmlAttr(child, "url"),
              childBase,
            );
          }
        }
      }
    }
  };
  visit(element, 0);
  return Array.from(urls);
}

export interface CommonMarkImageOccurrence {
  readonly url: string;
  readonly fullStart: number;
  readonly fullEnd: number;
  readonly labelEnd: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angleBracketed: boolean;
}

export interface CommonMarkCodeRange {
  readonly start: number;
  readonly end: number;
}

function tokenizeCommonMark(markdown: string) {
  return {
    events: postprocess(
      parse()
        .document()
        .write(preprocess()(markdown, "utf8", true)),
    ),
    offsetShift: markdown.startsWith("\uFEFF") ? 1 : 0,
  };
}

export function scanCommonMarkCodeRanges(
  markdown: string,
): readonly CommonMarkCodeRange[] {
  const ranges: CommonMarkCodeRange[] = [];
  const { events, offsetShift } = tokenizeCommonMark(markdown);
  for (const [kind, token] of events) {
    if (
      kind === "enter" &&
      (token.type === "codeFenced" || token.type === "codeText")
    ) {
      const start = token.start.offset + offsetShift;
      const end = token.end.offset + offsetShift;
      const prev = ranges[ranges.length - 1];
      if (prev !== undefined && start < prev.end) continue;
      ranges.push({ start, end });
    }
  }
  return ranges;
}

function decodeNumericCharacterReference(
  value: string,
  radix: 10 | 16,
): string {
  const codePoint = Number.parseInt(value, radix);
  if (
    !Number.isFinite(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

interface PendingCharacterReference {
  kind: "named" | "decimal" | "hex";
  value: string;
  readonly raw: string;
}

function decodeCharacterReferenceToken(ref: PendingCharacterReference): string {
  switch (ref.kind) {
    case "hex":
      return decodeNumericCharacterReference(ref.value, 16);
    case "decimal":
      return decodeNumericCharacterReference(ref.value, 10);
    case "named": {
      const decoded = decodeNamedCharacterReference(ref.value);
      return decoded === false ? ref.raw : decoded;
    }
    default: {
      const exhaustive: never = ref.kind;
      throw new Error(`Unexpected reference kind: ${String(exhaustive)}`);
    }
  }
}

interface PendingCommonMarkImage {
  readonly kind: "image";
  readonly fullStart: number;
  labelEnd: number;
  destStart: number;
  destEnd: number;
  angleBracketed: boolean;
  hasDest: boolean;
  readonly urlParts: string[];
}

type CommonMarkInlineFrame = PendingCommonMarkImage | { readonly kind: "link" };

export function scanCommonMarkImageOccurrences(
  markdown: string,
  options?: {
    readonly includeSchemes?: readonly string[];
  },
): readonly CommonMarkImageOccurrence[] {
  const allowedSchemes = options?.includeSchemes ?? ["http:", "https:"];
  const occurrences: CommonMarkImageOccurrence[] = [];
  const { events, offsetShift } = tokenizeCommonMark(markdown);
  const stack: CommonMarkInlineFrame[] = [];
  let activeImageDest: PendingCommonMarkImage | null = null;
  let inDestString = false;
  let pendingRef: PendingCharacterReference | null = null;

  for (const [kind, token, ctx] of events) {
    if (kind === "enter") {
      if (token.type === "image") {
        stack.push({
          kind: "image",
          fullStart: token.start.offset + offsetShift,
          labelEnd: -1,
          destStart: -1,
          destEnd: -1,
          angleBracketed: false,
          hasDest: false,
          urlParts: [],
        });
      } else if (token.type === "link") {
        stack.push({ kind: "link" });
      } else if (token.type === "label") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image" && top.labelEnd === -1) {
          top.labelEnd = token.end.offset - 1 + offsetShift;
        }
      } else if (token.type === "resourceDestination") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image") {
          activeImageDest = top;
          top.destStart = token.start.offset + offsetShift;
          top.destEnd = token.end.offset + offsetShift;
          top.angleBracketed = false;
          top.hasDest = true;
          top.urlParts.length = 0;
        }
      } else if (
        token.type === "resourceDestinationLiteral" &&
        activeImageDest !== null
      ) {
        activeImageDest.angleBracketed = true;
      } else if (
        token.type === "resourceDestinationString" &&
        activeImageDest !== null
      ) {
        inDestString = true;
      } else if (inDestString && activeImageDest !== null) {
        if (token.type === "data" && pendingRef === null) {
          activeImageDest.urlParts.push(ctx.sliceSerialize(token));
        } else if (token.type === "characterEscapeValue") {
          activeImageDest.urlParts.push(ctx.sliceSerialize(token));
        } else if (token.type === "characterReference") {
          pendingRef = {
            kind: "named",
            value: "",
            raw: ctx.sliceSerialize(token),
          };
        } else if (
          token.type === "characterReferenceMarkerNumeric" &&
          pendingRef !== null
        ) {
          pendingRef.kind = "decimal";
        } else if (
          token.type === "characterReferenceMarkerHexadecimal" &&
          pendingRef !== null
        ) {
          pendingRef.kind = "hex";
        } else if (
          token.type === "characterReferenceValue" &&
          pendingRef !== null
        ) {
          pendingRef.value = ctx.sliceSerialize(token);
        }
      }
    } else if (kind === "exit") {
      if (
        token.type === "characterReference" &&
        inDestString &&
        activeImageDest !== null &&
        pendingRef !== null
      ) {
        activeImageDest.urlParts.push(
          decodeCharacterReferenceToken(pendingRef),
        );
        pendingRef = null;
      } else if (token.type === "resourceDestinationString") {
        inDestString = false;
        pendingRef = null;
      } else if (token.type === "resourceDestination") {
        activeImageDest = null;
      } else if (token.type === "link") {
        const top = stack[stack.length - 1];
        if (top?.kind === "link") stack.pop();
      } else if (token.type === "image") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image") {
          stack.pop();
          if (top.hasDest) {
            const url = top.urlParts.join("");
            if (url.length > 0) {
              const lower = url.toLowerCase();
              const matchesScheme = allowedSchemes.some((scheme) =>
                lower.startsWith(scheme),
              );
              if (matchesScheme) {
                occurrences.push({
                  url,
                  fullStart: top.fullStart,
                  fullEnd: token.end.offset + offsetShift,
                  labelEnd: top.labelEnd,
                  destStart: top.destStart,
                  destEnd: top.destEnd,
                  angleBracketed: top.angleBracketed,
                });
              }
            }
          }
        }
      }
    }
  }

  return occurrences;
}

const KNOWN_HTML_TAG_NAMES: ReadonlySet<string> = new Set([
  "a",
  "abbr",
  "address",
  "area",
  "article",
  "aside",
  "audio",
  "b",
  "base",
  "bdi",
  "bdo",
  "blockquote",
  "body",
  "br",
  "button",
  "canvas",
  "caption",
  "center",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "datalist",
  "dd",
  "del",
  "details",
  "dfn",
  "dialog",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "font",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "i",
  "iframe",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "legend",
  "li",
  "link",
  "main",
  "map",
  "mark",
  "math",
  "menu",
  "meta",
  "meter",
  "nav",
  "noscript",
  "object",
  "ol",
  "optgroup",
  "option",
  "output",
  "p",
  "param",
  "picture",
  "pre",
  "progress",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "script",
  "search",
  "section",
  "select",
  "small",
  "source",
  "span",
  "strong",
  "style",
  "sub",
  "summary",
  "sup",
  "svg",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "time",
  "title",
  "tr",
  "track",
  "u",
  "ul",
  "var",
  "video",
  "wbr",
]);

function isAsciiLetter(ch: string | undefined): boolean {
  return (
    ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"))
  );
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isHtmlWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isHtmlAttrNameStart(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || ch === "_" || ch === ":";
}

function isHtmlAttrNameChar(ch: string | undefined): boolean {
  return (
    isAsciiLetter(ch) ||
    isAsciiDigit(ch) ||
    ch === "_" ||
    ch === "." ||
    ch === ":" ||
    ch === "-"
  );
}

function matchesHtmlTagAt(input: string, ltIndex: number): boolean {
  const len = input.length;
  let pos = ltIndex + 1;
  if (pos >= len) return false;

  if (input[pos] === "!") {
    const rest = input.slice(pos + 1, pos + 16);
    if (/^doctype\s+[a-z]/i.test(rest)) {
      const closeIdx = input.indexOf(">", pos + 1);
      return closeIdx !== -1;
    }
    return false;
  }

  if (input[pos] === "/") {
    pos += 1;
    if (!isAsciiLetter(input[pos])) return false;
    const nameStart = pos;
    while (
      pos < len &&
      (isAsciiLetter(input[pos]) || isAsciiDigit(input[pos]))
    ) {
      pos += 1;
    }
    const tagName = input.slice(nameStart, pos).toLowerCase();
    if (!KNOWN_HTML_TAG_NAMES.has(tagName)) return false;
    while (pos < len && isHtmlWhitespace(input[pos])) pos += 1;
    return input[pos] === ">";
  }

  if (!isAsciiLetter(input[pos])) return false;
  const nameStart = pos;
  while (pos < len && (isAsciiLetter(input[pos]) || isAsciiDigit(input[pos]))) {
    pos += 1;
  }
  const tagName = input.slice(nameStart, pos).toLowerCase();
  if (!KNOWN_HTML_TAG_NAMES.has(tagName)) return false;

  if (input[pos] === ">") return true;
  if (input[pos] === "/" && input[pos + 1] === ">") return true;
  if (!isHtmlWhitespace(input[pos])) return false;

  while (pos < len) {
    while (pos < len && isHtmlWhitespace(input[pos])) pos += 1;
    if (pos >= len) return false;
    if (input[pos] === ">") return true;
    if (input[pos] === "/" && input[pos + 1] === ">") return true;
    if (!isHtmlAttrNameStart(input[pos])) return false;
    while (pos < len && isHtmlAttrNameChar(input[pos])) pos += 1;

    const afterName = pos;
    while (pos < len && isHtmlWhitespace(input[pos])) pos += 1;
    if (input[pos] === "=") {
      pos += 1;
      while (pos < len && isHtmlWhitespace(input[pos])) pos += 1;
      if (pos >= len) return false;
      const quote = input[pos];
      if (quote === '"' || quote === "'") {
        const closeQuote = input.indexOf(quote, pos + 1);
        if (closeQuote === -1) return false;
        pos = closeQuote + 1;
      } else {
        const valStart = pos;
        while (
          pos < len &&
          !isHtmlWhitespace(input[pos]) &&
          input[pos] !== '"' &&
          input[pos] !== "'" &&
          input[pos] !== "=" &&
          input[pos] !== "<" &&
          input[pos] !== ">" &&
          input[pos] !== "`"
        ) {
          pos += 1;
        }
        if (pos === valStart) return false;
      }
      if (
        pos < len &&
        !isHtmlWhitespace(input[pos]) &&
        input[pos] !== "/" &&
        input[pos] !== ">"
      ) {
        return false;
      }
    } else if (pos === afterName && input[pos] !== "/" && input[pos] !== ">") {
      return false;
    }
  }
  return false;
}

export function looksLikeHtmlFragment(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed.includes("<")) return false;
  const { events } = tokenizeCommonMark(trimmed);
  for (const [kind, token, ctx] of events) {
    if (
      kind === "enter" &&
      (token.type === "htmlFlow" || token.type === "htmlText")
    ) {
      const raw = ctx.sliceSerialize(token);
      let pos = raw.indexOf("<");
      while (pos !== -1) {
        if (matchesHtmlTagAt(raw, pos)) {
          return true;
        }
        pos = raw.indexOf("<", pos + 1);
      }
    }
  }
  return false;
}

function extractMarkdownImageDestinations(
  markdown: string,
): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const occurrence of scanCommonMarkImageOccurrences(markdown)) {
    urls.add(occurrence.url);
  }
  return urls;
}

function prependFeedMediaImages(
  markdownBody: string,
  mediaUrls: readonly string[],
): string {
  const existingImageUrls = extractMarkdownImageDestinations(markdownBody);
  const toAdd = mediaUrls.filter((url) => !existingImageUrls.has(url));
  if (toAdd.length === 0) return markdownBody;
  const imgLines = toAdd
    .map((url) => `![](${escapeMarkdownImageDestination(url)})`)
    .join("\n\n");
  return markdownBody.length > 0 ? `${imgLines}\n\n${markdownBody}` : imgLines;
}

export function parseFeedDocument(
  xml: string,
  feedUrl: string,
): ParsedFeedDocument {
  const trimmed = xml.trim();
  if (trimmed.length === 0) {
    throw new Error("Feed document is empty");
  }
  const root = parseXmlRoot(trimmed);
  if (root === null) {
    throw new Error("Feed document is not valid XML");
  }

  const rootName = root.tagName.toLowerCase();
  if (rootName === "rss" || rootName === "rdf:rdf") {
    const channel =
      directChildrenByTag(root, ["channel"])[0] ??
      Array.from(root.getElementsByTagName("channel"))[0];
    if (channel === undefined) {
      throw new Error("RSS feed is missing a <channel> element");
    }
    const title =
      firstChildText(channel, ["title"]) ?? defaultFeedTitle(feedUrl);
    const siteUrl = normalizeHttpUrl(
      firstChildText(channel, ["link"]),
      feedUrl,
    );
    const rawItems =
      rootName === "rdf:rdf"
        ? Array.from(root.getElementsByTagName("item"))
        : directChildrenByTag(channel, ["item"]);

    const entries: ParsedFeedEntry[] = [];
    const seenKeys = new Set<string>();
    for (const item of rawItems) {
      const itemTitle = firstChildText(item, ["title"]) ?? "Untitled post";
      const itemUrl = normalizeHttpUrl(firstChildText(item, ["link"]), feedUrl);
      const guid = firstChildText(item, ["guid"]);
      const author = firstChildText(item, ["dc:creator", "author", "creator"]);
      const publishedAt = parseIsoTimestamp(
        firstChildText(item, ["pubDate", "pubdate", "dc:date", "date"]),
      );
      const fullContentRaw = firstChildText(item, ["content:encoded"]);
      const summaryRaw = firstChildText(item, ["description"]);
      const hasFullTag = fullContentRaw !== null && fullContentRaw.length > 0;
      const baseForEntry = itemUrl ?? siteUrl ?? feedUrl;
      const baseMarkdownBody = normalizeEntryBody(
        hasFullTag ? fullContentRaw : summaryRaw,
        "auto",
        baseForEntry,
      );
      const mediaImageUrls = extractFeedEntryMediaImageUrls(item, feedUrl, {
        format: "rss",
        allowUnqualifiedAtomDefault: false,
        fallbackBaseUrl: baseForEntry,
      });
      const markdownBody = prependFeedMediaImages(
        baseMarkdownBody,
        mediaImageUrls,
      );
      const wordCount = countWords(baseMarkdownBody);
      const entryKey = deriveEntryKey(guid, itemUrl, itemTitle, publishedAt);
      if (seenKeys.has(entryKey)) continue;
      seenKeys.add(entryKey);

      entries.push({
        entryKey,
        title: itemTitle,
        url: itemUrl,
        author,
        publishedAt,
        markdownBody,
        wordCount,
        needsFullFetch:
          itemUrl !== null &&
          (!hasFullTag || wordCount < FEED_SUMMARY_MIN_WORDS),
      });
    }

    return { format: "rss", title, siteUrl, entries };
  }

  if (isAtomElement(root, ["feed"], true)) {
    const rootParts = splitQualifiedName(root.tagName);
    const rootNs = resolveElementNamespace(root, rootParts.prefix);
    const allowUnqualifiedDefault =
      rootParts.prefix.length === 0 && rootNs === null;
    const title =
      firstAtomChildText(root, ["title"], allowUnqualifiedDefault) ??
      defaultFeedTitle(feedUrl);
    const siteUrl = pickAtomLink(root, feedUrl, allowUnqualifiedDefault);
    const feedAuthorNode = directAtomChildren(
      root,
      ["author"],
      allowUnqualifiedDefault,
    )[0];
    const feedAuthor =
      feedAuthorNode !== undefined
        ? firstAtomChildText(feedAuthorNode, ["name"], allowUnqualifiedDefault)
        : null;
    const rawEntries = directAtomChildren(
      root,
      ["entry"],
      allowUnqualifiedDefault,
    );

    const entries: ParsedFeedEntry[] = [];
    const seenKeys = new Set<string>();
    for (const entry of rawEntries) {
      const entryTitle =
        firstAtomChildText(entry, ["title"], allowUnqualifiedDefault) ??
        "Untitled post";
      const entryUrl = pickAtomLink(entry, feedUrl, allowUnqualifiedDefault);
      const entryId = firstAtomChildText(
        entry,
        ["id"],
        allowUnqualifiedDefault,
      );
      const authorNode = directAtomChildren(
        entry,
        ["author"],
        allowUnqualifiedDefault,
      )[0];
      const author =
        (authorNode !== undefined
          ? firstAtomChildText(authorNode, ["name"], allowUnqualifiedDefault)
          : null) ?? feedAuthor;
      const publishedAt = parseIsoTimestamp(
        firstAtomChildText(
          entry,
          ["published", "updated"],
          allowUnqualifiedDefault,
        ),
      );
      const contentNode = directAtomChildren(
        entry,
        ["content"],
        allowUnqualifiedDefault,
      )[0];
      const summaryNode = directAtomChildren(
        entry,
        ["summary"],
        allowUnqualifiedDefault,
      )[0];
      const contentRaw = extractAtomContent(contentNode);
      const summaryRaw = extractAtomContent(summaryNode);
      const hasFullTag = contentRaw !== null;
      const chosenBody = hasFullTag ? contentRaw : summaryRaw;
      const chosenNode = hasFullTag ? contentNode : summaryNode;
      const bodyBaseUrl =
        (chosenNode !== undefined
          ? resolveElementBaseUrl(chosenNode, feedUrl)
          : undefined) ??
        entryUrl ??
        siteUrl ??
        feedUrl;
      const baseMarkdownBody =
        chosenBody !== null
          ? normalizeEntryBody(chosenBody.value, chosenBody.format, bodyBaseUrl)
          : "";
      const mediaImageUrls = extractFeedEntryMediaImageUrls(entry, feedUrl, {
        format: "atom",
        allowUnqualifiedAtomDefault: allowUnqualifiedDefault,
      });
      const markdownBody = prependFeedMediaImages(
        baseMarkdownBody,
        mediaImageUrls,
      );
      const wordCount = countWords(baseMarkdownBody);
      const entryKey = deriveEntryKey(
        entryId,
        entryUrl,
        entryTitle,
        publishedAt,
      );
      if (seenKeys.has(entryKey)) continue;
      seenKeys.add(entryKey);

      entries.push({
        entryKey,
        title: entryTitle,
        url: entryUrl,
        author,
        publishedAt,
        markdownBody,
        wordCount,
        needsFullFetch:
          entryUrl !== null &&
          (!hasFullTag || wordCount < FEED_SUMMARY_MIN_WORDS),
      });
    }

    return { format: "atom", title, siteUrl, entries };
  }

  throw new Error(`Unsupported feed root element: <${root.tagName}>`);
}

export function discoverFeedUrlsFromHtml(
  html: string,
  baseUrl: string,
): readonly DiscoveredFeedLink[] {
  const { document } = parseHTML(html);
  const links = document.querySelectorAll("link[rel][href]");
  const discovered: DiscoveredFeedLink[] = [];
  const seen = new Set<string>();

  for (const link of links) {
    const rawRel = link.getAttribute("rel");
    const relTokens = (typeof rawRel === "string" ? rawRel : "")
      .toLowerCase()
      .split(/\s+/)
      .filter((token: string) => token.length > 0);
    if (!relTokens.includes("alternate")) continue;

    const rawTypeAttr = link.getAttribute("type");
    const rawType = (typeof rawTypeAttr === "string" ? rawTypeAttr : "")
      .toLowerCase()
      .trim();
    const type: "rss" | "atom" | null = rawType.includes("rss")
      ? "rss"
      : rawType.includes("atom")
        ? "atom"
        : null;
    if (type === null) continue;

    const rawHref = link.getAttribute("href");
    const href = normalizeHttpUrl(
      typeof rawHref === "string" ? rawHref : null,
      baseUrl,
    );
    if (href === null || seen.has(href)) continue;
    seen.add(href);

    const rawTitle = link.getAttribute("title");
    const title =
      typeof rawTitle === "string" && rawTitle.trim().length > 0
        ? rawTitle.trim()
        : null;
    discovered.push({ url: href, title, type });
  }

  return discovered;
}

export function parseOpmlDocument(xml: string): readonly ParsedOpmlFeed[] {
  const trimmed = xml.trim();
  if (trimmed.length === 0) {
    throw new Error("OPML document is empty");
  }
  const root = parseXmlRoot(trimmed);
  if (root === null || root.tagName.toLowerCase() !== "opml") {
    throw new Error("Invalid OPML document: missing <opml> root element");
  }

  const body =
    directChildrenByTag(root, ["body"])[0] ??
    Array.from(root.getElementsByTagName("body"))[0];
  if (body === undefined) {
    throw new Error("Invalid OPML document: missing <body> element");
  }

  const feeds: ParsedOpmlFeed[] = [];
  const seen = new Set<string>();

  const walk = (node: XmlElementLike, folder: string | null): void => {
    for (const child of directChildrenByTag(node, ["outline"])) {
      const rawXmlUrl = getAttrInsensitive(child, ["xmlUrl", "xmlurl", "url"]);
      const label =
        getAttrInsensitive(child, ["title", "text"]) ??
        (rawXmlUrl !== null ? defaultFeedTitle(rawXmlUrl) : null);

      if (rawXmlUrl !== null) {
        const xmlUrl = normalizeHttpUrl(rawXmlUrl);
        if (xmlUrl !== null && !seen.has(xmlUrl)) {
          seen.add(xmlUrl);
          const htmlUrl = normalizeHttpUrl(
            getAttrInsensitive(child, ["htmlUrl", "htmlurl"]),
          );
          feeds.push({
            xmlUrl,
            title: label ?? defaultFeedTitle(xmlUrl),
            htmlUrl,
            folder,
          });
        }
      }

      const nextFolder = rawXmlUrl === null && label !== null ? label : folder;
      walk(child, nextFolder);
    }
  };

  walk(body, null);
  return feeds;
}
