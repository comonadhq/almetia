import { createHash } from "node:crypto";
import {
  type CanonicalDocument,
  type CanonicalEmbeddedMedia,
  type CanonicalImportBatch,
  detectAttachmentFormat,
  extractEmailAttachment,
  type HtmlImageCandidateSnapshot,
  htmlToCleanMarkdown,
  MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
  MAX_EMAIL_ATTACHMENTS,
  type ParsedNewsletterResult,
  selectHtmlImageFromSnapshot,
} from "@almetia/connectors";
import { type AlmetiaDb, projectItems, projects } from "@almetia/db";
import {
  MAX_MEDIA_PER_DOCUMENT,
  ProjectEmailAliasSchema,
} from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import {
  BlockedTarget,
  FetchFailed,
  fetchGuardedBinaryResource,
  type GuardedResourceRequestOptions,
} from "./extract";
import { verifyRehostImageBytes } from "./media-rehost";

export const MAX_EMAIL_CID_ATTACHMENTS = 30 as const;
export const MAX_EMAIL_CID_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_EMAIL_CID_DEADLINE_MS = 30_000;

export class RetryableAttachmentDownloadError extends Error {
  readonly filename: string;
  readonly causeError: unknown;

  constructor(filename: string, message: string, causeError?: unknown) {
    super(
      `Transient download failure for attachment "${filename}": ${message}`,
    );
    this.name = "RetryableAttachmentDownloadError";
    this.filename = filename;
    this.causeError = causeError;
  }
}

export function isRetryableAttachmentDownloadError(error: unknown): boolean {
  if (error instanceof RetryableAttachmentDownloadError) {
    return true;
  }
  if (error instanceof BlockedTarget) {
    return false;
  }
  if (error instanceof FetchFailed) {
    if (error.retryable) return true;
    if (
      error.code === "http_error" &&
      /\b(?:408|429|5\d\d)\b/.test(error.reason)
    ) {
      return true;
    }
    return false;
  }
  return true;
}

const RESEND_RECEIVING_BASE_URL = "https://api.resend.com/emails/receiving";

export interface ResendEmailAttachmentMeta {
  readonly id?: string | undefined;
  readonly filename: string;
  readonly content_type?: string | null | undefined;
  readonly content_id?: string | null | undefined;
  readonly content_disposition?: string | null | undefined;
  readonly download_url?: string | null | undefined;
  readonly content?: string | null | undefined;
}

export type FetchEmailAttachmentsFn = (
  emailId: string,
) => Promise<readonly ResendEmailAttachmentMeta[]>;

export type DownloadAttachmentBytesFn = (url: string) => Promise<Uint8Array>;

function normalizeContentId(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  let cleaned = raw.trim();
  if (cleaned.toLowerCase().startsWith("cid:")) {
    cleaned = cleaned.slice(4).trim();
  }
  while (
    cleaned.startsWith("<") &&
    cleaned.endsWith(">") &&
    cleaned.length >= 2
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const normalized = cleaned.toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function safeDecodeUriComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseCidUriCandidates(rawSrc: string): readonly string[] {
  const trimmed = rawSrc.trim();
  if (!/^cid:/i.test(trimmed)) return [];
  const rawPart = trimmed.slice(4);
  const candidates: string[] = [];
  const decodedRaw = safeDecodeUriComponent(rawPart);
  if (decodedRaw !== null) {
    const decoded = normalizeContentId(decodedRaw);
    if (decoded !== null) candidates.push(decoded);
  }
  const literal = normalizeContentId(rawPart);
  if (literal !== null && !candidates.includes(literal)) {
    candidates.push(literal);
  }
  return candidates;
}

function encodeCidPlaceholder(normalizedCid: string): string {
  return `almetia-cid:${encodeURIComponent(normalizedCid).replace(
    /[()]/g,
    (ch) => (ch === "(" ? "%28" : "%29"),
  )}`;
}

function parseSingleAttachmentMeta(
  raw: unknown,
): ResendEmailAttachmentMeta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rawFilename = Reflect.get(raw, "filename");
  const rawContentId = Reflect.get(raw, "content_id");
  const normalizedCid =
    typeof rawContentId === "string" ? normalizeContentId(rawContentId) : null;
  const id = Reflect.get(raw, "id");
  const contentType = Reflect.get(raw, "content_type");
  const contentDisposition = Reflect.get(raw, "content_disposition");
  const downloadUrl = Reflect.get(raw, "download_url");
  const content = Reflect.get(raw, "content");
  const parsedId =
    typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
  const parsedContentType =
    typeof contentType === "string" &&
    normalizeAttachmentMime(contentType).length > 0
      ? contentType.trim()
      : null;
  const parsedDownloadUrl =
    typeof downloadUrl === "string" && downloadUrl.trim().length > 0
      ? downloadUrl.trim()
      : null;
  const parsedContent =
    typeof content === "string" && content.trim().length > 0
      ? content.trim()
      : null;
  const parsedContentId =
    normalizedCid !== null && typeof rawContentId === "string"
      ? rawContentId.trim()
      : undefined;
  const parsedDisposition =
    typeof contentDisposition === "string" &&
    normalizeAttachmentDisposition(contentDisposition) !== null
      ? contentDisposition.trim()
      : undefined;
  const filename =
    typeof rawFilename === "string" && rawFilename.trim().length > 0
      ? rawFilename.trim()
      : "";
  if (
    filename.length === 0 &&
    normalizedCid === null &&
    parsedContentType === null &&
    parsedDownloadUrl === null &&
    parsedContent === null
  ) {
    return null;
  }
  return {
    id: parsedId,
    filename,
    content_type: parsedContentType,
    ...(parsedContentId !== undefined ? { content_id: parsedContentId } : {}),
    ...(parsedDisposition !== undefined
      ? { content_disposition: parsedDisposition }
      : {}),
    download_url: parsedDownloadUrl,
    content: parsedContent,
  };
}

export function parseResendEmailAttachmentList(
  raw: unknown,
): ResendEmailAttachmentMeta[] {
  const candidates: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "object" &&
        raw !== null &&
        Array.isArray(Reflect.get(raw, "data"))
      ? (Reflect.get(raw, "data") as unknown[])
      : [];
  const parsed: ResendEmailAttachmentMeta[] = [];
  for (const item of candidates) {
    const meta = parseSingleAttachmentMeta(item);
    if (meta !== null) {
      parsed.push(meta);
    }
  }
  return parsed;
}

function normalizeAttachmentId(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAttachmentMime(raw: string | null | undefined): string {
  return (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function normalizeAttachmentDisposition(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function hasConflictingAttachmentIdentity(
  left: ResendEmailAttachmentMeta,
  right: ResendEmailAttachmentMeta,
): boolean {
  const leftId = normalizeAttachmentId(left.id);
  const rightId = normalizeAttachmentId(right.id);
  if (leftId !== null && rightId !== null && leftId !== rightId) {
    return true;
  }
  const leftCid = normalizeContentId(left.content_id);
  const rightCid = normalizeContentId(right.content_id);
  if (leftCid !== null && rightCid !== null && leftCid !== rightCid) {
    return true;
  }
  return false;
}

function attachmentFileMimeKey(meta: ResendEmailAttachmentMeta): string | null {
  const filename = meta.filename.trim().toLowerCase();
  if (filename.length === 0) return null;
  return `${filename}\0${normalizeAttachmentMime(meta.content_type)}`;
}

function attachmentFilenameKey(meta: ResendEmailAttachmentMeta): string | null {
  const filename = meta.filename.trim().toLowerCase();
  return filename.length > 0 ? filename : null;
}

function pickNonEmptyString(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): string | null | undefined {
  if (primary !== null && primary !== undefined && primary.trim().length > 0) {
    return primary;
  }
  if (
    fallback !== null &&
    fallback !== undefined &&
    fallback.trim().length > 0
  ) {
    return fallback;
  }
  return primary === null || fallback === null ? null : undefined;
}

function pickNonEmptyFilename(primary: string, fallback: string): string {
  if (primary.trim().length > 0) {
    return primary;
  }
  if (fallback.trim().length > 0) {
    return fallback;
  }
  return primary;
}

function pickNonEmptyMime(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): string | null | undefined {
  if (normalizeAttachmentMime(primary).length > 0) {
    return primary;
  }
  if (normalizeAttachmentMime(fallback).length > 0) {
    return fallback;
  }
  return primary === null || fallback === null ? null : undefined;
}

function pickValidContentId(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): string | null | undefined {
  if (normalizeContentId(primary) !== null) {
    return primary;
  }
  if (normalizeContentId(fallback) !== null) {
    return fallback;
  }
  return primary === null || fallback === null ? null : undefined;
}

function pickValidDisposition(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): string | null | undefined {
  if (normalizeAttachmentDisposition(primary) !== null) {
    return primary;
  }
  if (normalizeAttachmentDisposition(fallback) !== null) {
    return fallback;
  }
  return primary === null || fallback === null ? null : undefined;
}

function hasUsableAttachmentSource(meta: ResendEmailAttachmentMeta): boolean {
  return (
    (meta.content !== null &&
      meta.content !== undefined &&
      meta.content.trim().length > 0) ||
    (meta.download_url !== null &&
      meta.download_url !== undefined &&
      meta.download_url.trim().length > 0)
  );
}

/** Merges fetched Resend attachment metadata with initial metadata while preserving usable inline bytes and download URLs. */
export function mergeResendEmailAttachments(
  initial: readonly ResendEmailAttachmentMeta[],
  fetched: readonly ResendEmailAttachmentMeta[],
): readonly ResendEmailAttachmentMeta[] {
  if (fetched.length === 0) {
    return initial;
  }
  if (initial.length === 0) {
    return fetched;
  }

  const matchedInitialIndexByFetched: (number | null)[] = fetched.map(
    () => null,
  );
  const usedInitial = new Set<number>();

  for (let f = 0; f < fetched.length; f += 1) {
    const target = fetched[f];
    if (target === undefined) continue;
    const targetId = normalizeAttachmentId(target.id);
    if (targetId === null) continue;
    for (let i = 0; i < initial.length; i += 1) {
      if (usedInitial.has(i)) continue;
      const cand = initial[i];
      if (
        cand !== undefined &&
        normalizeAttachmentId(cand.id) === targetId &&
        !hasConflictingAttachmentIdentity(target, cand)
      ) {
        matchedInitialIndexByFetched[f] = i;
        usedInitial.add(i);
        break;
      }
    }
  }

  const countUnmatchedByCid = (
    items: readonly ResendEmailAttachmentMeta[],
    isMatched: (index: number) => boolean,
  ): {
    readonly byCid: Map<string, number>;
    readonly byCidFile: Map<string, number>;
  } => {
    const byCid = new Map<string, number>();
    const byCidFile = new Map<string, number>();
    for (let idx = 0; idx < items.length; idx += 1) {
      if (isMatched(idx)) continue;
      const item = items[idx];
      if (item === undefined) continue;
      const cid = normalizeContentId(item.content_id);
      if (cid === null) continue;
      byCid.set(cid, (byCid.get(cid) ?? 0) + 1);
      const fileKey = attachmentFileMimeKey(item);
      if (fileKey !== null) {
        const composite = `${cid}\0${fileKey}`;
        byCidFile.set(composite, (byCidFile.get(composite) ?? 0) + 1);
      }
    }
    return { byCid, byCidFile };
  };

  const unmatchedFetchedCids = countUnmatchedByCid(
    fetched,
    (f) => matchedInitialIndexByFetched[f] !== null,
  );
  const unmatchedInitialCids = countUnmatchedByCid(initial, (i) =>
    usedInitial.has(i),
  );

  for (let f = 0; f < fetched.length; f += 1) {
    if (matchedInitialIndexByFetched[f] !== null) continue;
    const target = fetched[f];
    if (target === undefined) continue;
    const targetCid = normalizeContentId(target.content_id);
    if (targetCid === null) continue;
    const uniqueByCid =
      unmatchedFetchedCids.byCid.get(targetCid) === 1 &&
      unmatchedInitialCids.byCid.get(targetCid) === 1;
    const targetFileKey = attachmentFileMimeKey(target);
    const targetCidFileKey =
      targetFileKey !== null ? `${targetCid}\0${targetFileKey}` : null;
    const uniqueByCidFile =
      targetCidFileKey !== null &&
      unmatchedFetchedCids.byCidFile.get(targetCidFileKey) === 1 &&
      unmatchedInitialCids.byCidFile.get(targetCidFileKey) === 1;
    if (!uniqueByCid && !uniqueByCidFile) continue;

    for (let i = 0; i < initial.length; i += 1) {
      if (usedInitial.has(i)) continue;
      const cand = initial[i];
      if (cand === undefined) continue;
      if (normalizeContentId(cand.content_id) !== targetCid) continue;
      if (hasConflictingAttachmentIdentity(target, cand)) continue;
      if (
        !uniqueByCid &&
        (targetFileKey === null ||
          attachmentFileMimeKey(cand) !== targetFileKey)
      ) {
        continue;
      }
      matchedInitialIndexByFetched[f] = i;
      usedInitial.add(i);
      break;
    }
  }

  const allFetchedKeyCounts = new Map<string, number>();
  const allFetchedNameCounts = new Map<string, number>();
  for (const item of fetched) {
    const key = attachmentFileMimeKey(item);
    if (key !== null) {
      allFetchedKeyCounts.set(key, (allFetchedKeyCounts.get(key) ?? 0) + 1);
    }
    const nameKey = attachmentFilenameKey(item);
    if (nameKey !== null) {
      allFetchedNameCounts.set(
        nameKey,
        (allFetchedNameCounts.get(nameKey) ?? 0) + 1,
      );
    }
  }
  const allInitialKeyCounts = new Map<string, number>();
  const allInitialNameCounts = new Map<string, number>();
  for (const item of initial) {
    const key = attachmentFileMimeKey(item);
    if (key !== null) {
      allInitialKeyCounts.set(key, (allInitialKeyCounts.get(key) ?? 0) + 1);
    }
    const nameKey = attachmentFilenameKey(item);
    if (nameKey !== null) {
      allInitialNameCounts.set(
        nameKey,
        (allInitialNameCounts.get(nameKey) ?? 0) + 1,
      );
    }
  }

  for (let f = 0; f < fetched.length; f += 1) {
    if (matchedInitialIndexByFetched[f] !== null) continue;
    const target = fetched[f];
    if (target === undefined) continue;
    if (normalizeContentId(target.content_id) !== null) continue;
    const targetKey = attachmentFileMimeKey(target);
    if (targetKey === null) continue;
    const targetName = attachmentFilenameKey(target);
    const targetMime = normalizeAttachmentMime(target.content_type);
    const uniqueFileMime =
      allFetchedKeyCounts.get(targetKey) === 1 &&
      allInitialKeyCounts.get(targetKey) === 1;
    const uniqueBareName =
      targetName !== null &&
      allFetchedNameCounts.get(targetName) === 1 &&
      allInitialNameCounts.get(targetName) === 1;
    if (!uniqueFileMime && !uniqueBareName) {
      continue;
    }
    const targetDisposition = normalizeAttachmentDisposition(
      target.content_disposition,
    );
    for (let i = 0; i < initial.length; i += 1) {
      if (usedInitial.has(i)) continue;
      const cand = initial[i];
      if (cand === undefined) continue;
      if (normalizeContentId(cand.content_id) !== null) continue;
      const candMime = normalizeAttachmentMime(cand.content_type);
      const exactKeyMatch =
        uniqueFileMime && attachmentFileMimeKey(cand) === targetKey;
      const blankMimeNameMatch =
        uniqueBareName &&
        attachmentFilenameKey(cand) === targetName &&
        (targetMime.length === 0 || candMime.length === 0);
      if (!exactKeyMatch && !blankMimeNameMatch) continue;
      if (hasConflictingAttachmentIdentity(target, cand)) continue;
      const candDisposition = normalizeAttachmentDisposition(
        cand.content_disposition,
      );
      if (
        targetDisposition !== null &&
        candDisposition !== null &&
        targetDisposition !== candDisposition
      ) {
        continue;
      }
      matchedInitialIndexByFetched[f] = i;
      usedInitial.add(i);
      break;
    }
  }

  const merged: ResendEmailAttachmentMeta[] = [];
  for (let f = 0; f < fetched.length; f += 1) {
    const item = fetched[f];
    if (item === undefined) continue;
    const matchedIdx = matchedInitialIndexByFetched[f];
    const matched =
      matchedIdx !== null && matchedIdx !== undefined
        ? initial[matchedIdx]
        : undefined;
    if (matched === undefined) {
      merged.push(item);
      continue;
    }
    const mergedId =
      normalizeAttachmentId(item.id) ?? normalizeAttachmentId(matched.id);
    merged.push({
      ...item,
      ...(mergedId !== null ? { id: mergedId } : {}),
      filename: pickNonEmptyFilename(item.filename, matched.filename),
      content_type: pickNonEmptyMime(item.content_type, matched.content_type),
      content: pickNonEmptyString(item.content, matched.content),
      download_url: pickNonEmptyString(item.download_url, matched.download_url),
      content_id: pickValidContentId(item.content_id, matched.content_id),
      content_disposition: pickValidDisposition(
        item.content_disposition,
        matched.content_disposition,
      ),
    });
  }

  for (let i = 0; i < initial.length; i += 1) {
    if (usedInitial.has(i)) continue;
    const leftover = initial[i];
    if (leftover !== undefined && hasUsableAttachmentSource(leftover)) {
      merged.push(leftover);
    }
  }
  return merged;
}

export async function fetchResendEmailAttachments(
  emailId: string,
  apiKey: string,
): Promise<readonly ResendEmailAttachmentMeta[]> {
  const response = await fetch(
    `${RESEND_RECEIVING_BASE_URL}/${encodeURIComponent(emailId)}/attachments`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
  );
  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(
      `Resend Attachments API returned HTTP ${String(response.status)}`,
    );
  }
  const body: unknown = await response.json();
  return parseResendEmailAttachmentList(body);
}

export async function downloadAttachmentBytesGuarded(
  url: string,
  options?: GuardedResourceRequestOptions,
): Promise<Uint8Array> {
  const result = await fetchGuardedBinaryResource(url, {
    ...options,
    requireHttps: true,
    maxBytes: Math.min(
      options?.maxBytes ?? MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
      MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
    ),
  });
  return result.bytes;
}

export interface EmailAttachmentsBuildResult {
  readonly batch: CanonicalImportBatch;
  readonly attachmentsExtracted: number;
  readonly attachmentsSkipped: number;
}

function decodeBase64Bounded(encoded: string): Uint8Array | null {
  const compact = encoded.replace(/\s+/g, "");
  if (compact.length === 0) return null;
  const maxBase64Chars =
    Math.ceil((MAX_EMAIL_ATTACHMENT_WIRE_BYTES * 4) / 3) + 4;
  if (compact.length > maxBase64Chars) {
    return null;
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.byteLength > MAX_EMAIL_ATTACHMENT_WIRE_BYTES) {
    return null;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function buildEmailImportBatchWithAttachments(input: {
  readonly parsedNewsletter: ParsedNewsletterResult;
  readonly emailKey: string;
  readonly attachments: readonly ResendEmailAttachmentMeta[];
  readonly downloadBytes?: DownloadAttachmentBytesFn | undefined;
}): Promise<EmailAttachmentsBuildResult> {
  const parentDoc = input.parsedNewsletter.batch.documents[0];
  if (parentDoc === undefined) {
    return {
      batch: input.parsedNewsletter.batch,
      attachmentsExtracted: 0,
      attachmentsSkipped: input.attachments.length,
    };
  }

  const downloadFn = input.downloadBytes ?? downloadAttachmentBytesGuarded;
  const rawHtml = input.parsedNewsletter.rawHtml ?? null;
  const isImageCidAttachmentMeta = (
    meta: ResendEmailAttachmentMeta,
  ): boolean => {
    const isImageMime =
      meta.content_type !== null &&
      meta.content_type !== undefined &&
      meta.content_type
        .split(";")[0]
        ?.trim()
        .toLowerCase()
        .startsWith("image/");
    return (
      detectAttachmentFormat(meta.filename, meta.content_type) === null &&
      (isImageMime ||
        meta.content_disposition?.toLowerCase() === "inline" ||
        /\.(?:png|jpe?g|webp|gif|avif)$/i.test(meta.filename))
    );
  };

  const cidCandidatesByNormId = new Map<string, ResendEmailAttachmentMeta[]>();
  for (const meta of input.attachments) {
    const normCid = normalizeContentId(meta.content_id);
    if (normCid !== null && isImageCidAttachmentMeta(meta)) {
      const existing = cidCandidatesByNormId.get(normCid);
      if (existing !== undefined) {
        existing.push(meta);
      } else {
        cidCandidatesByNormId.set(normCid, [meta]);
      }
    }
  }

  const cidEmbeddedByNormId = new Map<string, CanonicalEmbeddedMedia>();
  const resolvedCidState = new Map<string, "valid" | "invalid">();
  const attemptedCidNormIds = new Set<string>();
  let cidAttempts = 0;
  let cidTotalBytes = 0;
  const cidDeadlineMs = Date.now() + MAX_EMAIL_CID_DEADLINE_MS;

  const ensureCidResolved = async (normCid: string): Promise<boolean> => {
    const existingState = resolvedCidState.get(normCid);
    if (existingState !== undefined) {
      return existingState === "valid";
    }
    attemptedCidNormIds.add(normCid);
    const metas = cidCandidatesByNormId.get(normCid) ?? [];
    const hasCidBudget = (): boolean =>
      !cidEmbeddedByNormId.has(normCid) &&
      cidEmbeddedByNormId.size < MAX_MEDIA_PER_DOCUMENT &&
      cidAttempts < MAX_EMAIL_CID_ATTACHMENTS &&
      cidTotalBytes < MAX_EMAIL_CID_TOTAL_BYTES &&
      Date.now() < cidDeadlineMs;
    const tryStoreVerifiedCidBytes = (bytes: Uint8Array | null): boolean => {
      if (bytes === null || bytes.byteLength === 0) {
        return false;
      }
      cidTotalBytes += bytes.byteLength;
      if (cidTotalBytes > MAX_EMAIL_CID_TOTAL_BYTES) {
        return false;
      }
      if (!verifyRehostImageBytes(bytes).ok) {
        return false;
      }
      cidEmbeddedByNormId.set(normCid, {
        placeholderUri: encodeCidPlaceholder(normCid),
        bytes,
        sourceUrl: null,
      });
      resolvedCidState.set(normCid, "valid");
      return true;
    };

    for (const meta of metas) {
      if (meta.content == null || meta.content.trim().length === 0) continue;
      if (!hasCidBudget()) break;
      cidAttempts += 1;
      if (tryStoreVerifiedCidBytes(decodeBase64Bounded(meta.content))) {
        return true;
      }
    }

    let firstRetryableError: RetryableAttachmentDownloadError | null = null;
    for (const meta of metas) {
      const downloadUrl = meta.download_url?.trim() ?? "";
      if (downloadUrl.length === 0) continue;
      if (!hasCidBudget()) break;
      cidAttempts += 1;
      let bytes: Uint8Array | null = null;
      try {
        bytes = await downloadFn(downloadUrl);
      } catch (err) {
        if (isRetryableAttachmentDownloadError(err)) {
          const reason =
            err instanceof FetchFailed
              ? `${err.code}: ${err.reason}`
              : err instanceof Error
                ? err.message
                : String(err);
          if (firstRetryableError === null) {
            firstRetryableError = new RetryableAttachmentDownloadError(
              meta.filename.trim() ||
                normalizeContentId(meta.content_id) ||
                meta.id ||
                "attachment",
              reason,
              err,
            );
          }
          continue;
        }
        continue;
      }
      if (tryStoreVerifiedCidBytes(bytes)) {
        return true;
      }
    }
    if (firstRetryableError !== null) {
      throw firstRetryableError;
    }
    resolvedCidState.set(normCid, "invalid");
    return false;
  };

  if (
    cidCandidatesByNormId.size > 0 &&
    rawHtml !== null &&
    /<img\b/i.test(rawHtml)
  ) {
    const imageSnapshots: HtmlImageCandidateSnapshot[] = [];
    htmlToCleanMarkdown(rawHtml, parentDoc.canonicalUrl ?? undefined, {
      onImageSnapshot: (snapshot) => {
        imageSnapshots.push(snapshot);
      },
    });

    const classifyCidRawSrc = (
      rawSrc: string,
    ):
      | { readonly kind: "valid"; readonly normCid: string }
      | { readonly kind: "tentative"; readonly normCid: string }
      | { readonly kind: "ineligible" } => {
      for (const candidate of parseCidUriCandidates(rawSrc)) {
        const state = resolvedCidState.get(candidate);
        if (state === "valid") {
          return { kind: "valid", normCid: candidate };
        }
        if (state === undefined && cidCandidatesByNormId.has(candidate)) {
          return { kind: "tentative", normCid: candidate };
        }
      }
      return { kind: "ineligible" };
    };

    const selectionOptions = {
      canResolveImageSrc: (rawSrc: string) =>
        classifyCidRawSrc(rawSrc).kind !== "ineligible",
      resolveImageSrc: (rawSrc: string) => {
        const classified = classifyCidRawSrc(rawSrc);
        if (classified.kind === "valid") {
          return `valid:${classified.normCid}`;
        }
        if (classified.kind === "tentative") {
          return `tentative:${classified.normCid}`;
        }
        return null;
      },
    };

    const baseUrl = parentDoc.canonicalUrl ?? undefined;
    for (const snapshot of imageSnapshots) {
      const maxIterations = cidCandidatesByNormId.size + 1;
      for (let iter = 0; iter < maxIterations; iter += 1) {
        const selection = selectHtmlImageFromSnapshot(
          snapshot,
          baseUrl,
          selectionOptions,
        );
        if (selection.fromNativeImplicitSrc) {
          let hasProvenNativeCandidate = false;
          const tentativeInlineCids: string[] = [];
          const tentativeRemoteCids: string[] = [];
          const seenTentative = new Set<string>();
          for (const nativeUrl of selection.nativeSrcsetEligibleUrls) {
            const nativeCandidates = parseCidUriCandidates(nativeUrl);
            if (
              nativeCandidates.length === 0 ||
              nativeCandidates.some((c) => resolvedCidState.get(c) === "valid")
            ) {
              hasProvenNativeCandidate = true;
              break;
            }
            for (const candidate of nativeCandidates) {
              if (
                resolvedCidState.has(candidate) ||
                !cidCandidatesByNormId.has(candidate) ||
                seenTentative.has(candidate)
              ) {
                continue;
              }
              seenTentative.add(candidate);
              const metas = cidCandidatesByNormId.get(candidate) ?? [];
              if (
                metas.some(
                  (m) => m.content != null && m.content.trim().length > 0,
                )
              ) {
                tentativeInlineCids.push(candidate);
              } else {
                tentativeRemoteCids.push(candidate);
              }
            }
          }
          const orderedTentativeNativeCids = [
            ...tentativeInlineCids,
            ...tentativeRemoteCids,
          ];
          if (
            !hasProvenNativeCandidate &&
            orderedTentativeNativeCids.length > 0
          ) {
            const withoutNative = selectHtmlImageFromSnapshot(
              { ...snapshot, nativeSrcset: null },
              baseUrl,
              selectionOptions,
            );
            if (withoutNative.resolvedSrc !== selection.resolvedSrc) {
              let provenAny = false;
              let firstRetryableError: RetryableAttachmentDownloadError | null =
                null;
              for (const nativeCid of orderedTentativeNativeCids) {
                try {
                  if (await ensureCidResolved(nativeCid)) {
                    provenAny = true;
                    break;
                  }
                } catch (err) {
                  if (err instanceof RetryableAttachmentDownloadError) {
                    if (firstRetryableError === null) {
                      firstRetryableError = err;
                    }
                    continue;
                  }
                  throw err;
                }
              }
              if (!provenAny && firstRetryableError !== null) {
                throw firstRetryableError;
              }
              continue;
            }
          }
        }
        if (selection.resolvedSrc?.startsWith("tentative:")) {
          const normCid = selection.resolvedSrc.slice("tentative:".length);
          await ensureCidResolved(normCid);
          continue;
        }
        break;
      }
    }
  }

  const documentAttachments: ResendEmailAttachmentMeta[] = [];
  let attachmentsSkipped = 0;
  for (const meta of input.attachments) {
    const normCid = normalizeContentId(meta.content_id);
    if (
      normCid !== null &&
      attemptedCidNormIds.has(normCid) &&
      isImageCidAttachmentMeta(meta)
    ) {
      continue;
    }
    if (detectAttachmentFormat(meta.filename, meta.content_type) === null) {
      attachmentsSkipped += 1;
      continue;
    }
    documentAttachments.push(meta);
  }

  let effectiveParentDoc: CanonicalDocument = parentDoc;
  let effectiveParentMarkdown = input.parsedNewsletter.markdownBody;
  if (cidEmbeddedByNormId.size > 0 && rawHtml !== null) {
    const usedPlaceholderUris = new Set<string>();
    const resolvedMarkdown = htmlToCleanMarkdown(
      rawHtml,
      parentDoc.canonicalUrl ?? undefined,
      {
        canResolveImageSrc: (rawSrc) =>
          parseCidUriCandidates(rawSrc).some((candidate) =>
            cidEmbeddedByNormId.has(candidate),
          ),
        resolveImageSrc: (rawSrc) => {
          for (const candidate of parseCidUriCandidates(rawSrc)) {
            const matched = cidEmbeddedByNormId.get(candidate);
            if (matched !== undefined) {
              usedPlaceholderUris.add(matched.placeholderUri);
              return matched.placeholderUri;
            }
          }
          return null;
        },
      },
    );
    const usedEmbeddedMedia = Array.from(cidEmbeddedByNormId.values()).filter(
      (asset) => usedPlaceholderUris.has(asset.placeholderUri),
    );
    effectiveParentMarkdown = resolvedMarkdown;
    effectiveParentDoc = {
      ...parentDoc,
      htmlContent: resolvedMarkdown.length > 0 ? resolvedMarkdown : null,
      ...(usedEmbeddedMedia.length > 0
        ? { embeddedMedia: usedEmbeddedMedia }
        : {}),
    };
  }

  const attachmentDocs: CanonicalDocument[] = [];
  let totalExtractedBytes = 0;

  const limited = documentAttachments.slice(0, MAX_EMAIL_ATTACHMENTS);
  if (documentAttachments.length > MAX_EMAIL_ATTACHMENTS) {
    attachmentsSkipped += documentAttachments.length - MAX_EMAIL_ATTACHMENTS;
  }

  for (let idx = 0; idx < limited.length; idx += 1) {
    const meta = limited[idx];
    if (meta === undefined) continue;

    let bytes: Uint8Array | null = null;
    try {
      const inlineContent = meta.content?.trim() ?? "";
      const downloadUrl = meta.download_url?.trim() ?? "";
      if (inlineContent.length > 0) {
        bytes = decodeBase64Bounded(inlineContent);
      } else if (downloadUrl.length > 0) {
        bytes = await downloadFn(downloadUrl);
      }
    } catch (err) {
      if (isRetryableAttachmentDownloadError(err)) {
        const reason =
          err instanceof FetchFailed
            ? `${err.code}: ${err.reason}`
            : err instanceof Error
              ? err.message
              : String(err);
        throw new RetryableAttachmentDownloadError(
          meta.filename.trim() ||
            normalizeContentId(meta.content_id) ||
            meta.id ||
            "attachment",
          reason,
          err,
        );
      }
      attachmentsSkipped += 1;
      continue;
    }

    if (bytes === null || bytes.byteLength === 0) {
      attachmentsSkipped += 1;
      continue;
    }

    const extracted = extractEmailAttachment({
      filename: meta.filename,
      contentType: meta.content_type,
      bytes,
    });
    if (!extracted.ok) {
      attachmentsSkipped += 1;
      continue;
    }

    const extractedByteLength = Buffer.byteLength(
      extracted.markdownBody,
      "utf8",
    );
    if (
      totalExtractedBytes + extractedByteLength >
      MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES
    ) {
      attachmentsSkipped += 1;
      continue;
    }
    totalExtractedBytes += extractedByteLength;

    const digest = createHash("sha256")
      .update(
        `${input.emailKey}\0${meta.id ?? String(idx)}\0${meta.filename}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);

    attachmentDocs.push({
      externalId: `email-attachment:${digest}`,
      kind: extracted.documentKind,
      title: extracted.title,
      author: extracted.author ?? effectiveParentDoc.author,
      canonicalUrl: null,
      asin: null,
      readingStatus: "inbox",
      brainStatus: "none",
      htmlContent: extracted.markdownBody,
      contentFormat: "text",
      tags: ["email-attachment", extracted.format],
      highlights: [],
      ...(extracted.embeddedMedia !== undefined &&
      extracted.embeddedMedia.length > 0
        ? { embeddedMedia: extracted.embeddedMedia }
        : {}),
    });
  }

  const includeParent =
    effectiveParentMarkdown.length > 0 || attachmentDocs.length === 0;
  const documents: CanonicalDocument[] = includeParent
    ? [effectiveParentDoc, ...attachmentDocs]
    : attachmentDocs;

  return {
    batch: {
      ...input.parsedNewsletter.batch,
      documents,
    },
    attachmentsExtracted: attachmentDocs.length,
    attachmentsSkipped,
  };
}

export interface EmailProjectAliasResolution {
  readonly activeProjectId: string | null;
  readonly resolvedToInbox: boolean;
}

export async function resolveEmailProjectAliasInTx(
  tx: AlmetiaDb,
  spaceId: string,
  rawAlias: string | null,
): Promise<EmailProjectAliasResolution> {
  if (rawAlias === null) {
    return { activeProjectId: null, resolvedToInbox: false };
  }
  const checked = ProjectEmailAliasSchema.safeParse(rawAlias);
  if (!checked.success) {
    return { activeProjectId: null, resolvedToInbox: true };
  }
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.emailAlias, checked.data),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  const found = rows[0];
  if (found === undefined) {
    return { activeProjectId: null, resolvedToInbox: true };
  }
  return { activeProjectId: found.id, resolvedToInbox: false };
}

export async function attachDocumentsToProjectInTx(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string | null,
  documentIds: readonly string[],
): Promise<void> {
  if (projectId === null || documentIds.length === 0) return;
  for (const documentId of new Set(documentIds)) {
    await tx
      .insert(projectItems)
      .values({
        spaceId,
        projectId,
        documentId,
        highlightId: null,
        noteId: null,
      })
      .onConflictDoNothing();
  }
}
