import { createHash, randomUUID } from "node:crypto";
import zlib from "node:zlib";
import {
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  type SpaceDb,
} from "@almetia/db";
import {
  encodeStorageKey,
  formatMediaRef,
  type ImageInspectionResult,
  inspectImageBytes,
  isStorageObjectNotFound,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_PER_DOCUMENT,
  MAX_REHOST_FAILED_URL_HASHES_STORED,
  MAX_REHOST_FAILED_URLS_STORED,
  MEDIA_BUCKET,
  type MediaMime,
  PENDING_MEDIA_TTL_MINUTES,
  projectMarkdownToReaderText,
  type SnapshotMediaRehostState,
  SnapshotMediaRehostStateSchema,
  storageKeyFor,
  UNATTACHED_MEDIA_TTL_HOURS,
} from "@almetia/schemas";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  BlockedTarget,
  type DnsLookupFn,
  EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
  extractHtmlImageUrls,
  extractMarkdownImageUrls,
  FetchFailed,
  fetchGuardedBinaryResource,
  type PinnedSocketConnectFn,
  rewriteMarkdownImageUrls,
  rewriteMarkdownImageUrlsWithApplied,
  sanitizePlainTextSnapshot,
  scrubSanitizedHtmlRemoteImages,
  stripUnresolvedEmbeddedImagePlaceholders,
} from "./extract";

export const MAX_REHOST_CANDIDATES_PER_RUN = 50;
export const MAX_REHOST_TOTAL_BYTES_PER_RUN = 50 * 1024 * 1024;
export const MAX_REHOST_DEADLINE_MS = 120_000;
export const REHOST_IMAGE_TIMEOUT_MS = 15_000;
export const REHOST_CONCURRENCY = 4;
export const REHOST_UPLOAD_WINDOW_MS = 5 * 60 * 1000;
export const REHOST_CLAIM_LEASE_MS = 10 * 60 * 1000;
export const MAX_REHOST_ATTEMPTS = 3;
const MAX_PNG_INFLATE_BYTES = 64 * 1024 * 1024;

export interface RehostStorageConfig {
  readonly supabaseUrl: string;
  readonly supabaseServiceRoleKey: string;
  readonly fetchFn?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export type StorageUploadOutcome =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

export type StorageDeleteOutcome =
  | { readonly ok: true; readonly alreadyAbsent: boolean }
  | { readonly ok: false; readonly message: string };

export interface RehostStorageClient {
  readonly uploadObject: (
    storageKey: string,
    bytes: Uint8Array,
    mimeType: MediaMime,
    options?: { readonly timeoutMs?: number | undefined },
  ) => Promise<StorageUploadOutcome>;
  readonly deleteObject: (storageKey: string) => Promise<StorageDeleteOutcome>;
}

export function resolveRehostStorageConfig(input?: {
  readonly supabaseUrl?: string | undefined;
  readonly supabaseServiceRoleKey?: string | undefined;
}): RehostStorageConfig | null {
  const url = (input?.supabaseUrl ?? process.env.SUPABASE_URL ?? "").trim();
  const key = (
    input?.supabaseServiceRoleKey ??
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    ""
  ).trim();
  if (url.length === 0 || key.length === 0) {
    return null;
  }
  return { supabaseUrl: url, supabaseServiceRoleKey: key };
}

export function createRehostStorageClient(
  config: RehostStorageConfig,
): RehostStorageClient {
  const baseUrl = config.supabaseUrl.trim().replace(/\/+$/, "");
  const serviceKey = config.supabaseServiceRoleKey.trim();
  const fetchFn = config.fetchFn ?? fetch;
  const timeoutMs = config.timeoutMs ?? REHOST_IMAGE_TIMEOUT_MS;

  return {
    uploadObject: async (
      storageKey: string,
      bytes: Uint8Array,
      mimeType: MediaMime,
      options?: { readonly timeoutMs?: number | undefined },
    ): Promise<StorageUploadOutcome> => {
      const endpoint = `${baseUrl}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
      const body = new Uint8Array(bytes.byteLength);
      body.set(bytes);
      const effectiveTimeoutMs =
        options?.timeoutMs !== undefined
          ? Math.max(250, Math.min(timeoutMs, options.timeoutMs))
          : timeoutMs;
      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${serviceKey}`,
            apikey: serviceKey,
            "Content-Type": mimeType,
            "x-upsert": "false",
          },
          body,
          signal: AbortSignal.timeout(effectiveTimeoutMs),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : "network error";
        return { ok: false, message: `Storage upload failed: ${detail}` };
      }
      if (response.ok) {
        return { ok: true };
      }
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        message: `Storage upload failed with HTTP ${String(response.status)}${text.length > 0 ? `: ${text.slice(0, 200)}` : ""}`,
      };
    },
    deleteObject: async (storageKey: string): Promise<StorageDeleteOutcome> => {
      const endpoint = `${baseUrl}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${serviceKey}`,
            apikey: serviceKey,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : "network error";
        return { ok: false, message: `Storage delete failed: ${detail}` };
      }
      if (response.ok) {
        return { ok: true, alreadyAbsent: false };
      }
      const text = await response.text().catch(() => "");
      if (isStorageObjectNotFound(response.status, text)) {
        return { ok: true, alreadyAbsent: true };
      }
      return {
        ok: false,
        message: `Storage delete failed with HTTP ${String(response.status)}${text.length > 0 ? `: ${text.slice(0, 200)}` : ""}`,
      };
    },
  };
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashFailedUrl(url: string): string {
  return createHash("sha256").update(url, "utf8").digest("hex").slice(0, 32);
}

function hashFailedYouTubeThumbnail(url: string): string {
  return createHash("sha256")
    .update(`yt-thumb\0${url}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function sha256HexText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function extractPngIdatBuffer(bytes: Uint8Array): Buffer | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const b0 = bytes[offset];
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];
    const b3 = bytes[offset + 3];
    if (
      b0 === undefined ||
      b1 === undefined ||
      b2 === undefined ||
      b3 === undefined
    ) {
      return null;
    }
    const len = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const nextOffset = offset + 12 + len;
    if (nextOffset > bytes.byteLength) return null;
    if (type === "IDAT" && len > 0) {
      chunks.push(bytes.subarray(offset + 8, offset + 8 + len));
      total += len;
    }
    offset = nextOffset;
    if (type === "IEND") break;
  }
  if (total === 0) return null;
  const combined = Buffer.allocUnsafe(total);
  let pos = 0;
  for (const chunk of chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return combined;
}

const PNG_ADAM7_PASSES: readonly (readonly [number, number, number, number])[] =
  [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
  ];

function pngChannelsForColorType(colorType: number): number | null {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return null;
  }
}

function computeExpectedPngScanlines(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlaceMethod: number,
): {
  readonly totalBytes: number;
  readonly rowStrides: readonly number[];
} | null {
  const channels = pngChannelsForColorType(colorType);
  if (channels === null) return null;
  const bitsPerPixel = channels * bitDepth;
  const rowStrides: number[] = [];
  let totalBytes = 0;

  if (interlaceMethod === 0) {
    const stride = 1 + Math.ceil((width * bitsPerPixel) / 8);
    totalBytes = height * stride;
    if (totalBytes > MAX_PNG_INFLATE_BYTES) return null;
    for (let y = 0; y < height; y += 1) {
      rowStrides.push(stride);
    }
    return { totalBytes, rowStrides };
  }

  if (interlaceMethod === 1) {
    for (const [x0, y0, xs, ys] of PNG_ADAM7_PASSES) {
      const passW = Math.floor((width - x0 + xs - 1) / xs);
      const passH = Math.floor((height - y0 + ys - 1) / ys);
      if (passW <= 0 || passH <= 0) continue;
      const stride = 1 + Math.ceil((passW * bitsPerPixel) / 8);
      totalBytes += passH * stride;
      if (totalBytes > MAX_PNG_INFLATE_BYTES) return null;
      for (let y = 0; y < passH; y += 1) {
        rowStrides.push(stride);
      }
    }
    return totalBytes > 0 ? { totalBytes, rowStrides } : null;
  }

  return null;
}

/** Runs pure magic/header/dimension checks plus bounded server-side zlib inflate and scanline verification on PNG IDAT streams. */
export function verifyRehostImageBytes(
  bytes: Uint8Array,
): ImageInspectionResult {
  const base = inspectImageBytes(bytes);
  if (!base.ok) return base;
  if (base.mimeType !== "image/png") {
    return base;
  }
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlaceMethod = bytes[28];
  if (
    bitDepth === undefined ||
    colorType === undefined ||
    interlaceMethod === undefined
  ) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IHDR header is truncated",
    };
  }
  const expected = computeExpectedPngScanlines(
    base.width,
    base.height,
    bitDepth,
    colorType,
    interlaceMethod,
  );
  if (expected === null) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG decoded raster exceeds safe scanline bounds",
    };
  }
  const idat = extractPngIdatBuffer(bytes);
  if (idat === null) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IDAT stream could not be extracted",
    };
  }
  try {
    const inflated = zlib.inflateSync(idat, {
      maxOutputLength: expected.totalBytes,
    });
    if (inflated.byteLength !== expected.totalBytes) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "PNG IDAT inflated byte length does not match IHDR dimensions",
      };
    }
    let offset = 0;
    for (const stride of expected.rowStrides) {
      const filterByte = inflated[offset];
      if (filterByte === undefined || filterByte > 4) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "PNG scanline contains an invalid filter byte",
        };
      }
      offset += stride;
    }
  } catch {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IDAT compressed stream failed inflate verification",
    };
  }
  return base;
}

function inlineSpansAreIdentical(
  a: ReturnType<
    typeof projectMarkdownToReaderText
  >["blocks"][number]["inlineSpans"],
  b: ReturnType<
    typeof projectMarkdownToReaderText
  >["blocks"][number]["inlineSpans"],
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const sa = listA[i];
    const sb = listB[i];
    if (sa === undefined || sb === undefined) return false;
    if (
      sa.startOffset !== sb.startOffset ||
      sa.endOffset !== sb.endOffset ||
      sa.bold !== sb.bold ||
      sa.italic !== sb.italic ||
      sa.strike !== sb.strike ||
      sa.code !== sb.code ||
      sa.href !== sb.href
    ) {
      return false;
    }
  }
  return true;
}

function projectionsAreIdentical(
  a: ReturnType<typeof projectMarkdownToReaderText>,
  b: ReturnType<typeof projectMarkdownToReaderText>,
): boolean {
  if (a.plainText !== b.plainText) return false;
  if (a.blocks.length !== b.blocks.length) return false;
  for (let i = 0; i < a.blocks.length; i += 1) {
    const ba = a.blocks[i];
    const bb = b.blocks[i];
    if (ba === undefined || bb === undefined) return false;
    if (
      ba.id !== bb.id ||
      ba.kind !== bb.kind ||
      ba.level !== bb.level ||
      ba.ordered !== bb.ordered ||
      ba.orderIndex !== bb.orderIndex ||
      ba.startOffset !== bb.startOffset ||
      ba.endOffset !== bb.endOffset ||
      ba.text !== bb.text ||
      !inlineSpansAreIdentical(ba.inlineSpans, bb.inlineSpans)
    ) {
      return false;
    }
  }
  return true;
}

/** Rewrites only candidate Markdown image URLs that preserve byte-identical Reader plainText and block offsets. */
export function rewriteMarkdownPreservingParity(
  originalMarkdown: string,
  candidates: ReadonlyMap<string, string>,
): {
  readonly markdown: string;
  readonly applied: ReadonlyMap<string, string>;
  readonly paritySkipped: readonly string[];
} {
  if (candidates.size === 0) {
    return {
      markdown: originalMarkdown,
      applied: new Map(),
      paritySkipped: [],
    };
  }
  const baseProjection = projectMarkdownToReaderText(originalMarkdown);
  if (candidates.size > 1) {
    const batch = rewriteMarkdownImageUrlsWithApplied(
      originalMarkdown,
      candidates,
    );
    if (batch.appliedUrls.size === 0) {
      return {
        markdown: originalMarkdown,
        applied: new Map(),
        paritySkipped: [],
      };
    }
    const batchProjection = projectMarkdownToReaderText(batch.markdown);
    if (projectionsAreIdentical(baseProjection, batchProjection)) {
      const applied = new Map<string, string>();
      for (const [url, mediaRef] of candidates.entries()) {
        if (batch.appliedUrls.has(url)) {
          applied.set(url, mediaRef);
        }
      }
      return { markdown: batch.markdown, applied, paritySkipped: [] };
    }
  }

  let working = originalMarkdown;
  const applied = new Map<string, string>();
  const paritySkipped: string[] = [];

  for (const [url, mediaRef] of candidates.entries()) {
    const trial = rewriteMarkdownImageUrls(working, new Map([[url, mediaRef]]));
    if (trial === working) continue;
    const trialProjection = projectMarkdownToReaderText(trial);
    if (projectionsAreIdentical(baseProjection, trialProjection)) {
      working = trial;
      applied.set(url, mediaRef);
    } else {
      paritySkipped.push(url);
    }
  }

  return { markdown: working, applied, paritySkipped };
}

function asPlainMetadata(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

export function parseMediaRehostState(
  metadata: unknown,
): SnapshotMediaRehostState | null {
  const meta = asPlainMetadata(metadata);
  const raw = meta.mediaRehost;
  if (raw === undefined || raw === null) return null;
  const parsed = SnapshotMediaRehostStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function readYouTubeThumbnailUrl(
  docKind: string,
  metadata: unknown,
): string | null {
  if (docKind !== "video") return null;
  const meta = asPlainMetadata(metadata);
  if (
    typeof meta.thumbnailMediaId === "string" &&
    meta.thumbnailMediaId.length > 0
  ) {
    return null;
  }
  const raw = meta.thumbnailUrl;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^https:\/\//i.test(trimmed) ? trimmed : null;
}

export function countExternalMediaCandidates(input: {
  readonly documentKind: string;
  readonly documentMetadata: unknown;
  readonly markdownContent: string;
  readonly sanitizedHtml?: string | null | undefined;
  readonly canonicalUrl?: string | null | undefined;
}): number {
  const externalUrls = new Set<string>(
    extractMarkdownImageUrls(input.markdownContent),
  );
  if (
    input.sanitizedHtml !== undefined &&
    input.sanitizedHtml !== null &&
    input.sanitizedHtml.length > 0
  ) {
    for (const url of extractHtmlImageUrls(
      input.sanitizedHtml,
      input.canonicalUrl,
    )) {
      externalUrls.add(url);
    }
  }
  const ytThumb = readYouTubeThumbnailUrl(
    input.documentKind,
    input.documentMetadata,
  );
  return externalUrls.size + (ytThumb !== null ? 1 : 0);
}

function readPgErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  if ("code" in err && typeof err.code === "string") return err.code;
  if ("cause" in err) return readPgErrorCode(err.cause);
  return null;
}

async function lockEntitledSpaceInTx(
  tx: Parameters<Parameters<SpaceDb["db"]["transaction"]>[0]>[0],
  spaceId: string,
): Promise<
  | { readonly kind: "ok"; readonly ownerId: string }
  | { readonly kind: "space_deleted" }
  | { readonly kind: "space_not_entitled" }
> {
  const rows = await tx.execute<{
    readonly id: string;
    readonly owner_id: string;
  }>(sql`
    select id, owner_id
    from public.spaces
    where id = ${spaceId}::uuid
    for key share
  `);
  const row = rows[0];
  if (row === undefined) return { kind: "space_deleted" };
  await tx.execute(sql`
    select set_config(
      'request.jwt.claims',
      json_build_object('sub', ${row.owner_id}::text, 'role', 'authenticated')::text,
      true
    )
  `);
  const entRows = await tx.execute<{ readonly entitled: boolean }>(sql`
    select private.space_is_entitled(${spaceId}::uuid) as entitled
  `);
  if (entRows[0]?.entitled !== true) return { kind: "space_not_entitled" };
  return { kind: "ok", ownerId: row.owner_id };
}

export type ClaimSnapshotRehostResult =
  | {
      readonly claimed: true;
      readonly reusedPendingDispatch: boolean;
      readonly claimToken: string;
      readonly snapshotId: string;
      readonly externalImageCount: number;
    }
  | {
      readonly claimed: false;
      readonly reason:
        | "space_not_found"
        | "space_not_entitled"
        | "document_not_found"
        | "snapshot_not_found"
        | "no_external_media"
        | "already_done"
        | "retries_exhausted"
        | "in_flight";
      readonly claimToken?: string | undefined;
    };

/** Atomically claims a fenced rehost run on documents.metadata.mediaRehost for one Snapshot revision. */
export async function claimSnapshotMediaRehost(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly documentId: string;
    readonly snapshotId: string;
    readonly force?: boolean | undefined;
    readonly expectedPriorClaimToken?: string | undefined;
    readonly nowMs?: (() => number) | undefined;
  },
): Promise<ClaimSnapshotRehostResult> {
  const now = new Date(input.nowMs !== undefined ? input.nowMs() : Date.now());
  const nowIso = now.toISOString();
  const leaseExpiresIso = new Date(
    now.getTime() + REHOST_CLAIM_LEASE_MS,
  ).toISOString();
  const force = input.force === true;

  return spaceDb.db.transaction(async (tx) => {
    const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
    if (spaceCheck.kind === "space_deleted") {
      return { claimed: false, reason: "space_not_found" };
    }
    if (spaceCheck.kind === "space_not_entitled") {
      return { claimed: false, reason: "space_not_entitled" };
    }

    const docRows = await tx.execute<{
      readonly id: string;
      readonly kind: string;
      readonly canonical_url: string | null;
      readonly metadata: unknown;
    }>(sql`
      select id, kind, canonical_url, metadata
      from public.documents
      where space_id = ${input.spaceId}::uuid
        and id = ${input.documentId}::uuid
        and deleted_at is null
      for update
    `);
    const docRow = docRows[0];
    if (docRow === undefined) {
      return { claimed: false, reason: "document_not_found" };
    }

    const snapRows = await tx.execute<{
      readonly id: string;
      readonly markdown_content: string;
      readonly sanitized_html: string | null;
      readonly content_hash: string;
    }>(sql`
      select id, markdown_content, sanitized_html, content_hash
      from public.document_snapshots
      where space_id = ${input.spaceId}::uuid
        and document_id = ${input.documentId}::uuid
        and id = ${input.snapshotId}::uuid
        and deleted_at is null
      for share
    `);
    const snapRow = snapRows[0];
    if (snapRow === undefined) {
      return { claimed: false, reason: "snapshot_not_found" };
    }

    const existing = parseMediaRehostState(docRow.metadata);
    const latestSnapRows = await tx.execute<{ readonly id: string }>(sql`
      select id::text as id
      from public.document_snapshots
      where space_id = ${input.spaceId}::uuid
        and document_id = ${input.documentId}::uuid
        and deleted_at is null
      order by captured_at desc, sync_seq desc, id desc
      limit 1
    `);
    const latestSnapRow = latestSnapRows[0];
    if (latestSnapRow !== undefined && latestSnapRow.id !== input.snapshotId) {
      return {
        claimed: false,
        reason: "in_flight",
        ...(existing !== null ? { claimToken: existing.claimToken } : {}),
      };
    }

    const externalImageCount = countExternalMediaCandidates({
      documentKind: docRow.kind,
      documentMetadata: docRow.metadata,
      markdownContent: snapRow.markdown_content,
      sanitizedHtml: snapRow.sanitized_html,
      canonicalUrl: docRow.canonical_url,
    });
    if (externalImageCount === 0) {
      return { claimed: false, reason: "no_external_media" };
    }

    if (
      input.expectedPriorClaimToken !== undefined &&
      (existing === null ||
        existing.snapshotId !== input.snapshotId ||
        existing.claimToken !== input.expectedPriorClaimToken ||
        existing.status !== "partial")
    ) {
      return {
        claimed: false,
        reason: "in_flight",
        ...(existing !== null ? { claimToken: existing.claimToken } : {}),
      };
    }
    if (existing !== null && existing.snapshotId === input.snapshotId) {
      if (!force) {
        if (existing.status === "done") {
          return { claimed: false, reason: "already_done" };
        }
        if (
          existing.status === "partial" &&
          existing.retryCount >= MAX_REHOST_ATTEMPTS
        ) {
          return { claimed: false, reason: "retries_exhausted" };
        }
        const leaseActive = Date.parse(existing.leaseExpiresAt) > now.getTime();
        if (existing.status === "queued" && !existing.dispatchConfirmed) {
          if (leaseActive) {
            return {
              claimed: true,
              reusedPendingDispatch: true,
              claimToken: existing.claimToken,
              snapshotId: input.snapshotId,
              externalImageCount,
            };
          }
        } else if (
          (existing.status === "queued" || existing.status === "running") &&
          leaseActive
        ) {
          return {
            claimed: false,
            reason: "in_flight",
            claimToken: existing.claimToken,
          };
        }
      }
    }

    const claimToken = randomUUID();
    const preservedFailed =
      !force && existing !== null && existing.snapshotId === input.snapshotId
        ? existing.failedUrls
        : [];
    const preservedFailedHashes =
      !force && existing !== null && existing.snapshotId === input.snapshotId
        ? existing.failedUrlHashes
        : [];
    const preservedTransientScanCursor =
      existing !== null &&
      existing.snapshotId === input.snapshotId &&
      (!force || existing.status === "done")
        ? existing.transientScanCursor
        : 0;
    const nextRetryCount =
      force || existing === null || existing.snapshotId !== input.snapshotId
        ? 0
        : existing.retryCount;

    const nextState: SnapshotMediaRehostState = {
      snapshotId: input.snapshotId,
      contentHash: snapRow.content_hash,
      claimToken,
      status: "queued",
      claimedAt: nowIso,
      leaseExpiresAt: leaseExpiresIso,
      dispatchConfirmed: false,
      completedAt: null,
      rehostedCount:
        existing !== null && existing.snapshotId === input.snapshotId
          ? existing.rehostedCount
          : 0,
      skippedCount:
        existing !== null && existing.snapshotId === input.snapshotId
          ? existing.skippedCount
          : 0,
      failedUrls: preservedFailed.slice(0, MAX_REHOST_FAILED_URLS_STORED),
      failedUrlHashes: preservedFailedHashes.slice(
        0,
        MAX_REHOST_FAILED_URL_HASHES_STORED,
      ),
      transientScanCursor: preservedTransientScanCursor,
      retryCount: nextRetryCount,
      followUpFromClaimToken: input.expectedPriorClaimToken ?? null,
    };

    const { rehostDispatchPending: _clearedPending, ...baseMeta } =
      asPlainMetadata(docRow.metadata);
    const nextMeta = {
      ...baseMeta,
      mediaRehost: nextState,
    };

    await tx
      .update(documents)
      .set({ metadata: nextMeta })
      .where(
        and(
          eq(documents.spaceId, input.spaceId),
          eq(documents.id, input.documentId),
          isNull(documents.deletedAt),
        ),
      );

    return {
      claimed: true,
      reusedPendingDispatch: false,
      claimToken,
      snapshotId: input.snapshotId,
      externalImageCount,
    };
  });
}

/** Marks a claimed rehost dispatch confirmed so future reads treat it as in-flight rather than re-dispatching. */
export async function markSnapshotMediaRehostDispatched(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly documentId: string;
    readonly claimToken: string;
  },
): Promise<boolean> {
  return spaceDb.db.transaction(async (tx) => {
    const docRows = await tx.execute<{ readonly metadata: unknown }>(sql`
      select metadata
      from public.documents
      where space_id = ${input.spaceId}::uuid
        and id = ${input.documentId}::uuid
        and deleted_at is null
      for update
    `);
    const row = docRows[0];
    if (row === undefined) return false;
    const state = parseMediaRehostState(row.metadata);
    if (state === null || state.claimToken !== input.claimToken) {
      return false;
    }
    if (state.dispatchConfirmed) return true;
    const nextMeta = {
      ...asPlainMetadata(row.metadata),
      mediaRehost: {
        ...state,
        dispatchConfirmed: true,
        followUpFromClaimToken: null,
      },
    };
    await tx
      .update(documents)
      .set({ metadata: nextMeta })
      .where(
        and(
          eq(documents.spaceId, input.spaceId),
          eq(documents.id, input.documentId),
          isNull(documents.deletedAt),
        ),
      );
    return true;
  });
}

/** Reverts an unconfirmed follow-up claim back to partial with the prior claimToken so job retries can resume cleanly. */
export async function revertUnconfirmedFollowUpClaim(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly documentId: string;
    readonly snapshotId: string;
    readonly claimToken: string;
    readonly priorClaimToken: string;
    readonly nowMs?: (() => number) | undefined;
  },
): Promise<boolean> {
  const nowIso = new Date(
    input.nowMs !== undefined ? input.nowMs() : Date.now(),
  ).toISOString();
  return spaceDb.db.transaction(async (tx) => {
    const docRows = await tx.execute<{ readonly metadata: unknown }>(sql`
      select metadata
      from public.documents
      where space_id = ${input.spaceId}::uuid
        and id = ${input.documentId}::uuid
        and deleted_at is null
      for update
    `);
    const row = docRows[0];
    if (row === undefined) return false;
    const state = parseMediaRehostState(row.metadata);
    if (
      state === null ||
      state.snapshotId !== input.snapshotId ||
      state.claimToken !== input.claimToken ||
      state.status !== "queued" ||
      state.dispatchConfirmed
    ) {
      return false;
    }
    const revertedState: SnapshotMediaRehostState = {
      ...state,
      claimToken: input.priorClaimToken,
      status: "partial",
      leaseExpiresAt: nowIso,
      completedAt: nowIso,
      dispatchConfirmed: true,
      followUpFromClaimToken: null,
    };
    await tx
      .update(documents)
      .set({
        metadata: {
          ...asPlainMetadata(row.metadata),
          mediaRehost: revertedState,
        },
      })
      .where(
        and(
          eq(documents.spaceId, input.spaceId),
          eq(documents.id, input.documentId),
          isNull(documents.deletedAt),
        ),
      );
    return true;
  });
}

async function retireExpiredReadyMediaForHashInTx(
  tx: Parameters<Parameters<SpaceDb["db"]["transaction"]>[0]>[0],
  spaceId: string,
  contentHash: string,
  nowIso: string,
): Promise<void> {
  await tx.execute(sql`
    update public.document_media m
    set deleted_at = greatest(${nowIso}::timestamptz, now()),
        expires_at = null,
        retirement_reason = 'expired_unattached'
    where m.space_id = ${spaceId}::uuid
      and m.content_hash = ${contentHash}
      and m.status = 'ready'
      and m.deleted_at is null
      and m.expires_at is not null
      and m.expires_at <= greatest(${nowIso}::timestamptz, now())
      and not exists (
        select 1
        from public.document_media_links l
        where l.space_id = m.space_id
          and l.media_id = m.id
      )
  `);
}

async function retirePendingMediaRows(
  spaceDb: SpaceDb,
  spaceId: string,
  mediaIds: readonly string[],
  reason: "rejected" | "upload_sign_failed",
): Promise<void> {
  if (mediaIds.length === 0) return;
  await spaceDb.db.transaction(async (tx) => {
    await tx
      .update(documentMedia)
      .set({
        deletedAt: new Date(),
        retirementReason: reason,
        pendingDocumentId: null,
        pendingSnapshotId: null,
      })
      .where(
        and(
          eq(documentMedia.spaceId, spaceId),
          inArray(documentMedia.id, [...mediaIds]),
          eq(documentMedia.status, "pending"),
          isNull(documentMedia.deletedAt),
        ),
      );
  });
}

async function enqueueSpaceDeletedOrphans(
  spaceDb: SpaceDb,
  storage: RehostStorageClient,
  spaceId: string,
  reserved: readonly {
    readonly mediaId: string;
    readonly storageKey: string;
    readonly recheckAfterIso: string;
  }[],
): Promise<void> {
  const nowIso = new Date().toISOString();
  for (const item of reserved) {
    await spaceDb.client`
      select private.enqueue_media_purge(
        ${spaceId}::uuid,
        ${item.mediaId}::uuid,
        ${item.storageKey},
        'space_deleted_during_finalize',
        ${nowIso}::timestamptz,
        ${item.recheckAfterIso}::timestamptz
      )
    `;
    await storage.deleteObject(item.storageKey).catch(() => undefined);
  }
}

interface ValidatedDownload {
  readonly url: string;
  readonly isYouTubeThumbnail: boolean;
  readonly bytes: Uint8Array;
  readonly mimeType: MediaMime;
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
  readonly contentHash: string;
}

interface PreparedBlob {
  readonly contentHash: string;
  readonly mimeType: MediaMime;
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
  readonly existingMediaId: string | null;
  readonly reservedMediaId: string | null;
  readonly reservedStorageKey: string | null;
  readonly uploadRecheckAfterIso: string | null;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= items.length) break;
        const item = items[idx];
        if (item === undefined) break;
        await worker(item);
      }
    }),
  );
}

export interface RehostSnapshotMediaInput {
  readonly spaceId: string;
  readonly documentId: string;
  readonly snapshotId: string;
  readonly claimToken?: string | undefined;
  readonly force?: boolean | undefined;
}

export interface RehostSnapshotMediaDeps {
  readonly spaceDb: SpaceDb;
  readonly storage: RehostStorageClient;
  readonly fetchBinary?: typeof fetchGuardedBinaryResource | undefined;
  readonly lookup?: DnsLookupFn | undefined;
  readonly createConnection?: PinnedSocketConnectFn | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly deadlineMs?: number | undefined;
  readonly maxCandidates?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly imageTimeoutMs?: number | undefined;
  readonly concurrency?: number | undefined;
}

export type RehostSnapshotMediaOutcome =
  | {
      readonly status: "done" | "partial";
      readonly snapshotId: string;
      readonly claimToken: string;
      readonly rehostedCount: number;
      readonly deduplicatedCount: number;
      readonly skippedCount: number;
      readonly paritySkippedCount: number;
      readonly transientFailureCount: number;
      readonly deferredCount: number;
      readonly contentHash: string;
    }
  | {
      readonly status:
        | "space_not_found"
        | "space_not_entitled"
        | "document_not_found"
        | "snapshot_not_found"
        | "stale_claim"
        | "cas_conflict"
        | "noop";
      readonly snapshotId: string;
    };

class SpaceDeletedDuringPublishError extends Error {
  constructor() {
    super("Space was deleted during media rehost publish");
  }
}

class PublishAbortError extends Error {
  readonly reason:
    | "stale_claim"
    | "cas_conflict"
    | "space_not_entitled"
    | "snapshot_not_found";
  constructor(
    reason:
      | "stale_claim"
      | "cas_conflict"
      | "space_not_entitled"
      | "snapshot_not_found",
  ) {
    super(`Publish aborted: ${reason}`);
    this.reason = reason;
  }
}

/** Downloads, verifies, reserves, uploads, deduplicates, and atomically rewrites Snapshot Markdown to almetia-media:<uuid>. */
export async function rehostSnapshotMedia(
  input: RehostSnapshotMediaInput,
  deps: RehostSnapshotMediaDeps,
): Promise<RehostSnapshotMediaOutcome> {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const startMs = nowMs();
  const hardDeadlineMs = startMs + (deps.deadlineMs ?? MAX_REHOST_DEADLINE_MS);
  const maxCandidates = deps.maxCandidates ?? MAX_REHOST_CANDIDATES_PER_RUN;
  const maxTotalBytes = deps.maxTotalBytes ?? MAX_REHOST_TOTAL_BYTES_PER_RUN;
  const imageTimeoutMs = deps.imageTimeoutMs ?? REHOST_IMAGE_TIMEOUT_MS;
  const concurrency = deps.concurrency ?? REHOST_CONCURRENCY;
  const fetchBinary = deps.fetchBinary ?? fetchGuardedBinaryResource;
  const force = input.force === true;

  const loaded = await deps.spaceDb.db.transaction(async (tx) => {
    const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
    if (spaceCheck.kind === "space_deleted") {
      return { kind: "abort" as const, status: "space_not_found" as const };
    }
    if (spaceCheck.kind === "space_not_entitled") {
      return { kind: "abort" as const, status: "space_not_entitled" as const };
    }

    const docRows = await tx.execute<{
      readonly id: string;
      readonly kind: string;
      readonly canonical_url: string | null;
      readonly metadata: unknown;
    }>(sql`
      select id, kind, canonical_url, metadata
      from public.documents
      where space_id = ${input.spaceId}::uuid
        and id = ${input.documentId}::uuid
        and deleted_at is null
      for update
    `);
    const docRow = docRows[0];
    if (docRow === undefined) {
      return { kind: "abort" as const, status: "document_not_found" as const };
    }

    const snapRows = await tx.execute<{
      readonly id: string;
      readonly markdown_content: string;
      readonly sanitized_html: string | null;
      readonly content_hash: string;
    }>(sql`
      select id, markdown_content, sanitized_html, content_hash
      from public.document_snapshots
      where space_id = ${input.spaceId}::uuid
        and document_id = ${input.documentId}::uuid
        and id = ${input.snapshotId}::uuid
        and deleted_at is null
      for share
    `);
    const snapRow = snapRows[0];
    if (snapRow === undefined) {
      return { kind: "abort" as const, status: "snapshot_not_found" as const };
    }

    const existingState = parseMediaRehostState(docRow.metadata);
    const reclaimingUnconfirmedFollowUp =
      input.claimToken !== undefined &&
      existingState !== null &&
      existingState.snapshotId === input.snapshotId &&
      existingState.status === "queued" &&
      !existingState.dispatchConfirmed &&
      existingState.followUpFromClaimToken === input.claimToken;
    if (
      input.claimToken !== undefined &&
      !reclaimingUnconfirmedFollowUp &&
      (existingState === null ||
        existingState.snapshotId !== input.snapshotId ||
        existingState.claimToken !== input.claimToken)
    ) {
      return { kind: "abort" as const, status: "stale_claim" as const };
    }
    if (
      !force &&
      existingState !== null &&
      existingState.snapshotId === input.snapshotId &&
      (existingState.status === "done" ||
        (existingState.status === "partial" &&
          existingState.retryCount >= MAX_REHOST_ATTEMPTS))
    ) {
      return { kind: "abort" as const, status: "noop" as const };
    }

    const activeClaimToken =
      input.claimToken ??
      (existingState !== null && existingState.snapshotId === input.snapshotId
        ? existingState.claimToken
        : randomUUID());

    const linkedMediaRows = await tx.execute<{
      readonly media_id: string;
      readonly content_hash: string | null;
    }>(sql`
      select distinct l.media_id::text as media_id, m.content_hash
      from public.document_media_links l
      left join public.document_media m
        on m.space_id = l.space_id
       and m.id = l.media_id
       and m.status = 'ready'
       and m.deleted_at is null
      where l.space_id = ${input.spaceId}::uuid
        and l.document_id = ${input.documentId}::uuid
    `);
    const existingLinkCount = linkedMediaRows.length;
    const existingLinkedMediaByHash = new Map<string, string>();
    for (const row of linkedMediaRows) {
      if (row.content_hash !== null) {
        existingLinkedMediaByHash.set(row.content_hash, row.media_id);
      }
    }

    const priorFailedSet = new Set<string>(
      !force &&
        existingState !== null &&
        existingState.snapshotId === input.snapshotId
        ? existingState.failedUrls
        : [],
    );
    const priorFailedHashes = new Set<string>(
      !force &&
        existingState !== null &&
        existingState.snapshotId === input.snapshotId
        ? [
            ...existingState.failedUrlHashes,
            ...existingState.failedUrls.map(hashFailedUrl),
          ]
        : [],
    );
    const priorScanCursor =
      existingState !== null &&
      existingState.snapshotId === input.snapshotId &&
      (!force || existingState.status === "done")
        ? existingState.transientScanCursor
        : 0;

    const markdownUrls = extractMarkdownImageUrls(snapRow.markdown_content);
    const markdownUrlSet = new Set<string>(markdownUrls);
    const htmlUrls =
      snapRow.sanitized_html !== null && snapRow.sanitized_html.length > 0
        ? extractHtmlImageUrls(snapRow.sanitized_html, docRow.canonical_url)
        : [];
    const htmlUrlSet = new Set<string>(htmlUrls);
    const allExternalUrls = Array.from(new Set([...markdownUrls, ...htmlUrls]));
    const ytThumbUrl = readYouTubeThumbnailUrl(docRow.kind, docRow.metadata);
    const isInlinePreviouslyFailed = (url: string): boolean =>
      priorFailedSet.has(url) || priorFailedHashes.has(hashFailedUrl(url));
    const isYtThumbPreviouslyFailed = (url: string): boolean =>
      priorFailedHashes.has(hashFailedYouTubeThumbnail(url));
    const rawCandidates: {
      readonly url: string;
      readonly isYouTubeThumbnail: boolean;
    }[] = [];
    for (const url of allExternalUrls) {
      if (!isInlinePreviouslyFailed(url)) {
        rawCandidates.push({ url, isYouTubeThumbnail: false });
      }
    }
    if (ytThumbUrl !== null && !isYtThumbPreviouslyFailed(ytThumbUrl)) {
      rawCandidates.push({ url: ytThumbUrl, isYouTubeThumbnail: true });
    }

    const nowDate = new Date(nowMs());
    const nowIso = nowDate.toISOString();
    const isZeroWork = rawCandidates.length === 0;
    const nextClaimState: SnapshotMediaRehostState = {
      snapshotId: input.snapshotId,
      contentHash: snapRow.content_hash,
      claimToken: activeClaimToken,
      status: isZeroWork ? "done" : "running",
      claimedAt: existingState?.claimedAt ?? nowIso,
      leaseExpiresAt: isZeroWork
        ? nowIso
        : new Date(nowDate.getTime() + REHOST_CLAIM_LEASE_MS).toISOString(),
      dispatchConfirmed: true,
      completedAt: isZeroWork ? nowIso : null,
      rehostedCount:
        existingState !== null && existingState.snapshotId === input.snapshotId
          ? existingState.rehostedCount
          : 0,
      skippedCount:
        existingState !== null && existingState.snapshotId === input.snapshotId
          ? existingState.skippedCount
          : 0,
      failedUrls: Array.from(priorFailedSet).slice(
        0,
        MAX_REHOST_FAILED_URLS_STORED,
      ),
      failedUrlHashes: Array.from(priorFailedHashes).slice(
        0,
        MAX_REHOST_FAILED_URL_HASHES_STORED,
      ),
      transientScanCursor: priorScanCursor,
      retryCount:
        existingState !== null && existingState.snapshotId === input.snapshotId
          ? existingState.retryCount
          : 0,
      followUpFromClaimToken: null,
    };

    await tx
      .update(documents)
      .set({
        metadata: {
          ...asPlainMetadata(docRow.metadata),
          mediaRehost: nextClaimState,
        },
      })
      .where(
        and(
          eq(documents.spaceId, input.spaceId),
          eq(documents.id, input.documentId),
          isNull(documents.deletedAt),
        ),
      );

    if (isZeroWork) {
      return { kind: "abort" as const, status: "noop" as const };
    }

    return {
      kind: "loaded" as const,
      docCanonicalUrl: docRow.canonical_url,
      markdownContent: snapRow.markdown_content,
      expectedContentHash: snapRow.content_hash,
      existingLinkCount,
      existingLinkedMediaByHash,
      priorFailedSet,
      priorFailedHashes,
      priorScanCursor,
      activeClaimToken,
      priorRetryCount: nextClaimState.retryCount,
      markdownUrlSet,
      htmlUrlSet,
      ytThumbUrl,
      rawCandidates,
    };
  });

  if (loaded.kind === "abort") {
    return { status: loaded.status, snapshotId: input.snapshotId };
  }

  const { markdownUrlSet, htmlUrlSet, rawCandidates } = loaded;
  const scanCursor =
    loaded.priorScanCursor < rawCandidates.length ? loaded.priorScanCursor : 0;
  const candidatesToProcess = rawCandidates.slice(
    scanCursor,
    scanCursor + maxCandidates,
  );
  const candidatesAhead = rawCandidates.slice(
    scanCursor + candidatesToProcess.length,
  );
  const candidatesBehind = rawCandidates.slice(0, scanCursor);
  const unprocessedCandidates = [...candidatesAhead, ...candidatesBehind];

  let remainingBytes = maxTotalBytes;
  const terminalFailed = new Set<string>(loaded.priorFailedSet);
  const transientFailed = new Set<string>();
  const budgetDeferred = new Set<string>();
  let ytThumbTerminalFailed = false;
  let ytThumbTransientFailed = false;
  let ytThumbBudgetDeferred = false;
  const recordTerminalFailure = (candidate: {
    readonly url: string;
    readonly isYouTubeThumbnail: boolean;
  }) => {
    if (candidate.isYouTubeThumbnail) {
      ytThumbTerminalFailed = true;
    } else {
      terminalFailed.add(candidate.url);
    }
  };
  const recordTransientFailure = (candidate: {
    readonly url: string;
    readonly isYouTubeThumbnail: boolean;
  }) => {
    if (candidate.isYouTubeThumbnail) {
      ytThumbTransientFailed = true;
    } else {
      transientFailed.add(candidate.url);
    }
  };
  const recordBudgetDeferral = (candidate: {
    readonly url: string;
    readonly isYouTubeThumbnail: boolean;
  }) => {
    if (candidate.isYouTubeThumbnail) {
      ytThumbBudgetDeferred = true;
    } else {
      budgetDeferred.add(candidate.url);
    }
  };
  const validatedDownloads: ValidatedDownload[] = [];

  await runWithConcurrency(
    candidatesToProcess,
    concurrency,
    async (candidate) => {
      const remainingMs = hardDeadlineMs - nowMs();
      if (remainingMs <= 250 || remainingBytes <= 0) {
        recordBudgetDeferral(candidate);
        return;
      }
      const perFetchTimeout = Math.min(imageTimeoutMs, remainingMs);
      const allowedBytes = Math.min(MAX_MEDIA_BYTES, remainingBytes);
      let streamedBytesForCandidate = 0;
      let budgetExhausted = false;
      let binary: Awaited<ReturnType<typeof fetchGuardedBinaryResource>>;
      try {
        binary = await fetchBinary(candidate.url, {
          maxBytes: allowedBytes,
          timeoutMs: perFetchTimeout,
          onBytesReceived: (chunkBytes) => {
            streamedBytesForCandidate += chunkBytes;
            remainingBytes -= chunkBytes;
            if (remainingBytes < 0) {
              budgetExhausted = true;
              return false;
            }
            return true;
          },
          ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
          ...(deps.createConnection !== undefined
            ? { createConnection: deps.createConnection }
            : {}),
        });
      } catch (err) {
        if (budgetExhausted) {
          recordBudgetDeferral(candidate);
          return;
        }
        if (err instanceof BlockedTarget) {
          recordTerminalFailure(candidate);
          return;
        }
        if (err instanceof FetchFailed) {
          const cappedByRunBudget =
            err.code === "body_too_large" && allowedBytes < MAX_MEDIA_BYTES;
          const cappedByRunDeadline =
            (err.code === "network_error" || err.code === "stalled") &&
            (nowMs() >= hardDeadlineMs - 250 ||
              (perFetchTimeout < imageTimeoutMs &&
                /timeout|timed out|abort/i.test(err.reason)));
          if (cappedByRunBudget || cappedByRunDeadline) {
            recordBudgetDeferral(candidate);
          } else if (err.retryable) {
            recordTransientFailure(candidate);
          } else {
            recordTerminalFailure(candidate);
          }
          return;
        }
        recordTransientFailure(candidate);
        return;
      }

      const unchargedBytes = Math.max(
        0,
        binary.bytes.byteLength - streamedBytesForCandidate,
      );
      remainingBytes -= unchargedBytes;
      if (remainingBytes < 0) {
        recordBudgetDeferral(candidate);
        return;
      }

      const inspected = verifyRehostImageBytes(binary.bytes);
      if (!inspected.ok) {
        recordTerminalFailure(candidate);
        return;
      }

      const contentHash = sha256HexBytes(binary.bytes);
      validatedDownloads.push({
        url: candidate.url,
        isYouTubeThumbnail: candidate.isYouTubeThumbnail,
        bytes: binary.bytes,
        mimeType: inspected.mimeType,
        width: inspected.width,
        height: inspected.height,
        byteSize: inspected.byteSize,
        contentHash,
      });
    },
  );

  const provisionalParityRef = formatMediaRef(
    "00000000-0000-4000-8000-000000000000",
  );
  const provisionalMarkdownCandidates = new Map<string, string>();
  const urlToHash = new Map<string, string>();
  let ytThumbnailHash: string | null = null;
  for (const dl of validatedDownloads) {
    if (dl.isYouTubeThumbnail) {
      ytThumbnailHash = dl.contentHash;
    } else {
      provisionalMarkdownCandidates.set(dl.url, provisionalParityRef);
      urlToHash.set(dl.url, dl.contentHash);
    }
  }

  const parityCheck = rewriteMarkdownPreservingParity(
    loaded.markdownContent,
    provisionalMarkdownCandidates,
  );
  const paritySkippedSet = new Set(parityCheck.paritySkipped);
  for (const skippedUrl of paritySkippedSet) {
    terminalFailed.add(skippedUrl);
  }

  const htmlOnlyAppliedUrls = new Set<string>();
  const hashesNeededForSnapshot = new Set<string>();
  for (const appliedUrl of parityCheck.applied.keys()) {
    const hash = urlToHash.get(appliedUrl);
    if (hash !== undefined) hashesNeededForSnapshot.add(hash);
  }
  for (const [url, hash] of urlToHash.entries()) {
    if (!markdownUrlSet.has(url) && htmlUrlSet.has(url)) {
      htmlOnlyAppliedUrls.add(url);
      hashesNeededForSnapshot.add(hash);
    }
  }
  const hashesNeededTotal = new Set<string>(hashesNeededForSnapshot);
  if (ytThumbnailHash !== null) {
    hashesNeededTotal.add(ytThumbnailHash);
  }

  const uniqueByHash = new Map<string, ValidatedDownload>();
  for (const dl of validatedDownloads) {
    if (
      hashesNeededTotal.has(dl.contentHash) &&
      !uniqueByHash.has(dl.contentHash)
    ) {
      uniqueByHash.set(dl.contentHash, dl);
    }
  }

  const preparedByHash = new Map<string, PreparedBlob>();
  const allReservedMediaIds: string[] = [];
  const allReservedForSpaceDelete: {
    readonly mediaId: string;
    readonly storageKey: string;
    readonly recheckAfterIso: string;
  }[] = [];

  let remainingNewMediaSlots = Math.max(
    0,
    MAX_MEDIA_PER_DOCUMENT - loaded.existingLinkCount,
  );
  const preparedNewMediaIds = new Set<string>();
  for (const [contentHash, sample] of uniqueByHash.entries()) {
    const alreadyLinkedId = loaded.existingLinkedMediaByHash.get(contentHash);
    if (alreadyLinkedId !== undefined) {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: alreadyLinkedId,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    const remainingMs = hardDeadlineMs - nowMs();
    if (remainingMs <= 250) {
      for (const dl of validatedDownloads) {
        if (
          dl.contentHash === contentHash &&
          (dl.isYouTubeThumbnail || !paritySkippedSet.has(dl.url))
        ) {
          recordBudgetDeferral(dl);
        }
      }
      continue;
    }

    const dedupCheckNowIso = new Date(nowMs()).toISOString();
    const existingRows = await deps.spaceDb.db.execute<{
      readonly id: string;
      readonly already_linked_to_doc: boolean;
    }>(sql`
      select
        m.id::text as id,
        exists (
          select 1
          from public.document_media_links l
          where l.space_id = m.space_id
            and l.document_id = ${input.documentId}::uuid
            and l.media_id = m.id
        ) as already_linked_to_doc
      from public.document_media m
      where m.space_id = ${input.spaceId}::uuid
        and m.content_hash = ${contentHash}
        and m.status = 'ready'
        and m.deleted_at is null
        and (
          m.expires_at is null
          or m.expires_at > greatest(${dedupCheckNowIso}::timestamptz, now()) + interval '5 minutes'
          or exists (
            select 1
            from public.document_media_links l
            where l.space_id = m.space_id
              and l.document_id = ${input.documentId}::uuid
              and l.media_id = m.id
          )
        )
      order by already_linked_to_doc desc, m.created_at asc, m.id asc
      limit 1
    `);

    const existingReady = existingRows[0];
    if (existingReady !== undefined && existingReady.already_linked_to_doc) {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: existingReady.id,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    if (remainingNewMediaSlots <= 0) {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: null,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    if (existingReady !== undefined) {
      remainingNewMediaSlots -= 1;
      preparedNewMediaIds.add(existingReady.id);
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: existingReady.id,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    const mediaId = randomUUID();
    const storageKey = storageKeyFor(input.spaceId, mediaId);
    const nowDate = new Date(nowMs());
    const pendingExpiresAt = new Date(
      nowDate.getTime() + PENDING_MEDIA_TTL_MINUTES * 60 * 1000,
    );
    const uploadWindowExpiresAt = new Date(
      nowDate.getTime() + REHOST_UPLOAD_WINDOW_MS,
    );
    const uploadRecheckAfterIso = new Date(
      uploadWindowExpiresAt.getTime() + REHOST_UPLOAD_WINDOW_MS,
    ).toISOString();

    const reservedOutcome = await deps.spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind !== "ok") {
        return { kind: spaceCheck.kind } as const;
      }
      const liveLinkedRows = await tx.execute<{ readonly media_id: string }>(
        sql`
          select distinct media_id::text as media_id
          from public.document_media_links
          where space_id = ${input.spaceId}::uuid
            and document_id = ${input.documentId}::uuid
        `,
      );
      const combinedMediaIds = new Set<string>(
        liveLinkedRows.map((row) => row.media_id),
      );
      for (const preparedId of preparedNewMediaIds) {
        combinedMediaIds.add(preparedId);
      }
      if (combinedMediaIds.size >= MAX_MEDIA_PER_DOCUMENT) {
        const liveLinkedForHash = await tx.execute<{ readonly id: string }>(sql`
          select m.id::text as id
          from public.document_media_links l
          join public.document_media m
            on m.space_id = l.space_id
           and m.id = l.media_id
          where l.space_id = ${input.spaceId}::uuid
            and l.document_id = ${input.documentId}::uuid
            and m.content_hash = ${contentHash}
            and m.status = 'ready'
            and m.deleted_at is null
          order by m.created_at asc, m.id asc
          limit 1
        `);
        const reusable = liveLinkedForHash[0];
        if (reusable !== undefined) {
          return { kind: "already_linked" as const, mediaId: reusable.id };
        }
        return { kind: "cap_exhausted" as const };
      }
      await tx.insert(documentMedia).values({
        id: mediaId,
        spaceId: input.spaceId,
        storageKey,
        mimeType: sample.mimeType,
        byteSize: sample.byteSize,
        origin: "rehost",
        sourceUrl: sample.url.slice(0, 2048),
        status: "pending",
        expiresAt: pendingExpiresAt,
        uploadUrlExpiresAt: uploadWindowExpiresAt,
        pendingDocumentId: input.documentId,
        pendingSnapshotId: sample.isYouTubeThumbnail ? null : input.snapshotId,
      });
      return { kind: "reserved" as const };
    });

    if (reservedOutcome.kind === "already_linked") {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: reservedOutcome.mediaId,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }
    if (reservedOutcome.kind === "cap_exhausted") {
      remainingNewMediaSlots = 0;
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: null,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }
    if (reservedOutcome.kind === "space_deleted") {
      await enqueueSpaceDeletedOrphans(
        deps.spaceDb,
        deps.storage,
        input.spaceId,
        allReservedForSpaceDelete,
      );
      return { status: "space_not_found", snapshotId: input.snapshotId };
    }
    if (reservedOutcome.kind === "space_not_entitled") {
      await retirePendingMediaRows(
        deps.spaceDb,
        input.spaceId,
        allReservedMediaIds,
        "rejected",
      );
      return { status: "space_not_entitled", snapshotId: input.snapshotId };
    }

    allReservedMediaIds.push(mediaId);
    allReservedForSpaceDelete.push({
      mediaId,
      storageKey,
      recheckAfterIso: uploadRecheckAfterIso,
    });

    const uploadRemainingMs = hardDeadlineMs - nowMs();
    if (uploadRemainingMs <= 250) {
      await retirePendingMediaRows(
        deps.spaceDb,
        input.spaceId,
        [mediaId],
        "rejected",
      );
      for (const dl of validatedDownloads) {
        if (
          dl.contentHash === contentHash &&
          (dl.isYouTubeThumbnail || !paritySkippedSet.has(dl.url))
        ) {
          recordBudgetDeferral(dl);
        }
      }
      continue;
    }

    const uploadOutcome = await deps.storage.uploadObject(
      storageKey,
      sample.bytes,
      sample.mimeType,
      { timeoutMs: uploadRemainingMs },
    );
    if (!uploadOutcome.ok) {
      await retirePendingMediaRows(
        deps.spaceDb,
        input.spaceId,
        [mediaId],
        "rejected",
      );
      const hitRunDeadline =
        nowMs() >= hardDeadlineMs - 250 ||
        (uploadRemainingMs < imageTimeoutMs &&
          /timeout|timed out|abort/i.test(uploadOutcome.message));
      for (const dl of validatedDownloads) {
        if (
          dl.contentHash === contentHash &&
          (dl.isYouTubeThumbnail || !paritySkippedSet.has(dl.url))
        ) {
          if (hitRunDeadline) {
            recordBudgetDeferral(dl);
          } else {
            recordTransientFailure(dl);
          }
        }
      }
      continue;
    }

    remainingNewMediaSlots -= 1;
    preparedNewMediaIds.add(mediaId);
    preparedByHash.set(contentHash, {
      contentHash,
      mimeType: sample.mimeType,
      width: sample.width,
      height: sample.height,
      byteSize: sample.byteSize,
      existingMediaId: null,
      reservedMediaId: mediaId,
      reservedStorageKey: storageKey,
      uploadRecheckAfterIso,
    });
  }

  const sortedHashesToCommit = Array.from(preparedByHash.keys()).sort();
  const unusedReservedIds: string[] = [];

  try {
    const published = await deps.spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind === "space_deleted") {
        throw new SpaceDeletedDuringPublishError();
      }
      if (spaceCheck.kind === "space_not_entitled") {
        throw new PublishAbortError("space_not_entitled");
      }

      for (const hash of sortedHashesToCommit) {
        await tx.execute(sql`
          select pg_advisory_xact_lock(
            pg_catalog.hashtext(${`almetia:media:dedup:${input.spaceId}`}),
            pg_catalog.hashtext(${hash})
          )
        `);
      }

      const docRows = await tx.execute<{
        readonly id: string;
        readonly metadata: unknown;
      }>(sql`
        select id, metadata
        from public.documents
        where space_id = ${input.spaceId}::uuid
          and id = ${input.documentId}::uuid
          and deleted_at is null
        for update
      `);
      const docRow = docRows[0];
      if (docRow === undefined) {
        throw new PublishAbortError("snapshot_not_found");
      }

      const currentState = parseMediaRehostState(docRow.metadata);
      if (
        currentState === null ||
        currentState.snapshotId !== input.snapshotId ||
        currentState.claimToken !== loaded.activeClaimToken
      ) {
        throw new PublishAbortError("stale_claim");
      }

      const snapRows = await tx.execute<{
        readonly id: string;
        readonly markdown_content: string;
        readonly sanitized_html: string | null;
        readonly content_hash: string;
      }>(sql`
        select id, markdown_content, sanitized_html, content_hash
        from public.document_snapshots
        where space_id = ${input.spaceId}::uuid
          and document_id = ${input.documentId}::uuid
          and id = ${input.snapshotId}::uuid
          and deleted_at is null
        for update
      `);
      const snapRow = snapRows[0];
      if (snapRow === undefined) {
        throw new PublishAbortError("snapshot_not_found");
      }
      if (snapRow.content_hash !== loaded.expectedContentHash) {
        throw new PublishAbortError("cas_conflict");
      }

      const currentLinkedRows = await tx.execute<{ readonly media_id: string }>(
        sql`
          select distinct media_id::text as media_id
          from public.document_media_links
          where space_id = ${input.spaceId}::uuid
            and document_id = ${input.documentId}::uuid
        `,
      );
      const linkedMediaIds = new Set<string>(
        currentLinkedRows.map((row) => row.media_id),
      );
      const capOverflowUrls = new Set<string>();
      const capOverflowReservedIds: string[] = [];
      const vanishedDedupUrls = new Set<string>();
      let ytThumbCapOverflow = false;
      let ytThumbVanishedDedup = false;

      const canonicalIdByHash = new Map<string, string>();
      let deduplicatedCount = 0;
      const publishNowIso = new Date(nowMs()).toISOString();

      const primaryCommitHashes = sortedHashesToCommit.filter((hash) => {
        const prep = preparedByHash.get(hash);
        return (
          prep !== undefined &&
          (prep.reservedMediaId !== null || prep.existingMediaId !== null)
        );
      });
      const deferredCapCommitHashes = sortedHashesToCommit.filter((hash) => {
        const prep = preparedByHash.get(hash);
        return (
          prep !== undefined &&
          prep.reservedMediaId === null &&
          prep.existingMediaId === null
        );
      });
      const publishOrderHashes = [
        ...primaryCommitHashes,
        ...deferredCapCommitHashes,
      ];

      for (const hash of publishOrderHashes) {
        const prep = preparedByHash.get(hash);
        if (prep === undefined) continue;

        await retireExpiredReadyMediaForHashInTx(
          tx,
          input.spaceId,
          hash,
          publishNowIso,
        );

        const existingReadyRows = await tx.execute<{ readonly id: string }>(sql`
          select id
          from public.document_media
          where space_id = ${input.spaceId}::uuid
            and content_hash = ${hash}
            and status = 'ready'
            and deleted_at is null
            and (
              expires_at is null
              or expires_at > greatest(${publishNowIso}::timestamptz, now())
            )
          order by created_at asc, id asc
          limit 1
          for update
        `);
        const canonicalReady = existingReadyRows[0];
        const willReuseLinkedMedia =
          canonicalReady !== undefined && linkedMediaIds.has(canonicalReady.id);
        if (
          !willReuseLinkedMedia &&
          linkedMediaIds.size >= MAX_MEDIA_PER_DOCUMENT
        ) {
          if (prep.reservedMediaId !== null) {
            capOverflowReservedIds.push(prep.reservedMediaId);
          }
          for (const dl of validatedDownloads) {
            if (
              dl.contentHash === hash &&
              (dl.isYouTubeThumbnail || !paritySkippedSet.has(dl.url))
            ) {
              if (dl.isYouTubeThumbnail) {
                ytThumbCapOverflow = true;
              } else {
                capOverflowUrls.add(dl.url);
              }
            }
          }
          continue;
        }

        let canonicalId: string;
        if (canonicalReady !== undefined) {
          canonicalId = canonicalReady.id;
          deduplicatedCount += 1;
          if (prep.reservedMediaId !== null) {
            await tx
              .update(documentMedia)
              .set({
                deletedAt: new Date(nowMs()),
                deduplicatedToMediaId: canonicalId,
                retirementReason: "dedup_loser",
                pendingDocumentId: null,
                pendingSnapshotId: null,
              })
              .where(
                and(
                  eq(documentMedia.spaceId, input.spaceId),
                  eq(documentMedia.id, prep.reservedMediaId),
                  eq(documentMedia.status, "pending"),
                  isNull(documentMedia.deletedAt),
                ),
              );
          }
        } else if (prep.reservedMediaId !== null) {
          const promoted = await tx
            .update(documentMedia)
            .set({
              status: "ready",
              contentHash: prep.contentHash,
              mimeType: prep.mimeType,
              byteSize: prep.byteSize,
              width: prep.width,
              height: prep.height,
              expiresAt: null,
              pendingDocumentId: null,
              pendingSnapshotId: null,
            })
            .where(
              and(
                eq(documentMedia.spaceId, input.spaceId),
                eq(documentMedia.id, prep.reservedMediaId),
                eq(documentMedia.status, "pending"),
                isNull(documentMedia.deletedAt),
              ),
            )
            .returning({ id: documentMedia.id });
          if (promoted[0] === undefined) {
            throw new PublishAbortError("cas_conflict");
          }
          canonicalId = promoted[0].id;
        } else {
          for (const dl of validatedDownloads) {
            if (
              dl.contentHash === hash &&
              (dl.isYouTubeThumbnail || !paritySkippedSet.has(dl.url))
            ) {
              if (dl.isYouTubeThumbnail) {
                ytThumbVanishedDedup = true;
              } else {
                vanishedDedupUrls.add(dl.url);
              }
            }
          }
          continue;
        }

        canonicalIdByHash.set(hash, canonicalId);

        if (hashesNeededForSnapshot.has(hash)) {
          await tx
            .insert(documentMediaLinks)
            .values({
              spaceId: input.spaceId,
              mediaId: canonicalId,
              documentId: input.documentId,
              snapshotId: input.snapshotId,
            })
            .onConflictDoNothing();
        }
        if (ytThumbnailHash === hash) {
          await tx
            .insert(documentMediaLinks)
            .values({
              spaceId: input.spaceId,
              mediaId: canonicalId,
              documentId: input.documentId,
              snapshotId: null,
            })
            .onConflictDoNothing();
        }
        linkedMediaIds.add(canonicalId);
      }

      const allRetiredReservedIds = [
        ...unusedReservedIds,
        ...capOverflowReservedIds,
      ];
      if (allRetiredReservedIds.length > 0) {
        await tx
          .update(documentMedia)
          .set({
            deletedAt: new Date(nowMs()),
            retirementReason: "rejected",
            pendingDocumentId: null,
            pendingSnapshotId: null,
          })
          .where(
            and(
              eq(documentMedia.spaceId, input.spaceId),
              inArray(documentMedia.id, allRetiredReservedIds),
              eq(documentMedia.status, "pending"),
              isNull(documentMedia.deletedAt),
            ),
          );
      }

      const finalRewrites = new Map<string, string>();
      for (const appliedUrl of parityCheck.applied.keys()) {
        const hash = urlToHash.get(appliedUrl);
        if (hash === undefined) continue;
        const canonicalId = canonicalIdByHash.get(hash);
        if (canonicalId !== undefined) {
          finalRewrites.set(appliedUrl, formatMediaRef(canonicalId));
        }
      }
      let publishedHtmlOnlyCount = 0;
      for (const htmlUrl of htmlOnlyAppliedUrls) {
        const hash = urlToHash.get(htmlUrl);
        if (hash === undefined) continue;
        const canonicalId = canonicalIdByHash.get(hash);
        if (canonicalId !== undefined) {
          finalRewrites.set(htmlUrl, formatMediaRef(canonicalId));
          publishedHtmlOnlyCount += 1;
        }
      }

      const finalRewriteResult = rewriteMarkdownPreservingParity(
        snapRow.markdown_content,
        finalRewrites,
      );
      const nextMarkdown = finalRewriteResult.markdown;
      const nextContentHash = sha256HexText(nextMarkdown);
      const effectiveTerminalFailed = new Set<string>(terminalFailed);
      for (const overflowUrl of capOverflowUrls) {
        effectiveTerminalFailed.add(overflowUrl);
      }
      const effectiveTransientFailed = new Set<string>(transientFailed);
      for (const retryUrl of vanishedDedupUrls) {
        effectiveTransientFailed.add(retryUrl);
      }
      const effectiveBudgetDeferred = new Set<string>(budgetDeferred);
      const effectiveYtThumbTerminalFailed =
        ytThumbTerminalFailed || ytThumbCapOverflow;
      let effectiveYtThumbTransientFailed =
        ytThumbTransientFailed || ytThumbVanishedDedup;
      let effectiveYtThumbBudgetDeferred = ytThumbBudgetDeferred;
      const preserveRemoteHtmlUrls = new Set<string>();
      for (const retryUrl of effectiveTransientFailed) {
        preserveRemoteHtmlUrls.add(retryUrl);
      }
      for (const deferredUrl of effectiveBudgetDeferred) {
        preserveRemoteHtmlUrls.add(deferredUrl);
      }
      for (const deferred of unprocessedCandidates) {
        if (!deferred.isYouTubeThumbnail) {
          preserveRemoteHtmlUrls.add(deferred.url);
        }
      }

      const persistedTerminalUrls: string[] = [];
      const allTerminalHashes = new Set<string>(loaded.priorFailedHashes);
      let scrubbedHtmlOnlyTerminalCount = 0;
      for (const failedUrl of effectiveTerminalFailed) {
        if (markdownUrlSet.has(failedUrl)) {
          persistedTerminalUrls.push(failedUrl);
          allTerminalHashes.add(hashFailedUrl(failedUrl));
        } else {
          scrubbedHtmlOnlyTerminalCount += 1;
        }
      }
      if (effectiveYtThumbTerminalFailed && loaded.ytThumbUrl !== null) {
        allTerminalHashes.add(hashFailedYouTubeThumbnail(loaded.ytThumbUrl));
        if (
          !markdownUrlSet.has(loaded.ytThumbUrl) &&
          !htmlUrlSet.has(loaded.ytThumbUrl)
        ) {
          persistedTerminalUrls.push(loaded.ytThumbUrl);
        }
      }
      const ytThumbCanonicalId =
        ytThumbnailHash !== null
          ? (canonicalIdByHash.get(ytThumbnailHash) ?? null)
          : null;
      const candidateWasPublished = (candidate: {
        readonly url: string;
        readonly isYouTubeThumbnail: boolean;
      }): boolean =>
        candidate.isYouTubeThumbnail
          ? ytThumbCanonicalId !== null
          : finalRewrites.has(candidate.url);
      const candidateIsTransient = (candidate: {
        readonly url: string;
        readonly isYouTubeThumbnail: boolean;
      }): boolean =>
        candidate.isYouTubeThumbnail
          ? effectiveYtThumbTransientFailed
          : effectiveTransientFailed.has(candidate.url);
      const candidateIsBudgetDeferred = (candidate: {
        readonly url: string;
        readonly isYouTubeThumbnail: boolean;
      }): boolean =>
        candidate.isYouTubeThumbnail
          ? effectiveYtThumbBudgetDeferred
          : effectiveBudgetDeferred.has(candidate.url);
      const capInterruptedCandidates = [
        ...candidatesToProcess.filter(
          (candidate) =>
            !candidateWasPublished(candidate) &&
            (candidateIsTransient(candidate) ||
              candidateIsBudgetDeferred(candidate)),
        ),
        ...candidatesAhead,
        ...candidatesBehind,
      ];
      const terminalHashCapExhausted =
        allTerminalHashes.size >= MAX_REHOST_FAILED_URL_HASHES_STORED;
      if (terminalHashCapExhausted) {
        effectiveTransientFailed.clear();
        effectiveBudgetDeferred.clear();
        effectiveYtThumbTransientFailed = false;
        effectiveYtThumbBudgetDeferred = false;
      }
      const hadDeferredCandidates =
        !terminalHashCapExhausted &&
        (unprocessedCandidates.length > 0 ||
          effectiveBudgetDeferred.size > 0 ||
          effectiveYtThumbBudgetDeferred);
      const hasMoreWork =
        effectiveTransientFailed.size > 0 ||
        effectiveYtThumbTransientFailed ||
        hadDeferredCandidates;
      const rehostedCount =
        finalRewriteResult.applied.size +
        publishedHtmlOnlyCount +
        (ytThumbCanonicalId !== null ? 1 : 0);
      const nextStatus: "done" | "partial" = hasMoreWork ? "partial" : "done";
      const nowIso = new Date(nowMs()).toISOString();

      let survivedTransientInSlice = 0;
      for (const candidate of candidatesToProcess) {
        if (candidateWasPublished(candidate)) {
          continue;
        }
        if (candidateIsBudgetDeferred(candidate)) {
          break;
        }
        if (candidateIsTransient(candidate)) {
          survivedTransientInSlice += 1;
        }
      }
      const madeDurableProgress =
        rehostedCount > 0 ||
        scrubbedHtmlOnlyTerminalCount > 0 ||
        allTerminalHashes.size > loaded.priorFailedHashes.size;
      const reachedEndOfPass =
        !terminalHashCapExhausted &&
        candidatesAhead.length === 0 &&
        effectiveBudgetDeferred.size === 0 &&
        !effectiveYtThumbBudgetDeferred;
      const nextSanitizedHtml =
        snapRow.sanitized_html !== null
          ? scrubSanitizedHtmlRemoteImages(
              snapRow.sanitized_html,
              finalRewrites,
              preserveRemoteHtmlUrls.size > 0
                ? preserveRemoteHtmlUrls
                : undefined,
              loaded.docCanonicalUrl,
            )
          : null;
      let nextScanCursor: number;
      let nextRetryCount: number;
      if (!hasMoreWork) {
        if (terminalHashCapExhausted && capInterruptedCandidates.length > 0) {
          const remainingMarkdownUrls = extractMarkdownImageUrls(nextMarkdown);
          const remainingHtmlUrls =
            nextSanitizedHtml !== null && nextSanitizedHtml.length > 0
              ? extractHtmlImageUrls(nextSanitizedHtml, loaded.docCanonicalUrl)
              : [];
          const remainingExternalUrls = Array.from(
            new Set([...remainingMarkdownUrls, ...remainingHtmlUrls]),
          );
          const remainingYtThumbUrl =
            ytThumbCanonicalId === null ? loaded.ytThumbUrl : null;
          let resolvedCursor = 0;
          for (const candidate of capInterruptedCandidates) {
            const untriedIndex = candidate.isYouTubeThumbnail
              ? remainingYtThumbUrl !== null &&
                candidate.url === remainingYtThumbUrl
                ? remainingExternalUrls.length
                : -1
              : remainingExternalUrls.indexOf(candidate.url);
            if (untriedIndex >= 0) {
              resolvedCursor = untriedIndex;
              break;
            }
          }
          nextScanCursor = resolvedCursor;
        } else {
          nextScanCursor = 0;
        }
        nextRetryCount = loaded.priorRetryCount;
      } else if (reachedEndOfPass) {
        nextScanCursor = 0;
        nextRetryCount = loaded.priorRetryCount + 1;
      } else if (madeDurableProgress || survivedTransientInSlice > 0) {
        nextScanCursor = scanCursor + survivedTransientInSlice;
        nextRetryCount = loaded.priorRetryCount;
      } else {
        nextScanCursor = scanCursor;
        nextRetryCount = loaded.priorRetryCount + 1;
      }

      if (
        nextMarkdown !== snapRow.markdown_content ||
        nextSanitizedHtml !== snapRow.sanitized_html
      ) {
        const updatedSnap = await tx
          .update(documentSnapshots)
          .set({
            markdownContent: nextMarkdown,
            sanitizedHtml: nextSanitizedHtml,
            contentHash: nextContentHash,
          })
          .where(
            and(
              eq(documentSnapshots.spaceId, input.spaceId),
              eq(documentSnapshots.id, input.snapshotId),
              eq(documentSnapshots.contentHash, loaded.expectedContentHash),
              isNull(documentSnapshots.deletedAt),
            ),
          )
          .returning({ id: documentSnapshots.id });
        if (updatedSnap[0] === undefined) {
          throw new PublishAbortError("cas_conflict");
        }
      }

      const finalState: SnapshotMediaRehostState = {
        snapshotId: input.snapshotId,
        contentHash: nextContentHash,
        claimToken: loaded.activeClaimToken,
        status: nextStatus,
        claimedAt: currentState?.claimedAt ?? nowIso,
        leaseExpiresAt: nowIso,
        dispatchConfirmed: true,
        completedAt: nowIso,
        rehostedCount:
          (currentState !== null && currentState.snapshotId === input.snapshotId
            ? currentState.rehostedCount
            : 0) + rehostedCount,
        skippedCount: allTerminalHashes.size,
        failedUrls: persistedTerminalUrls.slice(
          0,
          MAX_REHOST_FAILED_URLS_STORED,
        ),
        failedUrlHashes: Array.from(allTerminalHashes).slice(
          0,
          MAX_REHOST_FAILED_URL_HASHES_STORED,
        ),
        transientScanCursor: nextScanCursor,
        retryCount: nextRetryCount,
        followUpFromClaimToken: null,
      };

      const nextDocMeta: Record<string, unknown> = {
        ...asPlainMetadata(docRow.metadata),
        mediaRehost: finalState,
        ...(ytThumbCanonicalId !== null
          ? { thumbnailMediaId: ytThumbCanonicalId }
          : {}),
      };

      await tx
        .update(documents)
        .set({ metadata: nextDocMeta })
        .where(
          and(
            eq(documents.spaceId, input.spaceId),
            eq(documents.id, input.documentId),
            isNull(documents.deletedAt),
          ),
        );

      return {
        status: nextStatus,
        snapshotId: input.snapshotId,
        claimToken: loaded.activeClaimToken,
        rehostedCount,
        deduplicatedCount,
        skippedCount: effectiveTerminalFailed.size,
        paritySkippedCount: parityCheck.paritySkipped.length,
        transientFailureCount: effectiveTransientFailed.size,
        deferredCount:
          effectiveBudgetDeferred.size +
          (!terminalHashCapExhausted ? unprocessedCandidates.length : 0),
        contentHash: nextContentHash,
      };
    });

    return published;
  } catch (err) {
    if (err instanceof SpaceDeletedDuringPublishError) {
      await enqueueSpaceDeletedOrphans(
        deps.spaceDb,
        deps.storage,
        input.spaceId,
        allReservedForSpaceDelete,
      );
      return { status: "space_not_found", snapshotId: input.snapshotId };
    }
    const pgCode = readPgErrorCode(err);
    await retirePendingMediaRows(
      deps.spaceDb,
      input.spaceId,
      allReservedMediaIds,
      "rejected",
    );
    if (err instanceof PublishAbortError) {
      return { status: err.reason, snapshotId: input.snapshotId };
    }
    if (pgCode === "54000" || pgCode === "P0002" || pgCode === "23503") {
      return { status: "cas_conflict", snapshotId: input.snapshotId };
    }
    throw err;
  }
}

export interface EmbeddedMediaAsset {
  readonly placeholderUri: string;
  readonly bytes: Uint8Array;
  readonly sourceUrl?: string | null | undefined;
}

export interface RehostEmbeddedAssetsResult {
  readonly rewrites: ReadonlyMap<string, string>;
  readonly mediaIds: readonly string[];
  readonly skippedCount: number;
}

export async function stripSnapshotEmbeddedPlaceholders(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly documentId: string;
    readonly snapshotId: string;
  },
): Promise<boolean> {
  return spaceDb.db.transaction(async (tx) => {
    const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
    if (spaceCheck.kind !== "ok") return false;
    const rows = await tx.execute<{
      readonly id: string;
      readonly markdown_content: string;
      readonly sanitized_html: string | null;
    }>(sql`
      select id, markdown_content, sanitized_html
      from public.document_snapshots
      where space_id = ${input.spaceId}::uuid
        and document_id = ${input.documentId}::uuid
        and id = ${input.snapshotId}::uuid
        and deleted_at is null
      for update
    `);
    const snap = rows[0];
    if (snap === undefined) return false;
    const stripped = stripUnresolvedEmbeddedImagePlaceholders(
      snap.markdown_content,
    );
    const hasLiteralPlaceholderInHtml =
      snap.sanitized_html !== null &&
      EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES.some((scheme) =>
        (snap.sanitized_html ?? "").toLowerCase().includes(scheme),
      );
    if (stripped === snap.markdown_content && !hasLiteralPlaceholderInHtml) {
      return false;
    }
    const nextHtml = hasLiteralPlaceholderInHtml
      ? sanitizePlainTextSnapshot(stripped).sanitizedHtml
      : snap.sanitized_html;
    const nextHash = createHash("sha256")
      .update(stripped, "utf8")
      .digest("hex");
    await tx
      .update(documentSnapshots)
      .set({
        markdownContent: stripped,
        ...(nextHtml !== snap.sanitized_html
          ? { sanitizedHtml: nextHtml }
          : {}),
        contentHash: nextHash,
      })
      .where(
        and(
          eq(documentSnapshots.spaceId, input.spaceId),
          eq(documentSnapshots.id, input.snapshotId),
          isNull(documentSnapshots.deletedAt),
        ),
      );
    return true;
  });
}

/** Validates, reserves, uploads, deduplicates, and links embedded binary assets (EPUB chapters, newsletter CIDs) for a Snapshot. */
export async function rehostEmbeddedAssets(
  input: {
    readonly spaceId: string;
    readonly documentId: string;
    readonly snapshotId: string | null;
    readonly assets: readonly EmbeddedMediaAsset[];
    readonly rewriteSnapshot?: boolean | undefined;
  },
  deps: {
    readonly spaceDb: SpaceDb;
    readonly storage: RehostStorageClient;
    readonly nowMs?: (() => number) | undefined;
  },
): Promise<RehostEmbeddedAssetsResult> {
  const shouldRewriteSnapshot =
    input.snapshotId !== null && (input.rewriteSnapshot ?? true);
  if (input.assets.length === 0) {
    return { rewrites: new Map(), mediaIds: [], skippedCount: 0 };
  }
  const nowMs = deps.nowMs ?? (() => Date.now());
  const hardDeadlineMs = nowMs() + MAX_REHOST_DEADLINE_MS;
  const validAssets: {
    readonly placeholderUri: string;
    readonly sourceUrl: string | null;
    readonly bytes: Uint8Array;
    readonly mimeType: MediaMime;
    readonly width: number;
    readonly height: number;
    readonly byteSize: number;
    readonly contentHash: string;
  }[] = [];
  let skippedCount = 0;

  for (const asset of input.assets.slice(0, MAX_MEDIA_PER_DOCUMENT)) {
    const inspected = verifyRehostImageBytes(asset.bytes);
    if (!inspected.ok) {
      skippedCount += 1;
      continue;
    }
    validAssets.push({
      placeholderUri: asset.placeholderUri,
      sourceUrl: asset.sourceUrl ?? null,
      bytes: asset.bytes,
      mimeType: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
      byteSize: inspected.byteSize,
      contentHash: sha256HexBytes(asset.bytes),
    });
  }

  if (validAssets.length === 0) {
    if (shouldRewriteSnapshot && input.snapshotId !== null) {
      await stripSnapshotEmbeddedPlaceholders(deps.spaceDb, {
        spaceId: input.spaceId,
        documentId: input.documentId,
        snapshotId: input.snapshotId,
      });
    }
    return { rewrites: new Map(), mediaIds: [], skippedCount };
  }

  const uniqueByHash = new Map<string, (typeof validAssets)[number]>();
  for (const asset of validAssets) {
    if (!uniqueByHash.has(asset.contentHash)) {
      uniqueByHash.set(asset.contentHash, asset);
    }
  }

  const preparedByHash = new Map<string, PreparedBlob>();
  const reservedMediaIds: string[] = [];
  const reservedForSpaceDelete: {
    readonly mediaId: string;
    readonly storageKey: string;
    readonly recheckAfterIso: string;
  }[] = [];

  for (const [contentHash, sample] of uniqueByHash.entries()) {
    const dedupCheckNowIso = new Date(nowMs()).toISOString();
    const existingRows = await deps.spaceDb.db
      .select({ id: documentMedia.id })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, input.spaceId),
          eq(documentMedia.contentHash, contentHash),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
          or(
            isNull(documentMedia.expiresAt),
            sql`${documentMedia.expiresAt} > greatest(${dedupCheckNowIso}::timestamptz, now()) + interval '5 minutes'`,
          ),
        ),
      )
      .limit(1);
    if (existingRows[0] !== undefined) {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: existingRows[0].id,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    const mediaId = randomUUID();
    const storageKey = storageKeyFor(input.spaceId, mediaId);
    const nowDate = new Date(nowMs());
    const pendingExpiresAt = new Date(
      nowDate.getTime() + PENDING_MEDIA_TTL_MINUTES * 60 * 1000,
    );
    const uploadWindowExpiresAt = new Date(
      nowDate.getTime() + REHOST_UPLOAD_WINDOW_MS,
    );
    const uploadRecheckAfterIso = new Date(
      uploadWindowExpiresAt.getTime() + REHOST_UPLOAD_WINDOW_MS,
    ).toISOString();

    const reservedOutcome = await deps.spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind !== "ok") return { kind: spaceCheck.kind } as const;
      await tx.insert(documentMedia).values({
        id: mediaId,
        spaceId: input.spaceId,
        storageKey,
        mimeType: sample.mimeType,
        byteSize: sample.byteSize,
        origin: "rehost",
        sourceUrl: sample.sourceUrl,
        status: "pending",
        expiresAt: pendingExpiresAt,
        uploadUrlExpiresAt: uploadWindowExpiresAt,
        pendingDocumentId: input.documentId,
        pendingSnapshotId: input.snapshotId,
      });
      return { kind: "reserved" as const };
    });

    if (reservedOutcome.kind === "space_deleted") {
      await enqueueSpaceDeletedOrphans(
        deps.spaceDb,
        deps.storage,
        input.spaceId,
        reservedForSpaceDelete,
      );
      return {
        rewrites: new Map(),
        mediaIds: [],
        skippedCount: input.assets.length,
      };
    }
    if (reservedOutcome.kind === "space_not_entitled") {
      await retirePendingMediaRows(
        deps.spaceDb,
        input.spaceId,
        reservedMediaIds,
        "rejected",
      );
      return {
        rewrites: new Map(),
        mediaIds: [],
        skippedCount: input.assets.length,
      };
    }

    reservedMediaIds.push(mediaId);
    reservedForSpaceDelete.push({
      mediaId,
      storageKey,
      recheckAfterIso: uploadRecheckAfterIso,
    });

    const uploadOutcome = await deps.storage.uploadObject(
      storageKey,
      sample.bytes,
      sample.mimeType,
      { timeoutMs: Math.max(250, hardDeadlineMs - nowMs()) },
    );
    if (!uploadOutcome.ok) {
      await retirePendingMediaRows(
        deps.spaceDb,
        input.spaceId,
        [mediaId],
        "rejected",
      );
      skippedCount += 1;
      continue;
    }

    preparedByHash.set(contentHash, {
      contentHash,
      mimeType: sample.mimeType,
      width: sample.width,
      height: sample.height,
      byteSize: sample.byteSize,
      existingMediaId: null,
      reservedMediaId: mediaId,
      reservedStorageKey: storageKey,
      uploadRecheckAfterIso,
    });
  }

  const sortedHashes = Array.from(preparedByHash.keys()).sort();
  if (sortedHashes.length === 0) {
    if (shouldRewriteSnapshot && input.snapshotId !== null) {
      await stripSnapshotEmbeddedPlaceholders(deps.spaceDb, {
        spaceId: input.spaceId,
        documentId: input.documentId,
        snapshotId: input.snapshotId,
      });
    }
    return { rewrites: new Map(), mediaIds: [], skippedCount };
  }

  try {
    const canonicalByHash = await deps.spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind === "space_deleted") {
        throw new SpaceDeletedDuringPublishError();
      }
      if (spaceCheck.kind === "space_not_entitled") {
        throw new PublishAbortError("space_not_entitled");
      }

      for (const hash of sortedHashes) {
        await tx.execute(sql`
          select pg_advisory_xact_lock(
            pg_catalog.hashtext(${`almetia:media:dedup:${input.spaceId}`}),
            pg_catalog.hashtext(${hash})
          )
        `);
      }

      const docRows = await tx.execute<{ readonly id: string }>(sql`
        select id from public.documents
        where space_id = ${input.spaceId}::uuid
          and id = ${input.documentId}::uuid
          and deleted_at is null
        for update
      `);
      if (docRows[0] === undefined) {
        throw new PublishAbortError("snapshot_not_found");
      }

      let lockedSnap:
        | {
            readonly id: string;
            readonly markdown_content: string;
            readonly sanitized_html: string | null;
          }
        | undefined;
      if (input.snapshotId !== null) {
        const snapRows = await tx.execute<{
          readonly id: string;
          readonly markdown_content: string;
          readonly sanitized_html: string | null;
        }>(sql`
          select id, markdown_content, sanitized_html
          from public.document_snapshots
          where space_id = ${input.spaceId}::uuid
            and document_id = ${input.documentId}::uuid
            and id = ${input.snapshotId}::uuid
            and deleted_at is null
          for update
        `);
        lockedSnap = snapRows[0];
        if (lockedSnap === undefined) {
          throw new PublishAbortError("snapshot_not_found");
        }
      }

      const map = new Map<string, string>();
      const publishNowIso = new Date(nowMs()).toISOString();
      for (const hash of sortedHashes) {
        const prep = preparedByHash.get(hash);
        if (prep === undefined) continue;

        await retireExpiredReadyMediaForHashInTx(
          tx,
          input.spaceId,
          hash,
          publishNowIso,
        );

        const readyRows = await tx.execute<{ readonly id: string }>(sql`
          select id from public.document_media
          where space_id = ${input.spaceId}::uuid
            and content_hash = ${hash}
            and status = 'ready'
            and deleted_at is null
            and (
              expires_at is null
              or expires_at > greatest(${publishNowIso}::timestamptz, now())
            )
          order by created_at asc, id asc
          limit 1
          for update
        `);
        let canonicalId: string;
        if (readyRows[0] !== undefined) {
          canonicalId = readyRows[0].id;
          if (prep.reservedMediaId !== null) {
            await tx
              .update(documentMedia)
              .set({
                deletedAt: new Date(nowMs()),
                deduplicatedToMediaId: canonicalId,
                retirementReason: "dedup_loser",
                pendingDocumentId: null,
                pendingSnapshotId: null,
              })
              .where(
                and(
                  eq(documentMedia.spaceId, input.spaceId),
                  eq(documentMedia.id, prep.reservedMediaId),
                  eq(documentMedia.status, "pending"),
                  isNull(documentMedia.deletedAt),
                ),
              );
          }
        } else if (prep.reservedMediaId !== null) {
          const promoted = await tx
            .update(documentMedia)
            .set({
              status: "ready",
              contentHash: prep.contentHash,
              mimeType: prep.mimeType,
              byteSize: prep.byteSize,
              width: prep.width,
              height: prep.height,
              expiresAt: null,
              pendingDocumentId: null,
              pendingSnapshotId: null,
            })
            .where(
              and(
                eq(documentMedia.spaceId, input.spaceId),
                eq(documentMedia.id, prep.reservedMediaId),
                eq(documentMedia.status, "pending"),
                isNull(documentMedia.deletedAt),
              ),
            )
            .returning({ id: documentMedia.id });
          if (promoted[0] === undefined) continue;
          canonicalId = promoted[0].id;
        } else {
          continue;
        }

        map.set(hash, canonicalId);
        await tx
          .insert(documentMediaLinks)
          .values({
            spaceId: input.spaceId,
            mediaId: canonicalId,
            documentId: input.documentId,
            snapshotId: input.snapshotId,
          })
          .onConflictDoNothing();
      }

      if (shouldRewriteSnapshot && lockedSnap !== undefined) {
        const txRewrites = new Map<string, string>();
        for (const asset of validAssets) {
          const cid = map.get(asset.contentHash);
          if (cid !== undefined) {
            txRewrites.set(asset.placeholderUri, formatMediaRef(cid));
          }
        }
        const rewrittenMd = rewriteMarkdownImageUrls(
          lockedSnap.markdown_content,
          txRewrites,
          { includeSchemes: EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES },
        );
        const cleanedMd = stripUnresolvedEmbeddedImagePlaceholders(rewrittenMd);
        if (cleanedMd !== lockedSnap.markdown_content) {
          const nextHash = createHash("sha256")
            .update(cleanedMd, "utf8")
            .digest("hex");
          const hasLiteralPlaceholderInHtml =
            lockedSnap.sanitized_html !== null &&
            EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES.some((scheme) =>
              (lockedSnap.sanitized_html ?? "").toLowerCase().includes(scheme),
            );
          const nextHtml =
            lockedSnap.sanitized_html === null
              ? null
              : hasLiteralPlaceholderInHtml
                ? sanitizePlainTextSnapshot(cleanedMd).sanitizedHtml
                : scrubSanitizedHtmlRemoteImages(
                    lockedSnap.sanitized_html,
                    txRewrites,
                  );
          await tx
            .update(documentSnapshots)
            .set({
              markdownContent: cleanedMd,
              ...(nextHtml !== null ? { sanitizedHtml: nextHtml } : {}),
              contentHash: nextHash,
            })
            .where(
              and(
                eq(documentSnapshots.spaceId, input.spaceId),
                eq(documentSnapshots.id, lockedSnap.id),
                isNull(documentSnapshots.deletedAt),
              ),
            );
        }
      }

      return map;
    });

    const rewrites = new Map<string, string>();
    const mediaIds = new Set<string>();
    for (const asset of validAssets) {
      const canonicalId = canonicalByHash.get(asset.contentHash);
      if (canonicalId !== undefined) {
        rewrites.set(asset.placeholderUri, formatMediaRef(canonicalId));
        mediaIds.add(canonicalId);
      } else {
        skippedCount += 1;
      }
    }
    return { rewrites, mediaIds: Array.from(mediaIds), skippedCount };
  } catch (err) {
    if (err instanceof SpaceDeletedDuringPublishError) {
      await enqueueSpaceDeletedOrphans(
        deps.spaceDb,
        deps.storage,
        input.spaceId,
        reservedForSpaceDelete,
      );
      return {
        rewrites: new Map(),
        mediaIds: [],
        skippedCount: input.assets.length,
      };
    }
    await retirePendingMediaRows(
      deps.spaceDb,
      input.spaceId,
      reservedMediaIds,
      "rejected",
    );
    const pgCode = readPgErrorCode(err);
    if (
      err instanceof PublishAbortError ||
      pgCode === "54000" ||
      pgCode === "P0002" ||
      pgCode === "23503"
    ) {
      return {
        rewrites: new Map(),
        mediaIds: [],
        skippedCount: input.assets.length,
      };
    }
    throw err;
  }
}

export type DispatchMediaRehostFn = (payload: {
  readonly spaceId: string;
  readonly documentId: string;
  readonly snapshotId: string;
  readonly claimToken: string;
}) => Promise<boolean>;

export interface FinalizePersistedSnapshotMediaInput {
  readonly spaceId: string;
  readonly snapshots: readonly {
    readonly documentId: string;
    readonly snapshotId: string;
    readonly hasExternalMedia: boolean;
    readonly embeddedMedia?: readonly EmbeddedMediaAsset[] | undefined;
  }[];
  readonly storage?: RehostStorageClient | null | undefined;
  readonly dispatchRehost?: DispatchMediaRehostFn | undefined;
}

export interface FinalizePersistedSnapshotMediaResult {
  readonly embeddedUploaded: number;
  readonly rehostDispatched: number;
}

/** Uploads embedded Snapshot media (EPUB/CID), strips unresolved placeholders, and dispatches fenced rehost jobs for external image URLs. */
export async function finalizePersistedSnapshotMedia(
  spaceDb: SpaceDb,
  input: FinalizePersistedSnapshotMediaInput,
): Promise<FinalizePersistedSnapshotMediaResult> {
  let embeddedUploaded = 0;
  let rehostDispatched = 0;
  if (input.snapshots.length === 0) {
    return { embeddedUploaded, rehostDispatched };
  }

  let resolvedStorage: RehostStorageClient | null;
  if (input.storage !== undefined) {
    resolvedStorage = input.storage;
  } else {
    const cfg = resolveRehostStorageConfig();
    resolvedStorage = cfg !== null ? createRehostStorageClient(cfg) : null;
  }

  for (const target of input.snapshots) {
    const embedded = target.embeddedMedia ?? [];
    if (embedded.length > 0) {
      if (resolvedStorage !== null) {
        const res = await rehostEmbeddedAssets(
          {
            spaceId: input.spaceId,
            documentId: target.documentId,
            snapshotId: target.snapshotId,
            assets: embedded,
            rewriteSnapshot: true,
          },
          { spaceDb, storage: resolvedStorage },
        );
        embeddedUploaded += res.mediaIds.length;
      } else {
        await stripSnapshotEmbeddedPlaceholders(spaceDb, {
          spaceId: input.spaceId,
          documentId: target.documentId,
          snapshotId: target.snapshotId,
        });
      }
    }

    if (target.hasExternalMedia && input.dispatchRehost !== undefined) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: input.spaceId,
        documentId: target.documentId,
        snapshotId: target.snapshotId,
      });
      if (claim.claimed) {
        const dispatched = await input.dispatchRehost({
          spaceId: input.spaceId,
          documentId: target.documentId,
          snapshotId: target.snapshotId,
          claimToken: claim.claimToken,
        });
        if (dispatched) {
          rehostDispatched += 1;
          await markSnapshotMediaRehostDispatched(spaceDb, {
            spaceId: input.spaceId,
            documentId: target.documentId,
            claimToken: claim.claimToken,
          });
        }
      }
    }
  }

  return { embeddedUploaded, rehostDispatched };
}

const MAX_BATCH_EMBEDDED_MEDIA = 200;

export interface StagedEmbeddedMediaBatch {
  readonly mediaIdByContentHash: ReadonlyMap<string, string>;
  readonly uploadedCount: number;
  readonly skippedCount: number;
}

export type StageEmbeddedMediaOutcome =
  | { readonly kind: "ok"; readonly staged: StagedEmbeddedMediaBatch }
  | { readonly kind: "space_deleted" }
  | { readonly kind: "space_not_entitled" }
  | { readonly kind: "storage_error"; readonly message: string };

/** Pre-stages EPUB and CID embedded images into private Storage as unattached ready Document Media before creating Snapshots. */
export async function stageEmbeddedMediaForBatch(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly assets: readonly EmbeddedMediaAsset[];
    readonly storage?: RehostStorageClient | null | undefined;
    readonly nowMs?: (() => number) | undefined;
  },
): Promise<StageEmbeddedMediaOutcome> {
  const empty: StagedEmbeddedMediaBatch = {
    mediaIdByContentHash: new Map(),
    uploadedCount: 0,
    skippedCount: 0,
  };
  if (input.assets.length === 0) {
    return { kind: "ok", staged: empty };
  }

  let resolvedStorage: RehostStorageClient | null;
  if (input.storage !== undefined) {
    resolvedStorage = input.storage;
  } else {
    const cfg = resolveRehostStorageConfig();
    resolvedStorage = cfg !== null ? createRehostStorageClient(cfg) : null;
  }
  if (resolvedStorage === null) {
    return {
      kind: "ok",
      staged: { ...empty, skippedCount: input.assets.length },
    };
  }

  const nowMs = input.nowMs ?? (() => Date.now());
  const hardDeadlineMs = nowMs() + MAX_REHOST_DEADLINE_MS;
  const validAssets: {
    readonly placeholderUri: string;
    readonly sourceUrl: string | null;
    readonly bytes: Uint8Array;
    readonly mimeType: MediaMime;
    readonly width: number;
    readonly height: number;
    readonly byteSize: number;
    readonly contentHash: string;
  }[] = [];
  let skippedCount = 0;

  for (const asset of input.assets.slice(0, MAX_BATCH_EMBEDDED_MEDIA)) {
    const inspected = verifyRehostImageBytes(asset.bytes);
    if (!inspected.ok) {
      skippedCount += 1;
      continue;
    }
    validAssets.push({
      placeholderUri: asset.placeholderUri,
      sourceUrl: asset.sourceUrl ?? null,
      bytes: asset.bytes,
      mimeType: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
      byteSize: inspected.byteSize,
      contentHash: sha256HexBytes(asset.bytes),
    });
  }

  if (validAssets.length === 0) {
    return { kind: "ok", staged: { ...empty, skippedCount } };
  }

  const uniqueByHash = new Map<string, (typeof validAssets)[number]>();
  for (const asset of validAssets) {
    if (!uniqueByHash.has(asset.contentHash)) {
      uniqueByHash.set(asset.contentHash, asset);
    }
  }

  const preparedByHash = new Map<string, PreparedBlob>();
  const reservedMediaIds: string[] = [];
  const reservedForSpaceDelete: {
    readonly mediaId: string;
    readonly storageKey: string;
    readonly recheckAfterIso: string;
  }[] = [];

  for (const [contentHash, sample] of uniqueByHash.entries()) {
    const remainingMs = hardDeadlineMs - nowMs();
    if (remainingMs <= 250) {
      await retirePendingMediaRows(
        spaceDb,
        input.spaceId,
        reservedMediaIds,
        "rejected",
      );
      return {
        kind: "storage_error",
        message: "Embedded media staging exceeded deadline",
      };
    }

    const dedupCheckNowIso = new Date(nowMs()).toISOString();
    const existingRows = await spaceDb.db
      .select({ id: documentMedia.id })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, input.spaceId),
          eq(documentMedia.contentHash, contentHash),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
          or(
            isNull(documentMedia.expiresAt),
            sql`${documentMedia.expiresAt} > greatest(${dedupCheckNowIso}::timestamptz, now()) + interval '5 minutes'`,
          ),
        ),
      )
      .limit(1);
    if (existingRows[0] !== undefined) {
      preparedByHash.set(contentHash, {
        contentHash,
        mimeType: sample.mimeType,
        width: sample.width,
        height: sample.height,
        byteSize: sample.byteSize,
        existingMediaId: existingRows[0].id,
        reservedMediaId: null,
        reservedStorageKey: null,
        uploadRecheckAfterIso: null,
      });
      continue;
    }

    const mediaId = randomUUID();
    const storageKey = storageKeyFor(input.spaceId, mediaId);
    const nowDate = new Date(nowMs());
    const pendingExpiresAt = new Date(
      nowDate.getTime() + PENDING_MEDIA_TTL_MINUTES * 60 * 1000,
    );
    const uploadWindowExpiresAt = new Date(
      nowDate.getTime() + REHOST_UPLOAD_WINDOW_MS,
    );
    const uploadRecheckAfterIso = new Date(
      uploadWindowExpiresAt.getTime() + REHOST_UPLOAD_WINDOW_MS,
    ).toISOString();

    const reservedOutcome = await spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind !== "ok") return { kind: spaceCheck.kind } as const;
      await tx.insert(documentMedia).values({
        id: mediaId,
        spaceId: input.spaceId,
        storageKey,
        mimeType: sample.mimeType,
        byteSize: sample.byteSize,
        origin: "rehost",
        sourceUrl: sample.sourceUrl,
        status: "pending",
        expiresAt: pendingExpiresAt,
        uploadUrlExpiresAt: uploadWindowExpiresAt,
        pendingDocumentId: null,
        pendingSnapshotId: null,
      });
      return { kind: "reserved" as const };
    });

    if (reservedOutcome.kind === "space_deleted") {
      await enqueueSpaceDeletedOrphans(
        spaceDb,
        resolvedStorage,
        input.spaceId,
        reservedForSpaceDelete,
      );
      return { kind: "space_deleted" };
    }
    if (reservedOutcome.kind === "space_not_entitled") {
      await retirePendingMediaRows(
        spaceDb,
        input.spaceId,
        reservedMediaIds,
        "rejected",
      );
      return { kind: "space_not_entitled" };
    }

    reservedMediaIds.push(mediaId);
    reservedForSpaceDelete.push({
      mediaId,
      storageKey,
      recheckAfterIso: uploadRecheckAfterIso,
    });

    const stageUploadRemainingMs = hardDeadlineMs - nowMs();
    if (stageUploadRemainingMs <= 250) {
      await retirePendingMediaRows(
        spaceDb,
        input.spaceId,
        reservedMediaIds,
        "rejected",
      );
      return {
        kind: "storage_error",
        message: "Embedded media staging exceeded deadline",
      };
    }

    const uploadOutcome = await resolvedStorage.uploadObject(
      storageKey,
      sample.bytes,
      sample.mimeType,
      { timeoutMs: stageUploadRemainingMs },
    );
    if (!uploadOutcome.ok) {
      await retirePendingMediaRows(
        spaceDb,
        input.spaceId,
        reservedMediaIds,
        "rejected",
      );
      return {
        kind: "storage_error",
        message: uploadOutcome.message,
      };
    }

    preparedByHash.set(contentHash, {
      contentHash,
      mimeType: sample.mimeType,
      width: sample.width,
      height: sample.height,
      byteSize: sample.byteSize,
      existingMediaId: null,
      reservedMediaId: mediaId,
      reservedStorageKey: storageKey,
      uploadRecheckAfterIso,
    });
  }

  const sortedHashes = Array.from(preparedByHash.keys()).sort();
  try {
    const canonicalByHash = await spaceDb.db.transaction(async (tx) => {
      const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
      if (spaceCheck.kind === "space_deleted") {
        throw new SpaceDeletedDuringPublishError();
      }
      if (spaceCheck.kind === "space_not_entitled") {
        throw new PublishAbortError("space_not_entitled");
      }
      for (const hash of sortedHashes) {
        await tx.execute(sql`
          select pg_advisory_xact_lock(
            pg_catalog.hashtext(${`almetia:media:dedup:${input.spaceId}`}),
            pg_catalog.hashtext(${hash})
          )
        `);
      }
      const unattachedExpiresAt = new Date(
        nowMs() + UNATTACHED_MEDIA_TTL_HOURS * 60 * 60 * 1000,
      );
      const publishNowIso = new Date(nowMs()).toISOString();
      const map = new Map<string, string>();
      for (const hash of sortedHashes) {
        const prep = preparedByHash.get(hash);
        if (prep === undefined) continue;
        await retireExpiredReadyMediaForHashInTx(
          tx,
          input.spaceId,
          hash,
          publishNowIso,
        );
        const readyRows = await tx.execute<{
          readonly id: string;
          readonly expires_at: string | Date | null;
        }>(sql`
          select id, expires_at from public.document_media
          where space_id = ${input.spaceId}::uuid
            and content_hash = ${hash}
            and status = 'ready'
            and deleted_at is null
            and (
              expires_at is null
              or expires_at > greatest(${publishNowIso}::timestamptz, now())
            )
          order by created_at asc, id asc
          limit 1
          for update
        `);
        if (readyRows[0] !== undefined) {
          const winnerId = readyRows[0].id;
          if (readyRows[0].expires_at !== null) {
            await tx.execute(sql`
              update public.document_media
              set expires_at = greatest(expires_at, ${unattachedExpiresAt.toISOString()}::timestamptz)
              where space_id = ${input.spaceId}::uuid
                and id = ${winnerId}::uuid
                and deleted_at is null
                and expires_at is not null
            `);
          }
          map.set(hash, winnerId);
          if (prep.reservedMediaId !== null) {
            await tx
              .update(documentMedia)
              .set({
                deletedAt: new Date(nowMs()),
                deduplicatedToMediaId: winnerId,
                retirementReason: "dedup_loser",
              })
              .where(
                and(
                  eq(documentMedia.spaceId, input.spaceId),
                  eq(documentMedia.id, prep.reservedMediaId),
                  eq(documentMedia.status, "pending"),
                  isNull(documentMedia.deletedAt),
                ),
              );
          }
        } else if (prep.reservedMediaId !== null) {
          const promoted = await tx
            .update(documentMedia)
            .set({
              status: "ready",
              contentHash: prep.contentHash,
              mimeType: prep.mimeType,
              byteSize: prep.byteSize,
              width: prep.width,
              height: prep.height,
              expiresAt: unattachedExpiresAt,
            })
            .where(
              and(
                eq(documentMedia.spaceId, input.spaceId),
                eq(documentMedia.id, prep.reservedMediaId),
                eq(documentMedia.status, "pending"),
                isNull(documentMedia.deletedAt),
              ),
            )
            .returning({ id: documentMedia.id });
          if (promoted[0] !== undefined) {
            map.set(hash, promoted[0].id);
          } else {
            throw new Error("Reserved staged media row unavailable at publish");
          }
        } else {
          throw new Error(
            "Deduplicated ready media retired before staging publication",
          );
        }
      }
      return map;
    });

    const mediaIdByContentHash = new Map<string, string>();
    const uniqueMediaIds = new Set<string>();
    for (const asset of validAssets) {
      const canonicalId = canonicalByHash.get(asset.contentHash);
      if (canonicalId !== undefined) {
        mediaIdByContentHash.set(asset.contentHash, canonicalId);
        uniqueMediaIds.add(canonicalId);
      } else {
        skippedCount += 1;
      }
    }
    return {
      kind: "ok",
      staged: {
        mediaIdByContentHash,
        uploadedCount: uniqueMediaIds.size,
        skippedCount,
      },
    };
  } catch (err) {
    if (err instanceof SpaceDeletedDuringPublishError) {
      await enqueueSpaceDeletedOrphans(
        spaceDb,
        resolvedStorage,
        input.spaceId,
        reservedForSpaceDelete,
      );
      return { kind: "space_deleted" };
    }
    await retirePendingMediaRows(
      spaceDb,
      input.spaceId,
      reservedMediaIds,
      "rejected",
    );
    if (
      err instanceof PublishAbortError &&
      err.reason === "space_not_entitled"
    ) {
      return { kind: "space_not_entitled" };
    }
    return {
      kind: "storage_error",
      message:
        err instanceof Error ? err.message : "Failed to publish staged media",
    };
  }
}

export type LinkStagedEmbeddedMediaOutcome =
  | { readonly kind: "ok"; readonly linkedCount: number }
  | { readonly kind: "fenced_out" }
  | { readonly kind: "space_deleted" }
  | { readonly kind: "space_not_entitled" };

/** Links staged ready Document Media rows to committed Documents and Snapshots and clears their unattached TTL. */
export async function linkStagedEmbeddedMedia(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly links: readonly {
      readonly documentId: string;
      readonly snapshotId: string;
      readonly mediaIds: readonly string[];
    }[];
    readonly captureFence?:
      | {
          readonly eventId: string;
          readonly claimToken: string;
        }
      | undefined;
  },
): Promise<LinkStagedEmbeddedMediaOutcome> {
  const nonEmpty = input.links.filter((item) => item.mediaIds.length > 0);
  if (nonEmpty.length === 0) {
    return { kind: "ok", linkedCount: 0 };
  }

  return spaceDb.db.transaction(async (tx) => {
    const spaceCheck = await lockEntitledSpaceInTx(tx, input.spaceId);
    if (spaceCheck.kind !== "ok") {
      return { kind: spaceCheck.kind } as const;
    }

    if (input.captureFence !== undefined) {
      const fenceRows = await tx.execute<{ readonly id: string }>(sql`
        select id from public.capture_events
        where space_id = ${input.spaceId}::uuid
          and id = ${input.captureFence.eventId}::uuid
          and state = 'processing'
          and claim_token = ${input.captureFence.claimToken}::uuid
        limit 1
        for share
      `);
      if (fenceRows[0] === undefined) {
        return { kind: "fenced_out" as const };
      }
    }

    const sortedTargets = [...nonEmpty].sort(
      (a, b) =>
        a.documentId.localeCompare(b.documentId) ||
        a.snapshotId.localeCompare(b.snapshotId),
    );
    const activeDocIds = new Set<string>();
    for (const documentId of new Set(sortedTargets.map((t) => t.documentId))) {
      const docRows = await tx.execute<{ readonly id: string }>(sql`
        select id from public.documents
        where space_id = ${input.spaceId}::uuid
          and id = ${documentId}::uuid
          and deleted_at is null
        for update
      `);
      if (docRows[0] !== undefined) {
        activeDocIds.add(documentId);
      }
    }

    const activeTargets: {
      readonly documentId: string;
      readonly snapshotId: string;
      readonly mediaIdSet: ReadonlySet<string>;
    }[] = [];
    const allRequestedMediaIds = new Set<string>();
    for (const target of sortedTargets) {
      if (!activeDocIds.has(target.documentId)) continue;
      const snapRows = await tx.execute<{ readonly id: string }>(sql`
        select id from public.document_snapshots
        where space_id = ${input.spaceId}::uuid
          and document_id = ${target.documentId}::uuid
          and id = ${target.snapshotId}::uuid
          and deleted_at is null
        for share
      `);
      if (snapRows[0] === undefined) continue;
      const mediaIdSet = new Set(target.mediaIds);
      for (const mediaId of mediaIdSet) {
        allRequestedMediaIds.add(mediaId);
      }
      activeTargets.push({
        documentId: target.documentId,
        snapshotId: target.snapshotId,
        mediaIdSet,
      });
    }

    if (activeTargets.length === 0 || allRequestedMediaIds.size === 0) {
      return { kind: "ok" as const, linkedCount: 0 };
    }

    const readyRows = await tx
      .select({
        id: documentMedia.id,
        contentHash: documentMedia.contentHash,
      })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, input.spaceId),
          inArray(documentMedia.id, Array.from(allRequestedMediaIds)),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
          or(
            isNull(documentMedia.expiresAt),
            sql`${documentMedia.expiresAt} > now()`,
          ),
        ),
      )
      .orderBy(asc(documentMedia.contentHash), asc(documentMedia.id))
      .for("update");
    const validIds = readyRows.map((row) => row.id);
    if (validIds.length === 0) {
      return { kind: "ok" as const, linkedCount: 0 };
    }

    let linkedCount = 0;
    for (const mediaId of validIds) {
      for (const target of activeTargets) {
        if (!target.mediaIdSet.has(mediaId)) continue;
        await tx
          .insert(documentMediaLinks)
          .values({
            spaceId: input.spaceId,
            mediaId,
            documentId: target.documentId,
            snapshotId: target.snapshotId,
          })
          .onConflictDoNothing();
        linkedCount += 1;
      }
    }
    await tx
      .update(documentMedia)
      .set({ expiresAt: null })
      .where(
        and(
          eq(documentMedia.spaceId, input.spaceId),
          inArray(documentMedia.id, validIds),
          isNull(documentMedia.deletedAt),
        ),
      );
    return { kind: "ok" as const, linkedCount };
  });
}
