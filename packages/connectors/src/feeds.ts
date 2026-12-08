import { createHash } from "node:crypto";
import { FEED_SUMMARY_MIN_WORDS } from "@almetia/schemas";
import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { DOMParser, parseHTML } from "linkedom";
import { parse, postprocess, preprocess } from "micromark";
import {
  escapeMarkdownImageDestination,
  type HtmlImageCandidateSnapshot,
  htmlToCleanMarkdown,
  parseValidSrcsetCandidates,
  selectHtmlImageFromSnapshot,
} from "./newsletter";

export interface ParsedFeedEntry {
  readonly entryKey: string;
  readonly title: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly publishedAt: string | null;
  readonly markdownBody: string;
  readonly bodyFormat?: "markdown" | "text";
  readonly plainTextBody?: string;
  readonly mediaImageUrls?: readonly string[];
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

interface XmlAttrLike {
  readonly name: string;
  readonly value: string;
}

interface XmlNodeLike {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly childNodes?: Iterable<XmlNodeLike>;
  readonly children?: Iterable<XmlElementLike>;
  readonly attributes?: Iterable<XmlAttrLike>;
  readonly parentElement?: XmlElementLike | null;
  getAttribute?(name: string): string | null;
}

interface XmlElementLike {
  readonly nodeType?: number;
  readonly tagName: string;
  readonly textContent: string | null;
  readonly innerHTML?: string;
  readonly parentElement?: XmlElementLike | null;
  readonly childNodes?: Iterable<XmlNodeLike>;
  readonly children?: Iterable<XmlElementLike>;
  readonly attributes?: Iterable<XmlAttrLike>;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): Iterable<XmlElementLike>;
  querySelector?(selector: string): XmlElementLike | null;
  querySelectorAll?(selector: string): Iterable<XmlElementLike>;
}

const ATOM_NAMESPACE = "http://www.w3.org/2005/Atom";
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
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

export function trimMarkdownEdges(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/^\uFEFF+/, "");
  const withoutLeadingBlankLines = normalized.replace(/^(?:[ \t]*\n)+/, "");
  const withoutTrailingWhitespace = withoutLeadingBlankLines.replace(
    /[ \t\n]+$/,
    "",
  );
  if (withoutTrailingWhitespace.length === 0) return "";
  let leadCols = 0;
  let idx = 0;
  while (idx < withoutTrailingWhitespace.length) {
    const ch = withoutTrailingWhitespace[idx];
    if (ch === " ") {
      leadCols += 1;
      idx += 1;
    } else if (ch === "\t") {
      leadCols += 4 - (leadCols % 4);
      idx += 1;
    } else {
      break;
    }
  }
  if (leadCols >= 4) {
    return withoutTrailingWhitespace;
  }
  return withoutTrailingWhitespace.trimStart();
}

function dedentPrettyPrintedXmlText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/^\uFEFF+/, "");
  if (!/^[ \t]*\n/.test(normalized)) {
    return trimMarkdownEdges(normalized);
  }
  const body = normalized
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/[ \t\n]+$/, "");
  if (body.length === 0) return "";
  const lines = body.split("\n");
  let minCols = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const cols = measureLeadingColumns(line);
    if (cols < minCols) minCols = cols;
    if (minCols === 0) break;
  }
  if (!Number.isFinite(minCols) || minCols === 0) {
    return trimMarkdownEdges(body);
  }
  const dedented = lines
    .map((line) => {
      if (line.trim().length === 0) return "";
      let cols = 0;
      let idx = 0;
      while (idx < line.length && cols < minCols) {
        const ch = line[idx];
        if (ch === " ") {
          cols += 1;
          idx += 1;
        } else if (ch === "\t") {
          const width = 4 - (cols % 4);
          cols += width;
          idx += 1;
          if (cols > minCols) {
            return `${" ".repeat(cols - minCols)}${line.slice(idx)}`;
          }
        } else {
          break;
        }
      }
      return line.slice(idx);
    })
    .join("\n");
  return trimMarkdownEdges(dedented);
}

function extractXmlElementRawText(node: XmlElementLike): string {
  if (node.childNodes !== undefined) {
    const children = Array.from(node.childNodes);
    const hasCdata = children.some((child) => child.nodeType === 4);
    const onlyTextOrCdataOrComment = children.every(
      (child) =>
        child.nodeType === 3 || child.nodeType === 4 || child.nodeType === 8,
    );
    if (hasCdata && onlyTextOrCdataOrComment) {
      let start = 0;
      let end = children.length;
      while (start < end) {
        const child = children[start];
        if (
          child !== undefined &&
          (child.nodeType === 8 ||
            (child.nodeType === 3 &&
              (child.nodeValue ?? "").trim().length === 0))
        ) {
          start += 1;
        } else {
          break;
        }
      }
      while (end > start) {
        const child = children[end - 1];
        if (
          child !== undefined &&
          (child.nodeType === 8 ||
            (child.nodeType === 3 &&
              (child.nodeValue ?? "").trim().length === 0))
        ) {
          end -= 1;
        } else {
          break;
        }
      }
      let joined = "";
      for (let idx = start; idx < end; idx += 1) {
        const child = children[idx];
        if (
          child !== undefined &&
          (child.nodeType === 3 || child.nodeType === 4)
        ) {
          joined += child.nodeValue ?? "";
        }
      }
      return dedentPrettyPrintedXmlText(joined);
    }
  }
  return dedentPrettyPrintedXmlText(node.textContent ?? "");
}

function firstChildRawText(
  parent: XmlElementLike,
  names: readonly string[],
): string | null {
  const [first] = directChildrenByTag(parent, names);
  if (first !== undefined) {
    const text = extractXmlElementRawText(first);
    if (text.length > 0) return text;
  }
  for (const name of names) {
    const nodes = Array.from(parent.getElementsByTagName(name));
    for (const node of nodes) {
      const text = extractXmlElementRawText(node);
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

function recordEmittedSnapshotCandidateUrls(
  snapshot: HtmlImageCandidateSnapshot,
  baseUrl: string | undefined,
  target: Set<string>,
): void {
  if (selectHtmlImageFromSnapshot(snapshot, baseUrl).resolvedSrc === null) {
    return;
  }
  const add = (raw: string | null | undefined) => {
    const normalized = normalizeHttpUrl(raw, baseUrl);
    if (normalized !== null) {
      target.add(normalized);
    }
  };
  add(snapshot.imgSrc);
  for (const url of snapshot.pictureSourceUrls) add(url);
  for (const url of snapshot.lazySrcsetUrls) add(url);
  for (const url of snapshot.fallbackAttrs) add(url);
  if (snapshot.nativeSrcset !== null) {
    for (const candidate of parseValidSrcsetCandidates(snapshot.nativeSrcset)) {
      add(candidate.url);
    }
  }
}

function normalizeEntryBody(
  rawHtmlOrText: string | null,
  format: EntryBodyFormat = "auto",
  baseUrl?: string,
): {
  readonly markdown: string;
  readonly coveredImageUrls: ReadonlySet<string>;
} {
  const coveredImageUrls = new Set<string>();
  if (rawHtmlOrText === null) return { markdown: "", coveredImageUrls };
  const normalized = trimMarkdownEdges(rawHtmlOrText);
  if (normalized.length === 0) return { markdown: "", coveredImageUrls };
  const onImageSnapshot = (snapshot: HtmlImageCandidateSnapshot) => {
    recordEmittedSnapshotCandidateUrls(snapshot, baseUrl, coveredImageUrls);
  };
  if (format === "html") {
    return {
      markdown: htmlToCleanMarkdown(normalized.trim(), baseUrl, {
        escapeLiteralHtml: true,
        onImageSnapshot,
      }),
      coveredImageUrls,
    };
  }
  if (format === "auto") {
    if (looksLikeHtmlFragment(normalized)) {
      return {
        markdown: htmlToCleanMarkdown(normalized.trim(), baseUrl, {
          escapeLiteralHtml: true,
          onImageSnapshot,
        }),
        coveredImageUrls,
      };
    }
    return {
      markdown: resolveRelativeMarkdownImageUrls(
        convertInlineHtmlImagesToMarkdown(normalized, baseUrl, onImageSnapshot),
        baseUrl,
      ),
      coveredImageUrls,
    };
  }
  return { markdown: normalized, coveredImageUrls };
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

function resolveElementBaseChain(
  el: XmlElementLike,
  documentBaseUrl: string,
): { readonly base: string | undefined; readonly sawXmlBase: boolean } {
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
  return { base, sawXmlBase };
}

function resolveElementBaseUrl(
  el: XmlElementLike,
  documentBaseUrl: string,
  fallbackBaseUrl?: string,
): string | undefined {
  const { base, sawXmlBase } = resolveElementBaseChain(el, documentBaseUrl);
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
  readonly format: EntryBodyFormat;
  readonly value: string;
  readonly hasBaseOverride?: boolean;
  readonly baseUrl?: string | undefined;
}

const XHTML_URL_ATTR_SET: ReadonlySet<string> = new Set([
  "src",
  "data-src",
  "data-original",
  "data-lazy-src",
  "poster",
  "href",
]);

const XHTML_SRCSET_ATTR_SET: ReadonlySet<string> = new Set([
  "srcset",
  "data-srcset",
  "data-lazy-srcset",
]);

const HTML_VOID_ELEMENTS: ReadonlySet<string> = new Set([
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

function escapeXhtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXhtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isXmlElementNode(
  node: XmlNodeLike,
): node is XmlNodeLike & XmlElementLike {
  return (
    node.nodeType === 1 &&
    typeof node.tagName === "string" &&
    typeof node.getAttribute === "function"
  );
}

function resolveRelativeXhtmlUrl(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;
  if (EXPLICIT_URI_SCHEME_RE.test(trimmed) && !trimmed.startsWith("//")) {
    return null;
  }
  return normalizeHttpUrl(trimmed, baseUrl);
}

function resolveXhtmlSrcset(rawSrcset: string, baseUrl: string): string {
  const candidates = parseValidSrcsetCandidates(rawSrcset);
  if (candidates.length === 0) return "";
  return candidates
    .map((candidate) => {
      const resolved =
        resolveRelativeXhtmlUrl(candidate.url, baseUrl) ?? candidate.url;
      return candidate.descriptors.length > 0
        ? `${resolved} ${candidate.descriptors.join(" ")}`
        : resolved;
    })
    .join(", ");
}

function serializeAtomXhtmlToHtml(
  contentNode: XmlElementLike,
  documentBaseUrl: string,
  fallbackBaseUrl?: string,
): {
  readonly html: string;
  readonly hasBaseOverride: boolean;
  readonly baseUrl: string | undefined;
} {
  const ancestor = resolveElementBaseChain(contentNode, documentBaseUrl);
  const directChildren = contentNode.children
    ? Array.from(contentNode.children)
    : [];
  let wrapperOverride = false;
  let wrapperBaseUrl: string | undefined;

  if (directChildren.length === 1) {
    const firstChild = directChildren[0];
    if (firstChild !== undefined) {
      const { prefix, localName } = splitQualifiedName(firstChild.tagName);
      const ns = resolveElementNamespace(firstChild, prefix);
      const isXhtmlDiv = localName === "div" && ns === XHTML_NAMESPACE;
      if (isXhtmlDiv) {
        const divXmlBase = getAttrInsensitive(firstChild, ["xml:base"]);
        if (divXmlBase !== null) {
          wrapperOverride = true;
          wrapperBaseUrl =
            normalizeHttpUrl(divXmlBase, ancestor.base) ?? undefined;
        }
      }
    }
  }

  const serializeNode = (
    node: XmlNodeLike,
    inheritedXmlBase: string | undefined,
    inheritedSawXmlBase: boolean,
  ): string => {
    if (node.nodeType === 3 || node.nodeType === 4) {
      return escapeXhtmlText(node.nodeValue ?? "");
    }
    if (!isXmlElementNode(node)) {
      return "";
    }
    const { prefix, localName } = splitQualifiedName(node.tagName);
    const ns = resolveElementNamespace(node, prefix);
    if (ns !== XHTML_NAMESPACE) {
      return "";
    }
    const ownXmlBase = getAttrInsensitive(node, ["xml:base"]);
    const hasOwnXmlBase = ownXmlBase !== null;
    const nextSawXmlBase = inheritedSawXmlBase || hasOwnXmlBase;
    const nextXmlBase = hasOwnXmlBase
      ? (normalizeHttpUrl(ownXmlBase, inheritedXmlBase) ?? undefined)
      : inheritedXmlBase;
    const effectiveBase = nextSawXmlBase
      ? nextXmlBase
      : (fallbackBaseUrl ?? documentBaseUrl);

    const attrParts: string[] = [];
    const attrs = node.attributes ? Array.from(node.attributes) : [];
    for (const attr of attrs) {
      const attrLower = attr.name.toLowerCase();
      if (
        attrLower === "xmlns" ||
        attrLower.startsWith("xmlns:") ||
        attrLower === "xml:base"
      ) {
        continue;
      }
      let attrValue = attr.value;
      if (effectiveBase !== undefined) {
        if (XHTML_URL_ATTR_SET.has(attrLower)) {
          const resolved = resolveRelativeXhtmlUrl(attrValue, effectiveBase);
          if (resolved !== null) {
            attrValue = resolved;
          }
        } else if (XHTML_SRCSET_ATTR_SET.has(attrLower)) {
          attrValue = resolveXhtmlSrcset(attrValue, effectiveBase);
        }
      }
      attrParts.push(` ${attrLower}="${escapeXhtmlAttr(attrValue)}"`);
    }

    const attrStr = attrParts.join("");
    if (HTML_VOID_ELEMENTS.has(localName)) {
      return `<${localName}${attrStr}>`;
    }
    const childNodes = node.childNodes ? Array.from(node.childNodes) : [];
    let childrenHtml = "";
    for (const child of childNodes) {
      childrenHtml += serializeNode(child, nextXmlBase, nextSawXmlBase);
    }
    return `<${localName}${attrStr}>${childrenHtml}</${localName}>`;
  };

  if (contentNode.childNodes === undefined) {
    return {
      html: (contentNode.innerHTML ?? "").trim(),
      hasBaseOverride: wrapperOverride,
      baseUrl: wrapperBaseUrl,
    };
  }
  const rootChildren = Array.from(contentNode.childNodes);
  let html = "";
  for (const child of rootChildren) {
    html += serializeNode(child, ancestor.base, ancestor.sawXmlBase);
  }
  return {
    html: html.trim(),
    hasBaseOverride: wrapperOverride,
    baseUrl: wrapperBaseUrl,
  };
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

function isAtomMarkdownType(rawType: string): boolean {
  const mediaType = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "text/markdown" || mediaType === "text/x-markdown";
}

function extractAtomContent(
  node: XmlElementLike | undefined,
  documentBaseUrl: string,
  fallbackBaseUrl?: string,
): ExtractedAtomContent | null {
  if (node === undefined) return null;
  const rawTypeAttr = getAttrInsensitive(node, ["type"]);
  const rawType = rawTypeAttr ?? "text";
  const format: EntryBodyFormat = isAtomHtmlType(rawType)
    ? "html"
    : rawTypeAttr === null || isAtomMarkdownType(rawType)
      ? "auto"
      : "text";
  const mediaType = rawType.split(";")[0]?.trim().toLowerCase() ?? "text";
  const hasXmlElementChildren =
    node.children !== undefined && Array.from(node.children).length > 0;
  if (
    (mediaType === "xhtml" ||
      (mediaType === "application/xhtml+xml" && hasXmlElementChildren)) &&
    typeof node.innerHTML === "string"
  ) {
    const serialized = serializeAtomXhtmlToHtml(
      node,
      documentBaseUrl,
      fallbackBaseUrl,
    );
    return serialized.html.length > 0
      ? {
          format: "html",
          value: serialized.html,
          ...(serialized.hasBaseOverride
            ? { hasBaseOverride: true, baseUrl: serialized.baseUrl }
            : {}),
        }
      : null;
  }
  const text = extractXmlElementRawText(node);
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
  readonly isReference?: boolean;
  readonly title?: string;
}

export interface CommonMarkCodeRange {
  readonly start: number;
  readonly end: number;
}

export interface CommonMarkBlockquoteLineMarker {
  readonly lineStart: number;
  readonly markerOffset: number;
  readonly blockQuoteEnd: number;
}

export interface CommonMarkHtmlToken {
  readonly kind: "flow" | "text";
  readonly start: number;
  readonly end: number;
}

const DISABLE_HTML_FLOW_OPTIONS = {
  extensions: [{ disable: { null: ["htmlFlow"] } }],
};

function tokenizeCommonMark(markdown: string, disableHtmlFlow = false) {
  return {
    events: postprocess(
      parse(disableHtmlFlow ? DISABLE_HTML_FLOW_OPTIONS : undefined)
        .document()
        .write(preprocess()(markdown, "utf8", true)),
    ),
    offsetShift: markdown.startsWith("\uFEFF") ? 1 : 0,
  };
}

export function scanCommonMarkBlockquoteLineMarkers(
  markdown: string,
): ReadonlyMap<number, CommonMarkBlockquoteLineMarker> {
  const markers = new Map<number, CommonMarkBlockquoteLineMarker>();
  if (!markdown.includes(">")) {
    return markers;
  }
  const { events, offsetShift } = tokenizeCommonMark(markdown);
  let blockQuoteDepth = 0;
  let outerBlockQuoteEnd = -1;
  for (const [kind, token] of events) {
    if (token.type === "blockQuote") {
      if (kind === "enter") {
        if (blockQuoteDepth === 0) {
          outerBlockQuoteEnd = token.end.offset + offsetShift;
        }
        blockQuoteDepth += 1;
      } else {
        blockQuoteDepth = Math.max(0, blockQuoteDepth - 1);
      }
      continue;
    }
    if (kind === "enter" && token.type === "blockQuoteMarker") {
      const markerOffset = token.start.offset + offsetShift;
      const prevNl = Math.max(
        markdown.lastIndexOf("\n", markerOffset - 1),
        markdown.lastIndexOf("\r", markerOffset - 1),
      );
      const lineStart = prevNl === -1 ? 0 : prevNl + 1;
      if (!markers.has(lineStart)) {
        markers.set(lineStart, {
          lineStart,
          markerOffset,
          blockQuoteEnd: outerBlockQuoteEnd,
        });
      }
    }
  }
  return markers;
}

function collectCommonMarkCodeRanges(
  events: ReturnType<typeof tokenizeCommonMark>["events"],
  offsetShift: number,
): readonly CommonMarkCodeRange[] {
  const ranges: CommonMarkCodeRange[] = [];
  for (const [kind, token] of events) {
    if (
      kind === "enter" &&
      (token.type === "codeFenced" ||
        token.type === "codeIndented" ||
        token.type === "codeText")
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

export function scanCommonMarkCodeRanges(
  markdown: string,
): readonly CommonMarkCodeRange[] {
  const { events, offsetShift } = tokenizeCommonMark(
    maskClosedRawTextHtmlOutsideCode(markdown, false),
  );
  return collectCommonMarkCodeRanges(events, offsetShift);
}

export function scanCommonMarkCodeRangesWithoutHtmlFlow(
  markdown: string,
): readonly CommonMarkCodeRange[] {
  const { events, offsetShift } = tokenizeCommonMark(markdown, true);
  return collectCommonMarkCodeRanges(events, offsetShift);
}

export function scanCommonMarkHtmlTokens(
  markdown: string,
): readonly CommonMarkHtmlToken[] {
  if (!markdown.includes("<")) {
    return [];
  }
  const tokens: CommonMarkHtmlToken[] = [];
  const { events, offsetShift } = tokenizeCommonMark(markdown);
  for (const [kind, token] of events) {
    if (kind !== "enter") continue;
    if (token.type === "htmlFlow" || token.type === "htmlText") {
      tokens.push({
        kind: token.type === "htmlFlow" ? "flow" : "text",
        start: token.start.offset + offsetShift,
        end: token.end.offset + offsetShift,
      });
    }
  }
  return tokens;
}

function decodeNumericCharacterReference(
  value: string,
  radix: 10 | 16,
): string {
  const codePoint = Number.parseInt(value, radix);
  if (
    !Number.isFinite(codePoint) ||
    codePoint < 9 ||
    codePoint === 11 ||
    (codePoint > 13 && codePoint < 32) ||
    (codePoint > 126 && codePoint < 160) ||
    (codePoint > 55_295 && codePoint < 57_344) ||
    (codePoint > 64_975 && codePoint < 65_008) ||
    (codePoint & 65_535) === 65_535 ||
    (codePoint & 65_535) === 65_534 ||
    codePoint > 1_114_111
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function normalizeCommonMarkUri(value: string): string {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 37 &&
      i + 2 < value.length &&
      isAsciiAlnumCode(value.charCodeAt(i + 1)) &&
      isAsciiAlnumCode(value.charCodeAt(i + 2))
    ) {
      i += 2;
      continue;
    }
    let replace = "";
    let skip = 0;
    if (code < 128) {
      if (!/[!#$&-;=?-Z_a-z~]/.test(String.fromCharCode(code))) {
        replace = String.fromCharCode(code);
      }
    } else if (code > 55_295 && code < 57_344) {
      const next = value.charCodeAt(i + 1);
      if (code < 56_320 && next > 56_319 && next < 57_344) {
        replace = String.fromCharCode(code, next);
        skip = 1;
      } else {
        replace = "\uFFFD";
      }
    } else {
      replace = String.fromCharCode(code);
    }
    if (replace.length > 0) {
      parts.push(value.slice(start, i), encodeURIComponent(replace));
      start = i + skip + 1;
    }
    i += skip;
  }
  return start === 0 ? value : parts.join("") + value.slice(start);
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

function normalizeCommonMarkIdentifier(raw: string): string {
  return raw
    .replace(/[\t\n\r ]+/g, " ")
    .trim()
    .toLowerCase()
    .toUpperCase();
}

function escapeUnescapedChars(
  input: string,
  targets: ReadonlySet<string>,
): string {
  let out = "";
  let lastCopied = 0;
  let backslashes = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (targets.has(ch) && backslashes % 2 === 0) {
      out += input.slice(lastCopied, i);
      out += `\\${ch}`;
      lastCopied = i + 1;
    }
    backslashes = 0;
  }
  return lastCopied === 0 ? input : out + input.slice(lastCopied);
}

const TITLE_PAREN_ESCAPE_SET: ReadonlySet<string> = new Set([")"]);
const TITLE_PAREN_AND_QUOTE_ESCAPE_SET: ReadonlySet<string> = new Set([
  '"',
  ")",
]);
const ALT_BRACKET_ESCAPE_SET: ReadonlySet<string> = new Set(["[", "]"]);

function formatNormalizedImageTitle(rawTitle: string): string {
  const singleLine = rawTitle.replace(/\r?\n/g, " ");
  if (singleLine.startsWith("(") && singleLine.endsWith(")")) {
    const inner = escapeUnescapedChars(
      singleLine.slice(1, -1),
      TITLE_PAREN_AND_QUOTE_ESCAPE_SET,
    );
    return `"${inner}"`;
  }
  return escapeUnescapedChars(singleLine, TITLE_PAREN_ESCAPE_SET);
}

const NAMED_CHAR_REF_AT_START_RE = /^&([a-zA-Z][a-zA-Z0-9]{1,31});/;
const URI_AUTOLINK_AT_START_RE = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/;
const LINE_START_BLOCK_HTML_RE = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:[ \t]|$)/;

function isNamedCharRefAt(input: string, index: number): boolean {
  const match = NAMED_CHAR_REF_AT_START_RE.exec(input.slice(index));
  return (
    match !== null &&
    match[1] !== undefined &&
    decodeNamedCharacterReference(match[1]) !== false
  );
}

function escapeLiteralMarkdownLine(
  line: string,
  options: {
    readonly trimLeadingIndent: boolean;
    readonly allowBlockStartGuards: boolean;
    readonly allowSetextEqGuard: boolean;
    readonly hasOpenLt: { value: boolean };
  },
): string {
  const text = options.trimLeadingIndent ? line.replace(/^[ \t]+/, "") : line;
  const len = text.length;
  if (len === 0) return "";
  if (options.allowSetextEqGuard && /^=+[ \t]*$/.test(text)) {
    return `\`=\`${text.slice(1)}`;
  }

  let out = "";
  let pendingBs = "";
  const flushBs = () => {
    if (pendingBs.length > 0) {
      out += pendingBs.replaceAll("\\", "\\\\");
      pendingBs = "";
    }
  };

  for (let i = 0; i < len; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      pendingBs += "\\";
      continue;
    }
    if (ch === "<") {
      options.hasOpenLt.value = true;
      const isUriAutolink = URI_AUTOLINK_AT_START_RE.test(text.slice(i));
      const isProcessingInstruction = text[i + 1] === "?";
      let isLineStartBlockHtml = false;
      if (i === 0 && options.allowBlockStartGuards) {
        const blockMatch = LINE_START_BLOCK_HTML_RE.exec(text);
        if (
          blockMatch !== null &&
          blockMatch[1] !== undefined &&
          BLOCK_HTML_TAG_NAMES.has(blockMatch[1].toLowerCase())
        ) {
          isLineStartBlockHtml = true;
        }
      }
      if (isUriAutolink || isProcessingInstruction || isLineStartBlockHtml) {
        out += `\`${pendingBs}<\``;
        pendingBs = "";
        continue;
      }
      flushBs();
      out += "<";
      continue;
    }
    if (ch === "&" && isNamedCharRefAt(text, i)) {
      out += `\`${pendingBs}&\``;
      pendingBs = "";
      continue;
    }
    flushBs();
    if (
      ch === "`" ||
      ch === "*" ||
      ch === "_" ||
      ch === "[" ||
      ch === "]" ||
      ch === "~"
    ) {
      out += `\\${ch}`;
    } else if (
      ch === ">" &&
      ((i === 0 && options.allowBlockStartGuards) || options.hasOpenLt.value)
    ) {
      out += "\\>";
    } else if (
      ch === "!" &&
      ((i > 0 && text[i - 1] === "<") || text[i + 1] === "[")
    ) {
      out += "\\!";
    } else if (
      ch === "#" &&
      ((i === 0 && options.allowBlockStartGuards) ||
        (i > 0 && text[i - 1] === "&"))
    ) {
      out += "\\#";
    } else if (
      i === 0 &&
      options.allowBlockStartGuards &&
      (ch === "+" || ch === "-")
    ) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  flushBs();

  if (options.allowBlockStartGuards && /^\d+[.)](?=[ \t]|$)/.test(out)) {
    return out.replace(/^(\d+)([.)])/, "$1\\$2");
  }
  return out;
}

export function escapePlainTextAsLiteralMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const hasOpenLt = { value: false };
  let hasPrevNonBlank = false;
  const escaped = lines.map((line) => {
    if (line.trim().length === 0) {
      hasOpenLt.value = false;
      hasPrevNonBlank = false;
      return "";
    }
    const result = escapeLiteralMarkdownLine(line, {
      trimLeadingIndent: true,
      allowBlockStartGuards: true,
      allowSetextEqGuard: hasPrevNonBlank,
      hasOpenLt,
    });
    hasPrevNonBlank = true;
    return result;
  });
  return escaped
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

function escapeMarkdownPlainAltText(plainAlt: string): string {
  const normalized = plainAlt
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]*\n[ \t]*(?:\n[ \t]*)*/g, "\n");
  const hasOpenLt = { value: false };
  if (!normalized.includes("\n")) {
    return escapeLiteralMarkdownLine(normalized, {
      trimLeadingIndent: false,
      allowBlockStartGuards: false,
      allowSetextEqGuard: false,
      hasOpenLt,
    });
  }
  return normalized
    .split("\n")
    .map((line, idx) =>
      escapeLiteralMarkdownLine(line, {
        trimLeadingIndent: false,
        allowBlockStartGuards: idx > 0,
        allowSetextEqGuard: idx > 0,
        hasOpenLt,
      }),
    )
    .join("\n");
}

function escapeAltBracketsOutsideCodeRanges(
  markdown: string,
  rangeStart: number,
  rangeEnd: number,
  codeRanges: readonly CommonMarkCodeRange[],
): string {
  if (rangeEnd <= rangeStart) return "";
  if (codeRanges.length === 0) {
    const raw = markdown.slice(rangeStart, rangeEnd);
    if (!raw.includes("[") && !raw.includes("]")) return raw;
    return escapeUnescapedChars(raw, ALT_BRACKET_ESCAPE_SET);
  }
  const relevant = codeRanges
    .filter((range) => range.start >= rangeStart && range.end <= rangeEnd)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  if (relevant.length === 0) {
    const raw = markdown.slice(rangeStart, rangeEnd);
    if (!raw.includes("[") && !raw.includes("]")) return raw;
    return escapeUnescapedChars(raw, ALT_BRACKET_ESCAPE_SET);
  }
  let out = "";
  let cursor = rangeStart;
  for (const range of relevant) {
    if (range.start < cursor) continue;
    if (range.start > cursor) {
      out += escapeUnescapedChars(
        markdown.slice(cursor, range.start),
        ALT_BRACKET_ESCAPE_SET,
      );
    }
    out += markdown.slice(range.start, range.end);
    cursor = range.end;
  }
  if (cursor < rangeEnd) {
    out += escapeUnescapedChars(
      markdown.slice(cursor, rangeEnd),
      ALT_BRACKET_ESCAPE_SET,
    );
  }
  return out;
}

interface ParsedCommonMarkDefinition {
  readonly id: string;
  readonly url: string;
  readonly title: string | null;
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angleBracketed: boolean;
  readonly topLevel: boolean;
}

interface ParsedCommonMarkInlineImage {
  readonly kind: "inline";
  readonly url: string;
  readonly title: string | null;
  readonly fullStart: number;
  readonly fullEnd: number;
  readonly labelEnd: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angleBracketed: boolean;
  readonly isNested: boolean;
  readonly inList: boolean;
  readonly hasInnerMedia: boolean;
  readonly plainAlt: string;
  readonly codeRanges: readonly CommonMarkCodeRange[];
  readonly nestedRefImageIds: readonly string[];
}

interface ParsedCommonMarkReferenceImage {
  readonly kind: "reference";
  readonly refId: string;
  readonly fullStart: number;
  readonly fullEnd: number;
  readonly labelEnd: number;
  readonly isNested: boolean;
  readonly inList: boolean;
  readonly hasInnerMedia: boolean;
  readonly plainAlt: string;
  readonly codeRanges: readonly CommonMarkCodeRange[];
  readonly nestedRefImageIds: readonly string[];
}

type ParsedCommonMarkImage =
  ParsedCommonMarkInlineImage | ParsedCommonMarkReferenceImage;

interface PendingCommonMarkImage {
  readonly kind: "image";
  readonly fullStart: number;
  readonly inList: boolean;
  inLabel: boolean;
  labelEnd: number;
  labelText: string | null;
  refString: string | null;
  hasResource: boolean;
  destStart: number;
  destEnd: number;
  angleBracketed: boolean;
  hasDest: boolean;
  title: string | null;
  hasInnerMedia: boolean;
  readonly urlParts: string[];
  readonly plainAltParts: string[];
  readonly codeRanges: CommonMarkCodeRange[];
  readonly nestedRefImageIds: string[];
}

interface PendingCommonMarkLink {
  readonly kind: "link";
  labelText: string | null;
  refString: string | null;
  hasResource: boolean;
}

interface PendingCommonMarkDefinition {
  readonly rawStart: number;
  readonly topLevel: boolean;
  labelId: string;
  destStart: number;
  destEnd: number;
  angleBracketed: boolean;
  hasDest: boolean;
  title: string | null;
  readonly urlParts: string[];
}

type CommonMarkInlineFrame = PendingCommonMarkImage | PendingCommonMarkLink;

interface CommonMarkImageGraph {
  readonly definitions: ReadonlyMap<string, ParsedCommonMarkDefinition>;
  readonly images: readonly ParsedCommonMarkImage[];
  readonly referencedByLinkIds: ReadonlySet<string>;
}

const IMAGE_GRAPH_CACHE_MAX_ENTRIES = 8;
const IMAGE_GRAPH_CACHE_MAX_CHARS = 512_000;
const commonMarkImageGraphCache = new Map<string, CommonMarkImageGraph>();

function parseCommonMarkImageGraph(markdown: string): CommonMarkImageGraph {
  if (markdown.length <= IMAGE_GRAPH_CACHE_MAX_CHARS) {
    const cached = commonMarkImageGraphCache.get(markdown);
    if (cached !== undefined) {
      commonMarkImageGraphCache.delete(markdown);
      commonMarkImageGraphCache.set(markdown, cached);
      return cached;
    }
  }
  const { events, offsetShift } = tokenizeCommonMark(
    maskClosedRawTextHtmlOutsideCode(markdown, true),
  );
  const definitions = new Map<string, ParsedCommonMarkDefinition>();
  const images: ParsedCommonMarkImage[] = [];
  const referencedByLinkIds = new Set<string>();
  const stack: CommonMarkInlineFrame[] = [];
  let containerDepth = 0;
  let listDepth = 0;
  let activeImageDest: PendingCommonMarkImage | null = null;
  let activeDef: PendingCommonMarkDefinition | null = null;
  let inDestString = false;
  let pendingRef: PendingCharacterReference | null = null;
  let pendingAltRef: PendingCharacterReference | null = null;
  let ignoredAltDepth = 0;
  let altCodeTextDepth = 0;

  const pushDestPart = (part: string) => {
    if (activeImageDest !== null) {
      activeImageDest.urlParts.push(part);
    } else if (activeDef !== null) {
      activeDef.urlParts.push(part);
    }
  };

  const findOuterLabelImage = (): PendingCommonMarkImage | null => {
    for (let i = 0; i < stack.length; i += 1) {
      const frame = stack[i];
      if (frame?.kind === "image" && frame.inLabel) {
        return frame;
      }
    }
    return null;
  };

  for (const [kind, token, ctx] of events) {
    if (kind === "enter") {
      const outerAltImage = findOuterLabelImage();
      if (
        token.type === "blockQuote" ||
        token.type === "listOrdered" ||
        token.type === "listUnordered"
      ) {
        containerDepth += 1;
        if (token.type === "listOrdered" || token.type === "listUnordered") {
          listDepth += 1;
        }
      } else if (token.type === "definition") {
        activeDef = {
          rawStart: token.start.offset + offsetShift,
          topLevel: containerDepth === 0,
          labelId: "",
          destStart: -1,
          destEnd: -1,
          angleBracketed: false,
          hasDest: false,
          title: null,
          urlParts: [],
        };
      } else if (token.type === "definitionLabelString" && activeDef !== null) {
        activeDef.labelId = normalizeCommonMarkIdentifier(
          ctx.sliceSerialize(token),
        );
      } else if (token.type === "definitionDestination" && activeDef !== null) {
        activeDef.destStart = token.start.offset + offsetShift;
        activeDef.destEnd = token.end.offset + offsetShift;
        activeDef.angleBracketed = false;
        activeDef.hasDest = true;
        activeDef.urlParts.length = 0;
      } else if (
        token.type === "definitionDestinationLiteral" &&
        activeDef !== null
      ) {
        activeDef.angleBracketed = true;
      } else if (
        token.type === "definitionDestinationString" &&
        activeDef !== null
      ) {
        inDestString = true;
      } else if (token.type === "definitionTitle" && activeDef !== null) {
        activeDef.title = formatNormalizedImageTitle(ctx.sliceSerialize(token));
      } else if (token.type === "image") {
        if (outerAltImage !== null) {
          outerAltImage.hasInnerMedia = true;
        }
        stack.push({
          kind: "image",
          fullStart: token.start.offset + offsetShift,
          inList: listDepth > 0,
          inLabel: false,
          labelEnd: -1,
          labelText: null,
          refString: null,
          hasResource: false,
          destStart: -1,
          destEnd: -1,
          angleBracketed: false,
          hasDest: false,
          title: null,
          hasInnerMedia: false,
          urlParts: [],
          plainAltParts: [],
          codeRanges: [],
          nestedRefImageIds: [],
        });
      } else if (token.type === "link") {
        if (outerAltImage !== null) {
          outerAltImage.hasInnerMedia = true;
        }
        stack.push({
          kind: "link",
          labelText: null,
          refString: null,
          hasResource: false,
        });
      } else if (token.type === "codeText") {
        if (outerAltImage !== null && ignoredAltDepth === 0) {
          altCodeTextDepth += 1;
          outerAltImage.codeRanges.push({
            start: token.start.offset + offsetShift,
            end: token.end.offset + offsetShift,
          });
        }
      } else if (token.type === "label") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image" && top.labelEnd === -1) {
          top.inLabel = true;
          top.labelEnd = token.end.offset - 1 + offsetShift;
        }
      } else if (token.type === "labelText") {
        const top = stack[stack.length - 1];
        if (top !== undefined && top.labelText === null) {
          top.labelText = ctx.sliceSerialize(token);
        }
      } else if (token.type === "reference") {
        if (outerAltImage !== null) {
          ignoredAltDepth += 1;
        }
      } else if (token.type === "referenceString") {
        const top = stack[stack.length - 1];
        if (top !== undefined) {
          top.refString = ctx.sliceSerialize(token);
        }
      } else if (token.type === "resource") {
        if (outerAltImage !== null) {
          ignoredAltDepth += 1;
        }
        const top = stack[stack.length - 1];
        if (top !== undefined) {
          top.hasResource = true;
        }
      } else if (token.type === "htmlText") {
        if (outerAltImage !== null) {
          ignoredAltDepth += 1;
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
      } else if (token.type === "resourceTitle") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image") {
          top.title = formatNormalizedImageTitle(ctx.sliceSerialize(token));
        }
      } else if (
        inDestString &&
        (activeImageDest !== null || activeDef !== null)
      ) {
        if (token.type === "data" && pendingRef === null) {
          pushDestPart(ctx.sliceSerialize(token));
        } else if (token.type === "characterEscapeValue") {
          pushDestPart(ctx.sliceSerialize(token));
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
      } else if (outerAltImage !== null && ignoredAltDepth === 0) {
        if (altCodeTextDepth > 0) {
          if (token.type === "codeTextData") {
            outerAltImage.plainAltParts.push(ctx.sliceSerialize(token));
          } else if (token.type === "lineEnding") {
            outerAltImage.plainAltParts.push(" ");
          }
        } else if (token.type === "data" && pendingAltRef === null) {
          outerAltImage.plainAltParts.push(ctx.sliceSerialize(token));
        } else if (
          token.type === "characterEscapeValue" ||
          token.type === "autolinkProtocol" ||
          token.type === "autolinkEmail"
        ) {
          outerAltImage.plainAltParts.push(ctx.sliceSerialize(token));
        } else if (token.type === "lineEnding") {
          outerAltImage.plainAltParts.push("\n");
        } else if (token.type === "characterReference") {
          pendingAltRef = {
            kind: "named",
            value: "",
            raw: ctx.sliceSerialize(token),
          };
        } else if (
          token.type === "characterReferenceMarkerNumeric" &&
          pendingAltRef !== null
        ) {
          pendingAltRef.kind = "decimal";
        } else if (
          token.type === "characterReferenceMarkerHexadecimal" &&
          pendingAltRef !== null
        ) {
          pendingAltRef.kind = "hex";
        } else if (
          token.type === "characterReferenceValue" &&
          pendingAltRef !== null
        ) {
          pendingAltRef.value = ctx.sliceSerialize(token);
        }
      }
    } else if (kind === "exit") {
      if (
        token.type === "blockQuote" ||
        token.type === "listOrdered" ||
        token.type === "listUnordered"
      ) {
        containerDepth = Math.max(0, containerDepth - 1);
        if (token.type === "listOrdered" || token.type === "listUnordered") {
          listDepth = Math.max(0, listDepth - 1);
        }
      } else if (
        token.type === "characterReference" &&
        inDestString &&
        pendingRef !== null &&
        (activeImageDest !== null || activeDef !== null)
      ) {
        pushDestPart(decodeCharacterReferenceToken(pendingRef));
        pendingRef = null;
      } else if (
        token.type === "characterReference" &&
        pendingAltRef !== null
      ) {
        const outerAltImage = findOuterLabelImage();
        if (outerAltImage !== null && ignoredAltDepth === 0) {
          outerAltImage.plainAltParts.push(
            decodeCharacterReferenceToken(pendingAltRef),
          );
        }
        pendingAltRef = null;
      } else if (
        token.type === "resourceDestinationString" ||
        token.type === "definitionDestinationString"
      ) {
        inDestString = false;
        pendingRef = null;
      } else if (token.type === "resourceDestination") {
        activeImageDest = null;
      } else if (token.type === "codeText") {
        if (altCodeTextDepth > 0) {
          altCodeTextDepth -= 1;
        }
      } else if (
        token.type === "reference" ||
        token.type === "resource" ||
        token.type === "htmlText"
      ) {
        if (ignoredAltDepth > 0) {
          ignoredAltDepth -= 1;
        }
      } else if (token.type === "definition" && activeDef !== null) {
        if (
          activeDef.labelId.length > 0 &&
          activeDef.hasDest &&
          !definitions.has(activeDef.labelId)
        ) {
          definitions.set(activeDef.labelId, {
            id: activeDef.labelId,
            url: normalizeCommonMarkUri(activeDef.urlParts.join("")),
            title: activeDef.title,
            rawStart: activeDef.rawStart,
            rawEnd: token.end.offset + offsetShift,
            destStart: activeDef.destStart,
            destEnd: activeDef.destEnd,
            angleBracketed: activeDef.angleBracketed,
            topLevel: activeDef.topLevel,
          });
        }
        activeDef = null;
      } else if (token.type === "label") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image") {
          top.inLabel = false;
          if (findOuterLabelImage() === null) {
            ignoredAltDepth = 0;
            altCodeTextDepth = 0;
            pendingAltRef = null;
          }
        }
      } else if (token.type === "link") {
        const top = stack[stack.length - 1];
        if (top?.kind === "link") {
          stack.pop();
          if (!top.hasResource) {
            const rawId = top.refString ?? top.labelText;
            if (rawId !== null && rawId.length > 0) {
              referencedByLinkIds.add(normalizeCommonMarkIdentifier(rawId));
            }
          }
        }
      } else if (token.type === "image") {
        const top = stack[stack.length - 1];
        if (top?.kind === "image") {
          stack.pop();
          const imageEnd = token.end.offset + offsetShift;
          const outerAltImage = findOuterLabelImage();
          const isNested = outerAltImage !== null;
          if (top.hasResource) {
            if (top.hasDest) {
              const url = normalizeCommonMarkUri(top.urlParts.join(""));
              if (url.length > 0) {
                images.push({
                  kind: "inline",
                  url,
                  title: top.title,
                  fullStart: top.fullStart,
                  fullEnd: imageEnd,
                  labelEnd: top.labelEnd,
                  destStart: top.destStart,
                  destEnd: top.destEnd,
                  angleBracketed: top.angleBracketed,
                  isNested,
                  inList: top.inList,
                  hasInnerMedia: top.hasInnerMedia,
                  plainAlt: top.plainAltParts.join(""),
                  codeRanges: top.codeRanges,
                  nestedRefImageIds: top.nestedRefImageIds,
                });
              }
            }
          } else {
            const rawId = top.refString ?? top.labelText;
            if (rawId !== null && rawId.length > 0) {
              const refId = normalizeCommonMarkIdentifier(rawId);
              if (outerAltImage !== null) {
                outerAltImage.nestedRefImageIds.push(refId);
              }
              images.push({
                kind: "reference",
                refId,
                fullStart: top.fullStart,
                fullEnd: imageEnd,
                labelEnd: top.labelEnd,
                isNested,
                inList: top.inList,
                hasInnerMedia: top.hasInnerMedia,
                plainAlt: top.plainAltParts.join(""),
                codeRanges: top.codeRanges,
                nestedRefImageIds: top.nestedRefImageIds,
              });
            }
          }
        }
      }
    }
  }

  const graph: CommonMarkImageGraph = {
    definitions,
    images,
    referencedByLinkIds,
  };
  if (markdown.length <= IMAGE_GRAPH_CACHE_MAX_CHARS) {
    if (commonMarkImageGraphCache.size >= IMAGE_GRAPH_CACHE_MAX_ENTRIES) {
      const oldestKey = commonMarkImageGraphCache.keys().next().value;
      if (oldestKey !== undefined) {
        commonMarkImageGraphCache.delete(oldestKey);
      }
    }
    commonMarkImageGraphCache.set(markdown, graph);
  }
  return graph;
}

export function scanCommonMarkImageOccurrences(
  markdown: string,
  options?: {
    readonly includeSchemes?: readonly string[];
  },
): readonly CommonMarkImageOccurrence[] {
  const allowedSchemes = options?.includeSchemes ?? ["http:", "https:"];
  const { definitions, images } = parseCommonMarkImageGraph(markdown);
  const occurrences: CommonMarkImageOccurrence[] = [];

  for (const image of images) {
    if (image.isNested) continue;
    if (image.kind === "inline") {
      const lower = image.url.toLowerCase();
      if (allowedSchemes.some((scheme) => lower.startsWith(scheme))) {
        occurrences.push({
          url: image.url,
          fullStart: image.fullStart,
          fullEnd: image.fullEnd,
          labelEnd: image.labelEnd,
          destStart: image.destStart,
          destEnd: image.destEnd,
          angleBracketed: image.angleBracketed,
          isReference: false,
        });
      }
    } else {
      const def = definitions.get(image.refId);
      if (def === undefined || def.url.length === 0) continue;
      const lower = def.url.toLowerCase();
      if (allowedSchemes.some((scheme) => lower.startsWith(scheme))) {
        occurrences.push({
          url: def.url,
          fullStart: image.fullStart,
          fullEnd: image.fullEnd,
          labelEnd: image.labelEnd,
          destStart: def.destStart,
          destEnd: def.destEnd,
          angleBracketed: def.angleBracketed,
          isReference: true,
          ...(def.title !== null ? { title: def.title } : {}),
        });
      }
    }
  }

  return occurrences;
}

function isOnListItemLine(markdown: string, offset: number): boolean {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const before = markdown.slice(lineStart, offset);
  return /^[ \t]*(?:>[ \t]*)*(?:[-*+]|\d+[.)])[ \t]+/.test(before);
}

function extractBlockquoteLinePrefix(markdown: string, offset: number): string {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const before = markdown.slice(lineStart, offset);
  const direct = /^((?:[ \t]*>[ \t]?)+)/.exec(before);
  return direct?.[1] ?? "";
}

function countBlockquoteChars(prefix: string): number {
  let count = 0;
  for (let k = 0; k < prefix.length; k += 1) {
    if (prefix[k] === ">") count += 1;
  }
  return count;
}

export function normalizeCommonMarkReferenceImages(
  markdown: string,
  isAllowedUrl: (url: string) => boolean,
): string {
  const { definitions, images } = parseCommonMarkImageGraph(markdown);
  const inlinedDefIds = new Set<string>();
  const edits: {
    readonly fullStart: number;
    readonly fullEnd: number;
    readonly replacement: string;
  }[] = [];

  for (const img of images) {
    if (img.isNested) continue;
    const rawAlt = img.hasInnerMedia
      ? escapeMarkdownPlainAltText(img.plainAlt)
      : escapeAltBracketsOutsideCodeRanges(
          markdown,
          img.fullStart + 2,
          img.labelEnd,
          img.codeRanges,
        );
    const insideList = img.inList || isOnListItemLine(markdown, img.fullStart);
    const lineStart = markdown.lastIndexOf("\n", img.fullStart - 1) + 1;
    const rawBqPrefix = insideList
      ? ""
      : extractBlockquoteLinePrefix(markdown, img.fullStart);
    const bqCount = countBlockquoteChars(rawBqPrefix);
    const hasSpacedNestedQuotes =
      !insideList &&
      rawAlt.includes("\n") &&
      bqCount > 1 &&
      />[ \t]+>/.test(rawBqPrefix);
    const leadingBqIndent = /^[ \t]*/.exec(rawBqPrefix)?.[0] ?? "";
    const effectiveBqPrefix = hasSpacedNestedQuotes
      ? `${leadingBqIndent}${">".repeat(bqCount)} `
      : rawBqPrefix;

    let alt = rawAlt;
    if (rawAlt.includes("\n")) {
      if (insideList) {
        alt = rawAlt.replace(/[ \t]*\r?\n(?:[ \t]*>[ \t]?)*[ \t]*/g, " ");
      } else if (effectiveBqPrefix.length > 0) {
        alt = img.hasInnerMedia
          ? rawAlt.replace(/\n/g, `\n${effectiveBqPrefix}`)
          : rawAlt
              .replace(/\n(?:[ \t]*>[ \t]?)+/g, `\n${effectiveBqPrefix}`)
              .replace(/\n(?![ \t]*>)/g, `\n${effectiveBqPrefix}`);
      }
    }
    if (hasSpacedNestedQuotes) {
      edits.push({
        fullStart: lineStart,
        fullEnd: lineStart + rawBqPrefix.length,
        replacement: effectiveBqPrefix,
      });
    }
    if (img.kind === "reference") {
      const def = definitions.get(img.refId);
      if (def === undefined) continue;
      inlinedDefIds.add(img.refId);
      for (const nestedId of img.nestedRefImageIds) {
        inlinedDefIds.add(nestedId);
      }
      const replacement =
        def.url.length > 0 && isAllowedUrl(def.url)
          ? `![${alt}](${escapeMarkdownImageDestination(def.url)}${def.title !== null ? ` ${def.title}` : ""})`
          : "";
      edits.push({
        fullStart: img.fullStart,
        fullEnd: img.fullEnd,
        replacement,
      });
    } else if (img.url.length > 0 && isAllowedUrl(img.url)) {
      const replacement = `![${alt}](${escapeMarkdownImageDestination(img.url)}${img.title !== null ? ` ${img.title}` : ""})`;
      if (replacement !== markdown.slice(img.fullStart, img.fullEnd)) {
        for (const nestedId of img.nestedRefImageIds) {
          inlinedDefIds.add(nestedId);
        }
        edits.push({
          fullStart: img.fullStart,
          fullEnd: img.fullEnd,
          replacement,
        });
      }
    }
  }

  let working = markdown;
  if (edits.length > 0) {
    edits.sort((a, b) => a.fullStart - b.fullStart);
    let next = "";
    let cursor = 0;
    for (const edit of edits) {
      if (edit.fullStart < cursor) continue;
      next += markdown.slice(cursor, edit.fullStart);
      next += edit.replacement;
      cursor = edit.fullEnd;
    }
    next += markdown.slice(cursor);
    working = next;
  }

  if (inlinedDefIds.size === 0) return working;

  const { definitions: postDefinitions, referencedByLinkIds } =
    parseCommonMarkImageGraph(working);
  const defsToRemove = Array.from(postDefinitions.values())
    .filter(
      (def) =>
        def.topLevel &&
        inlinedDefIds.has(def.id) &&
        !referencedByLinkIds.has(def.id),
    )
    .sort((a, b) => a.rawStart - b.rawStart);
  if (defsToRemove.length === 0) return working;

  let pruned = "";
  let cursor = 0;
  for (const def of defsToRemove) {
    if (def.rawStart < cursor) continue;
    pruned += working.slice(cursor, def.rawStart);
    let end = def.rawEnd;
    if (working[end] === "\r" && working[end + 1] === "\n") {
      end += 2;
    } else if (working[end] === "\n") {
      end += 1;
    }
    if (pruned.length === 0 || /(?:^|\r?\n)[ \t]*\r?\n$/.test(pruned)) {
      while (end < working.length) {
        const blank = /^[ \t]*\r?\n/.exec(working.slice(end));
        if (blank === null) break;
        end += blank[0].length;
      }
    }
    cursor = end;
  }
  const tail = working.slice(cursor);
  if (tail.length === 0) {
    return pruned.replace(/(?:\r?\n[ \t]*)+$/, "");
  }
  return pruned + tail;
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

const BLOCK_HTML_TAG_NAMES: ReadonlySet<string> = new Set([
  "!doctype",
  "address",
  "article",
  "aside",
  "audio",
  "base",
  "blockquote",
  "body",
  "canvas",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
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
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "math",
  "menu",
  "meta",
  "nav",
  "noscript",
  "object",
  "ol",
  "p",
  "param",
  "picture",
  "pre",
  "script",
  "search",
  "section",
  "source",
  "style",
  "summary",
  "svg",
  "table",
  "tbody",
  "td",
  "template",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
  "video",
]);

const HTML_CONTAINER_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "article",
  "aside",
  "blockquote",
  "body",
  "details",
  "dialog",
  "div",
  "dl",
  "fieldset",
  "figure",
  "footer",
  "form",
  "head",
  "header",
  "hgroup",
  "html",
  "main",
  "menu",
  "nav",
  "ol",
  "pre",
  "search",
  "section",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "ul",
]);

const MARKDOWN_SYNTAX_TOKEN_TYPES: ReadonlySet<string> = new Set([
  "atxHeading",
  "setextHeading",
  "listOrdered",
  "listUnordered",
  "blockQuote",
  "codeFenced",
  "thematicBreak",
  "codeText",
  "link",
  "image",
  "autolink",
  "definition",
]);

interface ExtractedHtmlTag {
  readonly name: string;
  readonly kind: "open" | "close" | "selfClosing";
  readonly end: number;
}

const RAW_TEXT_HTML_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "textarea",
  "title",
]);

const TYPE1_RAW_TEXT_HTML_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "textarea",
]);

function extractHtmlTagAt(
  input: string,
  ltIndex: number,
  blockquoteDepth = 0,
  allowListIndent = false,
): ExtractedHtmlTag | null {
  const len = input.length;
  let pos = ltIndex + 1;
  if (pos >= len) return null;

  const skipWhitespace = () => {
    while (pos < len && isHtmlWhitespace(input[pos])) {
      const wasNewline = input[pos] === "\n";
      pos += 1;
      if (wasNewline && blockquoteDepth > 0) {
        let remaining = blockquoteDepth;
        let probe = pos;
        while (remaining > 0 && probe < len) {
          let spaces = 0;
          while (
            probe < len &&
            (allowListIndent
              ? input[probe] === " " || input[probe] === "\t"
              : spaces < 3 && input[probe] === " ")
          ) {
            probe += 1;
            spaces += 1;
          }
          if (input[probe] === ">") {
            probe += 1;
            if (input[probe] === " " || input[probe] === "\t") {
              probe += 1;
            }
            pos = probe;
            remaining -= 1;
          } else {
            break;
          }
        }
      }
    }
  };

  if (input[pos] === "!") {
    const rest = input.slice(pos + 1, pos + 16);
    if (/^doctype\s+[a-z]/i.test(rest)) {
      const closeIdx = input.indexOf(">", pos + 1);
      return closeIdx !== -1
        ? { name: "!doctype", kind: "selfClosing", end: closeIdx + 1 }
        : null;
    }
    return null;
  }

  if (input[pos] === "/") {
    pos += 1;
    if (!isAsciiLetter(input[pos])) return null;
    const nameStart = pos;
    while (
      pos < len &&
      (isAsciiLetter(input[pos]) || isAsciiDigit(input[pos]))
    ) {
      pos += 1;
    }
    const tagName = input.slice(nameStart, pos).toLowerCase();
    if (!KNOWN_HTML_TAG_NAMES.has(tagName)) return null;
    skipWhitespace();
    return input[pos] === ">"
      ? { name: tagName, kind: "close", end: pos + 1 }
      : null;
  }

  if (!isAsciiLetter(input[pos])) return null;
  const nameStart = pos;
  while (pos < len && (isAsciiLetter(input[pos]) || isAsciiDigit(input[pos]))) {
    pos += 1;
  }
  const tagName = input.slice(nameStart, pos).toLowerCase();
  if (!KNOWN_HTML_TAG_NAMES.has(tagName)) return null;

  if (input[pos] === ">") return { name: tagName, kind: "open", end: pos + 1 };
  if (input[pos] === "/" && input[pos + 1] === ">") {
    return { name: tagName, kind: "selfClosing", end: pos + 2 };
  }
  if (!isHtmlWhitespace(input[pos])) return null;

  while (pos < len) {
    skipWhitespace();
    if (pos >= len) return null;
    if (input[pos] === ">") {
      return { name: tagName, kind: "open", end: pos + 1 };
    }
    if (input[pos] === "/" && input[pos + 1] === ">") {
      return { name: tagName, kind: "selfClosing", end: pos + 2 };
    }
    if (!isHtmlAttrNameStart(input[pos])) return null;
    while (pos < len && isHtmlAttrNameChar(input[pos])) pos += 1;

    const afterName = pos;
    skipWhitespace();
    if (input[pos] === "=") {
      pos += 1;
      skipWhitespace();
      if (pos >= len) return null;
      const quote = input[pos];
      if (quote === '"' || quote === "'") {
        const closeQuote = input.indexOf(quote, pos + 1);
        if (closeQuote === -1) return null;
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
        if (pos === valStart) return null;
      }
      if (
        pos < len &&
        !isHtmlWhitespace(input[pos]) &&
        input[pos] !== "/" &&
        input[pos] !== ">"
      ) {
        return null;
      }
    } else if (pos === afterName && input[pos] !== "/" && input[pos] !== ">") {
      return null;
    }
  }
  return null;
}

function measureLeadingColumns(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") {
      cols += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
    } else {
      break;
    }
  }
  return cols;
}

function dedentCommonIndent(input: string): string {
  const normalized = input.replace(/\r\n?/g, "\n").replace(/^\uFEFF+/, "");
  const lines = normalized.split("\n");
  let minCols = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const cols = measureLeadingColumns(line);
    if (cols < minCols) minCols = cols;
    if (minCols < 4) return normalized;
  }
  if (!Number.isFinite(minCols) || minCols < 4) return normalized;
  return lines
    .map((line) => {
      if (line.trim().length === 0) return "";
      let cols = 0;
      let idx = 0;
      while (idx < line.length && cols < minCols) {
        const ch = line[idx];
        if (ch === " ") {
          cols += 1;
          idx += 1;
        } else if (ch === "\t") {
          const width = 4 - (cols % 4);
          cols += width;
          idx += 1;
          if (cols > minCols) {
            return `${" ".repeat(cols - minCols)}${line.slice(idx)}`;
          }
        } else {
          break;
        }
      }
      return line.slice(idx);
    })
    .join("\n");
}

function scanHtmlTagsInToken(
  raw: string,
  initialContainerDepth: number,
): {
  readonly hasBlockTag: boolean;
  readonly hasInlineTag: boolean;
  readonly containerDepth: number;
} {
  let hasBlockTag = false;
  let hasInlineTag = false;
  let containerDepth = initialContainerDepth;

  let pos = raw.indexOf("<");
  while (pos !== -1) {
    if (raw.startsWith("<!--", pos)) {
      const closeComment = raw.indexOf("-->", pos + 4);
      if (closeComment === -1) break;
      pos = raw.indexOf("<", closeComment + 3);
      continue;
    }
    if (raw.startsWith("<![CDATA[", pos)) {
      const closeCdata = raw.indexOf("]]>", pos + 9);
      if (closeCdata === -1) break;
      pos = raw.indexOf("<", closeCdata + 3);
      continue;
    }
    if (raw.startsWith("<?", pos)) {
      const closePi = raw.indexOf("?>", pos + 2);
      if (closePi === -1) break;
      pos = raw.indexOf("<", closePi + 2);
      continue;
    }
    const tag = extractHtmlTagAt(raw, pos);
    if (tag !== null) {
      if (BLOCK_HTML_TAG_NAMES.has(tag.name)) {
        hasBlockTag = true;
      } else {
        hasInlineTag = true;
      }
      if (HTML_CONTAINER_BLOCK_TAGS.has(tag.name)) {
        if (tag.kind === "open") {
          containerDepth += 1;
        } else if (tag.kind === "close") {
          containerDepth = Math.max(0, containerDepth - 1);
        }
      }
      let nextSearchFrom = tag.end;
      if (tag.kind === "open" && RAW_TEXT_HTML_TAGS.has(tag.name)) {
        const closeRe = new RegExp(`</${tag.name}\\s*>`, "i");
        const closeMatch = closeRe.exec(raw.slice(tag.end));
        if (closeMatch !== null) {
          nextSearchFrom = tag.end + closeMatch.index + closeMatch[0].length;
        }
      }
      pos = raw.indexOf("<", nextSearchFrom);
      continue;
    }
    pos = raw.indexOf("<", pos + 1);
  }
  return { hasBlockTag, hasInlineTag, containerDepth };
}

function findInlineCodeSpanEnd(
  input: string,
  start: number,
  tickLen: number,
): number {
  const len = input.length;
  let pos = start + tickLen;
  while (pos < len) {
    if (input[pos] === "\n") {
      let next = pos + 1;
      while (next < len && (input[next] === " " || input[next] === "\t")) {
        next += 1;
      }
      if (input[next] === "\n") {
        return -1;
      }
      pos += 1;
      continue;
    }
    if (input[pos] === "`") {
      let runEnd = pos;
      while (runEnd < len && input[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - pos === tickLen) {
        return runEnd;
      }
      pos = runEnd;
      continue;
    }
    pos += 1;
  }
  return -1;
}

const FENCE_LINE_RE =
  /^(?:(?: {0,3}>[ \t]?)|(?: {0,3}(?:[-*+]|\d+[.)])[ \t]+))* {0,3}(`{3,}|~{3,})(.*)$/;

function tailHasUnclosedFence(input: string, fromOffset: number): boolean {
  const len = input.length;
  let pos = fromOffset;
  let canStartIndentedCode = true;
  let activeListIndent = 0;

  while (pos < len) {
    const nlIdx = input.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    const line = input.slice(pos, lineEnd);
    const nextLinePos = nlIdx === -1 ? len : nlIdx + 1;

    if (line.trim().length === 0) {
      pos = nextLinePos;
      canStartIndentedCode = true;
      continue;
    }

    const leadingCols = measureLeadingColumns(line);
    if (activeListIndent > 0 && leadingCols < activeListIndent) {
      activeListIndent = 0;
    }
    const listIndentOnLine = measureListItemContentIndent(line);
    const anyFenceEnd = findMatchingFenceCloseEnd(
      input,
      pos,
      false,
      activeListIndent,
    );
    if (anyFenceEnd !== null) {
      const closedEnd = findMatchingFenceCloseEnd(
        input,
        pos,
        true,
        activeListIndent,
      );
      if (closedEnd === null) {
        return true;
      }
      pos = closedEnd;
      canStartIndentedCode = true;
      if (listIndentOnLine > 0) {
        activeListIndent = listIndentOnLine;
      }
      continue;
    }

    if (listIndentOnLine > 0) {
      activeListIndent = listIndentOnLine;
      canStartIndentedCode = false;
    } else if (
      activeListIndent === 0 &&
      canStartIndentedCode &&
      leadingCols >= 4
    ) {
      canStartIndentedCode = true;
    } else {
      canStartIndentedCode = false;
    }
    pos = nextLinePos;
  }

  return false;
}

function findRawTextCloseTagEnd(
  input: string,
  searchFrom: number,
  tagName: string,
  skipMarkdownCode: boolean,
  atBlockStart = false,
): number {
  const closeAtPosRe = new RegExp(`^</${tagName}\\s*>`, "i");
  if (
    !skipMarkdownCode ||
    (atBlockStart && TYPE1_RAW_TEXT_HTML_TAGS.has(tagName))
  ) {
    const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
    const match = closeRe.exec(input.slice(searchFrom));
    return match !== null ? searchFrom + match.index + match[0].length : -1;
  }

  const len = input.length;
  let i = searchFrom;
  let atLineStart = searchFrom === 0 || input[searchFrom - 1] === "\n";
  let canStartIndentedCode = false;

  while (i < len) {
    if (atLineStart) {
      const nlIdx = input.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? len : nlIdx;
      const line = input.slice(i, lineEnd);
      if (line.trim().length === 0) {
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = true;
        continue;
      }
      const fenceMatch = FENCE_LINE_RE.exec(line);
      if (
        fenceMatch !== null &&
        fenceMatch[1] !== undefined &&
        (fenceMatch[1][0] !== "`" || !(fenceMatch[2] ?? "").includes("`"))
      ) {
        const closeEndCandidate = findMatchingFenceCloseEnd(input, i, true);
        let shouldSkipFence = closeEndCandidate !== null;
        if (shouldSkipFence && closeEndCandidate !== null) {
          const fenceBodyStart = nlIdx === -1 ? len : nlIdx + 1;
          const fenceSlice = input.slice(fenceBodyStart, closeEndCandidate);
          const closeAnyRe = new RegExp(`</${tagName}\\s*>`, "i");
          const closeMatch = closeAnyRe.exec(fenceSlice);
          if (closeMatch !== null) {
            const closeTagEnd =
              fenceBodyStart + closeMatch.index + closeMatch[0].length;
            const nextNl = input.indexOf("\n", closeTagEnd);
            const tailStart = nextNl === -1 ? len : nextNl + 1;
            if (tailHasUnclosedFence(input, tailStart)) {
              shouldSkipFence = true;
            } else if (
              (fenceMatch[2] ?? "").trim().length > 0 &&
              !tailHasUnclosedFence(input, closeEndCandidate)
            ) {
              shouldSkipFence = false;
              let probe = tailStart;
              while (probe < closeEndCandidate) {
                const probeNl = input.indexOf("\n", probe);
                const probeEnd = probeNl === -1 ? len : probeNl;
                const probeNext = probeNl === -1 ? len : probeNl + 1;
                if (input.slice(probe, probeEnd).trim().length > 0) {
                  shouldSkipFence = probeNext === closeEndCandidate;
                  break;
                }
                probe = probeNext;
              }
            } else {
              shouldSkipFence = false;
            }
          }
        }
        if (shouldSkipFence && closeEndCandidate !== null) {
          i = closeEndCandidate;
          canStartIndentedCode = true;
          continue;
        }
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = false;
        continue;
      }
      if (canStartIndentedCode && measureLeadingColumns(line) >= 4) {
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = true;
        continue;
      }
      atLineStart = false;
      canStartIndentedCode = false;
    }

    const ch = input[i];
    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }
    if (
      ch === "\\" &&
      i + 1 < len &&
      (input[i + 1] === "<" || input[i + 1] === "`" || input[i + 1] === "\\")
    ) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < len && input[tickEnd] === "`") {
        tickEnd += 1;
      }
      const closeEnd = findInlineCodeSpanEnd(input, i, tickEnd - i);
      i = closeEnd !== -1 ? closeEnd : tickEnd;
      continue;
    }
    if (ch === "<") {
      const match = closeAtPosRe.exec(input.slice(i));
      if (match !== null) {
        return i + match[0].length;
      }
    }
    i += 1;
  }
  return -1;
}

function stripHtmlInternalsForClassification(input: string): string {
  const len = input.length;
  let out = "";
  let i = 0;
  let containerDepth = 0;
  let atLineStart = true;
  let canStartIndentedCode = true;

  while (i < len) {
    if (atLineStart) {
      const nlIdx = input.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? len : nlIdx;
      const line = input.slice(i, lineEnd);
      if (line.trim().length === 0) {
        out += input.slice(i, nlIdx === -1 ? len : nlIdx + 1);
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = true;
        continue;
      }
      if (containerDepth === 0) {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (
          fenceMatch !== null &&
          fenceMatch[1] !== undefined &&
          (fenceMatch[1][0] !== "`" || !(fenceMatch[2] ?? "").includes("`"))
        ) {
          const fenceChar = fenceMatch[1][0] ?? "`";
          const fenceLen = fenceMatch[1].length;
          let scan = nlIdx === -1 ? len : nlIdx + 1;
          let foundClose = false;
          while (scan < len) {
            const nextNl = input.indexOf("\n", scan);
            const nextLineEnd = nextNl === -1 ? len : nextNl;
            const nextLine = input.slice(scan, nextLineEnd);
            scan = nextNl === -1 ? len : nextNl + 1;
            const trimmedClose = nextLine
              .replace(/^ {0,3}/, "")
              .replace(/[ \t]+$/, "");
            if (
              trimmedClose.length >= fenceLen &&
              trimmedClose.replaceAll(fenceChar, "").length === 0
            ) {
              foundClose = true;
              break;
            }
          }
          if (foundClose) {
            if (out.length > 0 && !out.endsWith("\n\n")) {
              out += "\n";
            }
            out += input.slice(i, scan);
            i = scan;
            canStartIndentedCode = true;
            continue;
          }
          const nextPos = nlIdx === -1 ? len : nlIdx + 1;
          out += input.slice(i, nextPos);
          i = nextPos;
          canStartIndentedCode = false;
          continue;
        }
        if (
          out.length > 0 &&
          !out.endsWith("\n\n") &&
          /^ {0,3}#{1,6}[ \t]+\S/.test(line)
        ) {
          out += "\n";
        }
        if (canStartIndentedCode && measureLeadingColumns(line) >= 4) {
          const nextPos = nlIdx === -1 ? len : nlIdx + 1;
          out += input.slice(i, nextPos);
          i = nextPos;
          canStartIndentedCode = true;
          continue;
        }
      }
      atLineStart = false;
      canStartIndentedCode = false;
    }

    const ch = input[i];
    if (ch === "\n") {
      out += "\n";
      i += 1;
      atLineStart = true;
      continue;
    }
    if (
      containerDepth === 0 &&
      ch === "\\" &&
      i + 1 < len &&
      (input[i + 1] === "<" || input[i + 1] === "`" || input[i + 1] === "\\")
    ) {
      out += input.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (containerDepth === 0 && ch === "`") {
      let tickEnd = i;
      while (tickEnd < len && input[tickEnd] === "`") {
        tickEnd += 1;
      }
      const tickLen = tickEnd - i;
      const closeEnd = findInlineCodeSpanEnd(input, i, tickLen);
      if (closeEnd !== -1) {
        out += input.slice(i, closeEnd);
        i = closeEnd;
      } else {
        out += input.slice(i, tickEnd);
        i = tickEnd;
      }
      continue;
    }
    if (ch === "<") {
      if (input.startsWith("<!--", i)) {
        const closeComment = input.indexOf("-->", i + 4);
        if (closeComment !== -1) {
          out += "<!-- -->";
          i = closeComment + 3;
          continue;
        }
      } else if (input.startsWith("<![CDATA[", i)) {
        const closeCdata = input.indexOf("]]>", i + 9);
        if (closeCdata !== -1) {
          out += "<![CDATA[]]>";
          i = closeCdata + 3;
          continue;
        }
      } else if (input.startsWith("<?", i)) {
        const closePi = input.indexOf("?>", i + 2);
        if (closePi !== -1) {
          out += "<? ?>";
          i = closePi + 2;
          continue;
        }
      } else {
        const tag = extractHtmlTagAt(input, i);
        if (tag !== null) {
          if (HTML_CONTAINER_BLOCK_TAGS.has(tag.name)) {
            if (tag.kind === "open") {
              containerDepth += 1;
            } else if (tag.kind === "close") {
              containerDepth = Math.max(0, containerDepth - 1);
            }
          }
          if (tag.name === "!doctype") {
            out += "<!doctype html>";
          } else if (tag.kind === "close") {
            out += `</${tag.name}>`;
          } else if (tag.kind === "selfClosing") {
            out += `<${tag.name} />`;
          } else {
            out += `<${tag.name}>`;
          }
          if (tag.kind === "open" && RAW_TEXT_HTML_TAGS.has(tag.name)) {
            const closeEnd = findRawTextCloseTagEnd(
              input,
              tag.end,
              tag.name,
              containerDepth === 0,
              isAtBlockTagStart(input, i),
            );
            if (closeEnd !== -1) {
              out += `</${tag.name}>`;
              i = closeEnd;
              continue;
            }
          }
          i = tag.end;
          continue;
        }
      }
    }
    out += ch ?? "";
    i += 1;
  }

  return out;
}

export function looksLikeHtmlFragment(input: string): boolean {
  const normalized = input.replace(/\r\n?/g, "\n").replace(/^\uFEFF+/, "");
  const hadLeadingNewline = /^[ \t]*\n/.test(normalized);
  const dedented = dedentCommonIndent(normalized);
  const wasDedented = dedented !== normalized;
  const candidate = dedented.replace(/^(?:[ \t]*\n)+/, "");
  if (!candidate.includes("<")) return false;
  const { events } = tokenizeCommonMark(
    stripHtmlInternalsForClassification(candidate),
  );
  let hasBlockHtmlTag = false;
  let hasInlineHtmlTag = false;
  let hasMarkdownSyntax = false;
  let hasIndentedCode = false;
  let hasNonHtmlIndentedCode = false;
  let hasConsecutiveParagraphs = false;
  let openHtmlContainerDepth = 0;
  let lastTopBlock: "paragraph" | "other" | null = null;

  for (const [kind, token, ctx] of events) {
    if (kind !== "enter") continue;
    if (token.type === "htmlFlow" || token.type === "htmlText") {
      const found = scanHtmlTagsInToken(
        ctx.sliceSerialize(token),
        openHtmlContainerDepth,
      );
      if (token.type === "htmlFlow") {
        openHtmlContainerDepth = found.containerDepth;
      }
      if (found.hasBlockTag) {
        hasBlockHtmlTag = true;
        if (token.type === "htmlFlow") {
          lastTopBlock = "other";
        }
      }
      if (found.hasInlineTag) {
        hasInlineHtmlTag = true;
      }
      continue;
    }
    if (MARKDOWN_SYNTAX_TOKEN_TYPES.has(token.type)) {
      hasMarkdownSyntax = true;
      continue;
    }
    if (openHtmlContainerDepth > 0) continue;
    if (token.type === "paragraph") {
      if (lastTopBlock === "paragraph") {
        hasConsecutiveParagraphs = true;
      }
      lastTopBlock = "paragraph";
      continue;
    }
    if (token.type === "codeIndented") {
      hasIndentedCode = true;
      lastTopBlock = "other";
      const codeHtml = scanHtmlTagsInToken(ctx.sliceSerialize(token), 0);
      if (!codeHtml.hasBlockTag) {
        hasNonHtmlIndentedCode = true;
      }
      continue;
    }
  }

  if (hasMarkdownSyntax || hasConsecutiveParagraphs || hasNonHtmlIndentedCode) {
    return false;
  }
  if (hasBlockHtmlTag) return true;
  return (
    hasInlineHtmlTag && !hasIndentedCode && (!wasDedented || hadLeadingNewline)
  );
}

const SKIP_HTML_IMG_CONVERSION_TOKENS: ReadonlySet<string> = new Set([
  "codeFenced",
  "codeIndented",
  "codeText",
  "autolink",
  "definition",
  "resource",
  "image",
  "characterEscape",
]);

const NON_INDENTED_CODE_SKIP_TOKENS: ReadonlySet<string> = new Set([
  "codeFenced",
  "codeText",
]);

const CODE_SKIP_TOKENS: ReadonlySet<string> = new Set([
  "codeFenced",
  "codeIndented",
  "codeText",
]);

const BLOCK_HTML_IMAGE_WRAPPER_TAGS: ReadonlySet<string> = new Set([
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "div",
  "figure",
  "footer",
  "header",
  "main",
  "p",
  "section",
]);

function extractContainerLineInfo(
  markdown: string,
  offset: number,
): {
  readonly bqDepth: number;
  readonly continuationPrefix: string;
  readonly allowListIndent: boolean;
} {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const before = markdown.slice(lineStart, offset);
  const match =
    /^((?:(?:[ \t]*>[ \t]?)|(?:[ \t]*(?:[-*+]|\d+[.)])[ \t]+))+)/.exec(before);
  const raw = match?.[1] ?? "";
  let bqDepth = 0;
  for (let k = 0; k < raw.length; k += 1) {
    if (raw[k] === ">") bqDepth += 1;
  }
  const hasListMarker = /(?:^|[ \t>])(?:[-*+]|\d+[.)])[ \t]+/.test(raw);
  const hasDeepQuoteIndent =
    bqDepth > 0 && /(?:^|>)(?:[ \t]*\t| {4,})/.test(raw);
  const allowListIndent = hasListMarker || hasDeepQuoteIndent;
  const continuationPrefix = hasListMarker
    ? raw.replace(/([-*+]|\d+[.)])(?=[ \t]+)/g, (m) => " ".repeat(m.length))
    : raw.length > 0
      ? raw
      : /^[ \t]+$/.test(before)
        ? before
        : "";
  return { bqDepth, continuationPrefix, allowListIndent };
}

function isAtBlockTagStart(markdown: string, offset: number): boolean {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const before = markdown.slice(lineStart, offset);
  return /^(?:(?:[ \t]*>[ \t]?)|(?:[ \t]*(?:[-*+]|\d+[.)])[ \t]+))*[ \t]*$/.test(
    before,
  );
}

function stripLeadingBlockquoteMarkers(
  line: string,
  requiredDepth: number,
  allowListIndent = false,
): string | null {
  let pos = 0;
  let count = 0;
  while (count < requiredDepth && pos < line.length) {
    let spaces = 0;
    while (
      pos < line.length &&
      (allowListIndent
        ? line[pos] === " " || line[pos] === "\t"
        : spaces < 3 && line[pos] === " ")
    ) {
      pos += 1;
      spaces += 1;
    }
    if (line[pos] !== ">") return null;
    pos += 1;
    if (line[pos] === " " || line[pos] === "\t") {
      pos += 1;
    }
    count += 1;
  }
  return count === requiredDepth ? line.slice(pos) : null;
}

function stripLeadingColumns(line: string, maxCols: number): string {
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < maxCols) {
    const ch = line[idx];
    if (ch === " ") {
      cols += 1;
      idx += 1;
    } else if (ch === "\t") {
      const width = 4 - (cols % 4);
      cols += width;
      idx += 1;
      if (cols > maxCols) {
        return `${" ".repeat(cols - maxCols)}${line.slice(idx)}`;
      }
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function measureListItemContentIndent(line: string): number {
  const match =
    /^((?: {0,3}>[ \t]?)*)((?: {0,3}(?:[-*+]|\d+[.)])[ \t]+)+)/.exec(line);
  if (match === null || match[2] === undefined) return 0;
  return match[2].replace(/\t/g, "    ").length;
}

function findMatchingFenceCloseEnd(
  markdown: string,
  lineStart: number,
  requireClose = false,
  inheritedListIndent = 0,
): number | null {
  const len = markdown.length;
  const nlIdx = markdown.indexOf("\n", lineStart);
  const lineEnd = nlIdx === -1 ? len : nlIdx;
  const line = markdown.slice(lineStart, lineEnd);
  const effectiveLine =
    inheritedListIndent > 0 &&
    measureLeadingColumns(line) >= inheritedListIndent
      ? stripLeadingColumns(line, inheritedListIndent)
      : line;
  const usedInheritedIndent = effectiveLine !== line ? inheritedListIndent : 0;
  const containerMatch =
    /^((?:(?: {0,3}>[ \t]?)|(?: {0,3}(?:[-*+]|\d+[.)])[ \t]+))*)/.exec(
      effectiveLine,
    );
  const containerPrefix = containerMatch?.[1] ?? "";
  let bqDepth = 0;
  for (let k = 0; k < containerPrefix.length; k += 1) {
    if (containerPrefix[k] === ">") bqDepth += 1;
  }
  const hasListMarker =
    usedInheritedIndent > 0 ||
    /(?:^|[ \t>])(?:[-*+]|\d+[.)])[ \t]+/.test(containerPrefix);
  const lastBqIndex = containerPrefix.lastIndexOf(">");
  const afterLastBqPrefix =
    lastBqIndex === -1
      ? containerPrefix
      : containerPrefix.slice(lastBqIndex + 1).replace(/^[ \t]/, "");
  const listIndentCols =
    lastBqIndex === -1
      ? usedInheritedIndent +
        (/(?:^|[ \t>])(?:[-*+]|\d+[.)])[ \t]+/.test(containerPrefix)
          ? afterLastBqPrefix.replace(/\t/g, "    ").length
          : 0)
      : /(?:^|[ \t>])(?:[-*+]|\d+[.)])[ \t]+/.test(afterLastBqPrefix)
        ? afterLastBqPrefix.replace(/\t/g, "    ").length
        : 0;
  const rest = effectiveLine.slice(containerPrefix.length);
  const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
  if (fenceMatch === null || fenceMatch[1] === undefined) return null;
  const fenceChar = fenceMatch[1][0] ?? "`";
  const fenceLen = fenceMatch[1].length;
  if (fenceChar === "`" && (fenceMatch[2] ?? "").includes("`")) {
    return null;
  }

  let scan = nlIdx === -1 ? len : nlIdx + 1;
  while (scan < len) {
    const nextNl = markdown.indexOf("\n", scan);
    const nextLineEnd = nextNl === -1 ? len : nextNl;
    const nextLine = markdown.slice(scan, nextLineEnd);
    let contentLine = nextLine;
    if (bqDepth > 0) {
      const stripped = stripLeadingBlockquoteMarkers(
        nextLine,
        bqDepth,
        hasListMarker,
      );
      if (stripped === null) {
        return requireClose ? null : scan;
      }
      contentLine = stripped;
    }
    if (listIndentCols > 0 && contentLine.trim().length > 0) {
      const leadingCols = measureLeadingColumns(contentLine);
      if (leadingCols < listIndentCols) {
        return requireClose ? null : scan;
      }
      contentLine = stripLeadingColumns(contentLine, listIndentCols);
    }
    scan = nextNl === -1 ? len : nextNl + 1;
    const trimmedClose = contentLine
      .replace(/^ {0,3}/, "")
      .replace(/[ \t]+$/, "");
    if (
      trimmedClose.length >= fenceLen &&
      trimmedClose.replaceAll(fenceChar, "").length === 0
    ) {
      return scan;
    }
  }
  return requireClose ? null : len;
}

function staysWithinBlockquote(
  markdown: string,
  start: number,
  end: number,
  bqDepth: number,
  allowListIndent = false,
  allowBlankLines = false,
  blankAllowedRanges?: readonly {
    readonly start: number;
    readonly end: number;
  }[],
): boolean {
  let nl = markdown.indexOf("\n", start);
  while (nl !== -1 && nl < end) {
    const lineStart = nl + 1;
    const nextNl = markdown.indexOf("\n", lineStart);
    const lineEnd = nextNl === -1 ? markdown.length : nextNl;
    const line = markdown.slice(lineStart, lineEnd);
    let contentLine = line;
    if (bqDepth > 0) {
      const stripped = stripLeadingBlockquoteMarkers(
        line,
        bqDepth,
        allowListIndent,
      );
      if (stripped === null) return false;
      contentLine = stripped;
    }
    if (
      !allowBlankLines &&
      contentLine.trim().length === 0 &&
      !(
        blankAllowedRanges !== undefined &&
        blankAllowedRanges.some(
          (range) => lineStart >= range.start && lineStart < range.end,
        )
      )
    ) {
      return false;
    }
    nl = nextNl;
  }
  return true;
}

const SPAN_MARKDOWN_SYNTAX_TOKENS: ReadonlySet<string> = new Set([
  ...MARKDOWN_SYNTAX_TOKEN_TYPES,
  "codeIndented",
  "emphasis",
  "strong",
  "characterEscape",
  "hardBreakEscape",
]);

function hasMarkdownSyntaxInHtmlSpan(
  cleanSpan: string,
  allowHtmlIndentedCode = false,
): boolean {
  const { events } = tokenizeCommonMark(
    maskClosedRawTextHtmlOutsideCode(cleanSpan, false),
  );
  for (const [kind, token, ctx] of events) {
    if (kind !== "enter") continue;
    if (token.type === "codeIndented" && allowHtmlIndentedCode) {
      const codeHtml = scanHtmlTagsInToken(ctx.sliceSerialize(token), 0);
      if (codeHtml.hasBlockTag || codeHtml.hasInlineTag) {
        continue;
      }
      return true;
    }
    if (SPAN_MARKDOWN_SYNTAX_TOKENS.has(token.type)) {
      return true;
    }
  }
  return false;
}

function findPrecedingHtmlFlow(
  htmlFlowRanges: readonly { readonly start: number; readonly end: number }[],
  offset: number,
): { readonly start: number; readonly end: number } | null {
  for (const range of htmlFlowRanges) {
    if (range.start < offset && offset < range.end) {
      return range;
    }
  }
  return null;
}

function buildPrecedingHtmlFlowBreak(
  markdown: string,
  offset: number,
  fallbackContinuationPrefix: string,
  htmlFlowRanges: readonly { readonly start: number; readonly end: number }[],
): {
  readonly editStart: number;
  readonly prefixBreak: string;
  readonly continuationPrefix: string;
} {
  const precedingFlow = findPrecedingHtmlFlow(htmlFlowRanges, offset);
  if (precedingFlow === null) {
    return {
      editStart: offset,
      prefixBreak: "",
      continuationPrefix: fallbackContinuationPrefix,
    };
  }
  const effectiveContinuationPrefix = extractContainerLineInfo(
    markdown,
    precedingFlow.start,
  ).continuationPrefix;
  if (isAtBlockTagStart(markdown, offset)) {
    const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
    return {
      editStart: lineStart,
      prefixBreak: `${effectiveContinuationPrefix}\n${effectiveContinuationPrefix}`,
      continuationPrefix: effectiveContinuationPrefix,
    };
  }
  return {
    editStart: offset,
    prefixBreak: `\n${effectiveContinuationPrefix}\n${effectiveContinuationPrefix}`,
    continuationPrefix: effectiveContinuationPrefix,
  };
}

function findBalancedHtmlElementEnd(
  markdown: string,
  openTagEnd: number,
  tagName: string,
  bqDepth: number,
  codeSkipRanges: readonly { readonly start: number; readonly end: number }[],
  allowListIndent = false,
  allowBlankLines = false,
  nonIndentedCodeSkipRanges: readonly {
    readonly start: number;
    readonly end: number;
  }[] = codeSkipRanges,
): { readonly end: number; readonly hasLiveImg: boolean } | null {
  const len = markdown.length;
  const activeSkipRanges =
    tagName === "picture" ? nonIndentedCodeSkipRanges : codeSkipRanges;
  let pos = openTagEnd;
  let depth = 1;
  let hasLiveImg = false;
  let skipIdx = 0;
  const blankAllowedRanges: { readonly start: number; readonly end: number }[] =
    [];

  while (pos < len) {
    while (skipIdx < activeSkipRanges.length) {
      const range = activeSkipRanges[skipIdx];
      if (range !== undefined && range.end <= pos) {
        skipIdx += 1;
      } else {
        break;
      }
    }
    const activeSkip = activeSkipRanges[skipIdx];
    if (activeSkip !== undefined && pos >= activeSkip.start) {
      return null;
    }

    const ch = markdown[pos];
    if (ch === "\n") {
      const nextLineStart = pos + 1;
      if (nextLineStart >= len) return null;
      const nextNl = markdown.indexOf("\n", nextLineStart);
      const nextLineEnd = nextNl === -1 ? len : nextNl;
      const nextLine = markdown.slice(nextLineStart, nextLineEnd);
      let contentLine = nextLine;
      if (bqDepth > 0) {
        const stripped = stripLeadingBlockquoteMarkers(
          nextLine,
          bqDepth,
          allowListIndent,
        );
        if (stripped === null) return null;
        contentLine = stripped;
      }
      if (!allowBlankLines && contentLine.trim().length === 0) return null;
      if (findMatchingFenceCloseEnd(markdown, nextLineStart, true) !== null) {
        return null;
      }
      pos = nextLineStart + (nextLine.length - contentLine.length);
      continue;
    }

    if (ch !== "<") {
      pos += 1;
      continue;
    }
    if (markdown.startsWith("<!--", pos)) {
      const closeComment = markdown.indexOf("-->", pos + 4);
      if (closeComment === -1) return null;
      pos = closeComment + 3;
      continue;
    }
    if (markdown.startsWith("<![CDATA[", pos)) {
      const closeCdata = markdown.indexOf("]]>", pos + 9);
      if (closeCdata === -1) return null;
      pos = closeCdata + 3;
      continue;
    }
    if (markdown.startsWith("<?", pos)) {
      const closePi = markdown.indexOf("?>", pos + 2);
      if (closePi === -1) return null;
      pos = closePi + 2;
      continue;
    }

    const tag = extractHtmlTagAt(markdown, pos, bqDepth, allowListIndent);
    if (tag !== null) {
      if (tag.kind === "open" && RAW_TEXT_HTML_TAGS.has(tag.name)) {
        const closeEnd = findRawTextCloseTagEnd(
          markdown,
          tag.end,
          tag.name,
          false,
        );
        if (closeEnd === -1) return null;
        pos = closeEnd;
        continue;
      }
      if (
        tag.kind === "open" &&
        tag.name === "picture" &&
        tagName !== "picture"
      ) {
        const nestedPicture = findBalancedHtmlElementEnd(
          markdown,
          tag.end,
          "picture",
          bqDepth,
          nonIndentedCodeSkipRanges,
          allowListIndent,
          true,
          nonIndentedCodeSkipRanges,
        );
        if (nestedPicture !== null) {
          const nestedClean = stripBlockquoteContinuations(
            markdown.slice(pos, nestedPicture.end),
            bqDepth,
            allowListIndent,
          );
          if (!hasMarkdownSyntaxInHtmlSpan(nestedClean, true)) {
            if (nestedPicture.hasLiveImg) {
              hasLiveImg = true;
            }
            blankAllowedRanges.push({ start: tag.end, end: nestedPicture.end });
            pos = nestedPicture.end;
            continue;
          }
        }
      }
      if (tag.name === "img" && tag.kind !== "close") {
        hasLiveImg = true;
      }
      if (tag.name === tagName) {
        if (tag.kind === "open") {
          depth += 1;
        } else if (tag.kind === "close") {
          depth -= 1;
          if (depth === 0) {
            if (
              !staysWithinBlockquote(
                markdown,
                openTagEnd,
                tag.end,
                bqDepth,
                allowListIndent,
                allowBlankLines,
                blankAllowedRanges,
              )
            ) {
              return null;
            }
            return { end: tag.end, hasLiveImg };
          }
        }
      }
      pos = tag.end;
      continue;
    }
    pos += 1;
  }
  return null;
}

function findBalancedWrapperElementEnd(
  markdown: string,
  openTagStart: number,
  openTagEnd: number,
  tagName: string,
  bqDepth: number,
  codeSkipRanges: readonly { readonly start: number; readonly end: number }[],
  nonIndentedCodeSkipRanges: readonly {
    readonly start: number;
    readonly end: number;
  }[],
  allowListIndent: boolean,
): { readonly end: number; readonly hasLiveImg: boolean } | null {
  if (tagName === "picture") {
    const pictureMatch = findBalancedHtmlElementEnd(
      markdown,
      openTagEnd,
      tagName,
      bqDepth,
      codeSkipRanges,
      allowListIndent,
      true,
      nonIndentedCodeSkipRanges,
    );
    if (pictureMatch === null) return null;
    const cleanPicture = stripBlockquoteContinuations(
      markdown.slice(openTagStart, pictureMatch.end),
      bqDepth,
      allowListIndent,
    );
    if (hasMarkdownSyntaxInHtmlSpan(cleanPicture, true)) return null;
    return pictureMatch;
  }
  const contiguous = findBalancedHtmlElementEnd(
    markdown,
    openTagEnd,
    tagName,
    bqDepth,
    codeSkipRanges,
    allowListIndent,
    false,
    nonIndentedCodeSkipRanges,
  );
  if (contiguous !== null) return contiguous;
  const withBlankLines = findBalancedHtmlElementEnd(
    markdown,
    openTagEnd,
    tagName,
    bqDepth,
    codeSkipRanges,
    allowListIndent,
    true,
    nonIndentedCodeSkipRanges,
  );
  if (withBlankLines === null || !withBlankLines.hasLiveImg) return null;
  const cleanSpan = stripBlockquoteContinuations(
    markdown.slice(openTagStart, withBlankLines.end),
    bqDepth,
    allowListIndent,
  );
  if (hasMarkdownSyntaxInHtmlSpan(cleanSpan)) return null;
  return withBlankLines;
}

function stripBlockquoteContinuations(
  snippet: string,
  depth: number,
  allowListIndent = false,
): string {
  if (depth <= 0 || !snippet.includes("\n")) return snippet;
  const lineBqRe = allowListIndent
    ? new RegExp(`^(?:[ \\t]*>[ \\t]?){1,${String(depth)}}`)
    : new RegExp(`^(?: {0,3}>[ \\t]?){1,${String(depth)}}`);
  const lines = snippet.split("\n");
  for (let k = 1; k < lines.length; k += 1) {
    lines[k] = (lines[k] ?? "").replace(lineBqRe, "");
  }
  return lines.join("\n");
}

function maskClosedRawTextHtmlOutsideCode(
  input: string,
  multilineOnly = false,
): string {
  if (!/<(?:title|script|style|textarea)\b/i.test(input)) return input;
  const len = input.length;
  let out = "";
  let lastCopied = 0;
  let i = 0;
  let atLineStart = true;
  let canStartIndentedCode = true;
  let activeListIndent = 0;

  while (i < len) {
    if (atLineStart) {
      const nlIdx = input.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? len : nlIdx;
      const line = input.slice(i, lineEnd);
      if (line.trim().length === 0) {
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = true;
        continue;
      }
      const leadingCols = measureLeadingColumns(line);
      if (activeListIndent > 0 && leadingCols < activeListIndent) {
        activeListIndent = 0;
      }
      const listIndentOnLine = measureListItemContentIndent(line);
      const fenceEnd = findMatchingFenceCloseEnd(
        input,
        i,
        false,
        activeListIndent,
      );
      if (fenceEnd !== null) {
        i = fenceEnd;
        atLineStart = i === 0 || input[i - 1] === "\n";
        canStartIndentedCode = true;
        if (listIndentOnLine > 0) {
          activeListIndent = listIndentOnLine;
        }
        continue;
      }
      if (listIndentOnLine > 0) {
        activeListIndent = listIndentOnLine;
      } else if (
        activeListIndent === 0 &&
        canStartIndentedCode &&
        leadingCols >= 4
      ) {
        i = nlIdx === -1 ? len : nlIdx + 1;
        canStartIndentedCode = true;
        continue;
      }
      atLineStart = false;
      canStartIndentedCode = false;
    }

    const ch = input[i];
    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }
    if (
      ch === "\\" &&
      i + 1 < len &&
      (input[i + 1] === "<" || input[i + 1] === "`" || input[i + 1] === "\\")
    ) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < len && input[tickEnd] === "`") {
        tickEnd += 1;
      }
      const closeEnd = findInlineCodeSpanEnd(input, i, tickEnd - i);
      i = closeEnd !== -1 ? closeEnd : tickEnd;
      continue;
    }
    if (ch === "<") {
      if (input.startsWith("<!--", i)) {
        const closeComment = input.indexOf("-->", i + 4);
        if (closeComment !== -1) {
          i = closeComment + 3;
          atLineStart = i === 0 || input[i - 1] === "\n";
          continue;
        }
      } else if (input.startsWith("<![CDATA[", i)) {
        const closeCdata = input.indexOf("]]>", i + 9);
        if (closeCdata !== -1) {
          i = closeCdata + 3;
          atLineStart = i === 0 || input[i - 1] === "\n";
          continue;
        }
      } else if (input.startsWith("<?", i)) {
        const closePi = input.indexOf("?>", i + 2);
        if (closePi !== -1) {
          i = closePi + 2;
          atLineStart = i === 0 || input[i - 1] === "\n";
          continue;
        }
      } else {
        const { bqDepth, allowListIndent } = extractContainerLineInfo(input, i);
        const tag = extractHtmlTagAt(input, i, bqDepth, allowListIndent);
        if (tag !== null) {
          if (tag.kind === "open" && RAW_TEXT_HTML_TAGS.has(tag.name)) {
            const closeEnd = findRawTextCloseTagEnd(
              input,
              tag.end,
              tag.name,
              bqDepth === 0,
              isAtBlockTagStart(input, i),
            );
            if (closeEnd !== -1) {
              const span = input.slice(i, closeEnd);
              if (!multilineOnly || span.includes("\n")) {
                out += input.slice(lastCopied, i);
                out += span.replace(/[^\n]/g, "x");
                lastCopied = closeEnd;
              }
              i = closeEnd;
              atLineStart = i === 0 || input[i - 1] === "\n";
              continue;
            }
          }
          i = tag.end;
          atLineStart = i === 0 || input[i - 1] === "\n";
          continue;
        }
      }
    }
    i += 1;
  }

  if (lastCopied === 0) return input;
  return out + input.slice(lastCopied);
}

function findContiguousHtmlBlockRunWithImg(
  markdown: string,
  firstBalancedEnd: number,
  bqDepth: number,
  codeSkipRanges: readonly { readonly start: number; readonly end: number }[],
  nonIndentedCodeSkipRanges: readonly {
    readonly start: number;
    readonly end: number;
  }[],
  allowListIndent: boolean,
): number {
  const len = markdown.length;
  let pos = firstBalancedEnd;
  let lastEnd = firstBalancedEnd;
  let hasLiveImg = false;
  let skipIdx = 0;

  while (pos < len) {
    while (skipIdx < codeSkipRanges.length) {
      const range = codeSkipRanges[skipIdx];
      if (range !== undefined && range.end <= pos) {
        skipIdx += 1;
      } else {
        break;
      }
    }
    const activeSkip = codeSkipRanges[skipIdx];
    if (activeSkip !== undefined && pos >= activeSkip.start) {
      break;
    }

    while (pos < len && (markdown[pos] === " " || markdown[pos] === "\t")) {
      pos += 1;
    }
    if (pos >= len) break;

    if (markdown[pos] === "\n") {
      const nextLineStart = pos + 1;
      if (nextLineStart >= len) break;
      const nextNl = markdown.indexOf("\n", nextLineStart);
      const nextLineEnd = nextNl === -1 ? len : nextNl;
      const nextLine = markdown.slice(nextLineStart, nextLineEnd);
      let contentLine = nextLine;
      if (bqDepth > 0) {
        const stripped = stripLeadingBlockquoteMarkers(
          nextLine,
          bqDepth,
          allowListIndent,
        );
        if (stripped === null) break;
        contentLine = stripped;
      }
      if (contentLine.trim().length === 0) break;
      if (findMatchingFenceCloseEnd(markdown, nextLineStart, false) !== null) {
        break;
      }
      const trimmedOffset =
        contentLine.length - contentLine.replace(/^[ \t]+/, "").length;
      const candidatePos =
        nextLineStart + (nextLine.length - contentLine.length) + trimmedOffset;
      if (markdown[candidatePos] !== "<") break;
      pos = candidatePos;
      continue;
    }

    if (markdown[pos] === "<") {
      if (markdown.startsWith("<!--", pos)) {
        const closeComment = markdown.indexOf("-->", pos + 4);
        if (
          closeComment === -1 ||
          !staysWithinBlockquote(
            markdown,
            pos,
            closeComment + 3,
            bqDepth,
            allowListIndent,
          )
        ) {
          break;
        }
        pos = closeComment + 3;
        lastEnd = pos;
        continue;
      }
      if (markdown.startsWith("<![CDATA[", pos)) {
        const closeCdata = markdown.indexOf("]]>", pos + 9);
        if (
          closeCdata === -1 ||
          !staysWithinBlockquote(
            markdown,
            pos,
            closeCdata + 3,
            bqDepth,
            allowListIndent,
          )
        ) {
          break;
        }
        pos = closeCdata + 3;
        lastEnd = pos;
        continue;
      }
      if (markdown.startsWith("<?", pos)) {
        const closePi = markdown.indexOf("?>", pos + 2);
        if (
          closePi === -1 ||
          !staysWithinBlockquote(
            markdown,
            pos,
            closePi + 2,
            bqDepth,
            allowListIndent,
          )
        ) {
          break;
        }
        pos = closePi + 2;
        lastEnd = pos;
        continue;
      }
      const nextTag = extractHtmlTagAt(markdown, pos, bqDepth, allowListIndent);
      if (nextTag === null) break;
      if (nextTag.kind === "open" && RAW_TEXT_HTML_TAGS.has(nextTag.name)) {
        const closeEnd = findRawTextCloseTagEnd(
          markdown,
          nextTag.end,
          nextTag.name,
          bqDepth === 0,
          isAtBlockTagStart(markdown, pos),
        );
        if (
          closeEnd === -1 ||
          !staysWithinBlockquote(
            markdown,
            pos,
            closeEnd,
            bqDepth,
            allowListIndent,
          )
        ) {
          break;
        }
        pos = closeEnd;
        lastEnd = pos;
        continue;
      }
      if (nextTag.name === "img" && nextTag.kind !== "close") {
        hasLiveImg = true;
        pos = nextTag.end;
        lastEnd = pos;
        continue;
      }
      if (
        nextTag.kind === "open" &&
        (nextTag.name === "figure" ||
          nextTag.name === "picture" ||
          BLOCK_HTML_IMAGE_WRAPPER_TAGS.has(nextTag.name))
      ) {
        const sub = findBalancedWrapperElementEnd(
          markdown,
          pos,
          nextTag.end,
          nextTag.name,
          bqDepth,
          codeSkipRanges,
          nonIndentedCodeSkipRanges,
          allowListIndent,
        );
        if (sub === null) break;
        if (sub.hasLiveImg) hasLiveImg = true;
        pos = sub.end;
        lastEnd = pos;
        continue;
      }
      pos = nextTag.end;
      lastEnd = pos;
      continue;
    }

    const lineEnd = markdown.indexOf("\n", pos);
    const limit = lineEnd === -1 ? len : lineEnd;
    const nextLt = markdown.indexOf("<", pos + 1);
    if (nextLt === -1 || nextLt >= limit) break;
    if (activeSkip !== undefined && nextLt >= activeSkip.start) break;
    pos = nextLt;
  }

  return hasLiveImg ? lastEnd : -1;
}

function convertInlineHtmlImagesToMarkdown(
  markdown: string,
  baseUrl?: string,
  onImageSnapshot?: (snapshot: HtmlImageCandidateSnapshot) => void,
): string {
  if (!/<img\b/i.test(markdown)) return markdown;
  const { events, offsetShift } = tokenizeCommonMark(
    maskClosedRawTextHtmlOutsideCode(markdown, false),
  );
  const skipRanges: { readonly start: number; readonly end: number }[] = [];
  const codeSkipRanges: { readonly start: number; readonly end: number }[] = [];
  const nonIndentedCodeSkipRanges: {
    readonly start: number;
    readonly end: number;
  }[] = [];
  const htmlFlowRanges: { readonly start: number; readonly end: number }[] = [];
  for (const [kind, token] of events) {
    if (kind !== "enter") continue;
    if (token.type === "htmlFlow") {
      htmlFlowRanges.push({
        start: token.start.offset + offsetShift,
        end: token.end.offset + offsetShift,
      });
      continue;
    }
    if (!SKIP_HTML_IMG_CONVERSION_TOKENS.has(token.type)) continue;
    const range = {
      start: token.start.offset + offsetShift,
      end: token.end.offset + offsetShift,
    };
    skipRanges.push(range);
    if (CODE_SKIP_TOKENS.has(token.type)) {
      codeSkipRanges.push(range);
    }
    if (NON_INDENTED_CODE_SKIP_TOKENS.has(token.type)) {
      nonIndentedCodeSkipRanges.push(range);
    }
  }
  skipRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  codeSkipRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  nonIndentedCodeSkipRanges.sort((a, b) => a.start - b.start || b.end - a.end);

  const edits: {
    readonly start: number;
    readonly end: number;
    readonly text: string;
  }[] = [];
  const len = markdown.length;
  let skipIdx = 0;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    while (skipIdx < skipRanges.length) {
      const range = skipRanges[skipIdx];
      if (range !== undefined && range.end <= i) {
        skipIdx += 1;
      } else {
        break;
      }
    }
    const activeSkip = skipRanges[skipIdx];
    if (activeSkip !== undefined && i >= activeSkip.start) {
      i = activeSkip.end;
      atLineStart = i === 0 || markdown[i - 1] === "\n";
      continue;
    }

    if (atLineStart) {
      const fenceEnd = findMatchingFenceCloseEnd(markdown, i);
      if (fenceEnd !== null) {
        i = fenceEnd;
        atLineStart = i === 0 || markdown[i - 1] === "\n";
        continue;
      }
      atLineStart = false;
    }

    if (markdown[i] === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }

    if (markdown[i] !== "<") {
      i += 1;
      continue;
    }
    if (markdown.startsWith("<!--", i)) {
      const closeComment = markdown.indexOf("-->", i + 4);
      if (closeComment !== -1) {
        i = closeComment + 3;
        atLineStart = i === 0 || markdown[i - 1] === "\n";
        continue;
      }
    } else if (markdown.startsWith("<![CDATA[", i)) {
      const closeCdata = markdown.indexOf("]]>", i + 9);
      if (closeCdata !== -1) {
        i = closeCdata + 3;
        atLineStart = i === 0 || markdown[i - 1] === "\n";
        continue;
      }
    } else if (markdown.startsWith("<?", i)) {
      const closePi = markdown.indexOf("?>", i + 2);
      if (closePi !== -1) {
        i = closePi + 2;
        atLineStart = i === 0 || markdown[i - 1] === "\n";
        continue;
      }
    } else {
      const { bqDepth, continuationPrefix, allowListIndent } =
        extractContainerLineInfo(markdown, i);
      const tag = extractHtmlTagAt(markdown, i, bqDepth, allowListIndent);
      if (tag !== null) {
        if (tag.kind === "open" && RAW_TEXT_HTML_TAGS.has(tag.name)) {
          const closeEnd = findRawTextCloseTagEnd(
            markdown,
            tag.end,
            tag.name,
            bqDepth === 0,
            isAtBlockTagStart(markdown, i),
          );
          i = closeEnd !== -1 ? closeEnd : tag.end;
          atLineStart = i === 0 || markdown[i - 1] === "\n";
          continue;
        }
        if (
          tag.kind === "open" &&
          (tag.name === "figure" ||
            tag.name === "picture" ||
            (BLOCK_HTML_IMAGE_WRAPPER_TAGS.has(tag.name) &&
              isAtBlockTagStart(markdown, i)))
        ) {
          const balanced = findBalancedWrapperElementEnd(
            markdown,
            i,
            tag.end,
            tag.name,
            bqDepth,
            codeSkipRanges,
            nonIndentedCodeSkipRanges,
            allowListIndent,
          );
          let spanEnd =
            balanced !== null && balanced.hasLiveImg ? balanced.end : -1;
          if (
            spanEnd === -1 &&
            balanced !== null &&
            BLOCK_HTML_IMAGE_WRAPPER_TAGS.has(tag.name) &&
            isAtBlockTagStart(markdown, i)
          ) {
            spanEnd = findContiguousHtmlBlockRunWithImg(
              markdown,
              balanced.end,
              bqDepth,
              codeSkipRanges,
              nonIndentedCodeSkipRanges,
              allowListIndent,
            );
          }
          if (spanEnd !== -1) {
            const cleanSpan = stripBlockquoteContinuations(
              markdown.slice(i, spanEnd),
              bqDepth,
              allowListIndent,
            );
            const converted = htmlToCleanMarkdown(cleanSpan, baseUrl, {
              escapeLiteralHtml: true,
              ...(onImageSnapshot !== undefined ? { onImageSnapshot } : {}),
            });
            const flowBreak = buildPrecedingHtmlFlowBreak(
              markdown,
              i,
              continuationPrefix,
              htmlFlowRanges,
            );
            const formatted =
              flowBreak.continuationPrefix.length > 0
                ? converted.replace(/\n/g, `\n${flowBreak.continuationPrefix}`)
                : converted;
            edits.push({
              start: flowBreak.editStart,
              end: spanEnd,
              text: `${flowBreak.prefixBreak}${formatted}`,
            });
            i = spanEnd;
            atLineStart = i === 0 || markdown[i - 1] === "\n";
            continue;
          }
        }
        if (tag.name === "img" && tag.kind !== "close") {
          const cleanTag = stripBlockquoteContinuations(
            markdown.slice(i, tag.end),
            bqDepth,
            allowListIndent,
          );
          const converted = htmlToCleanMarkdown(cleanTag, baseUrl, {
            escapeLiteralHtml: true,
            ...(onImageSnapshot !== undefined ? { onImageSnapshot } : {}),
          });
          const flowBreak = buildPrecedingHtmlFlowBreak(
            markdown,
            i,
            continuationPrefix,
            htmlFlowRanges,
          );
          edits.push({
            start: flowBreak.editStart,
            end: tag.end,
            text: `${flowBreak.prefixBreak}${converted}`,
          });
          i = tag.end;
          atLineStart = i === 0 || markdown[i - 1] === "\n";
          continue;
        }
        i = tag.end;
        atLineStart = i === 0 || markdown[i - 1] === "\n";
        continue;
      }
    }
    i += 1;
  }

  if (edits.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += markdown.slice(cursor, edit.start);
    out += edit.text;
    cursor = edit.end;
  }
  return out + markdown.slice(cursor);
}

const EXPLICIT_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function resolveRelativeMarkdownImageUrls(
  markdown: string,
  baseUrl?: string,
): string {
  if (baseUrl === undefined || baseUrl.length === 0) return markdown;
  if (!markdown.includes("![")) return markdown;
  const { definitions, images } = parseCommonMarkImageGraph(markdown);
  const editsByStart = new Map<
    number,
    { readonly start: number; readonly end: number; readonly text: string }
  >();

  for (const img of images) {
    if (img.isNested) continue;
    let url = "";
    let destStart = -1;
    let destEnd = -1;
    if (img.kind === "inline") {
      url = img.url;
      destStart = img.destStart;
      destEnd = img.destEnd;
    } else {
      const def = definitions.get(img.refId);
      if (def === undefined) continue;
      url = def.url;
      destStart = def.destStart;
      destEnd = def.destEnd;
    }
    if (
      url.length === 0 ||
      url.startsWith("#") ||
      EXPLICIT_URI_SCHEME_RE.test(url) ||
      destStart < 0 ||
      destEnd <= destStart ||
      destEnd > markdown.length
    ) {
      continue;
    }
    const resolved = normalizeHttpUrl(url, baseUrl);
    if (resolved === null) continue;
    if (!editsByStart.has(destStart)) {
      editsByStart.set(destStart, {
        start: destStart,
        end: destEnd,
        text: escapeMarkdownImageDestination(resolved),
      });
    }
  }

  if (editsByStart.size === 0) return markdown;
  const edits = Array.from(editsByStart.values()).sort(
    (a, b) => a.start - b.start,
  );
  let out = "";
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += markdown.slice(cursor, edit.start);
    out += edit.text;
    cursor = edit.end;
  }
  return out + markdown.slice(cursor);
}

export function normalizeMixedMarkdownImages(
  markdown: string,
  baseUrl?: string,
): string {
  return resolveRelativeMarkdownImageUrls(
    convertInlineHtmlImagesToMarkdown(markdown, baseUrl),
    baseUrl,
  );
}

function extractMarkdownImageDestinations(
  markdown: string,
): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const occurrence of scanCommonMarkImageOccurrences(markdown)) {
    urls.add(occurrence.url);
    const normalized = normalizeHttpUrl(occurrence.url);
    if (normalized !== null) {
      urls.add(normalized);
    }
  }
  return urls;
}

function prependFeedMediaImages(
  markdownBody: string,
  mediaUrls: readonly string[],
  skipBodyScan = false,
  extraExistingUrls?: ReadonlySet<string>,
): string {
  const existingImageUrls = skipBodyScan
    ? new Set<string>()
    : new Set(extractMarkdownImageDestinations(markdownBody));
  if (!skipBodyScan && extraExistingUrls !== undefined) {
    for (const url of extraExistingUrls) {
      existingImageUrls.add(url);
    }
  }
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
      const fullContentRaw = firstChildRawText(item, ["content:encoded"]);
      const summaryRaw = firstChildRawText(item, ["description"]);
      const hasFullTag = fullContentRaw !== null && fullContentRaw.length > 0;
      const baseForEntry = itemUrl ?? siteUrl ?? feedUrl;
      const normalizedBody = normalizeEntryBody(
        hasFullTag ? fullContentRaw : summaryRaw,
        "auto",
        baseForEntry,
      );
      const baseMarkdownBody = normalizedBody.markdown;
      const mediaImageUrls = extractFeedEntryMediaImageUrls(item, feedUrl, {
        format: "rss",
        allowUnqualifiedAtomDefault: false,
        fallbackBaseUrl: baseForEntry,
      });
      const markdownBody = prependFeedMediaImages(
        baseMarkdownBody,
        mediaImageUrls,
        false,
        normalizedBody.coveredImageUrls,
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
      const defaultBodyBaseUrl = entryUrl ?? siteUrl ?? feedUrl;
      const contentRaw = extractAtomContent(
        contentNode,
        feedUrl,
        defaultBodyBaseUrl,
      );
      const summaryRaw = extractAtomContent(
        summaryNode,
        feedUrl,
        defaultBodyBaseUrl,
      );
      const hasFullTag = contentRaw !== null;
      const chosenBody = hasFullTag ? contentRaw : summaryRaw;
      const chosenNode = hasFullTag ? contentNode : summaryNode;
      const bodyBaseUrl =
        chosenBody !== null && chosenBody.hasBaseOverride === true
          ? chosenBody.baseUrl
          : chosenNode !== undefined
            ? (resolveElementBaseUrl(chosenNode, feedUrl, defaultBodyBaseUrl) ??
              defaultBodyBaseUrl)
            : defaultBodyBaseUrl;
      const isExplicitPlainText =
        chosenBody !== null && chosenBody.format === "text";
      const normalizedBody =
        chosenBody !== null
          ? normalizeEntryBody(chosenBody.value, chosenBody.format, bodyBaseUrl)
          : { markdown: "", coveredImageUrls: new Set<string>() };
      const baseMarkdownBody = normalizedBody.markdown;
      const mediaImageUrls = extractFeedEntryMediaImageUrls(entry, feedUrl, {
        format: "atom",
        allowUnqualifiedAtomDefault: allowUnqualifiedDefault,
      });
      const markdownBody = prependFeedMediaImages(
        baseMarkdownBody,
        mediaImageUrls,
        isExplicitPlainText,
        normalizedBody.coveredImageUrls,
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

      const plainTextFields: Pick<
        ParsedFeedEntry,
        "bodyFormat" | "plainTextBody" | "mediaImageUrls"
      > = isExplicitPlainText
        ? {
            bodyFormat: "text",
            plainTextBody: baseMarkdownBody,
            ...(mediaImageUrls.length > 0 ? { mediaImageUrls } : {}),
          }
        : {};

      entries.push({
        entryKey,
        title: entryTitle,
        url: entryUrl,
        author,
        publishedAt,
        markdownBody,
        ...plainTextFields,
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
