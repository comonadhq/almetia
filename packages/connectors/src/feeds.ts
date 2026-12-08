import { createHash } from "node:crypto";
import { FEED_SUMMARY_MIN_WORDS } from "@almetia/schemas";
import { DOMParser, parseHTML } from "linkedom";
import { htmlToCleanMarkdown } from "./newsletter";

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

function resolveElementNamespace(
  el: XmlElementLike,
  prefix: string,
): string | null {
  const attrName = prefix.length > 0 ? `xmlns:${prefix}` : "xmlns";
  let current: XmlElementLike | null | undefined = el;
  while (current !== null && current !== undefined) {
    const value = current.getAttribute(attrName);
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
    const value = el.getAttribute(name);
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
  if (format === "auto" && /<[a-z][\s\S]*>/i.test(trimmed)) {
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
      urls.add(normalized.replace(/\(/g, "%28").replace(/\)/g, "%29"));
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
        addSafe(child.getAttribute("url"), childBase);
      } else if (isMediaRssElement(child, ["content"])) {
        const medium = (child.getAttribute("medium") ?? "")
          .trim()
          .toLowerCase();
        const type = (child.getAttribute("type") ?? "").trim().toLowerCase();
        if (medium === "image" || type.startsWith("image/")) {
          addSafe(child.getAttribute("url"), childBase);
        }
        visit(child, depth + 1);
      } else if (depth === 0) {
        if (options.format === "rss" && isRssEnclosureElement(child)) {
          const type = (child.getAttribute("type") ?? "").trim().toLowerCase();
          if (type.startsWith("image/")) {
            addSafe(
              child.getAttribute("url") ?? child.getAttribute("href"),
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
          const rel = (child.getAttribute("rel") ?? "").trim().toLowerCase();
          const type = (child.getAttribute("type") ?? "").trim().toLowerCase();
          if (rel === "enclosure" && type.startsWith("image/")) {
            addSafe(
              child.getAttribute("href") ?? child.getAttribute("url"),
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

export interface CommonMarkFenceOpen {
  readonly char: "`" | "~";
  readonly length: number;
  readonly lineEnd: number;
  readonly blockquoteDepth: number;
}

export interface CommonMarkImageOccurrence {
  readonly url: string;
  readonly fullStart: number;
  readonly fullEnd: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angleBracketed: boolean;
}

function countPrecedingBackslashes(input: string, index: number): number {
  let count = 0;
  let i = index - 1;
  while (i >= 0 && input[i] === "\\") {
    count += 1;
    i -= 1;
  }
  return count;
}

function stripMarkdownBlockquotePrefix(
  input: string,
  lineStart: number,
  lineEnd: number,
): { readonly depth: number; readonly contentStart: number } {
  let pos = lineStart;
  let depth = 0;
  while (pos < lineEnd) {
    let lead = pos;
    while (lead < lineEnd && lead - pos < 3 && input[lead] === " ") {
      lead += 1;
    }
    if (lead < lineEnd && input[lead] === ">") {
      depth += 1;
      pos = lead + 1;
      if (pos < lineEnd && input[pos] === " ") {
        pos += 1;
      }
    } else {
      break;
    }
  }
  return { depth, contentStart: pos };
}

function getMarkdownLineBlockquoteDepth(input: string, index: number): number {
  const lineStart = index === 0 ? 0 : input.lastIndexOf("\n", index - 1) + 1;
  let lineEnd = input.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = input.length;
  return stripMarkdownBlockquotePrefix(input, lineStart, lineEnd).depth;
}

export function matchMarkdownFenceOpen(
  input: string,
  lineStart: number,
): CommonMarkFenceOpen | null {
  let lineEnd = input.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = input.length;
  const bq = stripMarkdownBlockquotePrefix(input, lineStart, lineEnd);
  let i = bq.contentStart;
  let spaces = 0;
  while (i < lineEnd && input[i] === " " && spaces < 3) {
    i += 1;
    spaces += 1;
  }
  const fenceChar = input[i];
  if (fenceChar !== "`" && fenceChar !== "~") return null;
  let length = 0;
  while (i < lineEnd && input[i] === fenceChar) {
    i += 1;
    length += 1;
  }
  if (length < 3) return null;
  const info = input.slice(i, lineEnd);
  if (fenceChar === "`" && info.includes("`")) {
    return null;
  }
  return { char: fenceChar, length, lineEnd, blockquoteDepth: bq.depth };
}

function isMarkdownFenceCloseLine(
  input: string,
  lineStart: number,
  lineEnd: number,
  char: "`" | "~",
  minLength: number,
): boolean {
  let i = lineStart;
  let spaces = 0;
  while (i < lineEnd && input[i] === " " && spaces < 3) {
    i += 1;
    spaces += 1;
  }
  let count = 0;
  while (i < lineEnd && input[i] === char) {
    i += 1;
    count += 1;
  }
  if (count < minLength) return false;
  while (i < lineEnd) {
    const ch = input[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return false;
    i += 1;
  }
  return true;
}

export function findMarkdownFenceBlockEnd(
  input: string,
  open: CommonMarkFenceOpen,
): number {
  let pos = open.lineEnd;
  while (pos < input.length) {
    const lineStart = pos + 1;
    if (lineStart >= input.length) return input.length;
    let lineEnd = input.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = input.length;
    const bq = stripMarkdownBlockquotePrefix(input, lineStart, lineEnd);
    if (open.blockquoteDepth > 0 && bq.depth < open.blockquoteDepth) {
      return pos;
    }
    if (
      isMarkdownFenceCloseLine(
        input,
        bq.contentStart,
        lineEnd,
        open.char,
        open.length,
      )
    ) {
      return lineEnd;
    }
    pos = lineEnd;
  }
  return input.length;
}

function lineInterruptsMarkdownParagraph(
  input: string,
  lineStart: number,
  currentBqDepth: number,
): boolean {
  let lineEnd = input.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = input.length;
  const bq = stripMarkdownBlockquotePrefix(input, lineStart, lineEnd);
  if (bq.depth !== currentBqDepth) return true;
  let j = bq.contentStart;
  while (
    j < lineEnd &&
    (input[j] === " " || input[j] === "\t" || input[j] === "\r")
  ) {
    j += 1;
  }
  if (j >= lineEnd) return true;
  if (matchMarkdownFenceOpen(input, lineStart) !== null) return true;
  let lead = bq.contentStart;
  while (lead < lineEnd && lead - bq.contentStart < 3 && input[lead] === " ") {
    lead += 1;
  }
  const first = input[lead];
  if (first === "#") {
    let h = lead;
    while (h < lineEnd && h - lead < 6 && input[h] === "#") h += 1;
    const after = input[h];
    if (h === lineEnd || after === " " || after === "\t" || after === "\r") {
      return true;
    }
  }
  if (first === "*" || first === "-" || first === "_") {
    let count = 0;
    let valid = true;
    for (let k = lead; k < lineEnd; k += 1) {
      const ch = input[k];
      if (ch === first) {
        count += 1;
      } else if (ch !== " " && ch !== "\t" && ch !== "\r") {
        valid = false;
        break;
      }
    }
    if (valid && count >= 3) return true;
  }
  if (
    (first === "-" || first === "+" || first === "*") &&
    lead + 1 < lineEnd &&
    (input[lead + 1] === " " || input[lead + 1] === "\t")
  ) {
    let content = lead + 2;
    while (
      content < lineEnd &&
      (input[content] === " " ||
        input[content] === "\t" ||
        input[content] === "\r")
    ) {
      content += 1;
    }
    if (content < lineEnd) return true;
  }
  if (first !== undefined && first >= "0" && first <= "9") {
    let d = lead;
    while (
      d < lineEnd &&
      d - lead < 9 &&
      (input[d] ?? "") >= "0" &&
      (input[d] ?? "") <= "9"
    ) {
      d += 1;
    }
    if (
      d > lead &&
      d + 1 < lineEnd &&
      (input[d] === "." || input[d] === ")") &&
      (input[d + 1] === " " || input[d + 1] === "\t")
    ) {
      let content = d + 2;
      while (
        content < lineEnd &&
        (input[content] === " " ||
          input[content] === "\t" ||
          input[content] === "\r")
      ) {
        content += 1;
      }
      if (content < lineEnd) return true;
    }
  }
  return false;
}

export function findMarkdownInlineCodeSpanEnd(
  input: string,
  start: number,
  tickCount: number,
): number | null {
  const startBqDepth = getMarkdownLineBlockquoteDepth(input, start);
  let i = start + tickCount;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\n") {
      if (
        i + 1 >= input.length ||
        lineInterruptsMarkdownParagraph(input, i + 1, startBqDepth)
      ) {
        return null;
      }
      i += 1;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < input.length && input[i + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return i + run;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return null;
}

function skipMarkdownSpacesAndSingleLineBreak(
  source: string,
  start: number,
  currentBqDepth: number,
): number {
  let i = start;
  while (
    i < source.length &&
    (source[i] === " " || source[i] === "\t" || source[i] === "\r")
  ) {
    i += 1;
  }
  if (i < source.length && source[i] === "\n") {
    if (
      i + 1 >= source.length ||
      lineInterruptsMarkdownParagraph(source, i + 1, currentBqDepth)
    ) {
      return i;
    }
    i += 1;
    if (currentBqDepth > 0) {
      let lineEnd = source.indexOf("\n", i);
      if (lineEnd === -1) lineEnd = source.length;
      i = stripMarkdownBlockquotePrefix(source, i, lineEnd).contentStart;
    }
    while (
      i < source.length &&
      (source[i] === " " || source[i] === "\t" || source[i] === "\r")
    ) {
      i += 1;
    }
  }
  return i;
}

function scanMarkdownLinkTitleEnd(
  source: string,
  openIdx: number,
  currentBqDepth: number,
): number {
  const opener = source[openIdx];
  const closer = opener === "(" ? ")" : opener;
  if (closer !== '"' && closer !== "'" && closer !== ")") return -1;
  let i = openIdx + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "\n") {
      if (
        i + 1 >= source.length ||
        lineInterruptsMarkdownParagraph(source, i + 1, currentBqDepth)
      ) {
        return -1;
      }
      i += 1;
      continue;
    }
    if (closer === ")" && ch === "(") return -1;
    if (ch === closer) return i + 1;
    i += 1;
  }
  return -1;
}

export function findMatchingMarkdownCloseBracket(
  source: string,
  openBracketIdx: number,
): number {
  const startBqDepth = getMarkdownLineBlockquoteDepth(source, openBracketIdx);
  let depth = 1;
  let i = openBracketIdx + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n") {
      if (
        i + 1 >= source.length ||
        lineInterruptsMarkdownParagraph(source, i + 1, startBqDepth)
      ) {
        return -1;
      }
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < source.length && source[i + tickCount] === "`") {
        tickCount += 1;
      }
      const spanEnd = findMarkdownInlineCodeSpanEnd(source, i, tickCount);
      i = spanEnd ?? i + tickCount;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

export function findMatchingMarkdownCloseParen(
  source: string,
  openParenIdx: number,
): number {
  const startBqDepth = getMarkdownLineBlockquoteDepth(source, openParenIdx);
  let i = skipMarkdownSpacesAndSingleLineBreak(
    source,
    openParenIdx + 1,
    startBqDepth,
  );
  if (i >= source.length) return -1;

  if (source[i] === "<") {
    let j = i + 1;
    while (j < source.length && source[j] !== "\n" && source[j] !== "\r") {
      if (
        source[j] === "\\" &&
        j + 1 < source.length &&
        source[j + 1] !== "\n"
      ) {
        j += 2;
        continue;
      }
      if (source[j] === "<") return -1;
      if (source[j] === ">") {
        let after = skipMarkdownSpacesAndSingleLineBreak(
          source,
          j + 1,
          startBqDepth,
        );
        if (after < source.length && source[after] === ")") {
          return after;
        }
        const hadSpace = after > j + 1;
        if (
          hadSpace &&
          after < source.length &&
          (source[after] === '"' ||
            source[after] === "'" ||
            source[after] === "(")
        ) {
          const titleEnd = scanMarkdownLinkTitleEnd(
            source,
            after,
            startBqDepth,
          );
          if (titleEnd === -1) return -1;
          after = skipMarkdownSpacesAndSingleLineBreak(
            source,
            titleEnd,
            startBqDepth,
          );
          if (after < source.length && source[after] === ")") {
            return after;
          }
        }
        return -1;
      }
      j += 1;
    }
    return -1;
  }

  let depth = 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (depth !== 1) return -1;
      let after = skipMarkdownSpacesAndSingleLineBreak(source, i, startBqDepth);
      if (after < source.length && source[after] === ")") {
        return after;
      }
      if (
        after < source.length &&
        (source[after] === '"' ||
          source[after] === "'" ||
          source[after] === "(")
      ) {
        const titleEnd = scanMarkdownLinkTitleEnd(source, after, startBqDepth);
        if (titleEnd === -1) return -1;
        after = skipMarkdownSpacesAndSingleLineBreak(
          source,
          titleEnd,
          startBqDepth,
        );
        if (after < source.length && source[after] === ")") {
          return after;
        }
      }
      return -1;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

const COMMONMARK_URL_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  equals: "=",
  plus: "+",
  quest: "?",
  sol: "/",
  colon: ":",
  num: "#",
  percnt: "%",
  comma: ",",
  semi: ";",
  lpar: "(",
  rpar: ")",
};

function decodeCommonMarkEntity(entity: string): string | null {
  if (entity.startsWith("#x") || entity.startsWith("#X")) {
    const codePoint = Number.parseInt(entity.slice(2), 16);
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
      return "\uFFFD";
    }
    return String.fromCodePoint(codePoint);
  }
  if (entity.startsWith("#")) {
    const codePoint = Number.parseInt(entity.slice(1), 10);
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
      return "\uFFFD";
    }
    return String.fromCodePoint(codePoint);
  }
  return COMMONMARK_URL_ENTITIES[entity.toLowerCase()] ?? null;
}

function unescapeCommonMarkUrl(raw: string): string {
  return raw.replace(
    /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
    (match, escaped: string | undefined, entity: string | undefined) => {
      if (escaped !== undefined) return escaped;
      if (entity !== undefined) {
        return decodeCommonMarkEntity(entity) ?? match;
      }
      return match;
    },
  );
}

function parseMarkdownDestinationSpan(
  source: string,
  destContentStart: number,
  destContentEnd: number,
): {
  readonly url: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly angleBracketed: boolean;
} | null {
  let start = destContentStart;
  while (
    start < destContentEnd &&
    (source[start] === " " ||
      source[start] === "\t" ||
      source[start] === "\r" ||
      source[start] === "\n")
  ) {
    start += 1;
  }
  if (start >= destContentEnd) return null;

  if (source[start] === "<") {
    let j = start + 1;
    while (j < destContentEnd) {
      if (source[j] === "\\" && j + 1 < destContentEnd) {
        j += 2;
        continue;
      }
      if (source[j] === ">") {
        const inner = unescapeCommonMarkUrl(source.slice(start + 1, j).trim());
        return inner.length > 0
          ? {
              url: inner,
              spanStart: start,
              spanEnd: j + 1,
              angleBracketed: true,
            }
          : null;
      }
      j += 1;
    }
    return null;
  }

  let j = start;
  while (j < destContentEnd) {
    const ch = source[j];
    if (ch === "\\" && j + 1 < destContentEnd) {
      j += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      break;
    }
    j += 1;
  }
  const raw = source.slice(start, j);
  const url = unescapeCommonMarkUrl(raw);
  return url.length > 0
    ? { url, spanStart: start, spanEnd: j, angleBracketed: false }
    : null;
}

export function scanCommonMarkImageOccurrences(
  markdown: string,
  options?: {
    readonly includeSchemes?: readonly string[];
    readonly skipRawHtmlAt?: (input: string, index: number) => number | null;
  },
): readonly CommonMarkImageOccurrence[] {
  const allowedSchemes = options?.includeSchemes ?? ["http:", "https:"];
  const skipRawHtmlAt = options?.skipRawHtmlAt;
  const occurrences: CommonMarkImageOccurrence[] = [];
  let i = 0;
  let atLineStart = true;

  while (i < markdown.length) {
    if (atLineStart) {
      const fence = matchMarkdownFenceOpen(markdown, i);
      if (fence !== null) {
        i = findMarkdownFenceBlockEnd(markdown, fence);
        atLineStart = false;
        continue;
      }
    }

    const ch = markdown[i];
    if (
      skipRawHtmlAt !== undefined &&
      ch === "<" &&
      countPrecedingBackslashes(markdown, i) % 2 === 0
    ) {
      const htmlEnd = skipRawHtmlAt(markdown, i);
      if (htmlEnd !== null) {
        atLineStart = markdown[htmlEnd - 1] === "\n";
        i = htmlEnd;
        continue;
      }
    }

    if (ch === "`" && countPrecedingBackslashes(markdown, i) % 2 === 0) {
      let tickCount = 0;
      while (
        i + tickCount < markdown.length &&
        markdown[i + tickCount] === "`"
      ) {
        tickCount += 1;
      }
      const spanEnd = findMarkdownInlineCodeSpanEnd(markdown, i, tickCount);
      i = spanEnd ?? i + tickCount;
      atLineStart = false;
      continue;
    }

    if (
      ch === "!" &&
      markdown[i + 1] === "[" &&
      countPrecedingBackslashes(markdown, i) % 2 === 0
    ) {
      const closeBracket = findMatchingMarkdownCloseBracket(markdown, i + 1);
      if (closeBracket !== -1 && markdown[closeBracket + 1] === "(") {
        const closeParen = findMatchingMarkdownCloseParen(
          markdown,
          closeBracket + 1,
        );
        if (closeParen !== -1) {
          const parsed = parseMarkdownDestinationSpan(
            markdown,
            closeBracket + 2,
            closeParen,
          );
          if (parsed !== null) {
            const lower = parsed.url.toLowerCase();
            const matchesScheme = allowedSchemes.some((scheme) =>
              lower.startsWith(scheme),
            );
            if (matchesScheme) {
              occurrences.push({
                url: parsed.url,
                fullStart: i,
                fullEnd: closeParen + 1,
                destStart: parsed.spanStart,
                destEnd: parsed.spanEnd,
                angleBracketed: parsed.angleBracketed,
              });
            }
          }
          i = closeParen + 1;
          atLineStart = false;
          continue;
        }
      }
    }

    atLineStart = ch === "\n";
    i += 1;
  }

  return occurrences;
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
  const imgLines = toAdd.map((url) => `![](${url})`).join("\n\n");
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
