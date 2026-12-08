import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { CanonicalImportBatch } from "./canonical";

export const InboundNewsletterPayloadSchema = z.strictObject({
  from: z.string().min(1),
  to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  subject: z.string().min(1).max(500),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  messageId: z.string().max(300).nullable().optional(),
  canonicalUrl: z.url().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
});
export type InboundNewsletterPayload = z.infer<
  typeof InboundNewsletterPayloadSchema
>;

export interface ParsedNewsletterResult {
  readonly inboxSlug: string | null;
  readonly projectAlias: string | null;
  readonly markdownBody: string;
  readonly rawHtml?: string | null;
  readonly batch: CanonicalImportBatch;
}

export interface ExtractedInboxRecipient {
  readonly inboxSlug: string;
  readonly projectAlias: string | null;
}

const INBOX_ADDR_SPEC_RE =
  /^([0-9a-hjkmnp-tv-z]{10})(?:\+([^@]+))?@(?:mail|inbox)\.almetia\.com$/;

const ADDR_SPEC_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function toAsciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 32),
  );
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function stripRfc5322Comments(input: string): string {
  let out = "";
  let inQuotes = false;
  let commentDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;
    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === "(") {
        commentDepth += 1;
      } else if (ch === ")") {
        commentDepth -= 1;
      }
      continue;
    }
    if (inQuotes) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += input[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      out += ch;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function normalizeAddrSpec(raw: string): string | null {
  const withoutComments = stripRfc5322Comments(raw).trim();
  if (
    withoutComments.length === 0 ||
    withoutComments.length > 254 ||
    hasControlChars(withoutComments)
  ) {
    return null;
  }
  const normalized = toAsciiLowerCase(withoutComments);
  const atIdx = normalized.indexOf("@");
  if (atIdx <= 0 || atIdx > 64 || normalized.indexOf("@", atIdx + 1) !== -1) {
    return null;
  }
  const local = normalized.slice(0, atIdx);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return null;
  }
  return ADDR_SPEC_RE.test(normalized) ? normalized : null;
}

/** Extracts the RFC 5322 final `<...>` addr-spec (or bare addr-spec) to prevent display-name spoofing. */
export function extractSenderAddress(headerValue: string): string | null {
  const trimmed = headerValue.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    return null;
  }

  let inQuotes = false;
  let commentDepth = 0;
  let angleStart = -1;
  let lastAngleSpan: string | null = null;
  let hasAnyAngle = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === undefined) break;
    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === "(") commentDepth += 1;
      else if (ch === ")") commentDepth -= 1;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      continue;
    }
    if (ch === "<") {
      hasAnyAngle = true;
      angleStart = i + 1;
      continue;
    }
    if (ch === ">") {
      hasAnyAngle = true;
      if (angleStart !== -1) {
        lastAngleSpan = trimmed.slice(angleStart, i);
        angleStart = -1;
      }
    }
  }

  if (inQuotes || commentDepth > 0 || angleStart !== -1) {
    return null;
  }
  if (hasAnyAngle) {
    return lastAngleSpan !== null ? normalizeAddrSpec(lastAngleSpan) : null;
  }
  return normalizeAddrSpec(trimmed);
}

/** Evaluates a sender header against Space email allowlist rules (empty allowlist allows all senders). */
export function matchesEmailAllowlist(
  fromHeader: string,
  allowlist: readonly string[],
): boolean {
  if (allowlist.length === 0) return true;
  const sender = extractSenderAddress(fromHeader);
  if (sender === null) return false;
  const atIdx = sender.indexOf("@");
  if (atIdx <= 0) return false;
  const senderDomain = sender.slice(atIdx + 1);

  for (const rawRule of allowlist) {
    const rule = toAsciiLowerCase(rawRule.trim());
    if (rule.length === 0) continue;
    if (rule.startsWith("@")) {
      const ruleDomain = rule.slice(1);
      if (ruleDomain.length > 0 && senderDomain === ruleDomain) {
        return true;
      }
    } else if (sender === rule) {
      return true;
    }
  }
  return false;
}

function splitRecipientList(raw: string): string[] {
  const parts: string[] = [];
  let inQuotes = false;
  let commentDepth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) break;
    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === "(") commentDepth += 1;
      else if (ch === ")") commentDepth -= 1;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      continue;
    }
    if (ch === ",") {
      const piece = raw.slice(start, i).trim();
      if (piece.length > 0) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

export function extractInboxRecipientFromRecipients(
  to: string | readonly string[],
  allowedInboxSlugs?: ReadonlySet<string>,
): ExtractedInboxRecipient | null {
  const rawList = typeof to === "string" ? [to] : to;
  let matched: ExtractedInboxRecipient | null = null;

  for (const rawRecipient of rawList) {
    for (const mailbox of splitRecipientList(rawRecipient)) {
      const addrSpec = extractSenderAddress(mailbox);
      if (addrSpec === null) continue;
      const match = INBOX_ADDR_SPEC_RE.exec(addrSpec);
      const slug = match?.[1];
      if (slug === undefined) continue;
      if (allowedInboxSlugs !== undefined && !allowedInboxSlugs.has(slug)) {
        continue;
      }
      const alias = match?.[2] !== undefined ? match[2] : null;
      if (matched === null) {
        matched = { inboxSlug: slug, projectAlias: alias };
      } else if (
        matched.inboxSlug === slug &&
        matched.projectAlias === null &&
        alias !== null
      ) {
        matched = { inboxSlug: slug, projectAlias: alias };
      }
    }
  }

  return matched;
}

export function extractInboxSlugFromRecipients(
  to: string | readonly string[],
  allowedInboxSlugs?: ReadonlySet<string>,
): string | null {
  return (
    extractInboxRecipientFromRecipients(to, allowedInboxSlugs)?.inboxSlug ??
    null
  );
}

function parseSenderName(from: string): string {
  const trimmed = from.trim();
  const angleIdx = trimmed.indexOf("<");
  if (angleIdx > 0) {
    const display = trimmed
      .slice(0, angleIdx)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (display.length > 0) return display;
  }
  return trimmed.replace(/[<>]/g, "");
}

const RAW_HTML_BLOCK_TAGS = new Set([
  "iframe",
  "math",
  "noscript",
  "script",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
]);

const FOREIGN_RAW_HTML_TAGS = new Set(["math", "svg"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 || code === 58;
}

function isAttrNameChar(code: number): boolean {
  return (
    isAttrNameStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 46
  );
}

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function matchHtmlCommentEnd(input: string, start: number): number | null {
  if (!input.startsWith("<!--", start)) return null;
  const closeIdx = input.indexOf("-->", start + 4);
  return closeIdx === -1 ? input.length : closeIdx + 3;
}

function matchHtmlCloseTagEnd(input: string, start: number): number | null {
  if (input[start] !== "<" || input[start + 1] !== "/") return null;
  if (!isAsciiLetter(input.charCodeAt(start + 2))) return null;
  let i = start + 3;
  while (i < input.length && isTagNameChar(input.charCodeAt(i))) {
    i += 1;
  }
  while (i < input.length && isHtmlSpace(input[i])) {
    i += 1;
  }
  return input[i] === ">" ? i + 1 : null;
}

interface MatchedHtmlOpenTag {
  readonly end: number;
  readonly tagName: string;
  readonly selfClosing: boolean;
}

function matchHtmlOpenTag(
  input: string,
  start: number,
): MatchedHtmlOpenTag | null {
  if (input[start] !== "<") return null;
  if (!isAsciiLetter(input.charCodeAt(start + 1))) return null;
  let i = start + 2;
  while (i < input.length && isTagNameChar(input.charCodeAt(i))) {
    i += 1;
  }
  const tagName = toAsciiLowerCase(input.slice(start + 1, i));
  let needsSeparator = true;

  while (i < input.length) {
    const ch = input[i];
    if (ch === ">") {
      return { end: i + 1, tagName, selfClosing: false };
    }
    if (ch === "/" && input[i + 1] === ">") {
      return { end: i + 2, tagName, selfClosing: true };
    }
    if (isHtmlSpace(ch) || ch === "/") {
      needsSeparator = false;
      i += 1;
      continue;
    }
    if (needsSeparator || !isAttrNameStart(input.charCodeAt(i))) {
      return null;
    }
    i += 1;
    while (i < input.length && isAttrNameChar(input.charCodeAt(i))) {
      i += 1;
    }
    let afterName = i;
    while (afterName < input.length && isHtmlSpace(input[afterName])) {
      afterName += 1;
    }
    if (input[afterName] !== "=") {
      const hadWhitespace = afterName > i;
      i = afterName;
      needsSeparator = !hadWhitespace;
      continue;
    }
    i = afterName + 1;
    while (i < input.length && isHtmlSpace(input[i])) {
      i += 1;
    }
    const quote = input[i];
    if (quote === '"' || quote === "'") {
      const closeQuote = input.indexOf(quote, i + 1);
      if (closeQuote === -1) return null;
      i = closeQuote + 1;
      needsSeparator = false;
      continue;
    }
    let valEnd = i;
    while (valEnd < input.length) {
      const vch = input[valEnd];
      if (
        isHtmlSpace(vch) ||
        vch === ">" ||
        vch === "<" ||
        vch === '"' ||
        vch === "'"
      ) {
        break;
      }
      valEnd += 1;
    }
    if (valEnd === i) return null;
    i = valEnd;
    needsSeparator = true;
  }
  return null;
}

function findClosingRawElementEnd(
  input: string,
  from: number,
  tagName: string,
): number | null {
  const lowerTail = toAsciiLowerCase(input.slice(from));
  const needle = `</${tagName}`;
  let pos = 0;
  while (pos < lowerTail.length) {
    const idx = lowerTail.indexOf(needle, pos);
    if (idx === -1) return null;
    let end = idx + needle.length;
    while (end < lowerTail.length && isHtmlSpace(lowerTail[end])) {
      end += 1;
    }
    if (lowerTail[end] === ">") {
      return from + end + 1;
    }
    pos = idx + needle.length;
  }
  return null;
}

function isUnclosedSensitiveRawTag(openTag: MatchedHtmlOpenTag): boolean {
  return (
    RAW_HTML_BLOCK_TAGS.has(openTag.tagName) &&
    !(openTag.selfClosing && FOREIGN_RAW_HTML_TAGS.has(openTag.tagName))
  );
}

function stripUnclosedRawOpenTagsOnce(html: string): string {
  let out = "";
  let i = 0;
  let lastCopied = 0;

  while (i < html.length) {
    if (html[i] !== "<") {
      i += 1;
      continue;
    }
    const commentEnd = matchHtmlCommentEnd(html, i);
    if (commentEnd !== null) {
      i = commentEnd;
      continue;
    }
    const closeEnd = matchHtmlCloseTagEnd(html, i);
    if (closeEnd !== null) {
      i = closeEnd;
      continue;
    }
    const openTag = matchHtmlOpenTag(html, i);
    if (openTag === null) {
      i += 1;
      continue;
    }
    if (isUnclosedSensitiveRawTag(openTag)) {
      const closingEnd = findClosingRawElementEnd(
        html,
        openTag.end,
        openTag.tagName,
      );
      if (closingEnd !== null) {
        i = closingEnd;
        continue;
      }
      out += html.slice(lastCopied, i);
      lastCopied = openTag.end;
      i = openTag.end;
      continue;
    }
    i = openTag.end;
  }

  if (lastCopied === 0) return html;
  return out + html.slice(lastCopied);
}

function stripUnclosedRawOpenTags(html: string): string {
  let current = html;
  while (true) {
    const next = stripUnclosedRawOpenTagsOnce(current);
    if (next === current) return current;
    current = next;
  }
}

function hasAncestorTag(
  node: { readonly parentElement?: unknown },
  tags: ReadonlySet<string>,
): boolean {
  let current: unknown = node.parentElement;
  while (
    current !== null &&
    current !== undefined &&
    typeof current === "object"
  ) {
    const tagName = Reflect.get(current, "tagName");
    if (typeof tagName === "string" && tags.has(toAsciiLowerCase(tagName))) {
      return true;
    }
    current = Reflect.get(current, "parentElement");
  }
  return false;
}

function formatCodeFence(rawCode: string): string {
  const normalized = rawCode.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  if (normalized.length === 0) return "";
  let fence = "```";
  while (normalized.includes(fence)) {
    fence += "`";
  }
  return `${fence}\n${normalized}\n${fence}`;
}

function encodeUnsafeDestinationChars(url: string): string {
  let out = "";
  let lastCopied = 0;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      code === 0x3c ||
      code === 0x3e ||
      code === 0x5c
    ) {
      out += url.slice(lastCopied, i);
      out += `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
      lastCopied = i + 1;
    }
  }
  return lastCopied === 0 ? url : out + url.slice(lastCopied);
}

export function escapeMarkdownImageDestination(url: string): string {
  return encodeUnsafeDestinationChars(url).replace(
    /[()]|&(?:#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[a-zA-Z][a-zA-Z0-9]{1,31};)/g,
    (match) => `\\${match}`,
  );
}

function resolveSafeImageHttpUrl(
  rawHref: string | null,
  baseUrl?: string,
): string | null {
  if (rawHref === null) return null;
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return null;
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

function resolveSafeInlineHref(
  rawHref: string | null,
  baseUrl?: string,
): string | null {
  const safe = resolveSafeImageHttpUrl(rawHref, baseUrl);
  if (safe === null) return null;
  return safe.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

interface DomNodeLike {
  readonly nodeType?: number;
  readonly nodeValue?: string | null;
  readonly textContent?: string | null;
  readonly tagName?: string;
  readonly parentNode?: DomNodeLike | null;
  readonly childNodes?: Iterable<DomNodeLike>;
  getAttribute?(name: string): string | null;
  querySelectorAll?(selector: string): Iterable<DomNodeLike>;
}

export interface HtmlImageCandidateSnapshot {
  readonly pictureSourceUrls: readonly string[];
  readonly nativeSrcset: string | null;
  readonly lazySrcsetUrls: readonly string[];
  readonly fallbackAttrs: readonly string[];
  readonly imgSrc: string | null;
}

export interface HtmlImageSelectionOptions {
  readonly canResolveImageSrc?: (rawSrc: string) => boolean;
  readonly resolveImageSrc?: (rawSrc: string) => string | null;
}

export interface HtmlImageSelectionResult {
  readonly resolvedSrc: string | null;
  readonly fromNativeImplicitSrc: boolean;
  readonly nativeSrcsetEligibleUrls: readonly string[];
  readonly hasCidCandidate: boolean;
}

export interface HtmlToCleanMarkdownOptions {
  readonly resolveImageSrc?: (rawSrc: string) => string | null;
  readonly canResolveImageSrc?: (rawSrc: string) => boolean;
  readonly onImageSnapshot?: (snapshot: HtmlImageCandidateSnapshot) => void;
  readonly legacyImageRendering?: boolean | undefined;
  readonly escapeLiteralHtml?: boolean | undefined;
}

function escapeMarkdownLiteralText(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+\-.!<>~|])/g, "\\$1");
}

function countTrailingBackslashes(text: string, endExclusive: number): number {
  let count = 0;
  for (let i = endExclusive - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count;
}

function appendInlineMarkdown(
  acc: string,
  piece: string,
  escapeLiteralHtml = false,
): string {
  if (piece.length === 0) return acc;
  if (
    escapeLiteralHtml &&
    acc.endsWith("<") &&
    piece.startsWith("!") &&
    !piece.startsWith("![")
  ) {
    return `${acc}\\!${piece.slice(1)}`;
  }
  if (
    piece.startsWith("[") &&
    acc.endsWith("!") &&
    countTrailingBackslashes(acc, acc.length - 1) % 2 === 0
  ) {
    return `${acc.slice(0, -1)}\\!${piece}`;
  }
  return `${acc}${piece}`;
}

const BLOCK_START_HTML_OPENER_RE =
  /^((?:(?:[-*+]|\d+[.)])[ \t]+)*)<(?=(?:\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]|$)|\?))/;

function escapeLeadingMarkdownBlockStart(
  block: string,
  escapeLiteralHtml: boolean,
): string {
  let out = block.startsWith(">") ? `\\${block}` : block;
  if (escapeLiteralHtml) {
    out = out.replace(BLOCK_START_HTML_OPENER_RE, "$1\\<");
  }
  return out;
}

function escapeHtmlTextNodeForMarkdown(
  text: string,
  insideLink: boolean,
  escapeLiteralHtml = false,
): string {
  const escapedBackslashes = escapeLiteralHtml
    ? text.replace(
        /(\\+)(?=[[\]`~>]|!$|$)/g,
        (slashes) => `${slashes}${slashes}`,
      )
    : text.replace(
        /(\\+)(?=[[\]`~]|!$|$)/g,
        (slashes) => `${slashes}${slashes}`,
      );
  let escaped = insideLink
    ? escapedBackslashes.replace(/([[\]`~])/g, "\\$1")
    : escapedBackslashes.replace(/([[`~])/g, "\\$1");
  if (escapeLiteralHtml) {
    escaped = escaped.replace(/>/g, "\\>").replace(/<(?=!)/g, "<\\");
  }
  return escaped;
}

function renderInlineChildrenMarkdown(
  children: readonly DomNodeLike[],
  baseUrl: string | undefined,
  insideLink: boolean,
  options: HtmlToCleanMarkdownOptions | undefined,
): string {
  if (options?.legacyImageRendering === true) {
    return children
      .map((child) => renderInlineMarkdown(child, baseUrl, insideLink, options))
      .join("");
  }
  const escapeLiteralHtml = options?.escapeLiteralHtml === true;
  let out = "";
  let i = 0;
  while (i < children.length) {
    const child = children[i];
    if (child === undefined) {
      i += 1;
      continue;
    }
    if (child.nodeType === 3) {
      let text = child.nodeValue ?? "";
      let j = i + 1;
      while (j < children.length && children[j]?.nodeType === 3) {
        text += children[j]?.nodeValue ?? "";
        j += 1;
      }
      out = appendInlineMarkdown(
        out,
        escapeHtmlTextNodeForMarkdown(text, insideLink, escapeLiteralHtml),
        escapeLiteralHtml,
      );
      i = j;
      continue;
    }
    out = appendInlineMarkdown(
      out,
      renderInlineMarkdown(child, baseUrl, insideLink, options),
      escapeLiteralHtml,
    );
    i += 1;
  }
  return out;
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

const SRCSET_NON_NEGATIVE_INT_RE = /^[0-9]+$/;
const SRCSET_VALID_FLOAT_RE =
  /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export interface ParsedSrcsetCandidate {
  readonly url: string;
  readonly unit: "w" | "x" | "none";
  readonly value: number;
  readonly descriptors: readonly string[];
  readonly index: number;
}

/** Parses valid srcset candidates per WHATWG §4.8.4.2.1, discarding candidates with invalid or conflicting descriptors. */
export function parseValidSrcsetCandidates(
  rawSrcset: string | null,
): readonly ParsedSrcsetCandidate[] {
  if (rawSrcset === null) return [];
  const input = rawSrcset;
  if (input.length === 0) return [];
  const parsed: ParsedSrcsetCandidate[] = [];
  let i = 0;
  let idx = 0;
  while (i < input.length) {
    while (
      i < input.length &&
      (input[i] === "," || isAsciiWhitespace(input[i]))
    ) {
      i += 1;
    }
    if (i >= input.length) break;
    const urlStart = i;
    while (i < input.length && !isAsciiWhitespace(input[i])) {
      i += 1;
    }
    let url = input.slice(urlStart, i);
    const descriptors: string[] = [];
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url.length === 0) continue;
    } else {
      while (i < input.length && isAsciiWhitespace(input[i])) {
        i += 1;
      }
      let currentDescriptor = "";
      let state: "in_descriptor" | "in_parens" | "after_descriptor" =
        "in_descriptor";
      while (true) {
        const ch = i < input.length ? input[i] : undefined;
        switch (state) {
          case "in_descriptor":
            if (isAsciiWhitespace(ch)) {
              if (currentDescriptor.length > 0) {
                descriptors.push(currentDescriptor);
                currentDescriptor = "";
                state = "after_descriptor";
              }
              i += 1;
            } else if (ch === ",") {
              i += 1;
              if (currentDescriptor.length > 0) {
                descriptors.push(currentDescriptor);
              }
              state = "after_descriptor";
              currentDescriptor = "";
              break;
            } else if (ch === "(") {
              currentDescriptor += ch;
              state = "in_parens";
              i += 1;
            } else if (ch === undefined) {
              if (currentDescriptor.length > 0) {
                descriptors.push(currentDescriptor);
              }
              break;
            } else {
              currentDescriptor += ch;
              i += 1;
            }
            if (ch === "," || ch === undefined) {
              break;
            }
            continue;
          case "in_parens":
            if (ch === ")") {
              currentDescriptor += ch;
              state = "in_descriptor";
              i += 1;
              continue;
            }
            if (ch === undefined) {
              if (currentDescriptor.length > 0) {
                descriptors.push(currentDescriptor);
              }
              break;
            }
            currentDescriptor += ch;
            i += 1;
            continue;
          case "after_descriptor":
            if (isAsciiWhitespace(ch)) {
              i += 1;
              continue;
            }
            if (ch === undefined) {
              break;
            }
            state = "in_descriptor";
            continue;
          default: {
            const unhandled: never = state;
            return unhandled;
          }
        }
        break;
      }
    }

    let error = false;
    let width: number | null = null;
    let density: number | null = null;
    let futureCompatH: number | null = null;

    for (const token of descriptors) {
      const last = token[token.length - 1];
      const body = token.slice(0, -1);
      if (last === "w") {
        if (
          width !== null ||
          density !== null ||
          !SRCSET_NON_NEGATIVE_INT_RE.test(body)
        ) {
          error = true;
          break;
        }
        const num = Number.parseInt(body, 10);
        if (!Number.isFinite(num) || num <= 0) {
          error = true;
          break;
        }
        width = num;
      } else if (last === "x") {
        if (
          width !== null ||
          density !== null ||
          futureCompatH !== null ||
          !SRCSET_VALID_FLOAT_RE.test(body)
        ) {
          error = true;
          break;
        }
        const num = Number.parseFloat(body);
        if (!Number.isFinite(num) || num < 0) {
          error = true;
          break;
        }
        density = num === 0 ? 0 : num;
      } else if (last === "h") {
        if (
          futureCompatH !== null ||
          density !== null ||
          !SRCSET_NON_NEGATIVE_INT_RE.test(body)
        ) {
          error = true;
          break;
        }
        const num = Number.parseInt(body, 10);
        if (!Number.isFinite(num) || num <= 0) {
          error = true;
          break;
        }
        futureCompatH = num;
      } else {
        error = true;
        break;
      }
    }

    if (futureCompatH !== null && width === null) {
      error = true;
    }
    if (error || url.length === 0) {
      continue;
    }

    const unit: "w" | "x" | "none" =
      width !== null ? "w" : density !== null ? "x" : "none";
    const value = width ?? density ?? 1;
    parsed.push({ url, unit, value, descriptors, index: idx });
    idx += 1;
  }
  return parsed;
}

/** Parses a srcset attribute per WHATWG §4.8.4.2.1 and §4.8.4.3.8, ranking an optional img src as implicit 1x only when eligible srcset candidates exist without a width or 1x descriptor. */
export function parseRankedSrcsetUrls(
  rawSrcset: string | null,
  defaultSrc?: string | null,
  isCandidateEligible?: (rawUrl: string) => boolean,
): readonly string[] {
  const allValid = parseValidSrcsetCandidates(rawSrcset);
  const parsed =
    isCandidateEligible !== undefined
      ? allValid.filter((c) => isCandidateEligible(c.url))
      : [...allValid];
  if (parsed.length === 0) return [];
  const hasWidth = parsed.some((c) => c.unit === "w");
  const hasSrcsetWidth = allValid.some((c) => c.unit === "w");
  const hasSrcset1x = allValid.some(
    (c) => (c.unit === "x" && c.value === 1) || c.unit === "none",
  );
  const trimmedDefault = defaultSrc?.trim() ?? "";
  if (
    !hasSrcsetWidth &&
    !hasSrcset1x &&
    trimmedDefault.length > 0 &&
    (isCandidateEligible === undefined || isCandidateEligible(trimmedDefault))
  ) {
    parsed.push({
      url: trimmedDefault,
      unit: "x",
      value: 1,
      descriptors: ["1x"],
      index: parsed.length,
    });
  }
  const scoreOf = (c: ParsedSrcsetCandidate): number => {
    switch (c.unit) {
      case "w":
        return c.value;
      case "x":
        return c.value * 1000;
      case "none":
        return hasWidth ? 1 : 1000;
      default: {
        const exhaustive: never = c.unit;
        return exhaustive;
      }
    }
  };
  parsed.sort((a, b) => scoreOf(b) - scoreOf(a) || a.index - b.index);
  return parsed.map((c) => c.url);
}

function extractImageCandidateSnapshot(
  node: DomNodeLike,
): HtmlImageCandidateSnapshot {
  if (typeof node.getAttribute !== "function") {
    return {
      pictureSourceUrls: [],
      nativeSrcset: null,
      lazySrcsetUrls: [],
      fallbackAttrs: [],
      imgSrc: null,
    };
  }
  const pictureSourceUrls: string[] = [];
  const parent = node.parentNode;
  if (
    parent !== null &&
    parent !== undefined &&
    typeof parent.tagName === "string" &&
    toAsciiLowerCase(parent.tagName) === "picture" &&
    parent.childNodes !== undefined
  ) {
    for (const sibling of parent.childNodes) {
      if (
        typeof sibling.tagName === "string" &&
        toAsciiLowerCase(sibling.tagName) === "source" &&
        typeof sibling.getAttribute === "function"
      ) {
        const typeAttr = (sibling.getAttribute("type") ?? "").toLowerCase();
        if (typeAttr.includes("svg")) continue;
        for (const attr of ["srcset", "data-srcset", "data-lazy-srcset"]) {
          for (const u of parseRankedSrcsetUrls(sibling.getAttribute(attr))) {
            const val = u.trim();
            if (val.length > 0) {
              pictureSourceUrls.push(val);
            }
          }
        }
      }
    }
  }

  const nativeSrcset = node.getAttribute("srcset");
  const lazySrcsetUrls: string[] = [];
  for (const attr of ["data-srcset", "data-lazy-srcset"]) {
    for (const u of parseRankedSrcsetUrls(node.getAttribute(attr))) {
      const val = u.trim();
      if (val.length > 0) {
        lazySrcsetUrls.push(val);
      }
    }
  }

  const fallbackAttrs: string[] = [];
  for (const attr of [
    "data-src",
    "data-original",
    "data-lazy-src",
    "src",
  ] as const) {
    const val = node.getAttribute(attr)?.trim();
    if (val !== undefined && val.length > 0) {
      fallbackAttrs.push(val);
    }
  }

  return {
    pictureSourceUrls,
    nativeSrcset,
    lazySrcsetUrls,
    fallbackAttrs,
    imgSrc: node.getAttribute("src"),
  };
}

/** Evaluates ranked image candidates for a single img snapshot using the same rules as HTML conversion. */
export function selectHtmlImageFromSnapshot(
  snapshot: HtmlImageCandidateSnapshot,
  baseUrl?: string,
  options?: HtmlImageSelectionOptions,
): HtmlImageSelectionResult {
  const candidates: Array<{
    readonly url: string;
    readonly fromNativeImplicitSrc: boolean;
  }> = [];
  const seen = new Set<string>();
  let hasCidCandidate = false;

  const noteRawCandidate = (raw: string | null | undefined) => {
    const val = raw?.trim();
    if (val !== undefined && /^cid:/i.test(val)) {
      hasCidCandidate = true;
    }
  };
  const pushUnique = (
    raw: string | null | undefined,
    fromNativeImplicitSrc = false,
  ) => {
    const val = raw?.trim();
    if (val !== undefined && val.length > 0 && !seen.has(val)) {
      seen.add(val);
      candidates.push({ url: val, fromNativeImplicitSrc });
    }
  };

  for (const u of snapshot.pictureSourceUrls) {
    noteRawCandidate(u);
    pushUnique(u);
  }

  const isEligibleNativeSrcsetCandidate = (rawUrl: string): boolean =>
    options?.canResolveImageSrc?.(rawUrl) === true ||
    resolveSafeImageHttpUrl(rawUrl, baseUrl) !== null;

  const nativeAllValid = parseValidSrcsetCandidates(snapshot.nativeSrcset);
  for (const candidate of nativeAllValid) {
    noteRawCandidate(candidate.url);
  }
  const nativeSrcsetEligibleUrls = parseRankedSrcsetUrls(
    snapshot.nativeSrcset,
    undefined,
    isEligibleNativeSrcsetCandidate,
  );
  const nativeEligibleUrlSet = new Set<string>(nativeSrcsetEligibleUrls);
  const trimmedImgSrc = snapshot.imgSrc?.trim() ?? "";
  for (const u of parseRankedSrcsetUrls(
    snapshot.nativeSrcset,
    snapshot.imgSrc ?? undefined,
    isEligibleNativeSrcsetCandidate,
  )) {
    noteRawCandidate(u);
    const isImplicitSrc =
      trimmedImgSrc.length > 0 &&
      u === trimmedImgSrc &&
      !nativeEligibleUrlSet.has(u);
    pushUnique(u, isImplicitSrc);
  }

  for (const u of snapshot.lazySrcsetUrls) {
    noteRawCandidate(u);
    pushUnique(u);
  }
  for (const val of snapshot.fallbackAttrs) {
    noteRawCandidate(val);
    pushUnique(val);
  }

  for (const candidate of candidates) {
    const customResolved = options?.resolveImageSrc?.(candidate.url) ?? null;
    const resolved =
      customResolved !== null
        ? customResolved
        : resolveSafeImageHttpUrl(candidate.url, baseUrl);
    if (resolved !== null) {
      return {
        resolvedSrc: resolved,
        fromNativeImplicitSrc: candidate.fromNativeImplicitSrc,
        nativeSrcsetEligibleUrls,
        hasCidCandidate,
      };
    }
  }

  return {
    resolvedSrc: null,
    fromNativeImplicitSrc: false,
    nativeSrcsetEligibleUrls,
    hasCidCandidate,
  };
}

/** Returns true when HTML contains any rendered img candidate referencing a cid: URI after HTML entity decoding. */
export function htmlHasCidImageReference(
  rawHtml: string | null | undefined,
): boolean {
  if (rawHtml === null || rawHtml === undefined || !/<img\b/i.test(rawHtml)) {
    return false;
  }
  let found = false;
  htmlToCleanMarkdown(rawHtml, undefined, {
    onImageSnapshot: (snapshot) => {
      if (!found && selectHtmlImageFromSnapshot(snapshot).hasCidCandidate) {
        found = true;
      }
    },
  });
  return found;
}

function escapeMarkdownImageAlt(rawAlt: string): string {
  return rawAlt
    .replace(/\\/g, "\\\\")
    .replace(/([[\]`>])/g, "\\$1")
    .replace(/<(?=!)/g, "<\\");
}

function formatMarkdownImage(
  node: DomNodeLike,
  baseUrl?: string,
  options?: HtmlToCleanMarkdownOptions,
): string {
  if (typeof node.getAttribute !== "function") return "";
  if (options?.legacyImageRendering === true) {
    const safeSrc = resolveSafeInlineHref(node.getAttribute("src"), baseUrl);
    if (safeSrc === null) return "";
    const alt = (node.getAttribute("alt") ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/([[\]])/g, "\\$1");
    return `![${alt}](${safeSrc})`;
  }
  const snapshot = extractImageCandidateSnapshot(node);
  options?.onImageSnapshot?.(snapshot);
  const { resolvedSrc: safeSrc, hasCidCandidate } = selectHtmlImageFromSnapshot(
    snapshot,
    baseUrl,
    options,
  );
  const rawAlt = (node.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
  const alt = escapeMarkdownImageAlt(rawAlt);
  if (safeSrc === null) {
    if (rawAlt.length > 0 && hasCidCandidate) {
      return escapeMarkdownLiteralText(rawAlt);
    }
    return "";
  }
  return `![${alt}](${escapeMarkdownImageDestination(safeSrc)})`;
}

function renderInlineMarkdown(
  node: DomNodeLike,
  baseUrl?: string,
  insideLink = false,
  options?: HtmlToCleanMarkdownOptions,
): string {
  if (node.nodeType === 3) {
    const text = node.nodeValue ?? "";
    if (options?.legacyImageRendering === true) {
      return insideLink ? text.replace(/([[\]])/g, "\\$1") : text;
    }
    return escapeHtmlTextNodeForMarkdown(
      text,
      insideLink,
      options?.escapeLiteralHtml === true,
    );
  }
  const tag =
    typeof node.tagName === "string" ? toAsciiLowerCase(node.tagName) : "";
  if (tag === "br") {
    return " ";
  }
  if (tag === "img") {
    return formatMarkdownImage(node, baseUrl, options);
  }
  const children = node.childNodes ? Array.from(node.childNodes) : [];
  if (tag === "a" && typeof node.getAttribute === "function") {
    const inner = renderInlineChildrenMarkdown(
      children,
      baseUrl,
      true,
      options,
    );
    const label = inner.replace(/\s+/g, " ").trim();
    if (label.length === 0) return "";
    const safeHref = resolveSafeInlineHref(node.getAttribute("href"), baseUrl);
    if (safeHref === null) {
      return renderInlineChildrenMarkdown(children, baseUrl, false, options)
        .replace(/\s+/g, " ")
        .trim();
    }
    return `[${label}](${safeHref})`;
  }
  const rendered = renderInlineChildrenMarkdown(
    children,
    baseUrl,
    insideLink,
    options,
  );
  if (
    options?.legacyImageRendering !== true &&
    (BLOCK_CONTAINER_TAGS.has(tag) || STRUCTURED_BLOCK_TAGS.has(tag))
  ) {
    return ` ${rendered} `;
  }
  return rendered;
}

function renderInlineBlockText(
  node: DomNodeLike,
  baseUrl?: string,
  options?: HtmlToCleanMarkdownOptions,
): string {
  const rendered = renderInlineMarkdown(node, baseUrl, false, options)
    .replace(/\s+/g, " ")
    .trim();
  if (options?.legacyImageRendering === true) {
    return rendered;
  }
  return escapeLeadingMarkdownBlockStart(
    rendered,
    options?.escapeLiteralHtml === true,
  );
}

function formatMarkdownTable(
  tableNode: DomNodeLike,
  baseUrl?: string,
  options?: HtmlToCleanMarkdownOptions,
): string {
  if (typeof tableNode.querySelectorAll !== "function") return "";
  const rows: string[][] = [];
  for (const tr of tableNode.querySelectorAll("tr")) {
    if (typeof tr.querySelectorAll !== "function") continue;
    const cells: string[] = [];
    for (const cell of tr.querySelectorAll("th, td")) {
      const text = renderInlineBlockText(cell, baseUrl, options).replace(
        /\|/g,
        "\\|",
      );
      cells.push(text);
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  const firstRow = rows[0];
  if (firstRow === undefined) return "";
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (colCount === 0) return "";
  const pad = (row: readonly string[]) =>
    Array.from({ length: colCount }, (_, idx) => row[idx] ?? "");
  const header = `| ${pad(firstRow).join(" | ")} |`;
  const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map((row) => `| ${pad(row).join(" | ")} |`);
  return [header, separator, ...body].join("\n");
}

const OPAQUE_CONTAINER_TAGS = new Set(["pre", "table"]);
const INLINE_IMAGE_ANCESTOR_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "blockquote",
  "pre",
  "table",
  "figcaption",
]);

const STRUCTURED_BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "blockquote",
  "pre",
  "table",
  "figcaption",
]);

const BLOCK_CONTAINER_TAGS = new Set([
  "body",
  "div",
  "section",
  "article",
  "main",
  "aside",
  "header",
  "footer",
  "nav",
  "figure",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "details",
  "summary",
  "address",
  "form",
  "fieldset",
  "hgroup",
  "center",
  "dialog",
  "search",
]);

function hasBlockElementDescendant(node: DomNodeLike): boolean {
  const children = node.childNodes ? Array.from(node.childNodes) : [];
  for (const child of children) {
    if (child.nodeType !== 1 || typeof child.tagName !== "string") continue;
    const tag = toAsciiLowerCase(child.tagName);
    if (
      STRUCTURED_BLOCK_TAGS.has(tag) ||
      BLOCK_CONTAINER_TAGS.has(tag) ||
      tag === "hr"
    ) {
      return true;
    }
    if (hasBlockElementDescendant(child)) {
      return true;
    }
  }
  return false;
}

function collectHtmlMarkdownBlocks(
  parent: DomNodeLike,
  blocks: string[],
  baseUrl?: string,
  options?: HtmlToCleanMarkdownOptions,
): void {
  const escapeLiteralHtml = options?.escapeLiteralHtml === true;
  const inlineParts: string[] = [];
  const flushInline = () => {
    if (inlineParts.length === 0) return;
    const text = escapeLeadingMarkdownBlockStart(
      inlineParts
        .reduce(
          (acc, part) => appendInlineMarkdown(acc, part, escapeLiteralHtml),
          "",
        )
        .replace(/\s+/g, " ")
        .trim(),
      escapeLiteralHtml,
    );
    inlineParts.length = 0;
    if (text.length > 0) {
      blocks.push(text);
    }
  };

  const children = parent.childNodes ? Array.from(parent.childNodes) : [];
  for (let childIdx = 0; childIdx < children.length; childIdx += 1) {
    const child = children[childIdx];
    if (child === undefined) continue;
    if (child.nodeType === 3) {
      let text = child.nodeValue ?? "";
      while (
        childIdx + 1 < children.length &&
        children[childIdx + 1]?.nodeType === 3
      ) {
        childIdx += 1;
        text += children[childIdx]?.nodeValue ?? "";
      }
      inlineParts.push(
        escapeHtmlTextNodeForMarkdown(text, false, escapeLiteralHtml),
      );
      continue;
    }
    if (child.nodeType !== 1 || typeof child.tagName !== "string") {
      continue;
    }
    const tag = toAsciiLowerCase(child.tagName);
    if (tag === "hr") {
      flushInline();
      continue;
    }
    if (tag === "pre") {
      flushInline();
      const fenced = formatCodeFence(child.textContent ?? "");
      if (fenced.length > 0) blocks.push(fenced);
      if (typeof child.querySelectorAll === "function") {
        for (const img of child.querySelectorAll("img")) {
          const imageMd = formatMarkdownImage(img, baseUrl, options);
          if (imageMd.length > 0) blocks.push(imageMd);
        }
      }
      continue;
    }
    if (tag === "table") {
      flushInline();
      const tableMd = formatMarkdownTable(child, baseUrl, options);
      if (tableMd.length > 0) blocks.push(tableMd);
      continue;
    }
    if (
      tag === "h1" ||
      tag === "h2" ||
      tag === "h3" ||
      tag === "h4" ||
      tag === "h5" ||
      tag === "h6"
    ) {
      flushInline();
      const raw = renderInlineBlockText(child, baseUrl, options);
      if (raw.length === 0) continue;
      if (tag === "h1") blocks.push(`# ${raw}`);
      else if (tag === "h2") blocks.push(`## ${raw}`);
      else blocks.push(`### ${raw}`);
      continue;
    }
    if (tag === "p" || tag === "figcaption") {
      flushInline();
      const raw = renderInlineBlockText(child, baseUrl, options);
      if (raw.length > 0) blocks.push(raw);
      continue;
    }
    if (tag === "blockquote") {
      flushInline();
      if (hasBlockElementDescendant(child)) {
        const innerBlocks: string[] = [];
        collectHtmlMarkdownBlocks(child, innerBlocks, baseUrl, options);
        for (const inner of innerBlocks) {
          blocks.push(
            inner
              .split("\n")
              .map((line) => (line.length > 0 ? `> ${line}` : ">"))
              .join("\n"),
          );
        }
      } else {
        const raw = renderInlineBlockText(child, baseUrl, options);
        if (raw.length > 0) blocks.push(`> ${raw}`);
      }
      continue;
    }
    if (tag === "li") {
      flushInline();
      if (hasBlockElementDescendant(child)) {
        const innerBlocks: string[] = [];
        collectHtmlMarkdownBlocks(child, innerBlocks, baseUrl, options);
        for (let idx = 0; idx < innerBlocks.length; idx += 1) {
          const inner = innerBlocks[idx];
          if (inner === undefined || inner.length === 0) continue;
          blocks.push(
            idx === 0 && !inner.startsWith("- ") ? `- ${inner}` : inner,
          );
        }
      } else {
        const raw = renderInlineBlockText(child, baseUrl, options);
        if (raw.length > 0) blocks.push(`- ${raw}`);
      }
      continue;
    }
    if (
      BLOCK_CONTAINER_TAGS.has(tag) ||
      (tag !== "a" && hasBlockElementDescendant(child))
    ) {
      flushInline();
      collectHtmlMarkdownBlocks(child, blocks, baseUrl, options);
      continue;
    }
    inlineParts.push(renderInlineMarkdown(child, baseUrl, false, options));
  }
  flushInline();
}

export function htmlToCleanMarkdown(
  html: string,
  baseUrl?: string,
  options?: HtmlToCleanMarkdownOptions,
): string {
  const safeInput = stripUnclosedRawOpenTags(html);
  const { document } = parseHTML(
    `<!doctype html><html><body>${safeInput}</body></html>`,
  );

  for (const selector of [
    "script",
    "style",
    "noscript",
    "iframe",
    "object",
    "embed",
    "applet",
    "svg",
    "math",
    "template",
    "textarea",
    "title",
    "img[width='0']",
    "img[height='0']",
    "img[width='1']",
    "img[height='1']",
  ]) {
    for (const el of document.querySelectorAll(selector)) {
      el.remove();
    }
  }

  const blocks: string[] = [];
  if (options?.legacyImageRendering === true) {
    const blockNodes = document.querySelectorAll(
      "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, table, figcaption, img",
    );
    if (blockNodes.length > 0) {
      for (const node of blockNodes) {
        if (hasAncestorTag(node, OPAQUE_CONTAINER_TAGS)) continue;
        const tag = toAsciiLowerCase(node.tagName);
        if (tag === "img") {
          if (hasAncestorTag(node, INLINE_IMAGE_ANCESTOR_TAGS)) continue;
          const imageMd = formatMarkdownImage(node, baseUrl, options);
          if (imageMd.length > 0) blocks.push(imageMd);
          continue;
        }
        if (tag === "pre") {
          const fenced = formatCodeFence(node.textContent ?? "");
          if (fenced.length > 0) blocks.push(fenced);
          continue;
        }
        if (tag === "table") {
          const tableMd = formatMarkdownTable(node, baseUrl, options);
          if (tableMd.length > 0) blocks.push(tableMd);
          continue;
        }
        const raw = renderInlineBlockText(node, baseUrl, options);
        if (raw.length === 0) continue;
        if (tag === "h1") blocks.push(`# ${raw}`);
        else if (tag === "h2") blocks.push(`## ${raw}`);
        else if (tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
          blocks.push(`### ${raw}`);
        } else if (tag === "blockquote") blocks.push(`> ${raw}`);
        else if (tag === "li") blocks.push(`- ${raw}`);
        else blocks.push(raw);
      }
    }
  } else if (document.body) {
    collectHtmlMarkdownBlocks(document.body, blocks, baseUrl, options);
  }

  if (blocks.length > 0) {
    return blocks.join("\n\n");
  }

  return document.body
    ? renderInlineBlockText(document.body, baseUrl, options)
    : "";
}

export function parseInboundNewsletter(
  payload: unknown,
  options?: {
    readonly allowedInboxSlugs?: ReadonlySet<string>;
  },
): ParsedNewsletterResult {
  const parsed = InboundNewsletterPayloadSchema.parse(payload);
  const recipient = extractInboxRecipientFromRecipients(
    parsed.to,
    options?.allowedInboxSlugs,
  );
  const inboxSlug = recipient?.inboxSlug ?? null;
  const projectAlias = recipient?.projectAlias ?? null;
  const author = parseSenderName(parsed.from);

  const hasHtml = Boolean(parsed.html && parsed.html.trim().length > 0);
  const markdownBody = hasHtml
    ? htmlToCleanMarkdown(parsed.html ?? "", parsed.canonicalUrl ?? undefined)
    : (parsed.text ?? "").trim();

  const messageId = parsed.messageId?.trim();
  const identityBody =
    messageId && messageId.length > 0
      ? ""
      : hasHtml
        ? htmlToCleanMarkdown(parsed.html ?? "", undefined, {
            legacyImageRendering: true,
          })
        : markdownBody;

  const stableKey =
    messageId ||
    createHash("sha256")
      .update(
        `${parsed.from}\0${parsed.subject}\0${identityBody.slice(0, 500)}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);

  const batch: CanonicalImportBatch = {
    sourceKind: "newsletter",
    sourceName: `Newsletter: ${author}`,
    documents: [
      {
        externalId: `newsletter:${stableKey}`,
        kind: "newsletter",
        title: parsed.subject.trim(),
        author,
        canonicalUrl: parsed.canonicalUrl ?? null,
        asin: null,
        readingStatus: "inbox",
        brainStatus: "none",
        htmlContent: markdownBody.length > 0 ? markdownBody : null,
        contentFormat: "text",
        tags: ["newsletter"],
        highlights: [],
      },
    ],
  };

  return {
    inboxSlug,
    projectAlias,
    markdownBody,
    rawHtml: parsed.html && parsed.html.trim().length > 0 ? parsed.html : null,
    batch,
  };
}
