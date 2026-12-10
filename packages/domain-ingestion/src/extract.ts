import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { type Duplex, Transform } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";
import {
  type CommonMarkBlockquoteLineMarker,
  type CommonMarkImageOccurrence,
  normalizeCommonMarkReferenceImages,
  parseRankedSrcsetUrls,
  scanCommonMarkBlockquoteLineMarkers,
  scanCommonMarkCodeRanges,
  scanCommonMarkCodeRangesWithoutHtmlFlow,
  scanCommonMarkHtmlTokens,
  scanCommonMarkImageOccurrences,
  trimMarkdownEdges,
  verifyRehostImageBytes,
} from "@almetia/connectors";
import {
  formatMediaRef,
  MAX_MEDIA_BYTES,
  type MediaMime,
  parseMediaRef,
  RenderedFallbackJsonSchema,
  YOUTUBE_VIDEO_ID_RE,
  type YouTubeDocumentMetadata,
  YouTubeOEmbedResponseSchema,
} from "@almetia/schemas";
import { Defuddle } from "defuddle/node";
import { Context, Data, Effect, Layer } from "effect";
import { parseHTML } from "linkedom";
import {
  type CssDomDocument,
  type CssDomElement,
  mapLogicalInsetSides,
  type ParsedSvgStylesheet,
  parsePagePositionStylesheet,
  parsePageSvgStylesheets,
  resolveElementOverlayLayout,
  resolveInlineSvgMarkupInDocument,
  splitInlineCssDeclarations,
} from "./svg-css";
import {
  humanizeSvgAltText,
  isEligibleInlineSvgElement,
  MAX_RAW_SVG_BYTES,
  rasterizeInlineSvgToPng,
} from "./svg-raster";

export const MAX_FETCH_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_FETCH_REDIRECTS = 5;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

export type FetchStatus = "pending" | "fetching" | "ready" | "failed";
export type DocumentId = string;
export type RawUrl = string;
export type SafeUrl = string;
export type PageHtml = string;

export interface CacheUrl {
  readonly spaceId: string;
  readonly documentId: DocumentId;
  readonly url: string;
}

export type FetchSettled =
  | {
      readonly status: "ready";
      readonly documentId: DocumentId;
      readonly snapshotId: string;
    }
  | {
      readonly status: "failed";
      readonly documentId: DocumentId;
      readonly error: string;
      readonly attempts: number;
    };

export type FetchErrorCode =
  | "blocked_target"
  | "dns_lookup_failed"
  | "body_too_large"
  | "too_many_redirects"
  | "invalid_redirect"
  | "http_error"
  | "network_error"
  | "extract_error"
  | "stalled";

export class BlockedTarget extends Data.TaggedError("BlockedTarget")<{
  readonly url: string;
  readonly code: "blocked_target";
  readonly reason: string;
}> {}

export class FetchFailed extends Data.TaggedError("FetchFailed")<{
  readonly url: string;
  readonly code: FetchErrorCode;
  readonly reason: string;
  readonly retryable: boolean;
}> {}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>;

export interface PinnedSocketTarget {
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
  readonly address: string;
  readonly family: 4 | 6;
}

export type PinnedSocketConnectFn = (target: PinnedSocketTarget) => Duplex;

const STRIP_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "ref_url",
  "s",
]);

const YOUTUBE_PRIMARY_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const YOUTU_BE_HOSTS = new Set(["youtu.be", "www.youtu.be"]);

const YOUTUBE_NON_VIDEO_STRIP_PARAMS = new Set(["si", "feature", "pp"]);

export const YOUTUBE_OEMBED_ENDPOINT =
  "https://www.youtube.com/oembed" as const;

export type ParsedYouTubeUrl =
  | { readonly kind: "not_youtube" }
  | { readonly kind: "youtube_non_video" }
  | {
      readonly kind: "youtube_video";
      readonly videoId: string;
      readonly canonicalUrl: string;
    }
  | { readonly kind: "invalid_youtube_video"; readonly reason: string };

export function parseYouTubeVideoUrl(raw: string): ParsedYouTubeUrl {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { kind: "not_youtube" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "not_youtube" };
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  if (YOUTU_BE_HOSTS.has(host)) {
    if (segments.length !== 1) {
      return {
        kind: "invalid_youtube_video",
        reason: "Malformed youtu.be video URL",
      };
    }
    const videoId = segments[0] ?? "";
    if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) {
      return {
        kind: "invalid_youtube_video",
        reason: "Invalid YouTube video ID",
      };
    }
    return {
      kind: "youtube_video",
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  if (!YOUTUBE_PRIMARY_HOSTS.has(host)) {
    return { kind: "not_youtube" };
  }

  const head = (segments[0] ?? "").toLowerCase();
  if (head === "watch") {
    if (segments.length !== 1) {
      return {
        kind: "invalid_youtube_video",
        reason: "Malformed YouTube watch URL",
      };
    }
    const vParams = url.searchParams.getAll("v");
    const videoId = vParams[0] ?? "";
    if (vParams.length !== 1 || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
      return {
        kind: "invalid_youtube_video",
        reason: "Invalid YouTube video ID in watch?v=",
      };
    }
    return {
      kind: "youtube_video",
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  if (
    head === "shorts" ||
    head === "embed" ||
    head === "live" ||
    head === "v"
  ) {
    const videoId = segments[1] ?? "";
    if (segments.length !== 2 || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
      return {
        kind: "invalid_youtube_video",
        reason: `Invalid YouTube video ID in /${head}/`,
      };
    }
    return {
      kind: "youtube_video",
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  return { kind: "youtube_non_video" };
}

export function canonicalizeYouTubeUrl(raw: string): string | null {
  const parsed = parseYouTubeVideoUrl(raw);
  switch (parsed.kind) {
    case "youtube_video":
      return parsed.canonicalUrl;
    case "invalid_youtube_video":
      throw new Error(parsed.reason);
    case "youtube_non_video":
    case "not_youtube":
      return null;
    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}

export function buildYouTubeOEmbedUrl(canonicalVideoUrl: string): string {
  const parsed = parseYouTubeVideoUrl(canonicalVideoUrl);
  if (parsed.kind !== "youtube_video") {
    throw new Error("URL is not a valid YouTube video URL");
  }
  const endpoint = new URL(YOUTUBE_OEMBED_ENDPOINT);
  endpoint.searchParams.set("url", parsed.canonicalUrl);
  endpoint.searchParams.set("format", "json");
  return endpoint.toString();
}

function validateHttpsUrlOrNull(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export interface YouTubeOEmbedResult {
  readonly videoId: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly channelName: string | null;
  readonly channelUrl: string | null;
  readonly thumbnailUrl: string | null;
  readonly thumbnailWidth: number | null;
  readonly thumbnailHeight: number | null;
  readonly metadata: YouTubeDocumentMetadata;
}

export function parseYouTubeOEmbedJson(
  rawJson: string,
  videoId: string,
  canonicalUrl: string,
): YouTubeOEmbedResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    throw new Error("YouTube oEmbed response was not valid JSON");
  }
  const parsed = YouTubeOEmbedResponseSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error("YouTube oEmbed payload failed schema validation");
  }
  const channelName = parsed.data.author_name ?? null;
  const channelUrl = validateHttpsUrlOrNull(parsed.data.author_url);
  const thumbnailUrl = validateHttpsUrlOrNull(parsed.data.thumbnail_url);
  const thumbnailWidth =
    thumbnailUrl !== null ? (parsed.data.thumbnail_width ?? null) : null;
  const thumbnailHeight =
    thumbnailUrl !== null ? (parsed.data.thumbnail_height ?? null) : null;

  const metadata: YouTubeDocumentMetadata = {
    provider: "youtube",
    videoId,
    channelName,
    channelUrl,
    thumbnailUrl,
    thumbnailWidth,
    thumbnailHeight,
    hasTranscript: false,
  };

  return {
    videoId,
    canonicalUrl,
    title: parsed.data.title,
    channelName,
    channelUrl,
    thumbnailUrl,
    thumbnailWidth,
    thumbnailHeight,
    metadata,
  };
}

export async function fetchYouTubeOEmbed(
  rawVideoUrl: string,
  options?: GuardedResourceRequestOptions,
): Promise<YouTubeOEmbedResult> {
  const parsed = parseYouTubeVideoUrl(rawVideoUrl);
  if (parsed.kind !== "youtube_video") {
    throw new FetchFailed({
      url: rawVideoUrl,
      code: "blocked_target",
      reason:
        parsed.kind === "invalid_youtube_video"
          ? parsed.reason
          : "URL is not a YouTube video",
      retryable: false,
    });
  }
  const oembedUrl = buildYouTubeOEmbedUrl(parsed.canonicalUrl);
  const resource = await fetchGuardedResource(oembedUrl, {
    ...options,
    accept: "application/json",
    allowNotModified: false,
    maxRedirects: 2,
  });
  if (resource.status !== "ok") {
    throw new FetchFailed({
      url: oembedUrl,
      code: "http_error",
      reason: `HTTP ${String(resource.statusCode)}`,
      retryable: false,
    });
  }
  return parseYouTubeOEmbedJson(
    resource.body,
    parsed.videoId,
    parsed.canonicalUrl,
  );
}

function escapeOEmbedHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderYouTubeOEmbedSnapshot(oembed: YouTubeOEmbedResult): {
  readonly markdown: string;
  readonly sanitizedHtml: string;
  readonly wordCount: number;
  readonly contentHash: string;
} {
  const lines: string[] = [`# ${oembed.title}`];
  const htmlParts: string[] = [`<h1>${escapeOEmbedHtml(oembed.title)}</h1>`];
  if (oembed.channelName !== null) {
    lines.push(`Channel: ${oembed.channelName}`);
    htmlParts.push(`<p>Channel: ${escapeOEmbedHtml(oembed.channelName)}</p>`);
  }
  lines.push(`Watch on YouTube: ${oembed.canonicalUrl}`);
  htmlParts.push(
    `<p>Watch on YouTube: <a href="${escapeOEmbedHtml(oembed.canonicalUrl)}">${escapeOEmbedHtml(oembed.canonicalUrl)}</a></p>`,
  );
  const markdown = lines.join("\n\n");
  const sanitizedHtml = htmlParts.join("\n");
  const wordCount = markdown
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0).length;
  const contentHash = createHash("sha256")
    .update(markdown, "utf8")
    .digest("hex");
  return { markdown, sanitizedHtml, wordCount, contentHash };
}

export function canonicalizeUrl(raw: string): string {
  const ytCanonical = canonicalizeYouTubeUrl(raw);
  if (ytCanonical !== null) {
    return ytCanonical;
  }

  const url = new URL(raw.trim());
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  const isYouTubeHost = YOUTUBE_PRIMARY_HOSTS.has(url.hostname);
  for (const key of Array.from(url.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("utm_") ||
      STRIP_QUERY_PARAMS.has(lower) ||
      (isYouTubeHost && YOUTUBE_NON_VIDEO_STRIP_PARAMS.has(lower))
    ) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  while (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
  }
  return url.toString();
}

function parseIpv4(raw: string): number | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4(ip: number): boolean {
  const firstOctet = ip >>> 24;
  if (firstOctet === 0 || firstOctet === 10 || firstOctet === 127) return true;
  if (firstOctet >= 224) return true;
  if ((ip & 0xffc0_0000) >>> 0 === 0x6440_0000) return true;
  if ((ip & 0xfff0_0000) >>> 0 === 0xac10_0000) return true;
  const firstTwo = ip >>> 16;
  if (firstTwo === 0xa9fe || firstTwo === 0xc0a8) return true;
  return false;
}

function stripIpv6Decorations(raw: string): string {
  let text = raw.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) {
    text = text.slice(1, -1);
  }
  const zoneIdx = text.indexOf("%");
  if (zoneIdx >= 0) {
    text = text.slice(0, zoneIdx);
  }
  return text;
}

function parseHexGroup(part: string): number | null {
  if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
  return Number.parseInt(part, 16);
}

function expandIpv6Part(segment: string): number[] | null {
  if (segment.length === 0) return [];
  const rawParts = segment.split(":");
  const out: number[] = [];
  for (let idx = 0; idx < rawParts.length; idx += 1) {
    const part = rawParts[idx];
    if (part === undefined) return null;
    if (part.includes(".")) {
      if (idx !== rawParts.length - 1) return null;
      const ipv4 = parseIpv4(part);
      if (ipv4 === null) return null;
      out.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      const hex = parseHexGroup(part);
      if (hex === null) return null;
      out.push(hex);
    }
  }
  return out;
}

function parseIpv6(raw: string): readonly number[] | null {
  const text = stripIpv6Decorations(raw);
  if (!text.includes(":")) return null;

  const halves = text.split("::");
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const groups = expandIpv6Part(text);
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const leftRaw = halves[0] ?? "";
  const rightRaw = halves[1] ?? "";
  const left = expandIpv6Part(leftRaw);
  const right = expandIpv6Part(rightRaw);
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isBlockedIpv6(groups: readonly number[]): boolean {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const firstFiveZero =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0) return true;
  if (firstFiveZero && g5 === 0xffff) return true;
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    const embedded = ((g6 << 16) | g7) >>> 0;
    return isBlockedIpv4(embedded);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedIpAddress(address: string): boolean {
  const ipv4 = parseIpv4(address.trim());
  if (ipv4 !== null) {
    return isBlockedIpv4(ipv4);
  }
  const ipv6 = parseIpv6(address);
  if (ipv6 !== null) {
    return isBlockedIpv6(ipv6);
  }
  return true;
}

function validatedAddressKey(record: ResolvedAddress): string {
  const ipv4 = parseIpv4(record.address.trim());
  if (ipv4 !== null) {
    return `4:${String(ipv4)}`;
  }
  const ipv6 = parseIpv6(record.address);
  if (ipv6 !== null) {
    return `6:${ipv6.join(":")}`;
  }
  return `${String(record.family)}:${record.address.trim().toLowerCase()}`;
}

function normalizeBareHostname(rawHostname: string): string {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isBlockedHostname(hostname: string): boolean {
  if (hostname.length === 0) return true;
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

export async function defaultDnsLookup(
  hostname: string,
): Promise<readonly ResolvedAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

export function buildPinnedTlsConnectOptions(
  target: PinnedSocketTarget,
  socket: Duplex,
): tls.ConnectionOptions {
  const isIpLiteral = net.isIP(target.hostname) !== 0;
  return isIpLiteral
    ? { socket, host: target.hostname }
    : { socket, servername: target.hostname };
}

function defaultPinnedConnect(target: PinnedSocketTarget): Duplex {
  const socket = net.connect({
    host: target.address,
    port: target.port,
    family: target.family,
  });
  if (target.protocol === "https:") {
    return tls.connect(buildPinnedTlsConnectOptions(target, socket));
  }
  return socket;
}

interface CheckedTarget {
  readonly url: URL;
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
  readonly addresses: readonly [ResolvedAddress, ...ResolvedAddress[]];
}

function parseHttpUrl(rawUrl: string):
  | {
      readonly ok: true;
      readonly url: URL;
      readonly protocol: "http:" | "https:";
    }
  | { readonly ok: false; readonly reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `Blocked scheme: ${url.protocol}` };
  }
  return { ok: true, url, protocol: url.protocol };
}

function resolveTargetSyncCheck(rawUrl: string):
  | {
      readonly ok: true;
      readonly url: URL;
      readonly protocol: "http:" | "https:";
      readonly hostname: string;
      readonly port: number;
      readonly literal: ResolvedAddress | null;
    }
  | { readonly ok: false; readonly reason: string } {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed.ok) return parsed;

  const hostname = normalizeBareHostname(parsed.url.hostname);
  if (isBlockedHostname(hostname)) {
    return { ok: false, reason: `Blocked host: ${hostname}` };
  }

  const port =
    parsed.url.port.length > 0
      ? Number(parsed.url.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, reason: "Invalid port" };
  }

  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== null) {
    if (isBlockedIpv4(ipv4)) {
      return { ok: false, reason: `Blocked IPv4 target: ${hostname}` };
    }
    return {
      ok: true,
      url: parsed.url,
      protocol: parsed.protocol,
      hostname,
      port,
      literal: { address: hostname, family: 4 },
    };
  }

  const ipv6 = parseIpv6(hostname);
  if (ipv6 !== null) {
    if (isBlockedIpv6(ipv6)) {
      return { ok: false, reason: `Blocked IPv6 target: ${hostname}` };
    }
    return {
      ok: true,
      url: parsed.url,
      protocol: parsed.protocol,
      hostname,
      port,
      literal: { address: hostname, family: 6 },
    };
  }

  return {
    ok: true,
    url: parsed.url,
    protocol: parsed.protocol,
    hostname,
    port,
    literal: null,
  };
}

type TargetValidationResult =
  | { readonly ok: true; readonly target: CheckedTarget }
  | {
      readonly ok: false;
      readonly kind: "blocked_target" | "dns_lookup_failed";
      readonly reason: string;
    };

async function resolveAndValidateTarget(
  rawUrl: string,
  lookup: DnsLookupFn,
): Promise<TargetValidationResult> {
  const syncCheck = resolveTargetSyncCheck(rawUrl);
  if (!syncCheck.ok) {
    return { ok: false, kind: "blocked_target", reason: syncCheck.reason };
  }

  if (syncCheck.literal !== null) {
    return {
      ok: true,
      target: {
        url: syncCheck.url,
        protocol: syncCheck.protocol,
        hostname: syncCheck.hostname,
        port: syncCheck.port,
        addresses: [syncCheck.literal],
      },
    };
  }

  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await lookup(syncCheck.hostname);
  } catch (err) {
    const message = err instanceof Error ? err.message : "DNS lookup failed";
    return {
      ok: false,
      kind: "dns_lookup_failed",
      reason: `DNS lookup failed: ${message}`,
    };
  }

  if (addresses.length === 0) {
    return {
      ok: false,
      kind: "dns_lookup_failed",
      reason: `DNS returned no addresses for ${syncCheck.hostname}`,
    };
  }

  const validatedAddresses: ResolvedAddress[] = [];
  const seenAddresses = new Set<string>();
  for (const record of addresses) {
    if (isBlockedIpAddress(record.address)) {
      return {
        ok: false,
        kind: "blocked_target",
        reason: `Blocked resolved address: ${record.address}`,
      };
    }
    const key = validatedAddressKey(record);
    if (!seenAddresses.has(key)) {
      seenAddresses.add(key);
      validatedAddresses.push(record);
    }
  }

  const [first, ...rest] = validatedAddresses;
  if (first === undefined) {
    return {
      ok: false,
      kind: "dns_lookup_failed",
      reason: "DNS returned no addresses",
    };
  }

  return {
    ok: true,
    target: {
      url: syncCheck.url,
      protocol: syncCheck.protocol,
      hostname: syncCheck.hostname,
      port: syncCheck.port,
      addresses: [first, ...rest],
    },
  };
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_CONTENT_ENCODINGS = 3;

type SupportedContentEncoding = "gzip" | "deflate" | "br";

function parseContentEncodings(
  rawHeader: string | readonly string[] | undefined,
):
  | {
      readonly ok: true;
      readonly encodings: readonly SupportedContentEncoding[];
    }
  | { readonly ok: false; readonly reason: string } {
  if (rawHeader === undefined) {
    return { ok: true, encodings: [] };
  }
  const values = typeof rawHeader === "string" ? [rawHeader] : rawHeader;
  const encodings: SupportedContentEncoding[] = [];
  for (const value of values) {
    for (const token of value.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length === 0 || normalized === "identity") {
        continue;
      }
      if (normalized === "gzip" || normalized === "x-gzip") {
        encodings.push("gzip");
      } else if (normalized === "deflate") {
        encodings.push("deflate");
      } else if (normalized === "br") {
        encodings.push("br");
      } else {
        return {
          ok: false,
          reason: `Unsupported content-encoding: ${normalized}`,
        };
      }
      if (encodings.length > MAX_CONTENT_ENCODINGS) {
        return {
          ok: false,
          reason: `Too many content-encoding layers (max ${String(MAX_CONTENT_ENCODINGS)})`,
        };
      }
    }
  }
  return { ok: true, encodings };
}

function createDecompressor(
  encoding: SupportedContentEncoding,
  maxBytes: number,
): Transform {
  const maxOutputLength = maxBytes + 1;
  switch (encoding) {
    case "gzip":
      return zlib.createGunzip({ maxOutputLength });
    case "deflate":
      return zlib.createInflate({ maxOutputLength });
    case "br":
      return zlib.createBrotliDecompress({ maxOutputLength });
    default: {
      const unhandled: never = encoding;
      return unhandled;
    }
  }
}

function createByteLimitStream(
  maxBytes: number,
  onLimitExceeded: () => void,
): Transform {
  let totalBytes = 0;
  let exceeded = false;
  return new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      if (exceeded) {
        callback();
        return;
      }
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        exceeded = true;
        onLimitExceeded();
        callback();
        return;
      }
      callback(null, buf);
    },
  });
}

function isBufferTooLargeError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ERR_BUFFER_TOO_LARGE"
  );
}

interface SingleHopResult {
  readonly statusCode: number;
  readonly location: string | undefined;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly body: string;
  readonly bodyBytes: Buffer;
}

interface PinnedRequestHeaders {
  readonly accept: string;
  readonly ifNoneMatch?: string | null;
  readonly ifModifiedSince?: string | null;
  readonly allowNotModified: boolean;
  readonly decodeUtf8: boolean;
  readonly onBytesReceived?: ((chunkBytes: number) => boolean) | undefined;
}

function firstHeaderString(
  raw: string | readonly string[] | undefined,
): string | null {
  const value =
    typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

type SingleAttemptOutcome =
  | { readonly ok: true; readonly result: SingleHopResult }
  | {
      readonly ok: false;
      readonly kind: "connect_failed" | "request_failed";
      readonly error: FetchFailed;
    };

function sendPinnedRequestAttempt(
  target: CheckedTarget,
  resolved: ResolvedAddress,
  connectFn: PinnedSocketConnectFn,
  maxBytes: number,
  remainingMs: number,
  totalTimeoutMs: number,
  connectTimeoutMs: number | undefined,
  headerOptions: PinnedRequestHeaders,
): Promise<SingleAttemptOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let responseReceived = false;
    let activeSocket: Duplex | undefined;
    let activeRes: http.IncomingMessage | undefined;
    let req: http.ClientRequest | undefined;
    let overallTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const activeStreams: Transform[] = [];

    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };

    const clearTimers = () => {
      clearConnectTimer();
      if (overallTimer !== undefined) {
        clearTimeout(overallTimer);
        overallTimer = undefined;
      }
    };

    const markConnected = () => {
      connected = true;
      clearConnectTimer();
    };

    const destroyAll = () => {
      for (const stream of activeStreams) {
        if (!stream.destroyed) {
          stream.destroy();
        }
      }
      if (activeRes !== undefined && !activeRes.destroyed) {
        activeRes.destroy();
      }
      if (req !== undefined && !req.destroyed) {
        req.destroy();
      }
      if (activeSocket !== undefined && !activeSocket.destroyed) {
        activeSocket.destroy();
      }
    };

    const finishFailure = (
      kind: "connect_failed" | "request_failed",
      error: FetchFailed,
    ) => {
      if (settled) return;
      settled = true;
      clearTimers();
      destroyAll();
      resolve({ ok: false, kind, error });
    };
    const finishOk = (result: SingleHopResult) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ ok: true, result });
    };

    const requestHeaders: Record<string, string> = {
      host: target.url.host,
      "user-agent": "AlmetiaBot/0.1 (+https://almetia.com)",
      accept: headerOptions.accept,
      "accept-encoding": "gzip, deflate, br",
      connection: "close",
    };
    if (headerOptions.ifNoneMatch) {
      requestHeaders["if-none-match"] = headerOptions.ifNoneMatch;
    }
    if (headerOptions.ifModifiedSince) {
      requestHeaders["if-modified-since"] = headerOptions.ifModifiedSince;
    }

    const requestOptions = {
      protocol: target.protocol,
      hostname: resolved.address,
      port: target.port,
      path: `${target.url.pathname}${target.url.search}`,
      method: "GET",
      headers: requestHeaders,
      createConnection: () => {
        const socket = connectFn({
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          address: resolved.address,
          family: resolved.family,
        });
        activeSocket = socket;
        socket.once("connect", markConnected);
        return socket;
      },
    };

    const handleResponse = (res: http.IncomingMessage) => {
      responseReceived = true;
      clearConnectTimer();
      activeRes = res;
      const statusCode = res.statusCode ?? 0;
      const location = firstHeaderString(res.headers.location) ?? undefined;
      const contentType = firstHeaderString(res.headers["content-type"]);
      const etag = firstHeaderString(res.headers.etag);
      const lastModified = firstHeaderString(res.headers["last-modified"]);

      if (REDIRECT_STATUS_CODES.has(statusCode)) {
        res.destroy();
        finishOk({
          statusCode,
          location,
          contentType,
          etag,
          lastModified,
          body: "",
          bodyBytes: Buffer.alloc(0),
        });
        return;
      }

      if (statusCode === 304 && headerOptions.allowNotModified) {
        res.destroy();
        finishOk({
          statusCode: 304,
          location: undefined,
          contentType,
          etag,
          lastModified,
          body: "",
          bodyBytes: Buffer.alloc(0),
        });
        return;
      }

      if (statusCode < 200 || statusCode >= 300) {
        finishFailure(
          "request_failed",
          new FetchFailed({
            url: target.url.toString(),
            code: "http_error",
            reason: `HTTP ${String(statusCode)}`,
            retryable: statusCode >= 500 || statusCode === 429,
          }),
        );
        return;
      }

      const contentLengthHeader = res.headers["content-length"];
      if (typeof contentLengthHeader === "string") {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          finishFailure(
            "request_failed",
            new FetchFailed({
              url: target.url.toString(),
              code: "body_too_large",
              reason: `Response exceeds ${String(maxBytes)} bytes`,
              retryable: false,
            }),
          );
          return;
        }
      }

      const parsedEncodings = parseContentEncodings(
        res.headers["content-encoding"],
      );
      if (!parsedEncodings.ok) {
        finishFailure(
          "request_failed",
          new FetchFailed({
            url: target.url.toString(),
            code: "extract_error",
            reason: parsedEncodings.reason,
            retryable: false,
          }),
        );
        return;
      }

      const abortOversized = () => {
        finishFailure(
          "request_failed",
          new FetchFailed({
            url: target.url.toString(),
            code: "body_too_large",
            reason: `Response exceeds ${String(maxBytes)} bytes`,
            retryable: false,
          }),
        );
      };

      const wireLimiter = createByteLimitStream(maxBytes, abortOversized);
      activeStreams.push(wireLimiter);

      for (const encoding of [...parsedEncodings.encodings].reverse()) {
        activeStreams.push(createDecompressor(encoding, maxBytes));
        activeStreams.push(createByteLimitStream(maxBytes, abortOversized));
      }

      res.on("error", (err) => {
        finishFailure(
          "request_failed",
          new FetchFailed({
            url: target.url.toString(),
            code: "network_error",
            reason: err.message,
            retryable: true,
          }),
        );
      });

      for (const stream of activeStreams) {
        stream.on("error", (err: unknown) => {
          if (isBufferTooLargeError(err)) {
            abortOversized();
            return;
          }
          finishFailure(
            "request_failed",
            new FetchFailed({
              url: target.url.toString(),
              code: "network_error",
              reason:
                err instanceof Error
                  ? err.message
                  : "Failed to decode response body",
              retryable: true,
            }),
          );
        });
      }

      let current: NodeJS.ReadableStream = res;
      for (const stream of activeStreams) {
        current = current.pipe(stream);
      }

      const chunks: Buffer[] = [];
      current.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf =
          typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (
          headerOptions.onBytesReceived !== undefined &&
          !headerOptions.onBytesReceived(buf.byteLength)
        ) {
          finishFailure(
            "request_failed",
            new FetchFailed({
              url: target.url.toString(),
              code: "body_too_large",
              reason: "Shared byte budget exhausted",
              retryable: true,
            }),
          );
          return;
        }
        chunks.push(buf);
      });

      current.on("end", () => {
        const bodyBytes = Buffer.concat(chunks);
        finishOk({
          statusCode,
          location: undefined,
          contentType,
          etag,
          lastModified,
          body: headerOptions.decodeUtf8 ? bodyBytes.toString("utf8") : "",
          bodyBytes,
        });
      });
    };

    try {
      req =
        target.protocol === "https:"
          ? https.request(requestOptions, handleResponse)
          : http.request(requestOptions, handleResponse);
    } catch (err) {
      finishFailure(
        err instanceof FetchFailed ? "request_failed" : "connect_failed",
        err instanceof FetchFailed
          ? err
          : new FetchFailed({
              url: target.url.toString(),
              code: "network_error",
              reason: err instanceof Error ? err.message : "Connection failed",
              retryable: true,
            }),
      );
      return;
    }

    overallTimer = setTimeout(() => {
      finishFailure(
        "request_failed",
        new FetchFailed({
          url: target.url.toString(),
          code: "network_error",
          reason: `Request timed out after ${String(totalTimeoutMs)}ms`,
          retryable: true,
        }),
      );
    }, remainingMs);

    if (
      !connected &&
      !responseReceived &&
      connectTimeoutMs !== undefined &&
      connectTimeoutMs < remainingMs
    ) {
      connectTimer = setTimeout(() => {
        if (connected || responseReceived) return;
        finishFailure(
          "connect_failed",
          new FetchFailed({
            url: target.url.toString(),
            code: "network_error",
            reason: `Connection timed out after ${String(connectTimeoutMs)}ms`,
            retryable: true,
          }),
        );
      }, connectTimeoutMs);
    }

    req.on("error", (err) => {
      finishFailure(
        connected || responseReceived ? "request_failed" : "connect_failed",
        new FetchFailed({
          url: target.url.toString(),
          code: "network_error",
          reason: err.message,
          retryable: true,
        }),
      );
    });

    try {
      req.end();
    } catch (err) {
      finishFailure(
        connected || responseReceived || err instanceof FetchFailed
          ? "request_failed"
          : "connect_failed",
        err instanceof FetchFailed
          ? err
          : new FetchFailed({
              url: target.url.toString(),
              code: "network_error",
              reason: err instanceof Error ? err.message : "Connection failed",
              retryable: true,
            }),
      );
    }
  });
}

async function sendPinnedRequest(
  target: CheckedTarget,
  connectFn: PinnedSocketConnectFn,
  maxBytes: number,
  deadlineMs: number,
  totalTimeoutMs: number,
  headerOptions: PinnedRequestHeaders,
): Promise<SingleHopResult> {
  let lastError: FetchFailed | undefined;
  const totalAddresses = target.addresses.length;

  for (let idx = 0; idx < totalAddresses; idx += 1) {
    const resolved = target.addresses[idx];
    if (resolved === undefined) continue;

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new FetchFailed({
        url: target.url.toString(),
        code: "network_error",
        reason: `Request timed out after ${String(totalTimeoutMs)}ms`,
        retryable: true,
      });
    }

    const remainingAddresses = totalAddresses - idx;
    const connectTimeoutMs =
      remainingAddresses > 1
        ? Math.max(1, Math.floor(remainingMs / remainingAddresses))
        : undefined;

    const attempt = await sendPinnedRequestAttempt(
      target,
      resolved,
      connectFn,
      maxBytes,
      remainingMs,
      totalTimeoutMs,
      connectTimeoutMs,
      headerOptions,
    );

    if (attempt.ok) {
      return attempt.result;
    }

    switch (attempt.kind) {
      case "request_failed":
        throw attempt.error;
      case "connect_failed":
        lastError = attempt.error;
        break;
      default: {
        const unhandled: never = attempt.kind;
        return unhandled;
      }
    }
  }

  throw (
    lastError ??
    new FetchFailed({
      url: target.url.toString(),
      code: "network_error",
      reason: "Failed to connect to any validated address",
      retryable: true,
    })
  );
}

export const FEED_ACCEPT_HEADER =
  "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, text/html;q=0.8, */*;q=0.1";

export type WebFetchHtmlResult =
  string | { readonly html: string; readonly finalUrl?: string };

export interface GuardedFetchOptions {
  readonly lookup?: DnsLookupFn;
  readonly createConnection?: PinnedSocketConnectFn;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly renderedFallback?: (url: string) => Promise<WebFetchHtmlResult>;
}

export interface GuardedResourceRequestOptions extends GuardedFetchOptions {
  readonly accept?: string;
  readonly ifNoneMatch?: string | null;
  readonly ifModifiedSince?: string | null;
  readonly allowNotModified?: boolean;
  readonly requireHttps?: boolean;
  readonly decodeUtf8?: boolean;
  readonly onBytesReceived?: ((chunkBytes: number) => boolean) | undefined;
}

export interface GuardedBinaryResourceResult {
  readonly statusCode: number;
  readonly finalUrl: string;
  readonly contentType: string | null;
  readonly bytes: Uint8Array;
}

export type GuardedResourceResult =
  | {
      readonly status: "not_modified";
      readonly statusCode: 304;
      readonly finalUrl: string;
      readonly etag: string | null;
      readonly lastModified: string | null;
    }
  | {
      readonly status: "ok";
      readonly statusCode: number;
      readonly finalUrl: string;
      readonly contentType: string | null;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly body: string;
    };

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  url: string,
  timeoutMessage: string,
): Promise<T> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new FetchFailed({
      url,
      code: "network_error",
      reason: timeoutMessage,
      retryable: true,
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new FetchFailed({
            url,
            code: "network_error",
            reason: timeoutMessage,
            retryable: true,
          }),
        );
      }, remainingMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

async function resolveAndValidateTargetWithDeadline(
  rawUrl: string,
  lookup: DnsLookupFn,
  deadlineMs: number,
  totalTimeoutMs: number,
): Promise<TargetValidationResult> {
  return raceWithDeadline(
    resolveAndValidateTarget(rawUrl, lookup),
    deadlineMs,
    rawUrl,
    `DNS lookup timed out after ${String(totalTimeoutMs)}ms`,
  );
}

async function fetchGuardedResourceInternal(
  initialUrl: string,
  options: GuardedResourceRequestOptions = {},
): Promise<
  | {
      readonly status: "not_modified";
      readonly statusCode: 304;
      readonly finalUrl: string;
      readonly etag: string | null;
      readonly lastModified: string | null;
    }
  | {
      readonly status: "ok";
      readonly statusCode: number;
      readonly finalUrl: string;
      readonly contentType: string | null;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly body: string;
      readonly bodyBytes: Buffer;
    }
> {
  const lookup = options.lookup ?? defaultDnsLookup;
  const connectFn = options.createConnection ?? defaultPinnedConnect;
  const maxBytes = options.maxBytes ?? MAX_FETCH_BODY_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_FETCH_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const requireHttps = options.requireHttps ?? false;
  const deadlineMs = Date.now() + timeoutMs;
  const headerOptions: PinnedRequestHeaders = {
    accept: options.accept ?? "text/html,application/xhtml+xml",
    ifNoneMatch: options.ifNoneMatch ?? null,
    ifModifiedSince: options.ifModifiedSince ?? null,
    allowNotModified: options.allowNotModified ?? false,
    decodeUtf8: options.decodeUtf8 ?? true,
    onBytesReceived: options.onBytesReceived,
  };

  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const validated = await resolveAndValidateTargetWithDeadline(
      currentUrl,
      lookup,
      deadlineMs,
      timeoutMs,
    );
    if (!validated.ok) {
      switch (validated.kind) {
        case "blocked_target":
          throw new FetchFailed({
            url: currentUrl,
            code: "blocked_target",
            reason: validated.reason,
            retryable: false,
          });
        case "dns_lookup_failed":
          throw new FetchFailed({
            url: currentUrl,
            code: "dns_lookup_failed",
            reason: validated.reason,
            retryable: true,
          });
        default: {
          const unhandled: never = validated.kind;
          return unhandled;
        }
      }
    }

    if (requireHttps && validated.target.protocol !== "https:") {
      throw new FetchFailed({
        url: currentUrl,
        code: "blocked_target",
        reason: "HTTPS is required for guarded download target",
        retryable: false,
      });
    }

    const hop = await sendPinnedRequest(
      validated.target,
      connectFn,
      maxBytes,
      deadlineMs,
      timeoutMs,
      headerOptions,
    );

    if (hop.statusCode === 304 && headerOptions.allowNotModified) {
      return {
        status: "not_modified",
        statusCode: 304,
        finalUrl: validated.target.url.toString(),
        etag: hop.etag,
        lastModified: hop.lastModified,
      };
    }

    if (!REDIRECT_STATUS_CODES.has(hop.statusCode)) {
      return {
        status: "ok",
        statusCode: hop.statusCode,
        finalUrl: validated.target.url.toString(),
        contentType: hop.contentType,
        etag: hop.etag,
        lastModified: hop.lastModified,
        body: hop.body,
        bodyBytes: hop.bodyBytes,
      };
    }

    if (redirects >= maxRedirects) {
      throw new FetchFailed({
        url: currentUrl,
        code: "too_many_redirects",
        reason: `Exceeded ${String(maxRedirects)} redirects`,
        retryable: false,
      });
    }

    if (hop.location === undefined || hop.location.trim().length === 0) {
      throw new FetchFailed({
        url: currentUrl,
        code: "invalid_redirect",
        reason: "Redirect response missing Location header",
        retryable: false,
      });
    }

    try {
      currentUrl = new URL(hop.location.trim(), currentUrl).toString();
    } catch {
      throw new FetchFailed({
        url: currentUrl,
        code: "invalid_redirect",
        reason: "Redirect Location is not a valid URL",
        retryable: false,
      });
    }
  }

  throw new FetchFailed({
    url: currentUrl,
    code: "too_many_redirects",
    reason: `Exceeded ${String(maxRedirects)} redirects`,
    retryable: false,
  });
}

export async function fetchGuardedResource(
  initialUrl: string,
  options: GuardedResourceRequestOptions = {},
): Promise<GuardedResourceResult> {
  const result = await fetchGuardedResourceInternal(initialUrl, options);
  if (result.status === "not_modified") {
    return result;
  }
  return {
    status: "ok",
    statusCode: result.statusCode,
    finalUrl: result.finalUrl,
    contentType: result.contentType,
    etag: result.etag,
    lastModified: result.lastModified,
    body: result.body,
  };
}

export async function fetchGuardedBinaryResource(
  initialUrl: string,
  options: GuardedResourceRequestOptions = {},
): Promise<GuardedBinaryResourceResult> {
  const result = await fetchGuardedResourceInternal(initialUrl, {
    ...options,
    accept: options.accept ?? "*/*",
    allowNotModified: false,
    decodeUtf8: false,
  });
  if (result.status !== "ok") {
    throw new FetchFailed({
      url: initialUrl,
      code: "http_error",
      reason: `HTTP ${String(result.statusCode)}`,
      retryable: false,
    });
  }
  return {
    statusCode: result.statusCode,
    finalUrl: result.finalUrl,
    contentType: result.contentType,
    bytes: new Uint8Array(
      result.bodyBytes.buffer,
      result.bodyBytes.byteOffset,
      result.bodyBytes.byteLength,
    ),
  };
}

async function fetchGuardedHtml(
  initialUrl: string,
  options: GuardedFetchOptions = {},
): Promise<{ readonly html: string; readonly finalUrl: string }> {
  const result = await fetchGuardedResource(initialUrl, options);
  if (result.status !== "ok") {
    throw new FetchFailed({
      url: initialUrl,
      code: "http_error",
      reason: `HTTP ${String(result.statusCode)}`,
      retryable: false,
    });
  }
  return { html: result.body, finalUrl: result.finalUrl };
}

export class IngestionError extends Data.TaggedError("IngestionError")<{
  readonly url: string;
  readonly stage: "fetch" | "extract" | "fallback";
  readonly message: string;
  readonly code?: FetchErrorCode;
}> {}

export interface ExtractedEmbeddedMedia {
  readonly placeholderUri: string;
  readonly bytes: Uint8Array;
  readonly mimeType: MediaMime;
  readonly sourceUrl: null;
}

export interface ExtractedDocument {
  readonly canonicalUrl: string;
  readonly title: string;
  readonly author: string | null;
  readonly markdown: string;
  readonly sanitizedHtml: string;
  readonly wordCount: number;
  readonly contentHash: string;
  readonly extractedWith:
    "defuddle" | "defuddle_dom" | "defuddle_playwright" | "youtube_oembed";
  readonly imageUrls: readonly string[];
  readonly embeddedMedia?: readonly ExtractedEmbeddedMedia[] | undefined;
  readonly boundMediaIds?: readonly string[] | undefined;
  readonly effectiveBaseUrl?: string | undefined;
  readonly documentKind?: "web" | "video";
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface WebFetcher {
  readonly fetchHtml: (url: string) => Promise<WebFetchHtmlResult>;
  readonly fetchOEmbedJson?: (oembedUrl: string) => Promise<string>;
  readonly fetchRenderedHtml?: (url: string) => Promise<WebFetchHtmlResult>;
  readonly lookup?: DnsLookupFn;
  readonly createConnection?: PinnedSocketConnectFn;
}

export class WebFetchService extends Context.Tag(
  "@almetia/domain-ingestion/WebFetchService",
)<WebFetchService, WebFetcher>() {}

export type Web = WebFetchService;

export function makeGuardedWebFetchLayer(
  options: GuardedFetchOptions = {},
): Layer.Layer<WebFetchService> {
  const lookup = options.lookup ?? defaultDnsLookup;
  const connectFn = options.createConnection ?? defaultPinnedConnect;
  return Layer.succeed(WebFetchService, {
    lookup,
    createConnection: connectFn,
    fetchHtml: (url: string) =>
      fetchGuardedHtml(url, {
        ...options,
        lookup,
        createConnection: connectFn,
      }),
    fetchOEmbedJson: async (url: string) => {
      const resource = await fetchGuardedResource(url, {
        ...options,
        lookup,
        createConnection: connectFn,
        accept: "application/json",
        allowNotModified: false,
        maxRedirects: 2,
      });
      if (resource.status !== "ok") {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: `HTTP ${String(resource.statusCode)}`,
          retryable: false,
        });
      }
      return resource.body;
    },
    ...(options.renderedFallback !== undefined
      ? { fetchRenderedHtml: options.renderedFallback }
      : {}),
  });
}

export function makeDefaultWebFetchLayer(
  renderedFallback?: (url: string) => Promise<WebFetchHtmlResult>,
): Layer.Layer<WebFetchService> {
  return makeGuardedWebFetchLayer(
    renderedFallback !== undefined ? { renderedFallback } : {},
  );
}

const guardedRenderedFallbackMeta = new WeakMap<
  (url: string) => Promise<WebFetchHtmlResult>,
  { readonly timeoutMs: number; readonly lookup: DnsLookupFn }
>();

/** Builds an SSRF-guarded renderedFallback callback for an optional configured renderer endpoint, validating both target and returned finalUrl. */
export function createGuardedRenderedFallback(options: {
  readonly endpointUrl: string;
  readonly bearerToken?: string | undefined;
  readonly lookup?: DnsLookupFn | undefined;
  readonly fetchFn?:
    | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
    | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
}): (url: string) => Promise<WebFetchHtmlResult> {
  const endpoint = options.endpointUrl.trim();
  const parsedEndpoint = new URL(endpoint);
  if (
    parsedEndpoint.protocol !== "https:" &&
    parsedEndpoint.protocol !== "http:"
  ) {
    throw new Error("Rendered fallback endpoint must use http or https");
  }
  const token = options.bearerToken?.trim();
  const lookup = options.lookup ?? defaultDnsLookup;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_FETCH_BODY_BYTES;

  const fallback = async (targetUrl: string): Promise<WebFetchHtmlResult> => {
    const deadlineMs = Date.now() + timeoutMs;
    const validatedTarget = await resolveAndValidateTargetWithDeadline(
      targetUrl,
      lookup,
      deadlineMs,
      timeoutMs,
    );
    if (!validatedTarget.ok) {
      throw new BlockedTarget({
        url: targetUrl,
        code: "blocked_target",
        reason: validatedTarget.reason,
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/html",
    };
    if (token !== undefined && token.length > 0) {
      headers.Authorization = `Bearer ${token}`;
    }

    const fetchRemainingMs = deadlineMs - Date.now();
    if (fetchRemainingMs <= 0) {
      throw new FetchFailed({
        url: targetUrl,
        code: "network_error",
        reason: `Rendered fallback timed out after ${String(timeoutMs)}ms`,
        retryable: true,
      });
    }

    const response = await raceWithDeadline(
      fetchFn(parsedEndpoint.toString(), {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify({
          url: validatedTarget.target.url.toString(),
          blockPrivateNetwork: true,
        }),
        signal: AbortSignal.timeout(fetchRemainingMs),
      }),
      deadlineMs,
      targetUrl,
      `Rendered fallback timed out after ${String(timeoutMs)}ms`,
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new FetchFailed({
        url: targetUrl,
        code: "http_error",
        reason: `Rendered fallback HTTP ${String(response.status)}`,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        void response.body?.cancel().catch(() => {});
        throw new FetchFailed({
          url: targetUrl,
          code: "body_too_large",
          reason: `Rendered fallback exceeded ${String(maxBytes)} bytes`,
          retryable: false,
        });
      }
    }

    const readBoundedResponseBytes = async (): Promise<Uint8Array> => {
      if (response.body === null) {
        const buf = new Uint8Array(
          await raceWithDeadline(
            response.arrayBuffer(),
            deadlineMs,
            targetUrl,
            `Rendered fallback timed out after ${String(timeoutMs)}ms`,
          ),
        );
        if (buf.byteLength > maxBytes) {
          throw new FetchFailed({
            url: targetUrl,
            code: "body_too_large",
            reason: `Rendered fallback exceeded ${String(maxBytes)} bytes`,
            retryable: false,
          });
        }
        return buf;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let cancelRequested = false;
      const cancelReaderOnce = (): void => {
        if (cancelRequested) return;
        cancelRequested = true;
        void reader
          .cancel()
          .catch(() => {})
          .finally(() => {
            reader.releaseLock();
          });
      };
      try {
        while (true) {
          const { done, value } = await raceWithDeadline(
            reader.read(),
            deadlineMs,
            targetUrl,
            `Rendered fallback timed out after ${String(timeoutMs)}ms`,
          );
          if (done) break;
          if (value === undefined || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            cancelReaderOnce();
            throw new FetchFailed({
              url: targetUrl,
              code: "body_too_large",
              reason: `Rendered fallback exceeded ${String(maxBytes)} bytes`,
              retryable: false,
            });
          }
          chunks.push(value);
        }
        reader.releaseLock();
      } catch (err) {
        cancelReaderOnce();
        throw err;
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    };

    const rawBytes = await readBoundedResponseBytes();

    const text = new TextDecoder("utf-8").decode(rawBytes);
    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json")) {
      const parsed = RenderedFallbackJsonSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        throw new FetchFailed({
          url: targetUrl,
          code: "network_error",
          reason: "Rendered fallback returned invalid JSON shape",
          retryable: false,
        });
      }
      if (parsed.data.finalUrl !== undefined) {
        const validatedFinal = await resolveAndValidateTargetWithDeadline(
          parsed.data.finalUrl,
          lookup,
          deadlineMs,
          timeoutMs,
        );
        if (!validatedFinal.ok) {
          throw new BlockedTarget({
            url: parsed.data.finalUrl,
            code: "blocked_target",
            reason: validatedFinal.reason,
          });
        }
        return {
          html: parsed.data.html,
          finalUrl: validatedFinal.target.url.toString(),
        };
      }
      return { html: parsed.data.html };
    }

    return { html: text };
  };
  guardedRenderedFallbackMeta.set(fallback, { timeoutMs, lookup });
  return fallback;
}

export function createGuardedRenderedFallbackFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ((url: string) => Promise<WebFetchHtmlResult>) | undefined {
  const endpointUrl = env.ALMETIA_RENDERED_HTML_ENDPOINT?.trim();
  if (endpointUrl === undefined || endpointUrl.length === 0) {
    return undefined;
  }
  try {
    return createGuardedRenderedFallback({
      endpointUrl,
      bearerToken: env.ALMETIA_RENDERED_HTML_TOKEN,
    });
  } catch {
    return undefined;
  }
}

export function guardTarget(
  rawUrl: string,
): Effect.Effect<string, BlockedTarget | FetchFailed, Web> {
  return Effect.gen(function* () {
    const web = yield* WebFetchService;
    const lookup = web.lookup ?? defaultDnsLookup;
    const result = yield* Effect.promise(() =>
      resolveAndValidateTarget(rawUrl, lookup),
    );
    if (!result.ok) {
      switch (result.kind) {
        case "blocked_target":
          return yield* Effect.fail(
            new BlockedTarget({
              url: rawUrl,
              code: "blocked_target",
              reason: result.reason,
            }),
          );
        case "dns_lookup_failed":
          return yield* Effect.fail(
            new FetchFailed({
              url: rawUrl,
              code: "dns_lookup_failed",
              reason: result.reason,
              retryable: true,
            }),
          );
        default: {
          const unhandled: never = result.kind;
          return unhandled;
        }
      }
    }
    return result.target.url.toString();
  });
}

export function fetchPage(
  rawUrl: string,
): Effect.Effect<string, FetchFailed, Web> {
  return Effect.gen(function* () {
    const web = yield* WebFetchService;
    const raw = yield* Effect.tryPromise({
      try: () => web.fetchHtml(rawUrl),
      catch: (err) => {
        if (err instanceof FetchFailed) return err;
        if (err instanceof BlockedTarget) {
          return new FetchFailed({
            url: rawUrl,
            code: "blocked_target",
            reason: err.reason,
            retryable: false,
          });
        }
        return new FetchFailed({
          url: rawUrl,
          code: "network_error",
          reason: err instanceof Error ? err.message : "Failed to fetch URL",
          retryable: true,
        });
      },
    });
    return typeof raw === "string" ? raw : raw.html;
  });
}

export function fetchGuarded(
  rawUrl: string,
): Effect.Effect<string, BlockedTarget | FetchFailed, Web> {
  return Effect.flatMap(guardTarget(rawUrl), fetchPage);
}

export type MarkdownImageOccurrence = CommonMarkImageOccurrence;

export function scanMarkdownImageOccurrences(
  markdown: string,
  options?: { readonly includeSchemes?: readonly string[] },
): readonly MarkdownImageOccurrence[] {
  return scanCommonMarkImageOccurrences(
    markdown,
    options?.includeSchemes !== undefined
      ? { includeSchemes: options.includeSchemes }
      : undefined,
  );
}

export function extractMarkdownImageUrls(markdown: string): string[] {
  const urls = new Set<string>();
  for (const occurrence of scanMarkdownImageOccurrences(markdown)) {
    urls.add(occurrence.url);
  }
  return Array.from(urls);
}

export const EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES = [
  "almetia-epub-asset:",
  "almetia-cid:",
  "almetia-inline-media:",
] as const;

export function isEmbeddedMediaPlaceholderUri(raw: string): boolean {
  const trimmed = raw.trim();
  const lower = toAsciiLowerCase(trimmed);
  for (const prefix of EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES) {
    if (lower.startsWith(prefix) && trimmed.length > prefix.length) {
      return true;
    }
  }
  return false;
}

export function stripUnresolvedEmbeddedImagePlaceholders(
  markdown: string,
): string {
  const occurrences = [
    ...scanMarkdownImageOccurrences(markdown, {
      includeSchemes: EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
    }),
  ].sort((a, b) => a.fullStart - b.fullStart || b.fullEnd - a.fullEnd);
  if (occurrences.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const occ of occurrences) {
    if (occ.fullStart < cursor) continue;
    out += markdown.slice(cursor, occ.fullStart);
    let replacement = "";
    if (occ.labelEnd >= occ.fullStart + 2 && occ.labelEnd < occ.destStart) {
      const rawAlt = markdown
        .slice(occ.fullStart + 2, occ.labelEnd)
        .replace(/\\([\\`*_{}[\]()#+\-.!<>~|])/g, "$1");
      replacement = rawAlt.replace(/([\\`*_{}[\]()#+\-.!<>~|])/g, "\\$1");
    }
    out += replacement;
    let end = occ.fullEnd;
    if (
      replacement.length === 0 &&
      (out.length === 0 || out.endsWith("\n")) &&
      (markdown[end] === "\n" ||
        (markdown[end] === "\r" && markdown[end + 1] === "\n"))
    ) {
      end += markdown[end] === "\r" ? 2 : 1;
      if (out.length === 0 || /(?:^|\r?\n)[ \t]*\r?\n$/.test(out)) {
        while (end < markdown.length) {
          const blank = /^[ \t]*\r?\n/.exec(markdown.slice(end));
          if (blank === null) break;
          end += blank[0].length;
        }
      }
    }
    cursor = end;
  }
  out += markdown.slice(cursor);
  return trimMarkdownEdges(out);
}

export function rewriteMarkdownImageUrlsWithApplied(
  markdown: string,
  rewrites: ReadonlyMap<string, string>,
  options?: { readonly includeSchemes?: readonly string[] },
): {
  readonly markdown: string;
  readonly appliedUrls: ReadonlySet<string>;
} {
  if (rewrites.size === 0) {
    return { markdown, appliedUrls: new Set() };
  }
  const occurrences = scanMarkdownImageOccurrences(markdown, options);
  if (occurrences.length === 0) {
    return { markdown, appliedUrls: new Set() };
  }

  const edits: {
    readonly start: number;
    readonly end: number;
    readonly text: string;
    readonly url: string;
  }[] = [];
  for (const occurrence of occurrences) {
    const replacement = rewrites.get(occurrence.url);
    if (replacement === undefined) continue;
    if (occurrence.isReference) {
      const label =
        occurrence.labelEnd >= occurrence.fullStart + 1
          ? markdown.slice(occurrence.fullStart, occurrence.labelEnd + 1)
          : "![]";
      const titlePart =
        occurrence.title !== undefined ? ` ${occurrence.title}` : "";
      edits.push({
        start: occurrence.fullStart,
        end: occurrence.fullEnd,
        text: `${label}(${replacement}${titlePart})`,
        url: occurrence.url,
      });
    } else {
      edits.push({
        start: occurrence.destStart,
        end: occurrence.destEnd,
        text: replacement,
        url: occurrence.url,
      });
    }
  }
  if (edits.length === 0) {
    return { markdown, appliedUrls: new Set() };
  }
  edits.sort((a, b) => a.start - b.start || b.end - a.end);

  let out = "";
  let cursor = 0;
  const appliedUrls = new Set<string>();
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += markdown.slice(cursor, edit.start);
    out += edit.text;
    if (edit.text !== markdown.slice(edit.start, edit.end)) {
      appliedUrls.add(edit.url);
    }
    cursor = edit.end;
  }
  const rewritten = out + markdown.slice(cursor);
  return {
    markdown: appliedUrls.size === 0 ? markdown : rewritten,
    appliedUrls,
  };
}

export function rewriteMarkdownImageUrls(
  markdown: string,
  rewrites: ReadonlyMap<string, string>,
  options?: { readonly includeSchemes?: readonly string[] },
): string {
  return rewriteMarkdownImageUrlsWithApplied(markdown, rewrites, options)
    .markdown;
}

const ALLOWED_HTML_TAGS = new Set([
  "a",
  "abbr",
  "article",
  "aside",
  "b",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);

const DROP_WITH_CONTENT_TAGS = new Set([
  "applet",
  "base",
  "button",
  "embed",
  "form",
  "frame",
  "frameset",
  "head",
  "iframe",
  "input",
  "link",
  "math",
  "meta",
  "noscript",
  "object",
  "option",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
]);

const VOID_HTML_TAGS = new Set(["br", "hr", "img", "wbr"]);

const GLOBAL_ALLOWED_ATTRS = new Set(["title", "lang", "dir"]);

const TAG_ALLOWED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(["href", "rel", "target"]),
  blockquote: new Set(["cite"]),
  code: new Set(["class"]),
  del: new Set(["cite"]),
  img: new Set(["src", "alt", "width", "height"]),
  ins: new Set(["cite"]),
  ol: new Set(["start", "type"]),
  pre: new Set(["class"]),
  q: new Set(["cite"]),
  td: new Set(["colspan", "rowspan", "scope"]),
  th: new Set(["colspan", "rowspan", "scope"]),
  time: new Set(["datetime"]),
};

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function toAsciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 32),
  );
}

function normalizeSchemeProbe(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    out += value[i] ?? "";
  }
  return toAsciiLowerCase(out);
}

function isSafeHtmlUrl(
  raw: string,
  allowMailto: boolean,
  allowEmbeddedPlaceholders = false,
): boolean {
  const probe = normalizeSchemeProbe(raw);
  if (probe.length === 0) return false;
  if (
    probe.startsWith("/") ||
    probe.startsWith("./") ||
    probe.startsWith("../") ||
    probe.startsWith("#") ||
    probe.startsWith("?")
  ) {
    return !probe.startsWith("//");
  }
  const colonIdx = probe.indexOf(":");
  if (colonIdx === -1) {
    return true;
  }
  const slashIdx = probe.indexOf("/");
  const queryIdx = probe.indexOf("?");
  const hashIdx = probe.indexOf("#");
  const delimiter = Math.min(
    slashIdx === -1 ? probe.length : slashIdx,
    queryIdx === -1 ? probe.length : queryIdx,
    hashIdx === -1 ? probe.length : hashIdx,
  );
  if (colonIdx > delimiter) {
    return true;
  }
  const scheme = probe.slice(0, colonIdx + 1);
  if (scheme === "http:" || scheme === "https:") return true;
  if (!allowMailto && parseMediaRef(raw.trim()) !== null) return true;
  if (
    !allowMailto &&
    allowEmbeddedPlaceholders &&
    isEmbeddedMediaPlaceholderUri(raw.trim())
  ) {
    return true;
  }
  if (allowMailto && scheme === "mailto:") return true;
  return false;
}

function sanitizeClassAttr(value: string): string | null {
  const safeTokens = value
    .split(/\s+/)
    .filter((token) => /^[a-z0-9_-]{1,64}$/i.test(token));
  return safeTokens.length > 0 ? safeTokens.join(" ") : null;
}

interface SanitizeDomAttr {
  readonly name: string;
  readonly value: string;
}

interface SanitizeDomNode {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly attributes?: Iterable<SanitizeDomAttr>;
  readonly childNodes?: Iterable<SanitizeDomNode>;
}

function sanitizeAttribute(
  tag: string,
  rawName: string,
  rawValue: string,
): string | null {
  const name = toAsciiLowerCase(rawName);
  if (name.startsWith("on")) return null;
  const tagAllowed = TAG_ALLOWED_ATTRS[tag];
  if (!GLOBAL_ALLOWED_ATTRS.has(name) && !(tagAllowed?.has(name) ?? false)) {
    return null;
  }
  if (name === "href" || name === "cite") {
    return isSafeHtmlUrl(rawValue, name === "href") ? rawValue.trim() : null;
  }
  if (name === "src") {
    return isSafeHtmlUrl(rawValue, false) ? rawValue.trim() : null;
  }
  if (name === "target") {
    const trimmed = rawValue.trim();
    return trimmed === "_blank" || trimmed === "_self" ? trimmed : null;
  }
  if (name === "class") {
    return sanitizeClassAttr(rawValue);
  }
  if (
    name === "width" ||
    name === "height" ||
    name === "colspan" ||
    name === "rowspan" ||
    name === "start"
  ) {
    const trimmed = rawValue.trim();
    return /^\d{1,5}$/.test(trimmed) ? trimmed : null;
  }
  return rawValue;
}

function resolveHtmlImageSrc(
  rawSrc: string,
  baseUrl?: string | null,
): string | null {
  const trimmed = rawSrc.trim();
  if (trimmed.length === 0 || !isSafeHtmlUrl(trimmed, false)) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (
    baseUrl !== undefined &&
    baseUrl !== null &&
    /^https?:\/\//i.test(baseUrl.trim())
  ) {
    try {
      const resolved = new URL(trimmed, baseUrl.trim());
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        return resolved.href;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function serializeSanitizedChildren(
  node: SanitizeDomNode,
  scrubRemoteImages?: ReadonlyMap<string, string>,
  preserveRemoteUrls?: ReadonlySet<string>,
  baseUrl?: string | null,
): string {
  if (node.childNodes === undefined) return "";
  let out = "";
  for (const child of node.childNodes) {
    out += serializeSanitizedNode(
      child,
      scrubRemoteImages,
      preserveRemoteUrls,
      baseUrl,
    );
  }
  return out;
}

function serializeSanitizedNode(
  node: SanitizeDomNode,
  scrubRemoteImages?: ReadonlyMap<string, string>,
  preserveRemoteUrls?: ReadonlySet<string>,
  baseUrl?: string | null,
): string {
  if (node.nodeType === 3) {
    return escapeHtmlText(node.nodeValue ?? "");
  }
  if (node.nodeType !== 1 || node.tagName === undefined) {
    return "";
  }

  const tag = toAsciiLowerCase(node.tagName);
  if (DROP_WITH_CONTENT_TAGS.has(tag)) {
    return "";
  }

  const childrenHtml = serializeSanitizedChildren(
    node,
    scrubRemoteImages,
    preserveRemoteUrls,
    baseUrl,
  );
  if (!ALLOWED_HTML_TAGS.has(tag)) {
    return childrenHtml;
  }

  const attrs: string[] = [];
  let hasTargetBlank = false;
  let hasRel = false;
  let emittedMediaAttr = false;
  let emittedRetrySrcAttr = false;
  if (node.attributes !== undefined) {
    for (const attr of node.attributes) {
      const lowerName = toAsciiLowerCase(attr.name);
      if (tag === "img" && scrubRemoteImages !== undefined) {
        if (lowerName === "srcset") continue;
        if (lowerName === "src" || lowerName === "data-almetia-retry-url") {
          const trimmed = attr.value.trim();
          const resolved = resolveHtmlImageSrc(trimmed, baseUrl);
          const rewritten =
            scrubRemoteImages.get(trimmed) ??
            (resolved !== null ? scrubRemoteImages.get(resolved) : undefined);
          if (rewritten !== undefined) {
            const mediaId = parseMediaRef(rewritten);
            if (mediaId !== null && !emittedMediaAttr) {
              emittedMediaAttr = true;
              attrs.push(` data-almetia-media="${escapeHtmlAttr(mediaId)}"`);
            }
            continue;
          }
          if (
            resolved !== null &&
            (preserveRemoteUrls?.has(trimmed) === true ||
              preserveRemoteUrls?.has(resolved) === true)
          ) {
            if (!emittedRetrySrcAttr) {
              emittedRetrySrcAttr = true;
              attrs.push(
                ` data-almetia-retry-url="${escapeHtmlAttr(trimmed)}"`,
              );
            }
            continue;
          }
          if (
            lowerName === "data-almetia-retry-url" ||
            /^https?:\/\//i.test(trimmed) ||
            resolved !== null
          ) {
            continue;
          }
        }
        if (lowerName === "data-almetia-media") {
          const trimmed = attr.value.trim();
          if (
            parseMediaRef(`almetia-media:${trimmed}`) !== null &&
            !emittedMediaAttr
          ) {
            emittedMediaAttr = true;
            attrs.push(` data-almetia-media="${escapeHtmlAttr(trimmed)}"`);
          }
          continue;
        }
      }
      if (
        tag === "img" &&
        scrubRemoteImages === undefined &&
        lowerName === "src" &&
        baseUrl !== undefined &&
        baseUrl !== null
      ) {
        const resolved = resolveHtmlImageSrc(attr.value, baseUrl);
        if (resolved !== null) {
          attrs.push(` src="${escapeHtmlAttr(resolved)}"`);
          continue;
        }
      }
      const cleaned = sanitizeAttribute(tag, attr.name, attr.value);
      if (cleaned === null) continue;
      if (lowerName === "target" && cleaned === "_blank") {
        hasTargetBlank = true;
      }
      if (lowerName === "rel") {
        hasRel = true;
      }
      attrs.push(` ${lowerName}="${escapeHtmlAttr(cleaned)}"`);
    }
  }
  if (tag === "a" && hasTargetBlank && !hasRel) {
    attrs.push(' rel="noopener noreferrer"');
  }

  const attrStr = attrs.join("");
  if (VOID_HTML_TAGS.has(tag)) {
    return `<${tag}${attrStr}>`;
  }
  return `<${tag}${attrStr}>${childrenHtml}</${tag}>`;
}

function sanitizeHtmlFragment(
  html: string,
  scrubRemoteImages?: ReadonlyMap<string, string>,
  preserveRemoteUrls?: ReadonlySet<string>,
  baseUrl?: string | null,
): string {
  const withoutUnclosedRaw = stripUnclosedRawOpenTags(html);
  const { document } = parseHTML(
    `<!doctype html><html><body>${withoutUnclosedRaw}</body></html>`,
  );
  const body: SanitizeDomNode | null = document.body;
  if (body === null) return "";
  return serializeSanitizedChildren(
    body,
    scrubRemoteImages,
    preserveRemoteUrls,
    baseUrl,
  );
}

export function extractHtmlImageUrls(
  html: string,
  baseUrl?: string | null,
): readonly string[] {
  if (html.trim().length === 0) return [];
  const withoutUnclosedRaw = stripUnclosedRawOpenTags(html);
  const { document } = parseHTML(
    `<!doctype html><html><body>${withoutUnclosedRaw}</body></html>`,
  );
  const body: SanitizeDomNode | null = document.body;
  if (body === null) return [];
  const urls = new Set<string>();
  const walk = (node: SanitizeDomNode) => {
    if (node.nodeType !== 1 || node.tagName === undefined) return;
    const tag = toAsciiLowerCase(node.tagName);
    if (DROP_WITH_CONTENT_TAGS.has(tag)) return;
    if (tag === "img" && node.attributes !== undefined) {
      for (const attr of node.attributes) {
        const attrName = toAsciiLowerCase(attr.name);
        if (attrName === "src" || attrName === "data-almetia-retry-url") {
          const resolved = resolveHtmlImageSrc(attr.value, baseUrl);
          if (resolved !== null) {
            urls.add(resolved);
          }
        }
      }
    }
    if (node.childNodes !== undefined) {
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  };
  walk(body);
  return Array.from(urls);
}

export function sanitize(html: string, baseUrl?: string | null): string {
  return sanitizeHtmlFragment(html, undefined, undefined, baseUrl).trim();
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

function isUnclosedSensitiveRawTag(openTag: MatchedHtmlOpenTag): boolean {
  return (
    RAW_HTML_BLOCK_TAGS.has(openTag.tagName) &&
    !(openTag.selfClosing && FOREIGN_RAW_HTML_TAGS.has(openTag.tagName))
  );
}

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
  const firstCode = input.charCodeAt(start + 2);
  if (!isAsciiLetter(firstCode)) return null;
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
  const firstCode = input.charCodeAt(start + 1);
  if (!isAsciiLetter(firstCode)) return null;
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
    if (needsSeparator) {
      return null;
    }
    if (!isAttrNameStart(input.charCodeAt(i))) {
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

  if (lastCopied === 0) {
    return html;
  }
  return out + html.slice(lastCopied);
}

function stripUnclosedRawOpenTags(html: string): string {
  let current = html;
  while (true) {
    const next = stripUnclosedRawOpenTagsOnce(current);
    if (next === current) {
      return current;
    }
    current = next;
  }
}

function findRawHtmlEnd(input: string, start: number): number | null {
  const commentEnd = matchHtmlCommentEnd(input, start);
  if (commentEnd !== null) return commentEnd;

  const closeEnd = matchHtmlCloseTagEnd(input, start);
  if (closeEnd !== null) return closeEnd;

  const openTag = matchHtmlOpenTag(input, start);
  if (openTag === null) return null;

  if (isUnclosedSensitiveRawTag(openTag)) {
    return (
      findClosingRawElementEnd(input, openTag.end, openTag.tagName) ??
      openTag.end
    );
  }
  return openTag.end;
}

function containsRawHtml(input: string): boolean {
  let pos = input.indexOf("<");
  while (pos !== -1) {
    if (
      countPrecedingBackslashes(input, pos) % 2 === 0 &&
      findRawHtmlEnd(input, pos) !== null
    ) {
      return true;
    }
    pos = input.indexOf("<", pos + 1);
  }
  return false;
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

type MarkdownSegment = {
  readonly kind: "code" | "prose";
  readonly text: string;
};

function splitMarkdownCodeSegments(
  content: string,
  codeRanges: ReturnType<
    typeof scanCommonMarkCodeRanges
  > = scanCommonMarkCodeRanges(content),
): readonly MarkdownSegment[] {
  if (codeRanges.length === 0) {
    return content.length > 0 ? [{ kind: "prose", text: content }] : [];
  }
  const segments: MarkdownSegment[] = [];
  let cursor = 0;
  for (const range of codeRanges) {
    if (range.start > cursor) {
      segments.push({
        kind: "prose",
        text: content.slice(cursor, range.start),
      });
    }
    segments.push({
      kind: "code",
      text: content.slice(range.start, range.end),
    });
    cursor = range.end;
  }
  if (cursor < content.length) {
    segments.push({ kind: "prose", text: content.slice(cursor) });
  }
  return segments;
}

function findMatchingProseCloseBracket(
  source: string,
  openBracketIdx: number,
): number {
  let depth = 1;
  let i = openBracketIdx + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
      i += 2;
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

function findMatchingProseCloseParen(
  source: string,
  openParenIdx: number,
): number {
  let i = openParenIdx + 1;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) {
    i += 1;
  }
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
        let after = j + 1;
        while (after < source.length && /\s/.test(source[after] ?? "")) {
          after += 1;
        }
        if (source[after] === ")") return after;
        const quote = source[after];
        if (quote === '"' || quote === "'") {
          let q = after + 1;
          while (q < source.length) {
            if (source[q] === "\\" && q + 1 < source.length) {
              q += 2;
              continue;
            }
            if (source[q] === quote) {
              after = q + 1;
              while (after < source.length && /\s/.test(source[after] ?? "")) {
                after += 1;
              }
              return source[after] === ")" ? after : -1;
            }
            q += 1;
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

function extractMarkdownLinkTarget(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close !== -1) {
      return trimmed.slice(1, close).trim();
    }
  }
  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

const AUTOLINK_URI_RE = /^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/;

function stripUnsafeMarkdownLinks(
  prose: string,
  allowEmbeddedPlaceholders = false,
): string {
  let out = "";
  let i = 0;
  while (i < prose.length) {
    if (prose[i] === "<" && countPrecedingBackslashes(prose, i) % 2 === 0) {
      const autoMatch = AUTOLINK_URI_RE.exec(prose.slice(i));
      if (autoMatch !== null && autoMatch[1] !== undefined) {
        if (!isSafeHtmlUrl(autoMatch[1], true)) {
          i += autoMatch[0].length;
          continue;
        }
        out += autoMatch[0];
        i += autoMatch[0].length;
        continue;
      }
    }
    const isImage =
      prose[i] === "!" &&
      prose[i + 1] === "[" &&
      countPrecedingBackslashes(prose, i) % 2 === 0;
    const bracketStart = isImage
      ? i + 1
      : prose[i] === "[" && countPrecedingBackslashes(prose, i) % 2 === 0
        ? i
        : -1;
    if (bracketStart === -1) {
      out += prose[i] ?? "";
      i += 1;
      continue;
    }
    const closeBracket = findMatchingProseCloseBracket(prose, bracketStart);
    if (closeBracket === -1 || prose[closeBracket + 1] !== "(") {
      out += prose[i] ?? "";
      i += 1;
      continue;
    }
    const closeParen = findMatchingProseCloseParen(prose, closeBracket + 1);
    if (closeParen === -1) {
      out += prose[i] ?? "";
      i += 1;
      continue;
    }
    const label = prose.slice(bracketStart + 1, closeBracket);
    const dest = prose.slice(closeBracket + 2, closeParen);
    const target = extractMarkdownLinkTarget(dest);
    const sanitizedLabel = isImage
      ? label
      : stripUnsafeMarkdownLinks(label, allowEmbeddedPlaceholders);
    if (
      target.length > 0 &&
      !isSafeHtmlUrl(target, !isImage, isImage && allowEmbeddedPlaceholders)
    ) {
      out += isImage ? "" : sanitizedLabel;
    } else if (isImage) {
      out += `![${sanitizedLabel}](${dest})`;
    } else {
      out += `[${sanitizedLabel}](${dest})`;
    }
    i = closeParen + 1;
  }
  return out;
}

function splitProseBlocks(
  prose: string,
): readonly { readonly text: string; readonly separator: string }[] {
  const blocks: { readonly text: string; readonly separator: string }[] = [];
  let blockStart = 0;
  let i = 0;

  while (i < prose.length) {
    if (prose[i] === "<" && countPrecedingBackslashes(prose, i) % 2 === 0) {
      const htmlEnd = findRawHtmlEnd(prose, i);
      if (htmlEnd !== null) {
        i = htmlEnd;
        continue;
      }
    }

    if (prose[i] === "\n") {
      let sepEnd = i + 1;
      let newlines = 1;
      let k = sepEnd;
      while (k < prose.length) {
        if (prose[k] === " " || prose[k] === "\t" || prose[k] === "\r") {
          k += 1;
          continue;
        }
        if (prose[k] === "\n") {
          newlines += 1;
          k += 1;
          sepEnd = k;
          continue;
        }
        break;
      }
      if (newlines >= 2) {
        blocks.push({
          text: prose.slice(blockStart, i),
          separator: prose.slice(i, sepEnd),
        });
        blockStart = sepEnd;
        i = sepEnd;
        continue;
      }
    }

    i += 1;
  }

  if (blockStart < prose.length) {
    blocks.push({ text: prose.slice(blockStart), separator: "" });
  }
  return blocks;
}

function protectEscapedLessThan(input: string): {
  readonly text: string;
  readonly placeholder: string | null;
} {
  let hasEscaped = false;
  let probe = input.indexOf("<");
  while (probe !== -1) {
    if (countPrecedingBackslashes(input, probe) % 2 === 1) {
      hasEscaped = true;
      break;
    }
    probe = input.indexOf("<", probe + 1);
  }
  if (!hasEscaped) {
    return { text: input, placeholder: null };
  }

  let seq = 0;
  let placeholder = "\uE000ALMETIA_ESC_LT_0\uE001";
  while (input.includes(placeholder)) {
    seq += 1;
    placeholder = `\uE000ALMETIA_ESC_LT_${String(seq)}\uE001`;
  }

  let out = "";
  let lastCopied = 0;
  let pos = input.indexOf("<");
  while (pos !== -1) {
    if (countPrecedingBackslashes(input, pos) % 2 === 1) {
      out += input.slice(lastCopied, pos);
      out += placeholder;
      lastCopied = pos + 1;
    }
    pos = input.indexOf("<", pos + 1);
  }
  return { text: out + input.slice(lastCopied), placeholder };
}

function sanitizeProseBlock(block: string): string {
  if (!containsRawHtml(block)) {
    return block;
  }
  const leadingMatch = /^\s*/.exec(block);
  const trailingMatch = /\s*$/.exec(block);
  const leading = leadingMatch?.[0] ?? "";
  const trailing = trailingMatch?.[0] ?? "";
  const innerEnd = Math.max(leading.length, block.length - trailing.length);
  const inner = block.slice(leading.length, innerEnd);
  const protectedInner = protectEscapedLessThan(inner);
  const cleanedRaw = sanitizeHtmlFragment(protectedInner.text);
  const cleaned =
    protectedInner.placeholder !== null
      ? cleanedRaw.replaceAll(protectedInner.placeholder, "<")
      : cleanedRaw;
  if (cleaned.trim().length === 0) {
    if (leading.includes("\n") || trailing.includes("\n")) {
      return "";
    }
    return leading.length > 0 || trailing.length > 0 ? " " : "";
  }
  return `${leading}${cleaned}${trailing}`;
}

interface RunBlockquoteLineMarker {
  readonly lineStartInRun: number;
  readonly markerOffsetInRun: number;
}

function stripAfterGt(rawAfterGt: string, colAfterGt: number): string {
  if (rawAfterGt[0] === " ") {
    return rawAfterGt.slice(1);
  }
  if (rawAfterGt[0] === "\t") {
    const tabWidth = 4 - (colAfterGt % 4);
    const remainingSpaces = Math.max(0, tabWidth - 1);
    return `${" ".repeat(remainingSpaces)}${rawAfterGt.slice(1)}`;
  }
  return rawAfterGt;
}

function measureColumns(str: string): number {
  let cols = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "\t") {
      cols += 4 - (cols % 4);
    } else if (str[i] !== "\uFEFF") {
      cols += 1;
    }
  }
  return cols;
}

function stripIndentCols(
  line: string,
  requiredCols: number,
): { readonly rest: string; readonly consumedCols: number } | null {
  if (requiredCols <= 0) {
    return { rest: line, consumedCols: 0 };
  }
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < requiredCols) {
    const ch = line[idx];
    if (ch === " ") {
      cols += 1;
      idx += 1;
    } else if (ch === "\t") {
      const width = 4 - (cols % 4);
      cols += width;
      idx += 1;
      if (cols > requiredCols) {
        return {
          rest: `${" ".repeat(cols - requiredCols)}${line.slice(idx)}`,
          consumedCols: requiredCols,
        };
      }
    } else {
      return null;
    }
  }
  if (cols < requiredCols) return null;
  return { rest: line.slice(idx), consumedCols: cols };
}

type ProseQuoteRun =
  | { readonly kind: "plain"; readonly text: string }
  | {
      readonly kind: "blockquote";
      readonly text: string;
      readonly firstLinePrefix: string;
      readonly continuationPrefix: string;
      readonly lineMarkers: readonly RunBlockquoteLineMarker[];
    };

function splitProseQuoteRuns(
  prose: string,
  segStart: number,
  startsAtLineStart: boolean,
  blockquoteLineMarkers: ReadonlyMap<number, CommonMarkBlockquoteLineMarker>,
): readonly ProseQuoteRun[] {
  const runs: ProseQuoteRun[] = [];
  let plainStart = 0;
  let i = 0;
  let atLineStart = startsAtLineStart;

  while (i < prose.length) {
    if (atLineStart) {
      const absLineStart = segStart + i;
      const startMarker = blockquoteLineMarkers.get(absLineStart);
      if (startMarker !== undefined) {
        if (i > plainStart) {
          runs.push({ kind: "plain", text: prose.slice(plainStart, i) });
        }
        const quoteStart = i;
        const firstMarkerInLine = startMarker.markerOffset - absLineStart;
        const firstLinePrefix = prose.slice(i, i + firstMarkerInLine);
        const hasListMarker = /[^ \t\uFEFF]/.test(firstLinePrefix);
        const continuationPrefix = hasListMarker
          ? " ".repeat(measureColumns(firstLinePrefix))
          : firstLinePrefix;
        const lineMarkers: RunBlockquoteLineMarker[] = [
          { lineStartInRun: 0, markerOffsetInRun: firstMarkerInLine },
        ];
        const nl = prose.indexOf("\n", i);
        i = nl === -1 ? prose.length : nl + 1;
        while (i < prose.length) {
          const nextAbsLineStart = segStart + i;
          if (nextAbsLineStart >= startMarker.blockQuoteEnd) {
            break;
          }
          const nextMarker = blockquoteLineMarkers.get(nextAbsLineStart);
          if (nextMarker === undefined) {
            break;
          }
          lineMarkers.push({
            lineStartInRun: i - quoteStart,
            markerOffsetInRun: nextMarker.markerOffset - segStart - quoteStart,
          });
          const nextNl = prose.indexOf("\n", i);
          i = nextNl === -1 ? prose.length : nextNl + 1;
        }
        runs.push({
          kind: "blockquote",
          text: prose.slice(quoteStart, i),
          firstLinePrefix,
          continuationPrefix,
          lineMarkers,
        });
        plainStart = i;
        atLineStart = i === prose.length || prose[i - 1] === "\n";
        continue;
      }
      atLineStart = false;
    }

    if (prose[i] === "<" && countPrecedingBackslashes(prose, i) % 2 === 0) {
      const htmlEnd = findRawHtmlEnd(prose, i);
      if (htmlEnd !== null) {
        i = htmlEnd;
        atLineStart = i > 0 && prose[i - 1] === "\n";
        continue;
      }
    }

    atLineStart = prose[i] === "\n";
    i += 1;
  }

  if (plainStart < prose.length) {
    runs.push({ kind: "plain", text: prose.slice(plainStart) });
  }
  return runs;
}

function sanitizePlainProse(prose: string): string {
  if (!containsRawHtml(prose)) {
    return prose;
  }
  const blocks = splitProseBlocks(prose);
  let out = "";
  for (const block of blocks) {
    const cleaned = sanitizeProseBlock(block.text);
    if (cleaned.length === 0 && block.text.length > 0) {
      if (out.length === 0) {
        out += block.separator;
      }
      continue;
    }
    out += cleaned;
    out += block.separator;
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

function stripBlockquoteLineByMarker(
  line: string,
  marker: RunBlockquoteLineMarker | undefined,
): string {
  if (marker === undefined) return line;
  const markerInLine = marker.markerOffsetInRun - marker.lineStartInRun;
  if (line[markerInLine] !== ">") return line;
  const colAfterGt = measureColumns(line.slice(0, markerInLine)) + 1;
  return stripAfterGt(line.slice(markerInLine + 1), colAfterGt);
}

function sanitizeBlockquoteRun(
  run: Extract<ProseQuoteRun, { readonly kind: "blockquote" }>,
  allowEmbeddedPlaceholders: boolean,
  hasFollowingCodeOnSameLine: boolean,
): string {
  let trailingQuotePrefix = "";
  let activeRun = run.text;
  let activeLineMarkers = run.lineMarkers;
  if (hasFollowingCodeOnSameLine && !activeRun.endsWith("\n")) {
    const lastNl = activeRun.lastIndexOf("\n");
    const lastLine = lastNl === -1 ? activeRun : activeRun.slice(lastNl + 1);
    const lastMarker = activeLineMarkers[activeLineMarkers.length - 1];
    if (
      lastMarker !== undefined &&
      stripBlockquoteLineByMarker(lastLine, lastMarker).trim().length === 0
    ) {
      trailingQuotePrefix = lastLine;
      activeRun = lastNl === -1 ? "" : activeRun.slice(0, lastNl + 1);
      activeLineMarkers = activeLineMarkers.slice(0, -1);
    }
  }
  if (activeRun.length === 0) {
    return trailingQuotePrefix;
  }

  const hadTrailingNewline = activeRun.endsWith("\n");
  const body = hadTrailingNewline ? activeRun.slice(0, -1) : activeRun;
  const rawLines = body.split("\n");
  const strippedLines = rawLines.map((line, index) =>
    stripBlockquoteLineByMarker(line, activeLineMarkers[index]),
  );
  const originalInner = strippedLines.join("\n");
  let cleanedInner = sanitizeProseSegment(
    originalInner,
    allowEmbeddedPlaceholders,
    true,
    hasFollowingCodeOnSameLine && trailingQuotePrefix.length === 0,
  );
  if (!originalInner.startsWith("\n")) {
    cleanedInner = cleanedInner.replace(/^\n+/, "");
  }
  if (!originalInner.endsWith("\n")) {
    cleanedInner = cleanedInner.replace(/\n+$/, "");
  }
  if (cleanedInner.length === 0) {
    if (
      trailingQuotePrefix.length > 0 &&
      run.firstLinePrefix !== run.continuationPrefix
    ) {
      const strippedTrailing = stripIndentCols(
        trailingQuotePrefix,
        measureColumns(run.continuationPrefix),
      );
      if (strippedTrailing !== null) {
        return `${run.firstLinePrefix}${strippedTrailing.rest}`;
      }
    }
    return trailingQuotePrefix;
  }
  const reprefixed = cleanedInner
    .split("\n")
    .map((line, index) => {
      const prefix = index === 0 ? run.firstLinePrefix : run.continuationPrefix;
      return line.length === 0 ? `${prefix}>` : `${prefix}> ${line}`;
    })
    .join("\n");
  return `${reprefixed}${hadTrailingNewline ? "\n" : ""}${trailingQuotePrefix}`;
}

interface PendingListPromotion {
  readonly firstLinePrefix: string;
  readonly continuationPrefix: string;
}

function tryPromoteListContinuation(
  text: string,
  promotion: PendingListPromotion,
  hasFollowingCodeOnSameLine: boolean,
): string | null {
  const withoutLeadingBlankLines = text.replace(/^(?:[ \t]*\n)+/, "");
  if (withoutLeadingBlankLines.length > 0) {
    const stripped = stripIndentCols(
      withoutLeadingBlankLines,
      measureColumns(promotion.continuationPrefix),
    );
    if (stripped !== null) {
      if (stripped.rest.trim().length > 0 || hasFollowingCodeOnSameLine) {
        return `${promotion.firstLinePrefix}${stripped.rest}`;
      }
    }
  }
  return null;
}

function sanitizeProseSegment(
  prose: string,
  allowEmbeddedPlaceholders = false,
  startsAtLineStart = true,
  hasFollowingCodeOnSameLine = false,
  segStart = 0,
  blockquoteLineMarkers?: ReadonlyMap<number, CommonMarkBlockquoteLineMarker>,
): string {
  if (!containsRawHtml(prose)) {
    return stripUnsafeMarkdownLinks(prose, allowEmbeddedPlaceholders);
  }
  const effectiveMarkers =
    blockquoteLineMarkers ?? scanCommonMarkBlockquoteLineMarkers(prose);
  const runs = splitProseQuoteRuns(
    prose,
    segStart,
    startsAtLineStart,
    effectiveMarkers,
  );
  if (runs.length === 1 && runs[0]?.kind === "plain") {
    return sanitizePlainProse(
      stripUnsafeMarkdownLinks(prose, allowEmbeddedPlaceholders),
    );
  }
  let out = "";
  let pendingPromotion: PendingListPromotion | null = null;
  let deferredBlankText = "";
  for (let idx = 0; idx < runs.length; idx += 1) {
    const run = runs[idx];
    if (run === undefined) continue;
    const isLast = idx === runs.length - 1;
    let cleanedRun = "";
    switch (run.kind) {
      case "plain": {
        cleanedRun = sanitizePlainProse(
          stripUnsafeMarkdownLinks(run.text, allowEmbeddedPlaceholders),
        );
        if (
          cleanedRun.length === 0 &&
          run.text.endsWith("\n") &&
          idx + 1 < runs.length &&
          (!startsAtLineStart || (out.length > 0 && !out.endsWith("\n")))
        ) {
          cleanedRun = "\n";
        }
        break;
      }
      case "blockquote":
        cleanedRun = sanitizeBlockquoteRun(
          run,
          allowEmbeddedPlaceholders,
          isLast && hasFollowingCodeOnSameLine,
        );
        break;
      default: {
        const unhandled: never = run;
        return unhandled;
      }
    }

    if (
      pendingPromotion === null &&
      run.kind === "blockquote" &&
      cleanedRun.length === 0 &&
      run.firstLinePrefix !== run.continuationPrefix
    ) {
      pendingPromotion = {
        firstLinePrefix: run.firstLinePrefix,
        continuationPrefix: run.continuationPrefix,
      };
      continue;
    }

    if (pendingPromotion !== null) {
      const promoted = tryPromoteListContinuation(
        cleanedRun,
        pendingPromotion,
        isLast && hasFollowingCodeOnSameLine,
      );
      if (promoted !== null) {
        out += promoted;
        pendingPromotion = null;
        deferredBlankText = "";
        continue;
      }
      if (cleanedRun.trim().length === 0) {
        deferredBlankText += cleanedRun;
        continue;
      }
      if (out.length > 0) {
        out += deferredBlankText;
      }
      deferredBlankText = "";
      pendingPromotion = null;
    }

    out += cleanedRun;
  }
  if (pendingPromotion !== null && out.length > 0) {
    out += deferredBlankText;
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

function escapePlainTextHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function plainTextToSanitizedHtml(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) return "";
  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map(
      (paragraph) =>
        `<p>${paragraph.split("\n").map(escapePlainTextHtml).join("<br>")}</p>`,
    )
    .join("\n");
}

const BLOCK_START_HTML_PREFIX_RE =
  /^(?: {0,3}>[ \t]?| {0,3}(?:[-*+]|\d+[.)])[ \t]+)* {0,3}$/;
const BLOCK_START_HTML_TAG_RE =
  /^<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n>]|\/(?=>)|$)/;
const MAX_REMAINING_HTML_ESCAPE_PASSES = 64;

function isBlockStartHtmlTagAt(
  prose: string,
  pos: number,
  startsAtLineStart: boolean,
): boolean {
  const prevNl = prose.lastIndexOf("\n", pos - 1);
  if (prevNl === -1 && !startsAtLineStart) {
    return false;
  }
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  return (
    BLOCK_START_HTML_PREFIX_RE.test(prose.slice(lineStart, pos)) &&
    BLOCK_START_HTML_TAG_RE.test(prose.slice(pos))
  );
}

function escapeRemainingCommonMarkHtmlTokens(content: string): string {
  let current = content;
  for (let pass = 0; pass < MAX_REMAINING_HTML_ESCAPE_PASSES; pass += 1) {
    const tokens = scanCommonMarkHtmlTokens(current);
    if (tokens.length === 0) {
      return current;
    }
    const escapeOffsets: number[] = [];
    let lastOffset = -1;
    for (const token of tokens) {
      const firstLt = current.indexOf("<", token.start);
      if (
        firstLt !== -1 &&
        firstLt < token.end &&
        firstLt > lastOffset &&
        countPrecedingBackslashes(current, firstLt) % 2 === 0
      ) {
        escapeOffsets.push(firstLt);
        lastOffset = firstLt;
      }
    }
    if (escapeOffsets.length === 0) {
      return current;
    }
    let out = "";
    let lastCopied = 0;
    for (const pos of escapeOffsets) {
      out += current.slice(lastCopied, pos);
      out += "\\<";
      lastCopied = pos + 1;
    }
    out += current.slice(lastCopied);
    current = out;
  }
  return current;
}

function escapeMarkdownHtmlTagsInProse(
  prose: string,
  startsAtLineStart: boolean,
): string {
  let out = "";
  let lastCopied = 0;
  let pos = prose.indexOf("<");
  while (pos !== -1) {
    const nextCh = prose[pos + 1];
    if (
      countPrecedingBackslashes(prose, pos) % 2 === 0 &&
      (nextCh === "!" ||
        nextCh === "?" ||
        findRawHtmlEnd(prose, pos) !== null ||
        isBlockStartHtmlTagAt(prose, pos, startsAtLineStart))
    ) {
      out += prose.slice(lastCopied, pos);
      out += "\\<";
      lastCopied = pos + 1;
    }
    pos = prose.indexOf("<", pos + 1);
  }
  if (lastCopied === 0) return prose;
  return out + prose.slice(lastCopied);
}

export function escapeMarkdownHtmlTags(content: string): string {
  if (!content.includes("<")) return content;
  const segments = splitMarkdownCodeSegments(
    content,
    scanCommonMarkCodeRangesWithoutHtmlFlow(content),
  );
  let out = "";
  let segStart = 0;
  for (const segment of segments) {
    switch (segment.kind) {
      case "code":
        out += segment.text;
        break;
      case "prose": {
        const startsAtLineStart =
          segStart === 0 || content[segStart - 1] === "\n";
        out += escapeMarkdownHtmlTagsInProse(segment.text, startsAtLineStart);
        break;
      }
      default: {
        const unhandled: never = segment.kind;
        return unhandled;
      }
    }
    segStart += segment.text.length;
  }
  return escapeRemainingCommonMarkHtmlTokens(out);
}

export interface SanitizedSnapshotContent {
  readonly sanitizedHtml: string;
  readonly markdownContent: string;
}

export interface SanitizeMarkdownOptions {
  readonly allowEmbeddedPlaceholders?: boolean | undefined;
}

export function sanitizePlainTextSnapshot(
  content: string,
  options?: SanitizeMarkdownOptions,
): SanitizedSnapshotContent {
  return {
    sanitizedHtml: plainTextToSanitizedHtml(content),
    markdownContent: sanitizeMarkdown(escapeMarkdownHtmlTags(content), options),
  };
}

export function sanitizeMarkdown(
  content: string,
  options?: SanitizeMarkdownOptions,
): string {
  const allowEmbeddedPlaceholders = options?.allowEmbeddedPlaceholders ?? false;
  let current = content;
  for (let pass = 0; pass < 3; pass += 1) {
    const normalizedContent = normalizeCommonMarkReferenceImages(
      current,
      (url) => isSafeHtmlUrl(url, false, allowEmbeddedPlaceholders),
    );
    const segments = splitMarkdownCodeSegments(normalizedContent);
    const blockquoteLineMarkers = containsRawHtml(normalizedContent)
      ? scanCommonMarkBlockquoteLineMarkers(normalizedContent)
      : undefined;
    let out = "";
    let segStart = 0;
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const segment = segments[segIdx];
      if (segment === undefined) continue;
      switch (segment.kind) {
        case "code":
          out += segment.text;
          break;
        case "prose": {
          const startsAtLineStart =
            segStart === 0 || normalizedContent[segStart - 1] === "\n";
          const hasFollowingCodeOnSameLine =
            segIdx + 1 < segments.length && !segment.text.endsWith("\n");
          out += sanitizeProseSegment(
            segment.text,
            allowEmbeddedPlaceholders,
            startsAtLineStart,
            hasFollowingCodeOnSameLine,
            segStart,
            blockquoteLineMarkers,
          );
          break;
        }
        default: {
          const unhandled: never = segment.kind;
          return unhandled;
        }
      }
      segStart += segment.text.length;
    }
    const trimmed = trimMarkdownEdges(out);
    if (trimmed === normalizedContent) {
      return trimmed;
    }
    current = trimmed;
  }
  return current;
}

function resolveSafeHttpUrlForDefuddle(
  rawUrl: string | null | undefined,
  baseUrl: string,
): string | null {
  const trimmed = rawUrl?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveDocumentBaseUrlForDefuddle(
  document: ReturnType<typeof parseHTML>["document"],
  fallbackBaseUrl: string,
): string {
  for (const base of document.querySelectorAll("base[href]")) {
    let insideIgnored = false;
    let parent = base.parentElement;
    while (parent !== null) {
      const tag = parent.tagName.toLowerCase();
      if (
        tag === "template" ||
        tag === "noscript" ||
        tag === "svg" ||
        tag === "math"
      ) {
        insideIgnored = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (insideIgnored) continue;
    const rawHref = base.getAttribute("href");
    if (rawHref === null) continue;
    if (rawHref.trim().length === 0) {
      return fallbackBaseUrl;
    }
    return (
      resolveSafeHttpUrlForDefuddle(rawHref, fallbackBaseUrl) ?? fallbackBaseUrl
    );
  }
  return fallbackBaseUrl;
}

const MAX_INLINE_EMBEDDED_MEDIA = 60;
const MAX_INLINE_SVG_RESOLUTIONS = MAX_INLINE_EMBEDDED_MEDIA * 2;
const INLINE_DATA_IMAGE_RE =
  /^data:(image\/(?:png|jpeg|jpg|webp|gif|avif))(?:;[^,;]*)?;base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_INLINE_DATA_BASE64_CHARS = Math.ceil(MAX_MEDIA_BYTES * 1.4);
const NON_CONTENT_SVG_ANCESTORS = new Set([
  "svg",
  "button",
  "nav",
  "header",
  "footer",
  "aside",
  "template",
  "noscript",
]);

function decodeInlineDataImageUri(rawSrc: string | null | undefined): {
  readonly bytes: Uint8Array;
  readonly mimeType: MediaMime;
} | null {
  const trimmed = rawSrc?.trim();
  if (
    trimmed === undefined ||
    trimmed.length === 0 ||
    trimmed.length > MAX_INLINE_DATA_BASE64_CHARS ||
    !trimmed.toLowerCase().startsWith("data:image/")
  ) {
    return null;
  }
  const match = INLINE_DATA_IMAGE_RE.exec(trimmed);
  const rawBase64 = match?.[2];
  if (rawBase64 === undefined) {
    return null;
  }
  const bytes = new Uint8Array(
    Buffer.from(rawBase64.replace(/\s+/g, ""), "base64"),
  );
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MEDIA_BYTES) {
    return null;
  }
  const verified = verifyRehostImageBytes(bytes);
  if (!verified.ok) {
    return null;
  }
  return {
    bytes,
    mimeType: verified.mimeType,
  };
}

interface SvgDomElement {
  readonly tagName: string;
  readonly parentElement: SvgDomElement | null;
}

function hasNonContentSvgAncestor(element: SvgDomElement): boolean {
  let parent: SvgDomElement | null = element.parentElement;
  while (parent !== null) {
    if (NON_CONTENT_SVG_ANCESTORS.has(parent.tagName.toLowerCase())) {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

function extractSvgAccessibleName(
  svg: CssDomElement,
  document: CssDomDocument,
): string | null {
  for (const child of svg.children) {
    if (child.tagName.toLowerCase() === "title") {
      const text = (child.textContent ?? "").trim();
      if (text.length > 0) {
        return text;
      }
    }
  }
  const ariaLabel = (svg.getAttribute("aria-label") ?? "").trim();
  if (ariaLabel.length > 0) {
    return ariaLabel;
  }
  const labelledBy = (svg.getAttribute("aria-labelledby") ?? "").trim();
  if (labelledBy.length > 0) {
    const parts: string[] = [];
    for (const id of labelledBy.split(/\s+/)) {
      if (id.length === 0) continue;
      const target = document.getElementById(id);
      const labelText = (target?.textContent ?? "").trim();
      if (labelText.length > 0) {
        parts.push(labelText);
      }
    }
    if (parts.length > 0) {
      return parts.join(" ");
    }
  }
  const nestedTitle = (svg.querySelector("title")?.textContent ?? "").trim();
  return nestedTitle.length > 0 ? nestedTitle : null;
}

const CANVAS_OVERLAY_SKIP_PARENTS = new Set([
  "html",
  "body",
  "main",
  "article",
  "ol",
  "ul",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "tr",
]);

const CANVAS_OVERLAY_FORBIDDEN_DESCENDANTS =
  "p, h1, h2, h3, h4, h5, h6, article, section, main, blockquote, pre, code, table, ul, ol, li, dl, figure, figcaption, img, picture, video, audio, svg, a, form, input, textarea, select, iframe";

const CANVAS_OVERLAY_ALLOWED_CHILD_TAGS = new Set(["span", "div", "label"]);

const CSS_NOOP_STYLE_KEYWORDS = new Set([
  "auto",
  "inherit",
  "initial",
  "none",
  "revert",
  "revert-layer",
  "unset",
]);

const CSS_ZERO_OFFSET_RE =
  /^[+-]?(?:0+(?:\.0+)?|\.0+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|vi|vb|svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|lh|rlh|cap|ic|%)?$/i;

const CSS_ZERO_ANGLE_OR_LENGTH_RE =
  /^[+-]?(?:0+(?:\.0+)?|\.0+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|vi|vb|svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|lh|rlh|cap|ic|%|deg|rad|grad|turn)?$/i;

const CSS_STRICT_NUM_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;

const CSS_VALID_TRANSFORM_FN_NAMES = new Set([
  "translate",
  "translatex",
  "translatey",
  "translatez",
  "translate3d",
  "scale",
  "scalex",
  "scaley",
  "scalez",
  "scale3d",
  "rotate",
  "rotatex",
  "rotatey",
  "rotatez",
  "rotate3d",
  "skew",
  "skewx",
  "skewy",
  "matrix",
  "matrix3d",
  "perspective",
]);

interface CssEvaluatedMathValue {
  readonly value: number;
  readonly unit: string;
}

const CSS_ABS_LENGTH_TO_PX: Readonly<Record<string, number>> = {
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
};

const CSS_ANGLE_TO_DEG: Readonly<Record<string, number>> = {
  deg: 1,
  rad: 180 / Math.PI,
  grad: 0.9,
  turn: 360,
};

function splitTopLevelCommaArgs(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      const part = raw.slice(start, i).trim();
      if (part.length > 0) parts.push(part);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function normalizeCssMathUnit(
  value: number,
  rawUnit: string,
): CssEvaluatedMathValue {
  const unit = rawUnit.toLowerCase();
  const absPx = CSS_ABS_LENGTH_TO_PX[unit];
  if (absPx !== undefined) {
    return { value: value * absPx, unit: "px" };
  }
  const angleDeg = CSS_ANGLE_TO_DEG[unit];
  if (angleDeg !== undefined) {
    return { value: value * angleDeg, unit: "deg" };
  }
  return { value, unit };
}

function combineAdditiveCssMath(
  left: CssEvaluatedMathValue,
  right: CssEvaluatedMathValue,
  sign: 1 | -1,
): CssEvaluatedMathValue | null {
  if (left.unit === right.unit) {
    return { value: left.value + sign * right.value, unit: left.unit };
  }
  if (Math.abs(left.value) < 1e-12 && left.unit === "") {
    return { value: sign * right.value, unit: right.unit };
  }
  if (Math.abs(right.value) < 1e-12 && right.unit === "") {
    return left;
  }
  return null;
}

function evaluateCssMathExpression(
  raw: string,
  depth = 0,
): CssEvaluatedMathValue | null {
  if (depth > 16) return null;
  const input = raw.trim().toLowerCase();
  if (input.length === 0) return null;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < input.length && /\s/.test(input[pos] ?? "")) {
      pos += 1;
    }
  };

  const parseExpr = (): CssEvaluatedMathValue | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (pos < input.length) {
      const beforeWs = pos;
      skipWs();
      const ch = input[pos];
      if (ch !== "+" && ch !== "-") {
        pos = beforeWs;
        break;
      }
      if (beforeWs === pos || !/\s/.test(input[pos + 1] ?? "")) {
        pos = beforeWs;
        break;
      }
      pos += 1;
      const right = parseTerm();
      if (right === null) return null;
      const combined = combineAdditiveCssMath(left, right, ch === "+" ? 1 : -1);
      if (combined === null) return null;
      left = combined;
    }
    return left;
  };

  const parseTerm = (): CssEvaluatedMathValue | null => {
    let left = parseFactor();
    if (left === null) return null;
    while (pos < input.length) {
      const beforeWs = pos;
      skipWs();
      const ch = input[pos];
      if (ch !== "*" && ch !== "/") {
        pos = beforeWs;
        break;
      }
      pos += 1;
      const right = parseFactor();
      if (right === null) return null;
      if (ch === "*") {
        if (left.unit === "") {
          left = { value: left.value * right.value, unit: right.unit };
        } else if (right.unit === "") {
          left = { value: left.value * right.value, unit: left.unit };
        } else {
          return null;
        }
      } else {
        if (right.unit !== "" || Math.abs(right.value) < 1e-12) return null;
        left = { value: left.value / right.value, unit: left.unit };
      }
    }
    return left;
  };

  const parseFactor = (): CssEvaluatedMathValue | null => {
    skipWs();
    if (pos >= input.length) return null;
    const ch = input[pos];
    if (
      (ch === "+" || ch === "-") &&
      (input[pos + 1] === "(" || /^[a-z]/.test(input[pos + 1] ?? ""))
    ) {
      pos += 1;
      const inner = parseFactor();
      if (inner === null) return null;
      return {
        value: ch === "-" ? -inner.value : inner.value,
        unit: inner.unit,
      };
    }
    if (ch === "(") {
      pos += 1;
      const inner = parseExpr();
      skipWs();
      if (inner === null || input[pos] !== ")") return null;
      pos += 1;
      return inner;
    }
    const fnMatch = /^(calc|min|max|clamp)\(/.exec(input.slice(pos));
    if (fnMatch !== null) {
      const fnName = fnMatch[1] ?? "";
      const openIdx = pos + fnMatch[0].length - 1;
      let parenDepth = 0;
      let closeIdx = -1;
      for (let i = openIdx; i < input.length; i += 1) {
        if (input[i] === "(") parenDepth += 1;
        else if (input[i] === ")") {
          parenDepth -= 1;
          if (parenDepth === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx === -1) return null;
      const innerStr = input.slice(openIdx + 1, closeIdx);
      pos = closeIdx + 1;
      if (fnName === "calc") {
        return evaluateCssMathExpression(innerStr, depth + 1);
      }
      const argStrs = splitTopLevelCommaArgs(innerStr);
      if (fnName === "clamp" && argStrs.length !== 3) return null;
      if (argStrs.length === 0) return null;
      const evaluated: CssEvaluatedMathValue[] = [];
      let commonUnit: string | null = null;
      for (const argStr of argStrs) {
        const val = evaluateCssMathExpression(argStr, depth + 1);
        if (val === null) return null;
        if (val.unit !== "") {
          if (commonUnit === null) commonUnit = val.unit;
          else if (commonUnit !== val.unit) return null;
        } else if (Math.abs(val.value) >= 1e-12) {
          if (commonUnit === null) commonUnit = "";
          else if (commonUnit !== "") return null;
        }
        evaluated.push(val);
      }
      const resolvedUnit = commonUnit ?? "";
      if (fnName === "min") {
        return {
          value: Math.min(...evaluated.map((v) => v.value)),
          unit: resolvedUnit,
        };
      }
      if (fnName === "max") {
        return {
          value: Math.max(...evaluated.map((v) => v.value)),
          unit: resolvedUnit,
        };
      }
      const lo = evaluated[0]?.value ?? 0;
      const mid = evaluated[1]?.value ?? 0;
      const hi = evaluated[2]?.value ?? 0;
      return {
        value: Math.max(lo, Math.min(mid, hi)),
        unit: resolvedUnit,
      };
    }
    const numMatch =
      /^([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)([a-z%]*)/.exec(
        input.slice(pos),
      );
    if (numMatch === null) return null;
    const parsedNum = Number.parseFloat(numMatch[1] ?? "");
    if (!Number.isFinite(parsedNum)) return null;
    const rawUnit = numMatch[2] ?? "";
    pos += numMatch[0].length;
    return normalizeCssMathUnit(parsedNum, rawUnit);
  };

  const result = parseExpr();
  skipWs();
  if (result === null || pos !== input.length) return null;
  return result;
}

function isZeroCssOffsetOrAngleToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (CSS_ZERO_ANGLE_OR_LENGTH_RE.test(trimmed)) return true;
  if (/^(?:calc|min|max|clamp)\(/i.test(trimmed)) {
    const evaluated = evaluateCssMathExpression(trimmed);
    return evaluated !== null && Math.abs(evaluated.value) < 1e-9;
  }
  return false;
}

function isCssUnitScaleToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const numStr = trimmed.slice(0, -1);
    return (
      CSS_STRICT_NUM_RE.test(numStr) &&
      Math.abs(Number.parseFloat(numStr) - 100) < 1e-9
    );
  }
  if (CSS_STRICT_NUM_RE.test(trimmed)) {
    return Math.abs(Number.parseFloat(trimmed) - 1) < 1e-9;
  }
  if (/^(?:calc|min|max|clamp)\(/i.test(trimmed)) {
    const evaluated = evaluateCssMathExpression(trimmed);
    if (evaluated === null) return false;
    if (evaluated.unit === "%") return Math.abs(evaluated.value - 100) < 1e-9;
    return evaluated.unit === "" && Math.abs(evaluated.value - 1) < 1e-9;
  }
  return false;
}

function evaluateCssPlainNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (CSS_STRICT_NUM_RE.test(trimmed)) {
    const num = Number.parseFloat(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  if (/^(?:calc|min|max|clamp)\(/i.test(trimmed)) {
    const evaluated = evaluateCssMathExpression(trimmed);
    return evaluated !== null && evaluated.unit === "" ? evaluated.value : null;
  }
  return null;
}

function isIdentityTransformFn(name: string, rawArgs: string): boolean {
  const args = splitTopLevelCommaArgs(rawArgs);
  if (args.length === 0) return true;
  if (
    name === "translate" ||
    name === "translatex" ||
    name === "translatey" ||
    name === "translatez" ||
    name === "translate3d" ||
    name === "rotate" ||
    name === "rotatex" ||
    name === "rotatey" ||
    name === "rotatez" ||
    name === "skew" ||
    name === "skewx" ||
    name === "skewy"
  ) {
    return args.every((arg) => isZeroCssOffsetOrAngleToken(arg));
  }
  if (name === "rotate3d") {
    if (args.length !== 4) return false;
    const angle = args[3];
    if (angle !== undefined && isZeroCssOffsetOrAngleToken(angle)) {
      return true;
    }
    const axis = args.slice(0, 3).map(evaluateCssPlainNumber);
    return axis.every((coord) => coord !== null && Math.abs(coord) < 1e-9);
  }
  if (
    name === "scale" ||
    name === "scalex" ||
    name === "scaley" ||
    name === "scalez" ||
    name === "scale3d"
  ) {
    return args.every((arg) => isCssUnitScaleToken(arg));
  }
  if (name === "matrix") {
    if (args.length !== 6) return false;
    const expected = [1, 0, 0, 1, 0, 0];
    return args.every((arg, idx) => {
      const num = evaluateCssPlainNumber(arg);
      return num !== null && Math.abs(num - (expected[idx] ?? 0)) < 1e-9;
    });
  }
  if (name === "matrix3d") {
    if (args.length !== 16) return false;
    const expected = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    return args.every((arg, idx) => {
      const num = evaluateCssPlainNumber(arg);
      return num !== null && Math.abs(num - (expected[idx] ?? 0)) < 1e-9;
    });
  }
  if (name === "perspective") {
    return args.length === 1 && args[0] === "none";
  }
  return false;
}

function isZeroOrAutoCssOffset(val: string): boolean {
  if (CSS_NOOP_STYLE_KEYWORDS.has(val) || CSS_ZERO_OFFSET_RE.test(val)) {
    return true;
  }
  if (/^(?:calc|min|max|clamp)\(/i.test(val)) {
    const evaluated = evaluateCssMathExpression(val);
    return evaluated !== null && Math.abs(evaluated.value) < 1e-9;
  }
  return false;
}

function parseCssTransformLengthPx(raw: string): number | null {
  const trimmed = raw.trim();
  if (CSS_ZERO_ANGLE_OR_LENGTH_RE.test(trimmed)) return 0;
  const evaluated = evaluateCssMathExpression(trimmed);
  if (evaluated === null) return null;
  if (evaluated.unit === "px") return evaluated.value;
  if (evaluated.unit === "" && Math.abs(evaluated.value) < 1e-12) return 0;
  return null;
}

function parseCssTransformAngleRad(raw: string): number | null {
  const trimmed = raw.trim();
  if (CSS_ZERO_ANGLE_OR_LENGTH_RE.test(trimmed)) return 0;
  const evaluated = evaluateCssMathExpression(trimmed);
  if (evaluated === null) return null;
  if (evaluated.unit === "deg") return (evaluated.value * Math.PI) / 180;
  if (evaluated.unit === "" && Math.abs(evaluated.value) < 1e-12) return 0;
  return null;
}

function parseCssTransformScaleNumber(raw: string): number | null {
  const trimmed = raw.trim();
  const evaluated = evaluateCssMathExpression(trimmed);
  if (evaluated === null) return null;
  if (evaluated.unit === "%") return evaluated.value / 100;
  return evaluated.unit === "" ? evaluated.value : null;
}

function createIdentityMat4(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiplyMat4(a: readonly number[], b: readonly number[]): number[] {
  const out = Array.from<number>({ length: 16 }).fill(0);
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (a[row * 4 + k] ?? 0) * (b[k * 4 + col] ?? 0);
      }
      out[row * 4 + col] = sum;
    }
  }
  return out;
}

function isIdentityMat4(m: readonly number[]): boolean {
  const expected = createIdentityMat4();
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs((m[i] ?? 0) - (expected[i] ?? 0)) > 1e-5) {
      return false;
    }
  }
  return true;
}

function buildTransformFnMat4(name: string, rawArgs: string): number[] | null {
  const args = splitTopLevelCommaArgs(rawArgs);
  if (args.length === 0) return createIdentityMat4();
  const m = createIdentityMat4();
  switch (name) {
    case "translate": {
      if (args.length < 1 || args.length > 2) return null;
      const tx = parseCssTransformLengthPx(args[0] ?? "");
      const ty =
        args.length === 2 ? parseCssTransformLengthPx(args[1] ?? "") : 0;
      if (tx === null || ty === null) return null;
      m[3] = tx;
      m[7] = ty;
      return m;
    }
    case "translatex": {
      if (args.length !== 1) return null;
      const tx = parseCssTransformLengthPx(args[0] ?? "");
      if (tx === null) return null;
      m[3] = tx;
      return m;
    }
    case "translatey": {
      if (args.length !== 1) return null;
      const ty = parseCssTransformLengthPx(args[0] ?? "");
      if (ty === null) return null;
      m[7] = ty;
      return m;
    }
    case "translatez": {
      if (args.length !== 1) return null;
      const tz = parseCssTransformLengthPx(args[0] ?? "");
      if (tz === null) return null;
      m[11] = tz;
      return m;
    }
    case "translate3d": {
      if (args.length !== 3) return null;
      const tx = parseCssTransformLengthPx(args[0] ?? "");
      const ty = parseCssTransformLengthPx(args[1] ?? "");
      const tz = parseCssTransformLengthPx(args[2] ?? "");
      if (tx === null || ty === null || tz === null) return null;
      m[3] = tx;
      m[7] = ty;
      m[11] = tz;
      return m;
    }
    case "scale": {
      if (args.length < 1 || args.length > 2) return null;
      const sx = parseCssTransformScaleNumber(args[0] ?? "");
      const sy =
        args.length === 2 ? parseCssTransformScaleNumber(args[1] ?? "") : sx;
      if (sx === null || sy === null) return null;
      m[0] = sx;
      m[5] = sy;
      return m;
    }
    case "scalex": {
      if (args.length !== 1) return null;
      const sx = parseCssTransformScaleNumber(args[0] ?? "");
      if (sx === null) return null;
      m[0] = sx;
      return m;
    }
    case "scaley": {
      if (args.length !== 1) return null;
      const sy = parseCssTransformScaleNumber(args[0] ?? "");
      if (sy === null) return null;
      m[5] = sy;
      return m;
    }
    case "scalez": {
      if (args.length !== 1) return null;
      const sz = parseCssTransformScaleNumber(args[0] ?? "");
      if (sz === null) return null;
      m[10] = sz;
      return m;
    }
    case "scale3d": {
      if (args.length !== 3) return null;
      const sx = parseCssTransformScaleNumber(args[0] ?? "");
      const sy = parseCssTransformScaleNumber(args[1] ?? "");
      const sz = parseCssTransformScaleNumber(args[2] ?? "");
      if (sx === null || sy === null || sz === null) return null;
      m[0] = sx;
      m[5] = sy;
      m[10] = sz;
      return m;
    }
    case "rotate":
    case "rotatez": {
      if (args.length !== 1) return null;
      const rad = parseCssTransformAngleRad(args[0] ?? "");
      if (rad === null) return null;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m[0] = c;
      m[1] = -s;
      m[4] = s;
      m[5] = c;
      return m;
    }
    case "rotatex": {
      if (args.length !== 1) return null;
      const rad = parseCssTransformAngleRad(args[0] ?? "");
      if (rad === null) return null;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m[5] = c;
      m[6] = -s;
      m[9] = s;
      m[10] = c;
      return m;
    }
    case "rotatey": {
      if (args.length !== 1) return null;
      const rad = parseCssTransformAngleRad(args[0] ?? "");
      if (rad === null) return null;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m[0] = c;
      m[2] = s;
      m[8] = -s;
      m[10] = c;
      return m;
    }
    case "rotate3d": {
      if (args.length !== 4) return null;
      const x = evaluateCssPlainNumber(args[0] ?? "");
      const y = evaluateCssPlainNumber(args[1] ?? "");
      const z = evaluateCssPlainNumber(args[2] ?? "");
      const rad = parseCssTransformAngleRad(args[3] ?? "");
      if (x === null || y === null || z === null || rad === null) return null;
      const norm = Math.hypot(x, y, z);
      if (norm < 1e-12) return m;
      const ux = x / norm;
      const uy = y / norm;
      const uz = z / norm;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const t = 1 - c;
      m[0] = t * ux * ux + c;
      m[1] = t * ux * uy - s * uz;
      m[2] = t * ux * uz + s * uy;
      m[4] = t * ux * uy + s * uz;
      m[5] = t * uy * uy + c;
      m[6] = t * uy * uz - s * ux;
      m[8] = t * ux * uz - s * uy;
      m[9] = t * uy * uz + s * ux;
      m[10] = t * uz * uz + c;
      return m;
    }
    case "skew": {
      if (args.length < 1 || args.length > 2) return null;
      const ax = parseCssTransformAngleRad(args[0] ?? "");
      const ay =
        args.length === 2 ? parseCssTransformAngleRad(args[1] ?? "") : 0;
      if (ax === null || ay === null) return null;
      m[1] = Math.tan(ax);
      m[4] = Math.tan(ay);
      return m;
    }
    case "skewx": {
      if (args.length !== 1) return null;
      const ax = parseCssTransformAngleRad(args[0] ?? "");
      if (ax === null) return null;
      m[1] = Math.tan(ax);
      return m;
    }
    case "skewy": {
      if (args.length !== 1) return null;
      const ay = parseCssTransformAngleRad(args[0] ?? "");
      if (ay === null) return null;
      m[4] = Math.tan(ay);
      return m;
    }
    case "matrix": {
      if (args.length !== 6) return null;
      const nums = args.map(evaluateCssPlainNumber);
      if (nums.some((n) => n === null)) return null;
      m[0] = nums[0] ?? 1;
      m[1] = nums[2] ?? 0;
      m[3] = nums[4] ?? 0;
      m[4] = nums[1] ?? 0;
      m[5] = nums[3] ?? 1;
      m[7] = nums[5] ?? 0;
      return m;
    }
    case "matrix3d": {
      if (args.length !== 16) return null;
      const nums = args.map(evaluateCssPlainNumber);
      if (nums.some((n) => n === null)) return null;
      for (let row = 0; row < 4; row += 1) {
        for (let col = 0; col < 4; col += 1) {
          m[row * 4 + col] = nums[col * 4 + row] ?? 0;
        }
      }
      return m;
    }
    case "perspective": {
      if (args.length !== 1) return null;
      if ((args[0] ?? "").trim().toLowerCase() === "none") return m;
      const d = parseCssTransformLengthPx(args[0] ?? "");
      if (d === null || d <= 0) return null;
      m[14] = -1 / d;
      return m;
    }
    default:
      return null;
  }
}

function isCancellingPureTranslationChain(
  fns: readonly { readonly name: string; readonly inner: string }[],
): boolean {
  const xByUnit = new Map<string, number>();
  const yByUnit = new Map<string, number>();
  const zByUnit = new Map<string, number>();
  const addAxis = (map: Map<string, number>, rawArg: string): boolean => {
    const val = evaluateCssMathExpression(rawArg);
    if (val === null) return false;
    if (Math.abs(val.value) < 1e-12) return true;
    map.set(val.unit, (map.get(val.unit) ?? 0) + val.value);
    return true;
  };
  for (const fn of fns) {
    if (isIdentityTransformFn(fn.name, fn.inner)) continue;
    const args = splitTopLevelCommaArgs(fn.inner);
    if (fn.name === "translate") {
      if (args.length < 1 || args.length > 2) return false;
      if (!addAxis(xByUnit, args[0] ?? "")) return false;
      if (args.length === 2 && !addAxis(yByUnit, args[1] ?? "")) return false;
    } else if (fn.name === "translatex") {
      if (args.length !== 1 || !addAxis(xByUnit, args[0] ?? "")) return false;
    } else if (fn.name === "translatey") {
      if (args.length !== 1 || !addAxis(yByUnit, args[0] ?? "")) return false;
    } else if (fn.name === "translatez") {
      if (args.length !== 1 || !addAxis(zByUnit, args[0] ?? "")) return false;
    } else if (fn.name === "translate3d") {
      if (
        args.length !== 3 ||
        !addAxis(xByUnit, args[0] ?? "") ||
        !addAxis(yByUnit, args[1] ?? "") ||
        !addAxis(zByUnit, args[2] ?? "")
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  for (const axisMap of [xByUnit, yByUnit, zByUnit]) {
    for (const total of axisMap.values()) {
      if (Math.abs(total) > 1e-5) return false;
    }
  }
  return true;
}

function isNoopTransformValue(rawTransform: string): boolean {
  const trimmed = rawTransform.trim().toLowerCase();
  if (trimmed.length === 0 || CSS_NOOP_STYLE_KEYWORDS.has(trimmed)) {
    return true;
  }
  let pos = 0;
  const fns: { readonly name: string; readonly inner: string }[] = [];
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos] ?? "")) {
      pos += 1;
    }
    if (pos >= trimmed.length) break;
    const rest = trimmed.slice(pos);
    const fnMatch = /^([a-z][a-z0-9-]*)\(/.exec(rest);
    if (fnMatch === null) return true;
    const fnName = fnMatch[1] ?? "";
    if (!CSS_VALID_TRANSFORM_FN_NAMES.has(fnName)) return true;
    const openIdx = pos + fnMatch[0].length - 1;
    let depth = 0;
    let endIdx = -1;
    for (let i = openIdx; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx === -1) return true;
    fns.push({ name: fnName, inner: trimmed.slice(openIdx + 1, endIdx) });
    pos = endIdx + 1;
  }
  if (fns.length === 0) return true;
  if (fns.every((fn) => isIdentityTransformFn(fn.name, fn.inner))) {
    return true;
  }
  let composed = createIdentityMat4();
  let allDeterministicPx = true;
  for (const fn of fns) {
    const fnMat = buildTransformFnMat4(fn.name, fn.inner);
    if (fnMat === null) {
      allDeterministicPx = false;
      break;
    }
    composed = multiplyMat4(composed, fnMat);
  }
  if (allDeterministicPx) {
    return isIdentityMat4(composed);
  }
  return isCancellingPureTranslationChain(fns);
}

function inspectEffectiveOverlayPositionStyle(
  el: CleanupDomElement,
  positionSheet: ParsedSvgStylesheet | null,
): boolean {
  if (positionSheet === null) return false;
  const layout = resolveElementOverlayLayout(el, positionSheet);
  if (layout.display === "contents") {
    return false;
  }
  const hasActiveTransform =
    layout.transformable &&
    layout.transform !== "none" &&
    !isNoopTransformValue(layout.transform);
  if (layout.position === "static") {
    return hasActiveTransform;
  }
  if (
    layout.position === "absolute" ||
    layout.position === "fixed" ||
    hasActiveTransform
  ) {
    return true;
  }
  if (layout.position === "relative") {
    const sides = mapLogicalInsetSides(
      layout.containingBlockWritingMode,
      layout.containingBlockDirection,
    );
    const blockOffset =
      layout[sides.blockStart] !== "auto"
        ? layout[sides.blockStart]
        : layout[sides.blockEnd];
    const inlineOffset =
      layout[sides.inlineStart] !== "auto"
        ? layout[sides.inlineStart]
        : layout[sides.inlineEnd];
    return (
      !isZeroOrAutoCssOffset(blockOffset) ||
      !isZeroOrAutoCssOffset(inlineOffset)
    );
  }
  return false;
}

const SHARE_DL_LABELS = new Set([
  "share",
  "share this",
  "share this post",
  "share this article",
  "share on",
  "copy link",
]);

const AUTHOR_DL_LABELS = new Set([
  "author",
  "authors",
  "by",
  "written by",
  "byline",
]);

const DATE_DL_LABELS = new Set([
  "date",
  "published",
  "published on",
  "publish date",
  "updated",
  "updated on",
  "last updated",
  "posted",
  "posted on",
]);

const METADATA_TRAILING_ABBREV_RE =
  /(?:^|\s)(?:jr|sr|inc|ltd|llc|corp|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|min|mins|sec|secs|est|edt|pst|pdt|cst|cdt|mst|mdt|utc|gmt)\.$/i;

const METADATA_DL_LABELS = new Set([
  ...AUTHOR_DL_LABELS,
  ...SHARE_DL_LABELS,
  "date",
  "published",
  "published on",
  "publish date",
  "updated",
  "updated on",
  "last updated",
  "posted",
  "posted on",
  "posted in",
  "category",
  "categories",
  "topic",
  "topics",
  "tag",
  "tags",
  "section",
  "filed under",
  "reading time",
  "read time",
  "time to read",
  "min read",
]);

const SHARE_INTENT_HOST_PATH_PREFIXES: readonly (readonly [
  readonly string[],
  readonly string[],
])[] = [
  [
    [
      "x.com",
      "www.x.com",
      "twitter.com",
      "www.twitter.com",
      "mobile.twitter.com",
    ],
    ["/intent/"],
  ],
  [["linkedin.com", "www.linkedin.com"], ["/sharing/"]],
  [["facebook.com", "www.facebook.com", "m.facebook.com"], ["/sharer"]],
  [["reddit.com", "www.reddit.com", "old.reddit.com"], ["/submit"]],
  [["news.ycombinator.com"], ["/submit"]],
  [["bsky.app"], ["/intent/compose"]],
  [["threads.net", "www.threads.net"], ["/intent/post"]],
];

function isShareIntentHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return false;
  if (/^mailto:\?(?:.*&)?(?:subject|body)=/i.test(trimmed)) {
    return true;
  }
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("//")) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  for (const [hosts, prefixes] of SHARE_INTENT_HOST_PATH_PREFIXES) {
    if (!hosts.includes(host)) continue;
    for (const prefix of prefixes) {
      if (pathname.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

const SHARE_CONTROL_ACTION_RE =
  /^\s*(?:(?:share(?:\s+(?:this(?:\s+(?:article|post|page|story|link))?|article|post|page|story|link|it|via\s+[a-z0-9.+-]+|on\s+[a-z0-9.+-]+|to\s+[a-z0-9.+-]+))?)|(?:copy(?:\s+(?:this\s+)?(?:article\s+|post\s+|page\s+)?(?:link|url|permalink))|copied(?:\s+(?:link|url))?)|(?:tweet(?:\s+this)?)|(?:post\s+(?:this\s+)?to\s+[a-z0-9.+-]+)|(?:email\s+(?:this\s+)?(?:article|post|page|link)))\s*$/i;

const SHARE_PLATFORM_LABEL_RE =
  /^\s*(?:x|twitter|linkedin|facebook|reddit|bluesky|threads|hacker\s*news|hn|email|mail|copy|link)\s*$/i;

interface CleanupDomNode {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly textContent?: string | null;
  readonly tagName?: string;
  readonly childNodes?: Iterable<CleanupDomNode>;
  getAttribute?(name: string): string | null;
  getAttributeNames?(): readonly string[];
}

interface CleanupDomElement extends CssDomElement {
  readonly nodeType: number;
  readonly childNodes: Iterable<CleanupDomNode>;
  readonly children: Iterable<CleanupDomElement>;
  readonly parentElement: CleanupDomElement | null;
  querySelector(selector: string): CleanupDomElement | null;
  querySelectorAll(selector: string): Iterable<CleanupDomElement>;
}

interface CleanupDomDocument extends CssDomDocument {
  readonly documentElement: CleanupDomElement | null;
  querySelector(selector: string): CleanupDomElement | null;
  querySelectorAll(selector: string): Iterable<CleanupDomElement>;
}

function hasDirectNonWhitespaceText(el: CleanupDomElement): boolean {
  for (const child of el.childNodes) {
    if (child.nodeType === 3 && (child.nodeValue ?? "").trim().length > 0) {
      return true;
    }
  }
  return false;
}

function isShortOverlayLabelText(text: string): boolean {
  if (text.length === 0 || text.length > 40) return false;
  if (/[.!?:;]$/.test(text)) return false;
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  if (words.length > 4) return false;
  return true;
}

function hasSemanticAriaRole(el: CleanupDomElement): boolean {
  if (el.getAttribute("aria-hidden") === "true") return false;
  const rawRole = (el.getAttribute("role") ?? "").trim().toLowerCase();
  if (rawRole.length === 0) return false;
  const tokens = rawRole.split(/\s+/).filter((tok) => tok.length > 0);
  return tokens.some((tok) => tok !== "presentation" && tok !== "none");
}

function collectAriaReferenceIds(
  elements: readonly CleanupDomElement[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const el of elements) {
    for (const attr of ["aria-labelledby", "aria-describedby"]) {
      const raw = el.getAttribute(attr);
      if (raw === null || raw.trim().length === 0) continue;
      for (const token of raw.trim().split(/\s+/)) {
        if (token.length > 0) ids.add(token);
      }
    }
  }
  return ids;
}

function containsReferencedElementId(
  el: CleanupDomElement,
  referencedIds: ReadonlySet<string>,
): boolean {
  if (referencedIds.size === 0) return false;
  const ownId = el.getAttribute("id");
  if (ownId !== null && referencedIds.has(ownId)) return true;
  for (const desc of el.querySelectorAll("[id]")) {
    const descId = desc.getAttribute("id");
    if (descId !== null && referencedIds.has(descId)) return true;
  }
  return false;
}

function isDecorativeCanvasOverlayContainer(
  el: CleanupDomElement,
  positionSheet: ParsedSvgStylesheet | null,
): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag !== "div" && tag !== "span") {
    return false;
  }
  if (hasSemanticAriaRole(el)) {
    return false;
  }
  if (el.querySelector(CANVAS_OVERLAY_FORBIDDEN_DESCENDANTS) !== null) {
    return false;
  }
  const ariaHidden = el.getAttribute("aria-hidden") === "true";
  const selfPositioned = inspectEffectiveOverlayPositionStyle(
    el,
    positionSheet,
  );
  const descendants = [...el.querySelectorAll("*")];
  if (descendants.length === 0) {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    return isShortOverlayLabelText(text) && (ariaHidden || selfPositioned);
  }
  if (!ariaHidden && hasDirectNonWhitespaceText(el)) {
    return false;
  }
  const leafTexts: string[] = [];
  let hasNormalFlowVisibleLeaf = false;
  let hasPositionedOrHiddenLeaf = false;
  const walkChildren = (
    parent: CleanupDomElement,
    inPositioned: boolean,
    inHidden: boolean,
  ): boolean => {
    for (const child of parent.children) {
      if (!CANVAS_OVERLAY_ALLOWED_CHILD_TAGS.has(child.tagName.toLowerCase())) {
        return false;
      }
      const childHidden =
        inHidden || child.getAttribute("aria-hidden") === "true";
      if (!childHidden && hasSemanticAriaRole(child)) {
        return false;
      }
      const childPositioned =
        inPositioned ||
        inspectEffectiveOverlayPositionStyle(child, positionSheet);
      const grandChildren = [...child.children];
      if (grandChildren.length > 0) {
        if (!childHidden && hasDirectNonWhitespaceText(child)) {
          return false;
        }
        if (!walkChildren(child, childPositioned, childHidden)) {
          return false;
        }
        continue;
      }
      const text = (child.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text.length > 0) {
        leafTexts.push(text);
        if (childPositioned || childHidden) {
          hasPositionedOrHiddenLeaf = true;
        } else {
          hasNormalFlowVisibleLeaf = true;
        }
      }
    }
    return true;
  };
  if (!walkChildren(el, selfPositioned, ariaHidden)) {
    return false;
  }
  if (leafTexts.length === 0) {
    return false;
  }
  const totalChars = leafTexts.reduce((sum, text) => sum + text.length, 0);
  if (totalChars > 240) {
    return false;
  }
  for (const text of leafTexts) {
    if (!isShortOverlayLabelText(text)) return false;
  }
  if (ariaHidden || selfPositioned) {
    return true;
  }
  return !hasNormalFlowVisibleLeaf && hasPositionedOrHiddenLeaf;
}

function stripDecorativeCanvasOverlays(document: CleanupDomDocument): boolean {
  const canvases = [...document.querySelectorAll("canvas")];
  let positionSheet: ParsedSvgStylesheet | null | undefined;
  const getPositionSheet = (): ParsedSvgStylesheet | null => {
    if (positionSheet === undefined) {
      positionSheet = parsePagePositionStylesheet(document);
    }
    return positionSheet;
  };
  const toRemove = new Set<CleanupDomElement>();
  for (const canvas of canvases) {
    if (canvas.getAttribute("aria-hidden") !== "true") continue;
    let subject: CleanupDomElement = canvas;
    let host = canvas.parentElement;
    if (host === null) continue;
    const hostTag = host.tagName.toLowerCase();
    if (CANVAS_OVERLAY_SKIP_PARENTS.has(hostTag)) continue;
    if (
      (hostTag === "div" || hostTag === "span") &&
      [...host.children].length === 1 &&
      (host.textContent ?? "").trim().length === 0 &&
      host.parentElement !== null &&
      !CANVAS_OVERLAY_SKIP_PARENTS.has(host.parentElement.tagName.toLowerCase())
    ) {
      subject = host;
      host = host.parentElement;
    }
    const referencedIds = collectAriaReferenceIds([host, canvas]);
    const siblings = [...host.children];
    for (const sibling of siblings) {
      if (sibling === subject) continue;
      if (sibling.tagName.toLowerCase() === "canvas") continue;
      if (containsReferencedElementId(sibling, referencedIds)) continue;
      if (isDecorativeCanvasOverlayContainer(sibling, getPositionSheet())) {
        toRemove.add(sibling);
      }
    }
  }
  for (const overlay of toRemove) {
    overlay.remove();
  }
  return toRemove.size > 0;
}

function normalizeDlLabel(dt: CleanupDomElement): string {
  return (dt.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/:$/, "")
    .trim();
}

function hasShareDataAttribute(el: CleanupDomNode): boolean {
  const names = el.getAttributeNames?.() ?? [];
  for (const name of names) {
    if (/^data-.*share/i.test(name)) {
      return true;
    }
  }
  return false;
}

function collectVisibleControlText(el: CleanupDomNode): string {
  let text = "";
  const walk = (node: CleanupDomNode): void => {
    if (node.nodeType === 3) {
      text += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName ?? "").toLowerCase();
    if (
      tag === "svg" ||
      node.getAttribute?.("aria-hidden") === "true" ||
      (node.getAttribute?.("hidden") !== null &&
        node.getAttribute?.("hidden") !== undefined)
    ) {
      return;
    }
    if (node.childNodes !== undefined) {
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  };
  walk(el);
  return text.replace(/\s+/g, " ").trim();
}

function isShareElement(
  el: CleanupDomNode,
  withinShareContext: boolean,
): boolean {
  if (el.nodeType !== 1) return false;
  const tag = (el.tagName ?? "").toLowerCase();
  const role = (el.getAttribute?.("role") ?? "").trim().toLowerCase();
  const ariaLabel = (el.getAttribute?.("aria-label") ?? "").trim();
  const titleAttr = (el.getAttribute?.("title") ?? "").trim();
  const isButtonControl =
    tag === "button" ||
    role === "button" ||
    (tag === "input" &&
      /^(?:button|submit)$/i.test(el.getAttribute?.("type") ?? ""));
  const isLinkControl = tag === "a" || role === "link";
  if (!isButtonControl && !isLinkControl) {
    return false;
  }

  const visibleText =
    tag === "input"
      ? (el.getAttribute?.("value") ?? "").trim()
      : collectVisibleControlText(el);

  if (tag === "a") {
    const href = (el.getAttribute?.("href") ?? "").trim();
    if (isShareIntentHref(href)) {
      return (
        visibleText.length === 0 ||
        SHARE_CONTROL_ACTION_RE.test(visibleText) ||
        SHARE_PLATFORM_LABEL_RE.test(visibleText)
      );
    }
    const isActionHref =
      href.length === 0 ||
      href === "#" ||
      href.toLowerCase().startsWith("javascript:");
    if (!isActionHref && !hasShareDataAttribute(el)) {
      return false;
    }
  }

  const hasShareLabel =
    SHARE_CONTROL_ACTION_RE.test(ariaLabel) ||
    SHARE_CONTROL_ACTION_RE.test(titleAttr) ||
    hasShareDataAttribute(el);

  if (visibleText.length === 0) {
    if (hasShareLabel) return true;
    return (
      withinShareContext && ariaLabel.length === 0 && titleAttr.length === 0
    );
  }
  if (SHARE_CONTROL_ACTION_RE.test(visibleText)) {
    return true;
  }
  if (withinShareContext && SHARE_PLATFORM_LABEL_RE.test(visibleText)) {
    return true;
  }
  return false;
}

function parsePositiveHtmlDimension(
  raw: string | null | undefined,
): number | null {
  if (raw === null || raw === undefined) return null;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*$/i.exec(raw);
  if (match === null) return null;
  const num = Number.parseFloat(match[1] ?? "");
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseInlineCssPxLength(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "0") return 0;
  const match =
    /^((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(px|rem|em|pt|pc|cm|mm|in|q)$/i.exec(
      trimmed,
    );
  if (match === null) return null;
  const num = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  if (unit === "rem" || unit === "em") return num * 16;
  if (unit === "pt") return num * (4 / 3);
  if (unit === "pc") return num * 16;
  if (unit === "in") return num * 96;
  if (unit === "cm") return num * (96 / 2.54);
  if (unit === "mm") return num * (96 / 25.4);
  if (unit === "q") return num * (96 / 101.6);
  return num;
}

function isTinyIconOrAvatarMediaNode(
  node: CleanupDomNode,
  tag: string,
): boolean {
  if (tag !== "img" && tag !== "svg") return false;
  const maxDim = tag === "svg" ? 32 : 48;
  let width = parsePositiveHtmlDimension(node.getAttribute?.("width"));
  let height = parsePositiveHtmlDimension(node.getAttribute?.("height"));

  const rawStyle = node.getAttribute?.("style") ?? "";
  if (rawStyle.trim().length > 0) {
    const decls = splitInlineCssDeclarations(rawStyle);
    let writingMode = "horizontal-tb";
    let writingModeImportant = false;
    for (const decl of decls) {
      if (decl.name !== "writing-mode") continue;
      if (writingModeImportant && !decl.important) continue;
      writingMode = decl.value.toLowerCase();
      writingModeImportant = decl.important;
    }
    const isVertical =
      writingMode === "vertical-rl" ||
      writingMode === "vertical-lr" ||
      writingMode === "sideways-rl" ||
      writingMode === "sideways-lr";

    const canonicalizeSizeProp = (name: string): string => {
      if (name === "inline-size") return isVertical ? "height" : "width";
      if (name === "block-size") return isVertical ? "width" : "height";
      if (name === "min-inline-size") {
        return isVertical ? "min-height" : "min-width";
      }
      if (name === "min-block-size") {
        return isVertical ? "min-width" : "min-height";
      }
      return name;
    };

    const effective = new Map<
      string,
      { readonly value: string; readonly important: boolean }
    >();
    for (const decl of decls) {
      const prop = canonicalizeSizeProp(decl.name);
      const prev = effective.get(prop);
      if (prev !== undefined && prev.important && !decl.important) {
        continue;
      }
      effective.set(prop, {
        value: decl.value.toLowerCase(),
        important: decl.important,
      });
    }
    const cssWidthVal = effective.get("width")?.value;
    if (cssWidthVal !== undefined) {
      const px = parseInlineCssPxLength(cssWidthVal);
      if (px === null || px > maxDim) return false;
      width = px;
    }
    const cssHeightVal = effective.get("height")?.value;
    if (cssHeightVal !== undefined) {
      const px = parseInlineCssPxLength(cssHeightVal);
      if (px === null || px > maxDim) return false;
      height = px;
    }
    for (const minProp of ["min-width", "min-height"]) {
      const minVal = effective.get(minProp)?.value;
      if (
        minVal === undefined ||
        minVal === "0" ||
        CSS_NOOP_STYLE_KEYWORDS.has(minVal)
      ) {
        continue;
      }
      const px = parseInlineCssPxLength(minVal);
      if (px === null || px > maxDim) return false;
    }
  }

  if (
    width !== null &&
    height !== null &&
    width > 0 &&
    height > 0 &&
    width <= maxDim &&
    height <= maxDim
  ) {
    return true;
  }
  if (tag === "svg" && width === null && height === null) {
    const viewBox = (node.getAttribute?.("viewBox") ?? "").trim();
    const vbMatch =
      /^-?[0-9.]+[\s,]+-?[0-9.]+[\s,]+([0-9]+(?:\.[0-9]+)?)[\s,]+([0-9]+(?:\.[0-9]+)?)$/.exec(
        viewBox,
      );
    if (vbMatch !== null) {
      const vbW = Number.parseFloat(vbMatch[1] ?? "");
      const vbH = Number.parseFloat(vbMatch[2] ?? "");
      if (vbW > 0 && vbH > 0 && vbW <= maxDim && vbH <= maxDim) {
        return true;
      }
    }
  }
  return false;
}

const DD_VISIBLE_MEDIA_TAGS = new Set([
  "img",
  "picture",
  "video",
  "audio",
  "svg",
  "iframe",
  "embed",
  "object",
  "canvas",
  "math",
]);

function inspectDdContent(
  dd: CleanupDomElement,
  withinShareLabel: boolean,
): {
  readonly nonShareText: string;
  readonly visibleText: string;
  readonly hasShareSignal: boolean;
  readonly hasVisibleMedia: boolean;
  readonly hasSubstantiveMedia: boolean;
} {
  let nonShareText = "";
  let visibleText = "";
  let hasShareSignal = false;
  let hasVisibleMedia = false;
  let hasSubstantiveMedia = false;

  const walk = (
    node: CleanupDomNode,
    insideHidden: boolean,
    insideShare: boolean,
    inShareContainer: boolean,
  ): void => {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (!insideHidden) {
        visibleText += value;
        if (!insideShare) {
          nonShareText += value;
        }
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName ?? "").toLowerCase();
    const ariaHidden = node.getAttribute?.("aria-hidden") === "true";
    const hiddenAttr =
      node.getAttribute?.("hidden") !== null &&
      node.getAttribute?.("hidden") !== undefined;
    const elementHidden = insideHidden || ariaHidden || hiddenAttr;
    const nextHidden = elementHidden || tag === "svg";
    const nextShareContainer =
      inShareContainer ||
      hasShareDataAttribute(node) ||
      SHARE_CONTROL_ACTION_RE.test(
        (node.getAttribute?.("aria-label") ?? "").trim(),
      );
    const shareNode = isShareElement(
      node,
      insideShare || withinShareLabel || nextShareContainer,
    );
    if (shareNode) {
      hasShareSignal = true;
    }
    const nextShare = insideShare || shareNode;
    if (!elementHidden && !nextShare && DD_VISIBLE_MEDIA_TAGS.has(tag)) {
      hasVisibleMedia = true;
      if (!isTinyIconOrAvatarMediaNode(node, tag)) {
        hasSubstantiveMedia = true;
      }
    }
    if (node.childNodes !== undefined) {
      for (const child of node.childNodes) {
        walk(child, nextHidden, nextShare, nextShareContainer);
      }
    }
  };

  walk(dd, false, false, false);
  return {
    nonShareText: nonShareText.replace(/\s+/g, " ").trim(),
    visibleText: visibleText.replace(/\s+/g, " ").trim(),
    hasShareSignal,
    hasVisibleMedia,
    hasSubstantiveMedia,
  };
}

function isShareControlDd(
  dd: CleanupDomElement,
  withinShareLabel: boolean,
): boolean {
  const info = inspectDdContent(dd, withinShareLabel);
  return (
    info.hasShareSignal &&
    info.nonShareText.length === 0 &&
    !info.hasVisibleMedia
  );
}

function isEmptyDd(dd: CleanupDomElement): boolean {
  const info = inspectDdContent(dd, false);
  return (
    info.visibleText.length === 0 &&
    !info.hasVisibleMedia &&
    !info.hasShareSignal
  );
}

const DATE_VALUE_TEXT_RE =
  /^\s*(?:(?:published|updated|posted|edited|modified|created|last\s+updated)(?:\s+on)?[:\s]+)?(?:(?:mon|tue(?:s)?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+)?(?:(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.](?:19|20)?\d{2}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(?:\d{1,2}(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2})?|(?:19|20)\d{2})|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,?\s+(?:19|20)\d{2})?|today|yesterday|\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago)(?:(?:[T\s,]+|\s+at\s+)\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm))?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|UTC|GMT|[A-Z]{2,4}T))?)?\s*$/i;

const AUTHOR_HANDLE_RE = /^@[\p{L}\p{N}._-]{2,}$/u;
const AUTHOR_SINGLE_LINKED_NAME_RE = /^[\p{Lu}][\p{Ll}'’.-]+$/u;
const AUTHOR_INITIAL_TOKEN_RE = /^[\p{Lu}]\.?$/u;
const AUTHOR_PROPER_WORD_RE = /^[\p{Lu}][\p{L}'’.-]*\p{Ll}[\p{L}'’.-]*$/u;
const TECHNICAL_MARKUP_SELECTOR = "code, kbd, samp, var, dfn";

const AUTHOR_NAME_PARTICLES = new Set([
  "de",
  "da",
  "del",
  "della",
  "der",
  "van",
  "von",
  "la",
  "le",
  "di",
  "du",
  "al",
  "el",
  "bin",
  "ibn",
  "of",
  "the",
  "and",
  "&",
  "by",
]);

function isLikelyDateMetadataText(text: string): boolean {
  return DATE_VALUE_TEXT_RE.test(text);
}

function isLikelyAuthorMetadataDd(
  dd: CleanupDomElement,
  visibleText: string,
): boolean {
  const tokens = visibleText
    .split(/[\s,;|]+/)
    .map((tok) => tok.trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0 || tokens.length > 6) return false;
  if (tokens.length === 1) {
    const only = tokens[0] ?? "";
    if (AUTHOR_HANDLE_RE.test(only)) {
      return true;
    }
    return (
      dd.querySelector("a[href]") !== null &&
      AUTHOR_SINGLE_LINKED_NAME_RE.test(only)
    );
  }
  let sawNamedWord = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    const lower = tok.toLowerCase();
    if (AUTHOR_HANDLE_RE.test(tok) || AUTHOR_PROPER_WORD_RE.test(tok)) {
      sawNamedWord = true;
      continue;
    }
    if (AUTHOR_INITIAL_TOKEN_RE.test(tok)) {
      continue;
    }
    if (i > 0 && i < tokens.length - 1 && AUTHOR_NAME_PARTICLES.has(lower)) {
      continue;
    }
    if (i === tokens.length - 1 && /^(?:jr|sr|ii|iii|iv)\.?$/i.test(tok)) {
      continue;
    }
    return false;
  }
  return sawNamedWord;
}

type DlMetadataGroupKind = "share" | "date" | "author" | "other";

function isMetadataValueDd(
  dd: CleanupDomElement,
  groupKind: DlMetadataGroupKind,
): boolean {
  const info = inspectDdContent(dd, groupKind === "share");
  if (info.hasSubstantiveMedia) {
    return false;
  }
  if (
    info.hasShareSignal &&
    info.nonShareText.length === 0 &&
    !info.hasVisibleMedia
  ) {
    return true;
  }
  if (info.visibleText.length === 0) {
    return !info.hasVisibleMedia;
  }
  if (
    dd.querySelector(
      "p, ul, ol, pre, blockquote, table, h1, h2, h3, h4, h5, h6, code, kbd, samp, var, dfn, dl, figure",
    ) !== null
  ) {
    return false;
  }
  if (info.visibleText.length > 80) {
    return false;
  }
  if (groupKind === "date") {
    return isLikelyDateMetadataText(info.visibleText);
  }
  if (groupKind === "author") {
    return isLikelyAuthorMetadataDd(dd, info.visibleText);
  }
  if (dd.querySelector("time") !== null) {
    return isLikelyDateMetadataText(info.visibleText);
  }
  const words = info.visibleText.split(/\s+/).filter((word) => word.length > 0);
  if (words.length > 6) {
    return false;
  }
  if (words.length >= 2 && /[!?]$/.test(info.visibleText)) {
    return false;
  }
  if (
    words.length >= 2 &&
    /[a-z]{3,}\.$/.test(info.visibleText) &&
    !METADATA_TRAILING_ABBREV_RE.test(info.visibleText)
  ) {
    return false;
  }
  return true;
}

interface DlGroup {
  readonly wrapper: CleanupDomElement | null;
  readonly dts: readonly CleanupDomElement[];
  readonly dds: readonly CleanupDomElement[];
}

function parseDlGroups(dl: CleanupDomElement): readonly DlGroup[] | null {
  const groups: DlGroup[] = [];
  let currentDts: CleanupDomElement[] = [];
  let currentDds: CleanupDomElement[] = [];

  const flush = () => {
    if (currentDts.length > 0 || currentDds.length > 0) {
      groups.push({ wrapper: null, dts: currentDts, dds: currentDds });
      currentDts = [];
      currentDds = [];
    }
  };

  for (const child of dl.children) {
    const tag = child.tagName.toLowerCase();
    if (tag === "dt") {
      if (currentDds.length > 0) {
        flush();
      }
      currentDts.push(child);
      continue;
    }
    if (tag === "dd") {
      currentDds.push(child);
      continue;
    }
    if (tag === "div" && child.querySelector("dl") === null) {
      flush();
      const dts: CleanupDomElement[] = [];
      const dds: CleanupDomElement[] = [];
      for (const inner of child.children) {
        const innerTag = inner.tagName.toLowerCase();
        if (innerTag === "dt") {
          dts.push(inner);
        } else if (innerTag === "dd") {
          dds.push(inner);
        } else {
          return null;
        }
      }
      if (dts.length === 0 && dds.length === 0) {
        return null;
      }
      groups.push({ wrapper: child, dts, dds });
      continue;
    }
    return null;
  }
  flush();
  return groups.length > 0 ? groups : null;
}

function extractAuthorFromDlGroups(groups: readonly DlGroup[]): string | null {
  for (const group of groups) {
    const hasAuthorLabel = group.dts.some(
      (dt) =>
        dt.querySelector(TECHNICAL_MARKUP_SELECTOR) === null &&
        AUTHOR_DL_LABELS.has(normalizeDlLabel(dt)),
    );
    if (!hasAuthorLabel) continue;
    for (const dd of group.dds) {
      if (!isMetadataValueDd(dd, "author")) continue;
      const authorText = inspectDdContent(dd, false).visibleText;
      if (authorText.length > 0 && authorText.length <= 120) {
        return authorText;
      }
    }
  }
  return null;
}

const BODY_PROSE_TAGS = new Set([
  "p",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "table",
]);
const PROSE_FLOW_STOP_ANCESTORS = new Set(["article", "main", "body", "html"]);
const CHROME_CONTAINER_TAGS = new Set(["footer", "header", "aside", "nav"]);
const NON_PROSE_FLOW_TAGS = new Set([
  "footer",
  "header",
  "aside",
  "nav",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "button",
  "form",
  "select",
  "option",
  "textarea",
  "input",
  "h1",
  "time",
  "dl",
]);

function isSubstantialProseText(raw: string): boolean {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return false;
  if (normalized.length >= 30) return true;
  const words = normalized.split(" ").filter((word) => word.length > 0);
  return words.length >= 4;
}

function collectVisibleNodeText(node: CleanupDomNode): string {
  if (node.nodeType === 3) {
    return node.nodeValue ?? "";
  }
  if (node.nodeType !== 1) return "";
  const tag = (node.tagName ?? "").toLowerCase();
  if (NON_PROSE_FLOW_TAGS.has(tag)) {
    return "";
  }
  if (node.getAttribute?.("aria-hidden") === "true") return "";
  if (
    node.getAttribute?.("hidden") !== null &&
    node.getAttribute?.("hidden") !== undefined
  ) {
    return "";
  }
  let out = "";
  if (node.childNodes !== undefined) {
    for (const child of node.childNodes) {
      out += ` ${collectVisibleNodeText(child)}`;
    }
  }
  return out;
}

function nodeContainsBodyProse(node: CleanupDomNode): boolean {
  if (node.nodeType === 3) {
    return isSubstantialProseText(node.nodeValue ?? "");
  }
  if (node.nodeType !== 1) return false;
  let hasSemanticProse = false;
  let collected = "";

  const walk = (cur: CleanupDomNode): void => {
    if (hasSemanticProse) return;
    if (cur.nodeType === 3) {
      collected += ` ${cur.nodeValue ?? ""}`;
      return;
    }
    if (cur.nodeType !== 1) return;
    const tag = (cur.tagName ?? "").toLowerCase();
    if (CHROME_CONTAINER_TAGS.has(tag)) return;
    if (cur.getAttribute?.("aria-hidden") === "true") return;
    if (
      cur.getAttribute?.("hidden") !== null &&
      cur.getAttribute?.("hidden") !== undefined
    ) {
      return;
    }
    if (BODY_PROSE_TAGS.has(tag)) {
      if (collectVisibleNodeText(cur).trim().length > 0) {
        hasSemanticProse = true;
      }
      return;
    }
    if (NON_PROSE_FLOW_TAGS.has(tag)) return;
    if (cur.childNodes !== undefined) {
      for (const child of cur.childNodes) {
        walk(child);
        if (hasSemanticProse) return;
      }
    }
  };

  walk(node);
  return hasSemanticProse || isSubstantialProseText(collected);
}

function isEmbeddedBetweenBodyProse(el: CleanupDomElement): boolean {
  let hasBefore = false;
  let hasAfter = false;
  let cursor: CleanupDomElement = el;
  while (cursor.parentElement !== null) {
    const parent = cursor.parentElement;
    let seenCursor = false;
    for (const sibling of parent.childNodes) {
      if (sibling === cursor) {
        seenCursor = true;
        continue;
      }
      if (!seenCursor) {
        if (!hasBefore && nodeContainsBodyProse(sibling)) {
          hasBefore = true;
        }
      } else if (!hasAfter && nodeContainsBodyProse(sibling)) {
        hasAfter = true;
      }
      if (hasBefore && hasAfter) {
        return true;
      }
    }
    if (PROSE_FLOW_STOP_ANCESTORS.has(parent.tagName.toLowerCase())) {
      break;
    }
    cursor = parent;
  }
  return hasBefore && hasAfter;
}

const CONTENT_DL_MARKER_RE =
  /(?:^|[\s_-])(?:glossary|dictionary|lexicon|terminology|schema|fields?|params?|parameters?|properties|definitions?|payload|attributes?|variables?|arguments?)(?:$|[\s_-])/i;

const METADATA_CONTAINER_MARKER_RE =
  /(?:^|[\s_-])(?:post-meta|article-meta|entry-meta|story-meta|page-meta|author-meta|byline|meta-bar|metadata-bar|article-footer|post-footer|entry-footer|article-header|post-header|entry-header)(?:$|[\s_-])/i;

function elementMatchesMarkerPattern(
  el: CleanupDomElement,
  pattern: RegExp,
  includeDataAttrs: boolean,
): boolean {
  for (const attr of ["role", "aria-label", "class", "id"]) {
    const val = el.getAttribute(attr);
    if (val !== null && pattern.test(val)) {
      return true;
    }
  }
  if (includeDataAttrs) {
    for (const attr of el.getAttributeNames()) {
      const lowerAttr = attr.toLowerCase();
      if (!lowerAttr.startsWith("data-")) continue;
      if (pattern.test(lowerAttr.slice(5))) {
        return true;
      }
      const val = el.getAttribute(attr);
      if (val !== null && pattern.test(val)) {
        return true;
      }
    }
  }
  return false;
}

function hasContentGlossaryMarker(dl: CleanupDomElement): boolean {
  let cursor: CleanupDomElement | null = dl;
  while (cursor !== null) {
    if (elementMatchesMarkerPattern(cursor, CONTENT_DL_MARKER_RE, true)) {
      return true;
    }
    const parent: CleanupDomElement | null = cursor.parentElement;
    if (parent === null) break;
    const parentTag = parent.tagName.toLowerCase();
    if (
      PROSE_FLOW_STOP_ANCESTORS.has(parentTag) ||
      parentTag === "footer" ||
      parentTag === "header"
    ) {
      break;
    }
    cursor = parent;
  }
  return false;
}

function hasMetadataContainerMarker(dl: CleanupDomElement): boolean {
  let cursor: CleanupDomElement | null = dl;
  for (let depth = 0; cursor !== null && depth < 3; depth += 1) {
    if (
      elementMatchesMarkerPattern(cursor, METADATA_CONTAINER_MARKER_RE, false)
    ) {
      return true;
    }
    const parent: CleanupDomElement | null = cursor.parentElement;
    if (parent === null) break;
    if (PROSE_FLOW_STOP_ANCESTORS.has(parent.tagName.toLowerCase())) {
      break;
    }
    cursor = parent;
  }
  return false;
}

function isVisuallyHiddenElementWithin(
  el: CleanupDomElement,
  stopEl: CleanupDomElement,
): boolean {
  let cursor: CleanupDomElement | null = el;
  while (cursor !== null && cursor !== stopEl) {
    if (cursor.hasAttribute("hidden")) {
      return true;
    }
    const style = cursor.getAttribute("style");
    if (style !== null && style.trim().length > 0) {
      let displayVal: string | null = null;
      let visibilityVal: string | null = null;
      for (const decl of splitInlineCssDeclarations(style)) {
        const lowerName = decl.name.toLowerCase();
        const lowerVal = decl.value.trim().toLowerCase();
        if (lowerName === "display") displayVal = lowerVal;
        else if (lowerName === "visibility") visibilityVal = lowerVal;
      }
      if (
        displayVal === "none" ||
        visibilityVal === "hidden" ||
        visibilityVal === "collapse"
      ) {
        return true;
      }
    }
    const parent: CleanupDomElement | null = cursor.parentElement;
    cursor = parent;
  }
  return false;
}

function hasVisibleDateTimeElement(dd: CleanupDomElement): boolean {
  for (const timeEl of dd.querySelectorAll("time")) {
    if (isVisuallyHiddenElementWithin(timeEl, dd)) continue;
    let hiddenOrInteractive = false;
    let cursor: CleanupDomElement | null = timeEl;
    while (cursor !== null && cursor !== dd) {
      if (
        cursor.getAttribute("aria-hidden") === "true" ||
        cursor.tagName.toLowerCase() === "button"
      ) {
        hiddenOrInteractive = true;
        break;
      }
      const parent: CleanupDomElement | null = cursor.parentElement;
      cursor = parent;
    }
    if (hiddenOrInteractive) continue;
    const visibleText = inspectDdContent(timeEl, false).visibleText;
    if (visibleText.length > 0 && isLikelyDateMetadataText(visibleText)) {
      return true;
    }
  }
  return false;
}

function hasVisibleAvatarImg(dd: CleanupDomElement): boolean {
  for (const img of dd.querySelectorAll("img")) {
    if (!isVisuallyHiddenElementWithin(img, dd)) {
      return true;
    }
  }
  return false;
}

function hasAncestorTag(el: CleanupDomElement, tagName: string): boolean {
  let parent: CleanupDomElement | null = el.parentElement;
  while (parent !== null) {
    if (parent.tagName.toLowerCase() === tagName) {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

function hasNonChromeContainerTag(
  document: CleanupDomDocument,
  tagName: "article" | "main",
): boolean {
  for (const el of document.querySelectorAll(tagName)) {
    if (!hasAncestorTag(el, "aside") && !hasAncestorTag(el, "nav")) {
      return true;
    }
  }
  return false;
}

function isInsidePageLandmarkChrome(el: CleanupDomElement): boolean {
  let parent: CleanupDomElement | null = el.parentElement;
  while (parent !== null) {
    const tag = parent.tagName.toLowerCase();
    if (tag === "article" || tag === "main") {
      return false;
    }
    const role = (parent.getAttribute("role") ?? "").trim().toLowerCase();
    if (role === "banner" || role === "contentinfo") {
      return true;
    }
    if (tag === "header" || tag === "footer") {
      const grandParent: CleanupDomElement | null = parent.parentElement;
      const gpTag =
        grandParent !== null ? grandParent.tagName.toLowerCase() : "";
      if (gpTag === "body" || gpTag === "html") {
        return true;
      }
    }
    parent = parent.parentElement;
  }
  return false;
}

function isOutsidePrimaryArticleContent(
  dl: CleanupDomElement,
  hasPrimaryArticle: boolean,
  hasPrimaryMain: boolean,
): boolean {
  if (hasAncestorTag(dl, "aside") || hasAncestorTag(dl, "nav")) {
    return true;
  }
  if (hasPrimaryArticle && !hasAncestorTag(dl, "article")) {
    return true;
  }
  if (!hasPrimaryArticle && hasPrimaryMain && !hasAncestorTag(dl, "main")) {
    return true;
  }
  return isInsidePageLandmarkChrome(dl);
}

function hasMetadataChromeAncestor(el: CleanupDomElement): boolean {
  let parent: CleanupDomElement | null = el.parentElement;
  while (parent !== null) {
    const tag = parent.tagName.toLowerCase();
    if (tag === "aside" || tag === "nav") {
      return false;
    }
    if (tag === "footer" || tag === "header") {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

function hasCodeAncestor(el: CleanupDomElement): boolean {
  let parent = el.parentElement;
  while (parent !== null) {
    const tag = parent.tagName.toLowerCase();
    if (tag === "pre" || tag === "code") {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

function removeDlGroup(group: DlGroup): void {
  if (group.wrapper !== null) {
    group.wrapper.remove();
    return;
  }
  for (const dt of group.dts) {
    dt.remove();
  }
  for (const dd of group.dds) {
    dd.remove();
  }
}

function stripArticleMetadataDefinitionLists(document: CleanupDomDocument): {
  readonly changed: boolean;
  readonly fallbackAuthor: string | null;
} {
  let changed = false;
  let fallbackAuthor: string | null = null;
  const hasPrimaryArticle = hasNonChromeContainerTag(document, "article");
  const hasPrimaryMain = hasNonChromeContainerTag(document, "main");
  const dls = [...document.querySelectorAll("dl")];
  for (const dl of dls) {
    if (hasCodeAncestor(dl)) continue;
    const groups = parseDlGroups(dl);
    if (groups === null) continue;

    let totalDts = 0;
    let allDtsMetadata = true;
    let allDdsMetadataShaped = true;
    let hasShareDd = false;
    let hasTimeSignal = false;
    let hasAuthorOrDateSignal = false;
    let hasAuthorAvatarSignal = false;
    let hasAuthorHandleSignal = false;

    for (const group of groups) {
      const labels = group.dts.map(normalizeDlLabel);
      totalDts += labels.length;
      const isShareGroup =
        labels.length > 0 &&
        labels.every((label) => SHARE_DL_LABELS.has(label));
      const isDateGroup =
        labels.length > 0 && labels.every((label) => DATE_DL_LABELS.has(label));
      const isAuthorGroup =
        labels.length > 0 &&
        labels.every((label) => AUTHOR_DL_LABELS.has(label));
      const groupKind: DlMetadataGroupKind = isShareGroup
        ? "share"
        : isDateGroup
          ? "date"
          : isAuthorGroup
            ? "author"
            : "other";
      const hasTechnicalDt = group.dts.some(
        (dt) => dt.querySelector(TECHNICAL_MARKUP_SELECTOR) !== null,
      );
      if (
        hasTechnicalDt ||
        labels.length === 0 ||
        !labels.every((label) => METADATA_DL_LABELS.has(label))
      ) {
        allDtsMetadata = false;
      }
      for (const dd of group.dds) {
        const isMetaDd = isMetadataValueDd(dd, groupKind);
        if (!isMetaDd) {
          allDdsMetadataShaped = false;
        }
        if (isShareControlDd(dd, isShareGroup)) {
          hasShareDd = true;
        }
        if (!isShareGroup && isMetaDd && hasVisibleDateTimeElement(dd)) {
          hasTimeSignal = true;
          hasAuthorOrDateSignal = true;
        }
        if ((isAuthorGroup || isDateGroup) && isMetaDd && !isEmptyDd(dd)) {
          hasAuthorOrDateSignal = true;
          if (isAuthorGroup) {
            if (hasVisibleAvatarImg(dd)) {
              hasAuthorAvatarSignal = true;
            }
            const visible = inspectDdContent(dd, false).visibleText;
            if (AUTHOR_HANDLE_RE.test(visible)) {
              hasAuthorHandleSignal = true;
            }
          }
        }
      }
    }

    const outsidePrimaryContent = isOutsidePrimaryArticleContent(
      dl,
      hasPrimaryArticle,
      hasPrimaryMain,
    );
    const inMetadataChrome =
      !outsidePrimaryContent && hasMetadataChromeAncestor(dl);
    const hasCorroboratedMetaSignal =
      hasMetadataContainerMarker(dl) ||
      hasTimeSignal ||
      hasAuthorAvatarSignal ||
      hasAuthorHandleSignal;
    if (
      !outsidePrimaryContent &&
      !hasContentGlossaryMarker(dl) &&
      totalDts > 0 &&
      allDtsMetadata &&
      allDdsMetadataShaped &&
      ((hasShareDd &&
        (inMetadataChrome ||
          (!isEmbeddedBetweenBodyProse(dl) &&
            hasAuthorOrDateSignal &&
            hasCorroboratedMetaSignal))) ||
        (inMetadataChrome && hasTimeSignal && groups.length >= 2))
    ) {
      if (fallbackAuthor === null) {
        fallbackAuthor = extractAuthorFromDlGroups(groups);
      }
      dl.remove();
      changed = true;
      continue;
    }

    let removedCount = 0;
    for (const group of groups) {
      const labels = group.dts.map(normalizeDlLabel);
      const hasTechnicalDt = group.dts.some(
        (dt) => dt.querySelector(TECHNICAL_MARKUP_SELECTOR) !== null,
      );
      const isShareGroup =
        !hasTechnicalDt &&
        labels.length > 0 &&
        labels.every((label) => SHARE_DL_LABELS.has(label));
      const isMetadataGroup =
        !hasTechnicalDt &&
        labels.length > 0 &&
        labels.every((label) => METADATA_DL_LABELS.has(label));
      const allDdsShare =
        group.dds.length > 0 &&
        group.dds.every((dd) => isShareControlDd(dd, isShareGroup));
      const allDdsEmptyOrShare =
        group.dds.length === 0 ||
        group.dds.every(
          (dd) => isEmptyDd(dd) || isShareControlDd(dd, isShareGroup),
        );
      const allDdsEmpty =
        group.dds.length === 0 || group.dds.every((dd) => isEmptyDd(dd));

      if (
        allDdsShare ||
        (isShareGroup && allDdsEmptyOrShare) ||
        (isMetadataGroup && allDdsEmpty)
      ) {
        removeDlGroup(group);
        removedCount += 1;
        changed = true;
      }
    }
    if (removedCount === groups.length) {
      dl.remove();
    }
  }
  return { changed, fallbackAuthor };
}

function escapeLinkedomAttributesForHtmlSerialization(root: {
  querySelectorAll(selector: string): Iterable<{
    getAttributeNames(): readonly string[];
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
  }>;
}): void {
  for (const el of root.querySelectorAll("*")) {
    for (const name of el.getAttributeNames()) {
      const val = el.getAttribute(name);
      if (val !== null && val.includes("&")) {
        el.setAttribute(name, val.replace(/&/g, "&amp;"));
      }
    }
  }
}

function stripUntrustedInternalMediaFromDocument(root: {
  querySelectorAll(selector: string): Iterable<{
    getAttributeNames(): readonly string[];
    getAttribute(name: string): string | null;
    removeAttribute(name: string): void;
  }>;
}): boolean {
  let removed = false;
  for (const el of root.querySelectorAll("*")) {
    for (const name of el.getAttributeNames()) {
      const lower = name.toLowerCase();
      if (
        lower === "data-almetia-media" ||
        lower === "data-almetia-retry-url"
      ) {
        el.removeAttribute(name);
        removed = true;
        continue;
      }
      if (UNTRUSTED_DOM_URL_ATTRS.has(lower)) {
        const val = el.getAttribute(name) ?? "";
        if (UNTRUSTED_INTERNAL_MEDIA_URI_RE.test(val)) {
          el.removeAttribute(name);
          removed = true;
        }
      }
    }
  }
  return removed;
}

async function normalizeHtmlImagesForDefuddle(
  html: string,
  baseUrl: string,
  preferredUploadedUrls?: ReadonlySet<string>,
  stripUntrustedInternalMedia = false,
): Promise<{
  readonly html: string;
  readonly effectiveBaseUrl: string;
  readonly embeddedByPlaceholder: ReadonlyMap<string, ExtractedEmbeddedMedia>;
  readonly svgAltDedupeTokens: readonly string[];
  readonly dlFallbackAuthor: string | null;
}> {
  const embeddedByPlaceholder = new Map<string, ExtractedEmbeddedMedia>();
  const svgAltDedupeTokens: string[] = [];
  if (
    !stripUntrustedInternalMedia &&
    !/<img\b/i.test(html) &&
    !/<base\b/i.test(html) &&
    !/<svg\b/i.test(html) &&
    !/<pre\b/i.test(html) &&
    !/<canvas\b/i.test(html) &&
    !/<dl\b/i.test(html)
  ) {
    return {
      html,
      effectiveBaseUrl: baseUrl,
      embeddedByPlaceholder,
      svgAltDedupeTokens,
      dlFallbackAuthor: null,
    };
  }
  const { document } = parseHTML(html);
  const effectiveBaseUrl = resolveDocumentBaseUrlForDefuddle(document, baseUrl);
  const initialSvgIndex = new Map<unknown, number>();
  const initialSvgs = document.querySelectorAll("svg");
  for (let idx = 0; idx < initialSvgs.length; idx += 1) {
    initialSvgIndex.set(initialSvgs[idx], idx);
  }
  let changed = false;
  if (
    stripUntrustedInternalMedia &&
    stripUntrustedInternalMediaFromDocument(document)
  ) {
    changed = true;
  }
  if (stripDecorativeCanvasOverlays(document)) {
    changed = true;
  }
  const dlCleanup = stripArticleMetadataDefinitionLists(document);
  if (dlCleanup.changed) {
    changed = true;
  }
  for (const img of document.querySelectorAll("img")) {
    const existingSrc = resolveSafeHttpUrlForDefuddle(
      img.getAttribute("src"),
      effectiveBaseUrl,
    );
    const rawCandidates: string[] = [];
    const pushUnique = (raw: string | null | undefined) => {
      const val = raw?.trim();
      if (val !== undefined && val.length > 0 && !rawCandidates.includes(val)) {
        rawCandidates.push(val);
      }
    };
    const parent = img.parentElement;
    const pictureParent =
      parent !== null && parent.tagName.toLowerCase() === "picture"
        ? parent
        : null;
    if (pictureParent !== null) {
      for (const source of pictureParent.querySelectorAll("source")) {
        const typeAttr = (source.getAttribute("type") ?? "").toLowerCase();
        if (typeAttr.includes("svg")) continue;
        for (const attr of ["srcset", "data-srcset", "data-lazy-srcset"]) {
          for (const u of parseRankedSrcsetUrls(source.getAttribute(attr))) {
            pushUnique(u);
          }
        }
      }
    }
    const imgSrcAttr = img.getAttribute("src");
    const isEligibleNativeSrcsetCandidate = (rawUrl: string): boolean =>
      resolveSafeHttpUrlForDefuddle(rawUrl, effectiveBaseUrl) !== null;
    for (const attr of ["srcset", "data-srcset", "data-lazy-srcset"]) {
      for (const u of parseRankedSrcsetUrls(
        img.getAttribute(attr),
        attr === "srcset" ? imgSrcAttr : undefined,
        attr === "srcset" ? isEligibleNativeSrcsetCandidate : undefined,
      )) {
        pushUnique(u);
      }
    }
    if (existingSrc === null) {
      for (const attr of [
        "data-src",
        "data-original",
        "data-lazy-src",
      ] as const) {
        pushUnique(img.getAttribute(attr));
      }
    }
    let chosen: string | null = null;
    if (preferredUploadedUrls !== undefined && preferredUploadedUrls.size > 0) {
      const uploadedCheckList: string[] = [];
      if (imgSrcAttr !== null && imgSrcAttr.trim().length > 0) {
        uploadedCheckList.push(imgSrcAttr.trim());
      }
      if (existingSrc !== null) {
        uploadedCheckList.push(existingSrc);
      }
      for (const attr of [
        "data-src",
        "data-original",
        "data-lazy-src",
      ] as const) {
        const val = img.getAttribute(attr)?.trim();
        if (val !== undefined && val.length > 0) uploadedCheckList.push(val);
      }
      uploadedCheckList.push(...rawCandidates);
      for (const candidate of uploadedCheckList) {
        const resolved = resolveSafeHttpUrlForDefuddle(
          candidate,
          effectiveBaseUrl,
        );
        if (
          resolved !== null &&
          (preferredUploadedUrls.has(candidate) ||
            preferredUploadedUrls.has(resolved))
        ) {
          chosen = resolved;
          break;
        }
      }
    }
    if (chosen === null) {
      for (const candidate of rawCandidates) {
        const resolved = resolveSafeHttpUrlForDefuddle(
          candidate,
          effectiveBaseUrl,
        );
        if (resolved !== null) {
          chosen = resolved;
          break;
        }
      }
    }
    if (chosen !== null) {
      if (chosen !== existingSrc) {
        img.setAttribute("src", chosen);
        changed = true;
      }
      for (const staleAttr of [
        "srcset",
        "data-srcset",
        "data-lazy-srcset",
        "data-src",
        "data-original",
        "data-lazy-src",
      ] as const) {
        if (img.hasAttribute(staleAttr)) {
          img.removeAttribute(staleAttr);
          changed = true;
        }
      }
    } else {
      for (const staleAttr of [
        "srcset",
        "data-srcset",
        "data-lazy-srcset",
      ] as const) {
        if (img.hasAttribute(staleAttr)) {
          img.removeAttribute(staleAttr);
          changed = true;
        }
      }
      if (
        existingSrc === null &&
        embeddedByPlaceholder.size < MAX_INLINE_EMBEDDED_MEDIA
      ) {
        const decoded = decodeInlineDataImageUri(imgSrcAttr);
        if (decoded !== null) {
          const hashPrefix = createHash("sha256")
            .update(decoded.bytes)
            .digest("hex")
            .slice(0, 16);
          const placeholderUri = `almetia-inline-media:img-${hashPrefix}`;
          if (!embeddedByPlaceholder.has(placeholderUri)) {
            embeddedByPlaceholder.set(placeholderUri, {
              placeholderUri,
              bytes: decoded.bytes,
              mimeType: decoded.mimeType,
              sourceUrl: null,
            });
          }
          img.setAttribute("src", placeholderUri);
          changed = true;
        }
      }
    }
    if (pictureParent !== null) {
      const sources = [...pictureParent.querySelectorAll("source")];
      for (const source of sources) {
        source.remove();
        changed = true;
      }
    }
  }

  for (const pre of document.querySelectorAll("pre")) {
    if (pre.hasAttribute("data-lang")) continue;
    const preClass = pre.getAttribute("class") ?? "";
    const codeClass = pre.querySelector("code")?.getAttribute("class") ?? "";
    const combined = `${codeClass} ${preClass}`;
    const langMatch =
      /\b(?:language|lang)-([a-z0-9_+-]+)\b/i.exec(combined) ??
      (/\bmermaid\b/i.test(combined) ? ["mermaid", "mermaid"] : null);
    const lang = langMatch?.[1]?.toLowerCase();
    if (lang !== undefined && lang.length > 0) {
      pre.setAttribute("data-lang", lang);
      changed = true;
    }
  }

  const svgs = [...document.querySelectorAll("svg")];
  const pendingSvgReplacements: {
    readonly svg: (typeof svgs)[number];
    readonly placeholderUri: string;
    readonly altText: string;
  }[] = [];

  if (
    svgs.length > 0 &&
    embeddedByPlaceholder.size < MAX_INLINE_EMBEDDED_MEDIA
  ) {
    let snapshotDocument: ReturnType<typeof parseHTML>["document"] | null =
      null;
    let snapshotSvgs: readonly (typeof svgs)[number][] | null = null;
    let pageSvgStylesheet: ParsedSvgStylesheet | null = null;
    let resolvedSvgCandidates = 0;

    for (const svg of svgs) {
      if (
        embeddedByPlaceholder.size >= MAX_INLINE_EMBEDDED_MEDIA ||
        resolvedSvgCandidates >= MAX_INLINE_SVG_RESOLUTIONS
      ) {
        break;
      }
      if (hasNonContentSvgAncestor(svg)) continue;
      const titleEl = svg.querySelector("title");
      if (svg.getAttribute("aria-hidden") === "true" && titleEl === null) {
        continue;
      }
      if (!isEligibleInlineSvgElement(svg)) continue;

      let sourceDocument = document;
      let sourceSvg = svg;
      if (changed) {
        if (snapshotDocument === null) {
          snapshotDocument = parseHTML(html).document;
          snapshotSvgs = [...snapshotDocument.querySelectorAll("svg")];
        }
        const originalIndex = initialSvgIndex.get(svg);
        const matched =
          originalIndex !== undefined && snapshotSvgs !== null
            ? snapshotSvgs[originalIndex]
            : undefined;
        if (matched === undefined) {
          continue;
        }
        sourceDocument = snapshotDocument;
        sourceSvg = matched;
      }
      const sourceSvgBytes = Buffer.byteLength(sourceSvg.outerHTML, "utf8");
      if (sourceSvgBytes === 0 || sourceSvgBytes > MAX_RAW_SVG_BYTES) continue;

      if (pageSvgStylesheet === null) {
        pageSvgStylesheet = parsePageSvgStylesheets(sourceDocument);
      }
      resolvedSvgCandidates += 1;
      const resolvedSvgMarkup = resolveInlineSvgMarkupInDocument(
        sourceSvg,
        pageSvgStylesheet,
      );
      const rasterized = await rasterizeInlineSvgToPng(resolvedSvgMarkup, {
        preResolved: true,
      });
      if (rasterized === null) {
        continue;
      }
      const altText = humanizeSvgAltText(
        extractSvgAccessibleName(sourceSvg, sourceDocument),
      );
      const hashPrefix = createHash("sha256")
        .update(rasterized.bytes)
        .digest("hex")
        .slice(0, 16);
      const placeholderUri = `almetia-inline-media:svg-${hashPrefix}`;
      if (!embeddedByPlaceholder.has(placeholderUri)) {
        embeddedByPlaceholder.set(placeholderUri, {
          placeholderUri,
          bytes: rasterized.bytes,
          mimeType: rasterized.mimeType,
          sourceUrl: null,
        });
      }
      pendingSvgReplacements.push({
        svg,
        placeholderUri,
        altText,
      });
    }
  }

  const altOccurrences = new Map<string, number>();
  if (pendingSvgReplacements.length > 0) {
    for (const existingImg of document.querySelectorAll("img")) {
      const existingAlt = (existingImg.getAttribute("alt") ?? "").trim();
      if (existingAlt.length > 0) {
        altOccurrences.set(
          existingAlt,
          (altOccurrences.get(existingAlt) ?? 0) + 1,
        );
      }
    }
    for (const item of pendingSvgReplacements) {
      const normalizedAlt = item.altText.trim();
      if (normalizedAlt.length > 0) {
        altOccurrences.set(
          normalizedAlt,
          (altOccurrences.get(normalizedAlt) ?? 0) + 1,
        );
      }
    }
  }
  const dedupeNonce =
    pendingSvgReplacements.length > 0 ? randomBytes(8).toString("hex") : "";

  for (let idx = 0; idx < pendingSvgReplacements.length; idx += 1) {
    const item = pendingSvgReplacements[idx];
    if (item === undefined || item.svg.parentElement === null) continue;
    const replacement = document.createElement("img");
    replacement.setAttribute("src", item.placeholderUri);
    let encodedAlt = item.altText.replace(/&/g, "&amp;");
    if ((altOccurrences.get(item.altText.trim()) ?? 0) > 1) {
      const token = ` ALMETIASVGDEDUPE${dedupeNonce}X${String(idx)}`;
      encodedAlt += token;
      svgAltDedupeTokens.push(token);
    }
    replacement.setAttribute("alt", encodedAlt);
    const figureParent = item.svg.parentElement;
    const isCaptionlessSoleSvgFigure =
      figureParent !== null &&
      figureParent.tagName.toLowerCase() === "figure" &&
      figureParent.querySelector("figcaption") === null &&
      figureParent.children.length === 1 &&
      (figureParent.textContent ?? "").trim() ===
        (item.svg.textContent ?? "").trim();
    if (isCaptionlessSoleSvgFigure) {
      const paragraph = document.createElement("p");
      paragraph.appendChild(replacement);
      figureParent.replaceWith(paragraph);
    } else {
      item.svg.replaceWith(replacement);
    }
    changed = true;
  }

  if (changed) {
    escapeLinkedomAttributesForHtmlSerialization(document);
  }

  return {
    html: changed ? document.toString() : html,
    effectiveBaseUrl,
    embeddedByPlaceholder,
    svgAltDedupeTokens,
    dlFallbackAuthor: dlCleanup.fallbackAuthor,
  };
}

async function runDefuddle(
  html: string,
  url: string,
  preferredUploadedUrls?: ReadonlySet<string>,
  stripUntrustedInternalMedia = false,
) {
  const {
    html: normalizedHtml,
    effectiveBaseUrl,
    embeddedByPlaceholder,
    svgAltDedupeTokens,
    dlFallbackAuthor,
  } = await normalizeHtmlImagesForDefuddle(
    html,
    url,
    preferredUploadedUrls,
    stripUntrustedInternalMedia,
  );
  const result = await Defuddle(normalizedHtml, url, {
    separateMarkdown: true,
  });
  let rawMarkdown = result.contentMarkdown ?? "";
  let rawContentHtml = result.content;
  for (const token of svgAltDedupeTokens) {
    rawMarkdown = rawMarkdown.replaceAll(token, "");
    rawContentHtml = rawContentHtml.replaceAll(token, "");
  }
  const allowEmbeddedPlaceholders = embeddedByPlaceholder.size > 0;
  let markdown = sanitizeMarkdown(rawMarkdown, {
    allowEmbeddedPlaceholders,
  });
  const usedEmbedded: ExtractedEmbeddedMedia[] = [];
  if (allowEmbeddedPlaceholders) {
    const seen = new Set<string>();
    for (const occ of scanMarkdownImageOccurrences(markdown, {
      includeSchemes: EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
    })) {
      if (seen.has(occ.url)) continue;
      const asset = embeddedByPlaceholder.get(occ.url);
      if (asset !== undefined) {
        seen.add(occ.url);
        usedEmbedded.push(asset);
      }
    }
    if (usedEmbedded.length === 0) {
      markdown = stripUnresolvedEmbeddedImagePlaceholders(markdown);
    }
  }
  const defuddleAuthor = (result.author ?? "").trim();
  return {
    title: result.title || url,
    author: defuddleAuthor.length > 0 ? defuddleAuthor : dlFallbackAuthor,
    markdown,
    sanitizedHtml: sanitize(rawContentHtml),
    wordCount: result.wordCount,
    effectiveBaseUrl,
    embeddedMedia: usedEmbedded,
  };
}

export function scrubSanitizedHtmlRemoteImages(
  html: string,
  rewrites: ReadonlyMap<string, string>,
  preserveRemoteUrls?: ReadonlySet<string>,
  baseUrl?: string | null,
): string {
  if (html.trim().length === 0) return html;
  return sanitizeHtmlFragment(
    html,
    rewrites,
    preserveRemoteUrls,
    baseUrl,
  ).trim();
}

const MIN_USABLE_WORDS = 25;

const UNTRUSTED_INTERNAL_MEDIA_URI_RE =
  /\b(?:almetia-media|almetia-inline-media|almetia-cid|almetia-epub-asset):/i;

const UNTRUSTED_DOM_URL_ATTRS = new Set([
  "src",
  "href",
  "cite",
  "srcset",
  "data-src",
  "data-original",
  "data-lazy-src",
  "data-srcset",
  "data-lazy-srcset",
  "poster",
  "xlink:href",
]);

function stripUntrustedInternalMediaFromSanitizedHtml(html: string): string {
  if (html.trim().length === 0) return html;
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  );
  const body = document.body;
  if (body === null) return "";
  let changed = false;
  const elementsToRemove: { remove(): void }[] = [];
  for (const el of body.querySelectorAll("*")) {
    let removedImgSource = false;
    for (const name of el.getAttributeNames()) {
      const lower = name.toLowerCase();
      if (
        lower === "data-almetia-media" ||
        lower === "data-almetia-retry-url"
      ) {
        el.removeAttribute(name);
        removedImgSource = true;
        changed = true;
        continue;
      }
      if (UNTRUSTED_DOM_URL_ATTRS.has(lower)) {
        const val = el.getAttribute(name) ?? "";
        if (UNTRUSTED_INTERNAL_MEDIA_URI_RE.test(val)) {
          el.removeAttribute(name);
          changed = true;
          if (lower === "src") {
            removedImgSource = true;
          }
        }
      }
    }
    if (
      removedImgSource &&
      el.tagName.toLowerCase() === "img" &&
      el.getAttribute("src") === null &&
      el.getAttribute("data-almetia-media") === null &&
      el.getAttribute("data-almetia-retry-url") === null
    ) {
      elementsToRemove.push(el);
    }
  }
  if (!changed) {
    return html;
  }
  for (const el of elementsToRemove) {
    el.remove();
  }
  escapeLinkedomAttributesForHtmlSerialization(body);
  return body.innerHTML.trim();
}

function stripUntrustedMediaRefsFromMarkdown(markdown: string): string {
  const occurrences = [
    ...scanMarkdownImageOccurrences(markdown, {
      includeSchemes: ["almetia-media:"],
    }),
  ].sort((a, b) => a.fullStart - b.fullStart || b.fullEnd - a.fullEnd);
  if (occurrences.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const occ of occurrences) {
    if (occ.fullStart < cursor) continue;
    out += markdown.slice(cursor, occ.fullStart);
    let replacement = "";
    if (occ.labelEnd >= occ.fullStart + 2 && occ.labelEnd < occ.destStart) {
      const rawAlt = markdown
        .slice(occ.fullStart + 2, occ.labelEnd)
        .replace(/\\([\\`*_{}[\]()#+\-.!<>~|])/g, "$1");
      replacement = rawAlt.replace(/([\\`*_{}[\]()#+\-.!<>~|])/g, "\\$1");
    }
    out += replacement;
    cursor = occ.fullEnd;
  }
  out += markdown.slice(cursor);
  return trimMarkdownEdges(out);
}

function extractBoundMediaIdsFromSanitizedHtml(
  html: string,
): readonly string[] {
  if (!html.includes("data-almetia-media")) return [];
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  );
  const ids = new Set<string>();
  for (const el of document.querySelectorAll("img[data-almetia-media]")) {
    const raw = el.getAttribute("data-almetia-media")?.trim() ?? "";
    const parsed = parseMediaRef(`almetia-media:${raw}`);
    if (parsed !== null) {
      ids.add(parsed);
    }
  }
  return Array.from(ids);
}

/** Removes dropped or unauthorized `almetia-media` references from sanitized HTML. */
export function stripMediaIdsFromSanitizedHtml(
  html: string,
  droppedMediaIds: ReadonlySet<string>,
): string {
  if (droppedMediaIds.size === 0 || html.trim().length === 0) {
    return html;
  }
  const droppedLower = new Set<string>();
  for (const id of droppedMediaIds) {
    droppedLower.add(id.toLowerCase());
  }
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  );
  const body = document.body;
  if (body === null) return "";
  const elementsToRemove: { remove(): void }[] = [];
  for (const el of body.querySelectorAll("*")) {
    let removedMediaSource = false;
    const dataMedia = el.getAttribute("data-almetia-media");
    if (dataMedia !== null) {
      const parsed = parseMediaRef(`almetia-media:${dataMedia.trim()}`);
      if (parsed === null || droppedLower.has(parsed.toLowerCase())) {
        el.removeAttribute("data-almetia-media");
        removedMediaSource = true;
      }
    }
    for (const attrName of ["src", "href", "cite"] as const) {
      const val = el.getAttribute(attrName);
      if (val === null) continue;
      const parsed = parseMediaRef(val.trim());
      if (parsed !== null && droppedLower.has(parsed.toLowerCase())) {
        el.removeAttribute(attrName);
        if (attrName === "src") {
          removedMediaSource = true;
        }
      }
    }
    if (
      removedMediaSource &&
      el.tagName.toLowerCase() === "img" &&
      el.getAttribute("src") === null &&
      el.getAttribute("data-almetia-media") === null &&
      el.getAttribute("data-almetia-retry-url") === null
    ) {
      elementsToRemove.push(el);
    }
  }
  for (const el of elementsToRemove) {
    el.remove();
  }
  return body.innerHTML.trim();
}

export interface ExtractHtmlUploadedMediaEntry {
  readonly sourceUrl: string;
  readonly mediaId: string;
}

export interface ExtractHtmlInput {
  readonly url: string;
  readonly html: string;
  readonly fallbackTitle?: string | null | undefined;
  readonly uploadedMedia?: readonly ExtractHtmlUploadedMediaEntry[] | undefined;
}

/** Extracts clean Markdown, sanitized HTML, and media refs from client-supplied DOM HTML with zero network calls. */
export async function extractHtml(
  input: ExtractHtmlInput,
): Promise<ExtractedDocument> {
  const parsedUrl = new URL(input.url.trim());
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new IngestionError({
      url: input.url,
      stage: "extract",
      message: "Page URL must use http or https",
      code: "blocked_target",
    });
  }
  parsedUrl.hash = "";
  parsedUrl.username = "";
  parsedUrl.password = "";
  const extractionBaseUrl = parsedUrl.href;
  const canonicalUrl = canonicalizeUrl(extractionBaseUrl);

  const uploadedEntries = input.uploadedMedia ?? [];
  const preferredUploadedUrls = new Set<string>();
  for (const entry of uploadedEntries) {
    const trimmed = entry.sourceUrl.trim();
    if (trimmed.length === 0) continue;
    preferredUploadedUrls.add(trimmed);
    const resolved = resolveSafeHttpUrlForDefuddle(trimmed, extractionBaseUrl);
    if (resolved !== null) {
      preferredUploadedUrls.add(resolved);
    }
  }

  const extracted = await runDefuddle(
    input.html,
    extractionBaseUrl,
    preferredUploadedUrls.size > 0 ? preferredUploadedUrls : undefined,
    true,
  );

  let markdown = stripUntrustedMediaRefsFromMarkdown(extracted.markdown);
  let sanitizedHtml = stripUntrustedInternalMediaFromSanitizedHtml(
    extracted.sanitizedHtml,
  );
  const boundMediaIdSet = new Set<string>();

  if (uploadedEntries.length > 0) {
    const rewrites = new Map<string, string>();
    for (const entry of uploadedEntries) {
      const trimmed = entry.sourceUrl.trim();
      const mediaRef = formatMediaRef(entry.mediaId);
      if (parseMediaRef(mediaRef) === null || trimmed.length === 0) continue;
      if (!rewrites.has(trimmed)) {
        rewrites.set(trimmed, mediaRef);
      }
      const resolved = resolveSafeHttpUrlForDefuddle(
        trimmed,
        extracted.effectiveBaseUrl,
      );
      if (resolved !== null && !rewrites.has(resolved)) {
        rewrites.set(resolved, mediaRef);
      }
    }

    if (rewrites.size > 0) {
      const mdResult = rewriteMarkdownImageUrlsWithApplied(markdown, rewrites);
      markdown = mdResult.markdown;
      for (const appliedUrl of mdResult.appliedUrls) {
        const rewrittenUri = rewrites.get(appliedUrl);
        const mediaId =
          rewrittenUri !== undefined ? parseMediaRef(rewrittenUri) : null;
        if (mediaId !== null) {
          boundMediaIdSet.add(mediaId);
        }
      }

      if (sanitizedHtml.length > 0) {
        const allHtmlUrls = extractHtmlImageUrls(
          sanitizedHtml,
          extracted.effectiveBaseUrl,
        );
        const preserveRemoteUrls = new Set<string>();
        for (const candidateUrl of allHtmlUrls) {
          if (!rewrites.has(candidateUrl)) {
            preserveRemoteUrls.add(candidateUrl);
          }
        }
        sanitizedHtml = scrubSanitizedHtmlRemoteImages(
          sanitizedHtml,
          rewrites,
          preserveRemoteUrls,
          extracted.effectiveBaseUrl,
        );
        for (const mediaId of extractBoundMediaIdsFromSanitizedHtml(
          sanitizedHtml,
        )) {
          boundMediaIdSet.add(mediaId);
        }
      }
    }
  }

  const fallbackTitle = input.fallbackTitle?.trim();
  const title =
    extracted.title === extractionBaseUrl
      ? fallbackTitle !== undefined && fallbackTitle.length > 0
        ? fallbackTitle
        : canonicalUrl
      : extracted.title;
  const contentHash = createHash("sha256")
    .update(markdown, "utf8")
    .digest("hex");
  const markdownImageUrls = extractMarkdownImageUrls(markdown);
  const htmlImageUrls =
    sanitizedHtml.length > 0
      ? extractHtmlImageUrls(sanitizedHtml, extracted.effectiveBaseUrl)
      : [];
  const imageUrls = Array.from(
    new Set([...markdownImageUrls, ...htmlImageUrls]),
  );

  return {
    canonicalUrl,
    title,
    author: extracted.author,
    markdown,
    sanitizedHtml,
    wordCount: extracted.wordCount,
    contentHash,
    extractedWith: "defuddle_dom",
    imageUrls,
    effectiveBaseUrl: extracted.effectiveBaseUrl,
    ...(extracted.embeddedMedia.length > 0
      ? { embeddedMedia: extracted.embeddedMedia }
      : {}),
    ...(boundMediaIdSet.size > 0
      ? { boundMediaIds: Array.from(boundMediaIdSet) }
      : {}),
  };
}

export function extractUrl(
  rawUrl: string,
): Effect.Effect<ExtractedDocument, IngestionError, WebFetchService> {
  return Effect.gen(function* () {
    const syncCheck = resolveTargetSyncCheck(rawUrl);
    if (!syncCheck.ok) {
      return yield* Effect.fail(
        new IngestionError({
          url: rawUrl,
          stage: "fetch",
          message: syncCheck.reason,
          code: "blocked_target",
        }),
      );
    }

    const canonicalUrl = yield* Effect.try({
      try: () => canonicalizeUrl(rawUrl),
      catch: () =>
        new IngestionError({
          url: rawUrl,
          stage: "fetch",
          message: "Invalid URL",
          code: "blocked_target",
        }),
    });

    const fetcher = yield* WebFetchService;
    const ytParsed = parseYouTubeVideoUrl(canonicalUrl);
    if (ytParsed.kind === "youtube_video") {
      const oembedUrl = buildYouTubeOEmbedUrl(ytParsed.canonicalUrl);
      if (fetcher.lookup !== undefined) {
        yield* guardTarget(oembedUrl).pipe(
          Effect.mapError(
            (err) =>
              new IngestionError({
                url: oembedUrl,
                stage: "fetch",
                message: err.reason,
                code: err.code,
              }),
          ),
        );
      }

      const rawOEmbedResult = yield* Effect.tryPromise({
        try: () =>
          fetcher.fetchOEmbedJson !== undefined
            ? fetcher.fetchOEmbedJson(oembedUrl)
            : fetcher.fetchHtml(oembedUrl),
        catch: (err) => {
          if (err instanceof FetchFailed) {
            return new IngestionError({
              url: oembedUrl,
              stage: "fetch",
              message: err.reason,
              code: err.code,
            });
          }
          if (err instanceof BlockedTarget) {
            return new IngestionError({
              url: oembedUrl,
              stage: "fetch",
              message: err.reason,
              code: "blocked_target",
            });
          }
          return new IngestionError({
            url: oembedUrl,
            stage: "fetch",
            message:
              err instanceof Error
                ? err.message
                : "Failed to fetch YouTube oEmbed metadata",
            code: "network_error",
          });
        },
      });
      const rawOEmbed =
        typeof rawOEmbedResult === "string"
          ? rawOEmbedResult
          : rawOEmbedResult.html;

      const oembed = yield* Effect.try({
        try: () =>
          parseYouTubeOEmbedJson(
            rawOEmbed,
            ytParsed.videoId,
            ytParsed.canonicalUrl,
          ),
        catch: (err) =>
          new IngestionError({
            url: oembedUrl,
            stage: "extract",
            message:
              err instanceof Error
                ? err.message
                : "Invalid YouTube oEmbed response",
            code: "extract_error",
          }),
      });

      const rendered = renderYouTubeOEmbedSnapshot(oembed);
      return {
        canonicalUrl: ytParsed.canonicalUrl,
        title: oembed.title,
        author: oembed.channelName,
        markdown: rendered.markdown,
        sanitizedHtml: rendered.sanitizedHtml,
        wordCount: rendered.wordCount,
        contentHash: rendered.contentHash,
        extractedWith: "youtube_oembed",
        imageUrls: oembed.thumbnailUrl !== null ? [oembed.thumbnailUrl] : [],
        documentKind: "video",
        metadata: oembed.metadata,
      };
    }

    if (fetcher.lookup !== undefined) {
      yield* guardTarget(canonicalUrl).pipe(
        Effect.mapError(
          (err) =>
            new IngestionError({
              url: canonicalUrl,
              stage: "fetch",
              message: err.reason,
              code: err.code,
            }),
        ),
      );
    }

    const fetchedHtml = yield* Effect.tryPromise({
      try: () => fetcher.fetchHtml(canonicalUrl),
      catch: (err) => {
        if (err instanceof FetchFailed) {
          return new IngestionError({
            url: canonicalUrl,
            stage: "fetch",
            message: err.reason,
            code: err.code,
          });
        }
        if (err instanceof BlockedTarget) {
          return new IngestionError({
            url: canonicalUrl,
            stage: "fetch",
            message: err.reason,
            code: "blocked_target",
          });
        }
        return new IngestionError({
          url: canonicalUrl,
          stage: "fetch",
          message: err instanceof Error ? err.message : "Failed to fetch URL",
          code: "network_error",
        });
      },
    });
    const rawHtml =
      typeof fetchedHtml === "string" ? fetchedHtml : fetchedHtml.html;
    const resolvedBaseUrl =
      typeof fetchedHtml === "string" ||
      fetchedHtml.finalUrl === undefined ||
      fetchedHtml.finalUrl.trim().length === 0
        ? canonicalUrl
        : fetchedHtml.finalUrl;

    let extracted = yield* Effect.tryPromise({
      try: () => runDefuddle(rawHtml, resolvedBaseUrl),
      catch: (err) =>
        new IngestionError({
          url: resolvedBaseUrl,
          stage: "extract",
          message:
            err instanceof Error ? err.message : "Defuddle extraction failed",
          code: "extract_error",
        }),
    });

    let extractedWith: "defuddle" | "defuddle_playwright" = "defuddle";
    let effectiveBaseUrl = extracted.effectiveBaseUrl;

    if (
      extracted.wordCount < MIN_USABLE_WORDS &&
      fetcher.fetchRenderedHtml !== undefined
    ) {
      const renderedOutcome = yield* Effect.promise(async () => {
        try {
          const fallbackFn = fetcher.fetchRenderedHtml;
          if (fallbackFn === undefined) return null;
          const meta = guardedRenderedFallbackMeta.get(fallbackFn);
          const fallbackTimeoutMs = meta?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
          const fallbackDeadlineMs = Date.now() + fallbackTimeoutMs;
          const result = await fallbackFn(resolvedBaseUrl);
          if (result === undefined) return null;
          const html = typeof result === "string" ? result : result.html;
          const candidateFinalUrl =
            typeof result === "string" ? undefined : result.finalUrl?.trim();
          if (html.trim().length === 0) return null;

          let validatedBaseUrl = resolvedBaseUrl;
          if (candidateFinalUrl !== undefined && candidateFinalUrl.length > 0) {
            const syncCheck = resolveTargetSyncCheck(candidateFinalUrl);
            if (!syncCheck.ok) return null;
            if (
              fetcher.lookup !== undefined &&
              meta?.lookup !== fetcher.lookup
            ) {
              const checked = await resolveAndValidateTargetWithDeadline(
                candidateFinalUrl,
                fetcher.lookup,
                fallbackDeadlineMs,
                fallbackTimeoutMs,
              );
              if (!checked.ok) return null;
              validatedBaseUrl = checked.target.url.toString();
            } else {
              validatedBaseUrl = candidateFinalUrl;
            }
          }
          return { html, baseUrl: validatedBaseUrl };
        } catch {
          return null;
        }
      });

      if (renderedOutcome !== null) {
        const fallbackResult = yield* Effect.promise(async () => {
          try {
            return await runDefuddle(
              renderedOutcome.html,
              renderedOutcome.baseUrl,
            );
          } catch {
            return null;
          }
        });
        if (
          fallbackResult !== null &&
          fallbackResult.wordCount > extracted.wordCount
        ) {
          extracted = fallbackResult;
          extractedWith = "defuddle_playwright";
          effectiveBaseUrl = fallbackResult.effectiveBaseUrl;
        }
      }
    }

    const contentHash = createHash("sha256")
      .update(extracted.markdown, "utf8")
      .digest("hex");
    const markdownImageUrls = extractMarkdownImageUrls(extracted.markdown);
    const htmlImageUrls =
      extracted.sanitizedHtml.length > 0
        ? extractHtmlImageUrls(extracted.sanitizedHtml, effectiveBaseUrl)
        : [];
    const imageUrls = Array.from(
      new Set([...markdownImageUrls, ...htmlImageUrls]),
    );

    return {
      canonicalUrl,
      title: extracted.title,
      author: extracted.author,
      markdown: extracted.markdown,
      sanitizedHtml: extracted.sanitizedHtml,
      wordCount: extracted.wordCount,
      contentHash,
      extractedWith,
      imageUrls,
      ...(extracted.embeddedMedia.length > 0
        ? { embeddedMedia: extracted.embeddedMedia }
        : {}),
    };
  });
}
