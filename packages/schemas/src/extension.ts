import { z } from "zod";
import { MAX_WEB_CLIP_UPLOAD_BYTES } from "./captures";
import type { ApiScope } from "./grants";
import { MAX_MEDIA_PER_DOCUMENT } from "./media";

export const EXTENSION_TOKEN_SCOPES = [
  "space:read",
  "documents:read",
  "documents:write",
  "highlights:read",
  "highlights:write",
  "projects:read",
  "projects:write",
  "capture:read",
  "capture:write",
] as const satisfies readonly ApiScope[];

export const EXTENSION_CODE_TTL_SECONDS = 120;
export const EXTENSION_TOKEN_TTL_DAYS = 180;
export const DEFAULT_EXTENSION_DEVICE_LABEL = "Almetia Browser Extension";

export const ExtensionBrowserSchema = z.enum(["chrome", "edge", "firefox"]);
export type ExtensionBrowser = z.infer<typeof ExtensionBrowserSchema>;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}
const CHROMIUM_REDIRECT_HOST_RE = /^([a-p]{32})\.chromiumapp\.org$/;
const FIREFOX_REDIRECT_HOST_RE = /^[a-z0-9-]+\.extensions\.allizom\.org$/;
const MOZ_EXTENSION_ORIGIN_RE =
  /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExactNormalizedHttpsRedirectUri(raw: string): boolean {
  if (raw.length === 0 || raw.length > 512) return false;
  if (hasControlChar(raw) || /\s/.test(raw)) return false;
  if (raw.includes("#") || raw.includes("?")) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "" || parsed.port !== "") {
    return false;
  }
  if (parsed.hostname !== parsed.hostname.toLowerCase()) return false;
  return parsed.href === raw;
}

export const ExtensionRedirectUriSchema = z
  .string()
  .refine(
    isExactNormalizedHttpsRedirectUri,
    "Redirect URI must be an exact canonical HTTPS URL without query, fragment, port, or credentials",
  );

export const ExtensionDeviceLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(
    (value) => !hasControlChar(value),
    "Device label must not contain control characters",
  );

export const ExtensionCodeChallengeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/);

export const ExtensionCodeVerifierSchema = z
  .string()
  .regex(/^[A-Za-z0-9._~-]{43,128}$/);

export const ExtensionStateSchema = z
  .string()
  .min(16)
  .max(128)
  .refine(
    (value) => !hasControlChar(value),
    "State must not contain control characters",
  );

/** Parses comma-separated exact extension redirect URIs from `EXTENSION_REDIRECT_URIS`. */
export function parseExtensionRedirectAllowlist(
  raw: string | undefined,
): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isExactNormalizedHttpsRedirectUri(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    entries.push(trimmed);
  }
  return entries;
}

/** Checks exact match against the configured allowlist; fails closed when empty. */
export function isAllowedExtensionRedirect(
  redirectUri: string,
  allowlist: readonly string[],
): boolean {
  if (allowlist.length === 0) return false;
  if (!isExactNormalizedHttpsRedirectUri(redirectUri)) return false;
  return allowlist.includes(redirectUri);
}

/** Checks whether a browser extension Origin header is permitted by the configured redirect allowlist. */
export function isAllowedExtensionCorsOrigin(
  origin: string,
  allowlist: readonly string[],
): boolean {
  if (allowlist.length === 0) return false;
  let hasFirefoxRedirect = false;
  for (const redirectUri of allowlist) {
    let host = "";
    try {
      host = new URL(redirectUri).hostname;
    } catch {
      continue;
    }
    const chromiumMatch = CHROMIUM_REDIRECT_HOST_RE.exec(host);
    if (chromiumMatch !== null && chromiumMatch[1] !== undefined) {
      if (origin === `chrome-extension://${chromiumMatch[1]}`) {
        return true;
      }
      continue;
    }
    if (FIREFOX_REDIRECT_HOST_RE.test(host)) {
      hasFirefoxRedirect = true;
    }
  }
  return hasFirefoxRedirect && MOZ_EXTENSION_ORIGIN_RE.test(origin);
}

export const ExtensionInspectInputSchema = z.strictObject({
  browser: ExtensionBrowserSchema,
  redirectUri: ExtensionRedirectUriSchema,
  deviceLabel: ExtensionDeviceLabelSchema.optional(),
});
export type ExtensionInspectInput = z.infer<typeof ExtensionInspectInputSchema>;

export const ExtensionInspectResultSchema = z.strictObject({
  allowed: z.boolean(),
  browser: ExtensionBrowserSchema,
  redirectUri: z.string(),
  deviceLabel: z.string(),
  scopes: z.array(z.enum(EXTENSION_TOKEN_SCOPES)),
  expiresInDays: z.literal(EXTENSION_TOKEN_TTL_DAYS),
  spaceLapsed: z.boolean(),
});
export type ExtensionInspectResult = z.infer<
  typeof ExtensionInspectResultSchema
>;

export const ExtensionAuthorizeInputSchema = z.strictObject({
  browser: ExtensionBrowserSchema,
  redirectUri: ExtensionRedirectUriSchema,
  codeChallenge: ExtensionCodeChallengeSchema,
  codeChallengeMethod: z.literal("S256"),
  state: ExtensionStateSchema,
  deviceLabel: ExtensionDeviceLabelSchema.default(
    DEFAULT_EXTENSION_DEVICE_LABEL,
  ),
});
export type ExtensionAuthorizeInput = z.infer<
  typeof ExtensionAuthorizeInputSchema
>;

export const ExtensionAuthorizeResultSchema = z.strictObject({
  redirectTo: z.url(),
  expiresAt: z.iso.datetime(),
});
export type ExtensionAuthorizeResult = z.infer<
  typeof ExtensionAuthorizeResultSchema
>;

export const ExtensionTokenExchangeInputSchema = z.strictObject({
  code: z.string().min(32).max(128),
  codeVerifier: ExtensionCodeVerifierSchema,
  redirectUri: ExtensionRedirectUriSchema,
});
export type ExtensionTokenExchangeInput = z.infer<
  typeof ExtensionTokenExchangeInputSchema
>;

export const ExtensionTokenExchangeSuccessSchema = z.strictObject({
  token: z.string().startsWith("alm_pat_"),
  tokenId: z.uuid(),
  expiresAt: z.iso.datetime(),
  scopes: z.array(z.enum(EXTENSION_TOKEN_SCOPES)),
});
export type ExtensionTokenExchangeSuccess = z.infer<
  typeof ExtensionTokenExchangeSuccessSchema
>;

function isHttpOrHttpsUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 2048) return false;
  if (hasControlChar(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const HttpUrlSchema = z
  .string()
  .trim()
  .refine(isHttpOrHttpsUrl, "URL must use http or https");

export const PageCaptureModeSchema = z.enum(["url_only", "page_as_seen"]);
export type PageCaptureMode = z.infer<typeof PageCaptureModeSchema>;

export const PageCaptureUploadedMediaSchema = z.strictObject({
  sourceUrl: HttpUrlSchema,
  mediaId: z.uuid(),
});
export type PageCaptureUploadedMedia = z.infer<
  typeof PageCaptureUploadedMediaSchema
>;

const PageCaptureBaseFields = {
  url: HttpUrlSchema,
  title: z.string().trim().min(1).max(500).optional(),
  projectId: z.uuid().nullable().optional(),
  fallbackToInbox: z.boolean().default(true),
  readingStatus: z.enum(["inbox", "later", "archived"]).default("inbox"),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
} as const;

export const PageCaptureAsSeenInputSchema = z.strictObject({
  ...PageCaptureBaseFields,
  mode: z.literal("page_as_seen"),
  html: z
    .string()
    .refine(
      (value) => value.trim().length > 0,
      "HTML content must not be empty in page_as_seen mode",
    )
    .refine(
      (value) =>
        new TextEncoder().encode(value).byteLength <= MAX_WEB_CLIP_UPLOAD_BYTES,
      "HTML content must not exceed 5 MB UTF-8",
    ),
  uploadedMedia: z
    .array(PageCaptureUploadedMediaSchema)
    .max(MAX_MEDIA_PER_DOCUMENT)
    .default([]),
  remoteMediaUrls: z
    .array(HttpUrlSchema)
    .max(MAX_MEDIA_PER_DOCUMENT)
    .default([]),
});

export const PageCaptureUrlOnlyInputSchema = z.strictObject({
  ...PageCaptureBaseFields,
  mode: z.literal("url_only"),
});

export const PageCaptureInputSchema = z.discriminatedUnion("mode", [
  PageCaptureAsSeenInputSchema,
  PageCaptureUrlOnlyInputSchema,
]);
export type PageCaptureInput = z.infer<typeof PageCaptureInputSchema>;

export const PageCaptureResultSchema = z.strictObject({
  captureEventId: z.uuid(),
  documentId: z.uuid().nullable(),
  uploadId: z.uuid().nullable(),
  mode: PageCaptureModeSchema,
  duplicate: z.boolean(),
  jobQueued: z.boolean(),
  resolvedToInbox: z.boolean(),
});
export type PageCaptureResult = z.infer<typeof PageCaptureResultSchema>;
