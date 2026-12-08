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
    if (rel !== "self" && fallback === null) {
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

function matchMarkdownFenceOpen(
  markdown: string,
  lineStart: number,
): {
  readonly char: "`" | "~";
  readonly length: number;
  readonly lineEnd: number;
} | null {
  let lineEnd = markdown.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = markdown.length;
  let lead = lineStart;
  while (lead < lineEnd && lead - lineStart < 3 && markdown[lead] === " ") {
    lead += 1;
  }
  const ch = markdown[lead];
  if (ch !== "`" && ch !== "~") return null;
  let run = lead;
  while (run < lineEnd && markdown[run] === ch) run += 1;
  const runLen = run - lead;
  if (runLen < 3) return null;
  const rest = markdown.slice(run, lineEnd);
  if (ch === "`" && rest.includes("`")) return null;
  return { char: ch, length: runLen, lineEnd };
}

function lineInterruptsMarkdownParagraph(
  markdown: string,
  lineStart: number,
): boolean {
  let lineEnd = markdown.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = markdown.length;
  let j = lineStart;
  while (
    j < lineEnd &&
    (markdown[j] === " " || markdown[j] === "\t" || markdown[j] === "\r")
  ) {
    j += 1;
  }
  if (j >= lineEnd) return true;
  if (matchMarkdownFenceOpen(markdown, lineStart) !== null) return true;
  let lead = lineStart;
  while (lead < lineEnd && lead - lineStart < 3 && markdown[lead] === " ") {
    lead += 1;
  }
  const first = markdown[lead];
  if (first === ">") return true;
  if (first === "#") {
    let h = lead;
    while (h < lineEnd && h - lead < 6 && markdown[h] === "#") h += 1;
    const after = markdown[h];
    if (h === lineEnd || after === " " || after === "\t" || after === "\r") {
      return true;
    }
  }
  if (first === "*" || first === "-" || first === "_") {
    let count = 0;
    let valid = true;
    for (let k = lead; k < lineEnd; k += 1) {
      const ch = markdown[k];
      if (ch === first) {
        count += 1;
      } else if (ch !== " " && ch !== "\t" && ch !== "\r") {
        valid = false;
        break;
      }
    }
    if (valid && count >= 3) return true;
  }
  return false;
}

function extractMarkdownImageDestinations(
  markdown: string,
): ReadonlySet<string> {
  const urls = new Set<string>();
  const len = markdown.length;
  let i = 0;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      let lineEnd = markdown.indexOf("\n", i);
      if (lineEnd === -1) lineEnd = len;
      if (!inFence) {
        const opened = matchMarkdownFenceOpen(markdown, i);
        if (opened !== null) {
          inFence = true;
          fenceChar = opened.char;
          fenceLen = opened.length;
          i = opened.lineEnd < len ? opened.lineEnd + 1 : len;
          atLineStart = true;
          continue;
        }
      } else {
        let lead = i;
        while (lead < lineEnd && lead - i < 3 && markdown[lead] === " ") {
          lead += 1;
        }
        const ch = markdown[lead];
        if (ch === fenceChar) {
          let run = lead;
          while (run < lineEnd && markdown[run] === ch) run += 1;
          const runLen = run - lead;
          if (
            runLen >= fenceLen &&
            /^[ \t\r]*$/.test(markdown.slice(run, lineEnd))
          ) {
            inFence = false;
          }
        }
        i = lineEnd < len ? lineEnd + 1 : len;
        atLineStart = true;
        continue;
      }
      atLineStart = false;
    }

    const ch = markdown[i];
    if (ch === "\n") {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < len && markdown[i + 1] === "\n") {
        atLineStart = true;
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < len && markdown[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      let scan = tickEnd;
      let spanEnd: number | null = null;
      while (scan < len) {
        if (markdown[scan] === "\n") {
          if (
            scan + 1 >= len ||
            lineInterruptsMarkdownParagraph(markdown, scan + 1)
          ) {
            break;
          }
          scan += 1;
          continue;
        }
        if (markdown[scan] === "`") {
          let run = 0;
          while (scan + run < len && markdown[scan + run] === "`") run += 1;
          if (run === tickCount) {
            spanEnd = scan + run;
            break;
          }
          scan += run;
          continue;
        }
        scan += 1;
      }
      i = spanEnd ?? tickEnd;
      continue;
    }
    if (ch === "!" && markdown[i + 1] === "[") {
      let altEnd = i + 2;
      let bracketDepth = 1;
      while (altEnd < len && bracketDepth > 0) {
        if (markdown[altEnd] === "\\") {
          altEnd += 2;
          continue;
        }
        if (markdown[altEnd] === "[") bracketDepth += 1;
        else if (markdown[altEnd] === "]") bracketDepth -= 1;
        altEnd += 1;
      }
      if (bracketDepth === 0 && markdown[altEnd] === "(") {
        let destStart = altEnd + 1;
        while (destStart < len && /\s/.test(markdown[destStart] ?? "")) {
          destStart += 1;
        }
        let destEnd = destStart;
        if (markdown[destStart] === "<") {
          destEnd = destStart + 1;
          while (destEnd < len && markdown[destEnd] !== ">") {
            if (markdown[destEnd] === "\\") destEnd += 2;
            else destEnd += 1;
          }
          if (destEnd < len && markdown[destEnd] === ">") {
            destEnd += 1;
          }
        } else {
          let parenDepth = 0;
          while (destEnd < len) {
            const dch = markdown[destEnd];
            if (dch === "\\") {
              destEnd += 2;
              continue;
            }
            if (dch === "(") {
              parenDepth += 1;
            } else if (dch === ")") {
              if (parenDepth === 0) break;
              parenDepth -= 1;
            } else if (/\s/.test(dch ?? "") && parenDepth === 0) {
              break;
            }
            destEnd += 1;
          }
        }
        let closeParen = destEnd;
        while (closeParen < len && markdown[closeParen] !== ")") {
          if (markdown[closeParen] === "\\") closeParen += 2;
          else closeParen += 1;
        }
        if (closeParen < len && markdown[closeParen] === ")") {
          let dest = markdown.slice(destStart, destEnd).trim();
          if (dest.startsWith("<") && dest.endsWith(">")) {
            dest = dest.slice(1, -1).trim();
          }
          if (dest.length > 0) {
            urls.add(dest);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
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
