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
  readonly children?: Iterable<XmlElementLike>;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): Iterable<XmlElementLike>;
  querySelector?(selector: string): XmlElementLike | null;
  querySelectorAll?(selector: string): Iterable<XmlElementLike>;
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

function normalizeEntryBody(rawHtmlOrText: string | null): string {
  if (rawHtmlOrText === null) return "";
  const trimmed = rawHtmlOrText.trim();
  if (trimmed.length === 0) return "";
  if (/<[a-z][\s\S]*>/i.test(trimmed)) {
    return htmlToCleanMarkdown(trimmed);
  }
  return trimmed.replace(/\r\n/g, "\n").trim();
}

function deriveEntryKey(
  guid: string | null,
  url: string | null,
  title: string,
  publishedAt: string | null,
): string {
  if (guid !== null && guid.length > 0) {
    return guid.slice(0, 512);
  }
  if (url !== null && url.length > 0) {
    return url.slice(0, 512);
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

function pickAtomLink(parent: XmlElementLike, baseUrl: string): string | null {
  const links = directChildrenByTag(parent, ["link"]);
  let fallback: string | null = null;
  for (const link of links) {
    const href = normalizeHttpUrl(getAttrInsensitive(link, ["href"]), baseUrl);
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

function extractAtomContent(node: XmlElementLike | undefined): string | null {
  if (node === undefined) return null;
  const type = (getAttrInsensitive(node, ["type"]) ?? "text").toLowerCase();
  if (type === "xhtml" && typeof node.innerHTML === "string") {
    const inner = node.innerHTML.trim();
    if (inner.length > 0) return inner;
  }
  const text = (node.textContent ?? "").trim();
  return text.length > 0 ? text : null;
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
      const markdownBody = normalizeEntryBody(
        hasFullTag ? fullContentRaw : summaryRaw,
      );
      const wordCount = countWords(markdownBody);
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

  if (rootName === "feed") {
    const title = firstChildText(root, ["title"]) ?? defaultFeedTitle(feedUrl);
    const siteUrl = pickAtomLink(root, feedUrl);
    const feedAuthorNode = directChildrenByTag(root, ["author"])[0];
    const feedAuthor =
      feedAuthorNode !== undefined
        ? firstChildText(feedAuthorNode, ["name"])
        : null;
    const rawEntries = directChildrenByTag(root, ["entry"]);

    const entries: ParsedFeedEntry[] = [];
    const seenKeys = new Set<string>();
    for (const entry of rawEntries) {
      const entryTitle = firstChildText(entry, ["title"]) ?? "Untitled post";
      const entryUrl = pickAtomLink(entry, feedUrl);
      const entryId = firstChildText(entry, ["id"]);
      const authorNode = directChildrenByTag(entry, ["author"])[0];
      const author =
        (authorNode !== undefined
          ? firstChildText(authorNode, ["name"])
          : null) ?? feedAuthor;
      const publishedAt = parseIsoTimestamp(
        firstChildText(entry, ["published", "updated"]),
      );
      const contentRaw = extractAtomContent(
        directChildrenByTag(entry, ["content"])[0],
      );
      const summaryRaw = extractAtomContent(
        directChildrenByTag(entry, ["summary"])[0],
      );
      const hasFullTag = contentRaw !== null && contentRaw.length > 0;
      const markdownBody = normalizeEntryBody(
        hasFullTag ? contentRaw : summaryRaw,
      );
      const wordCount = countWords(markdownBody);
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
