import { createHash, randomUUID } from "node:crypto";
import {
  type AlmetiaDb,
  documentMedia,
  documentMediaLinks,
  documents,
  documentSnapshots,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { logWarn } from "@almetia/logger";
import {
  type DocumentMedia,
  DocumentMediaSchema,
  encodeStorageKey,
  inspectImageBytes,
  isStorageObjectNotFound,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_PER_DOCUMENT,
  MEDIA_BUCKET,
  type MediaCreateUploadInput,
  type MediaCreateUploadResult,
  type MediaFinalizeInput,
  type MediaFinalizeResult,
  type MediaMime,
  MediaMimeSchema,
  MediaOriginSchema,
  type MediaResolveInput,
  type MediaResolveResult,
  MediaStatusSchema,
  PENDING_MEDIA_TTL_MINUTES,
  type ResolvedMediaItem,
  SIGNED_MEDIA_URL_TTL_SECONDS,
  storageKeyFor,
  UNATTACHED_MEDIA_TTL_HOURS,
} from "@almetia/schemas";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  type FetchLike,
  principalHasScope,
  sessionClaimsForPrincipal,
  type SpacePrincipal,
} from "../auth/jwks";

const DEFAULT_STORAGE_TIMEOUT_MS = 15_000;
const FALLBACK_SIGNED_UPLOAD_URL_TTL_MS = 125 * 60_000;
const SIGNED_UPLOAD_RECHECK_SKEW_MS = 60_000;

const SignedUploadJwtClaimsSchema = z.object({
  exp: z.number().int().positive(),
});

function parseSignedUploadExpiry(token: string, nowDate: Date): Date {
  const fallback = new Date(
    nowDate.getTime() + FALLBACK_SIGNED_UPLOAD_URL_TTL_MS,
  );
  const parts = token.split(".");
  const payloadSegment = parts[1];
  if (parts.length !== 3 || payloadSegment === undefined) {
    return fallback;
  }
  try {
    const decoded = Buffer.from(payloadSegment, "base64url").toString("utf8");
    const parsed = SignedUploadJwtClaimsSchema.safeParse(JSON.parse(decoded));
    if (!parsed.success) {
      return fallback;
    }
    const jwtExpiryMs = parsed.data.exp * 1000 + SIGNED_UPLOAD_RECHECK_SKEW_MS;
    return new Date(Math.max(jwtExpiryMs, nowDate.getTime()));
  } catch {
    return fallback;
  }
}

export interface MediaStorageDeps {
  readonly supabaseUrl?: string | undefined;
  readonly supabaseServiceRoleKey?: string | undefined;
  readonly fetchFn?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly beforePublish?: (() => Promise<void>) | undefined;
}

export interface ResolvedMediaStorageConfig {
  readonly supabaseUrl: string;
  readonly supabaseServiceRoleKey: string;
  readonly fetchFn: FetchLike;
  readonly timeoutMs: number;
}

export type MediaServiceOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "payment_required"; readonly message: string }
  | { readonly kind: "forbidden"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string }
  | {
      readonly kind: "upstream_error";
      readonly status: 502 | 503;
      readonly message: string;
    };

const SignedUploadResponseSchema = z.object({
  url: z.string().min(1),
  token: z.string().min(1).optional(),
});

const SignedReadBatchResponseSchema = z.array(
  z.object({
    error: z.string().nullable().optional(),
    path: z.string().min(1),
    signedURL: z.string().nullable().optional(),
  }),
);

export function resolveMediaStorageConfig(
  deps?: MediaStorageDeps,
): ResolvedMediaStorageConfig | null {
  const rawUrl = deps?.supabaseUrl?.trim() ?? "";
  const rawKey = deps?.supabaseServiceRoleKey?.trim() ?? "";
  if (rawUrl.length === 0 || rawKey.length === 0) {
    return null;
  }
  return {
    supabaseUrl: rawUrl.replace(/\/+$/, ""),
    supabaseServiceRoleKey: rawKey,
    fetchFn: deps?.fetchFn ?? fetch,
    timeoutMs: deps?.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS,
  };
}

function normalizeStorageUrl(baseUrl: string, rawPathOrUrl: string): string {
  if (
    rawPathOrUrl.startsWith("http://") ||
    rawPathOrUrl.startsWith("https://")
  ) {
    return rawPathOrUrl;
  }
  if (rawPathOrUrl.startsWith("/storage/v1/")) {
    return `${baseUrl}${rawPathOrUrl}`;
  }
  if (rawPathOrUrl.startsWith("/")) {
    return `${baseUrl}/storage/v1${rawPathOrUrl}`;
  }
  return `${baseUrl}/storage/v1/${rawPathOrUrl}`;
}

function upstreamStatusFromHttp(status: number): 502 | 503 {
  return status === 429 || status === 503 || status === 504 ? 503 : 502;
}

function extractPgErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if ("code" in current && typeof current.code === "string") {
        return current.code;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return null;
}

async function createSignedUploadUrl(
  config: ResolvedMediaStorageConfig,
  storageKey: string,
): Promise<
  | { readonly ok: true; readonly uploadUrl: string; readonly token: string }
  | { readonly ok: false; readonly status: 502 | 503; readonly message: string }
> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/upload/sign/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
  let response: Response;
  try {
    response = await config.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
        apikey: config.supabaseServiceRoleKey,
        "x-upsert": "false",
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "network error";
    return {
      ok: false,
      status: 503,
      message: `Storage upload signing failed: ${detail}`,
    };
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    return {
      ok: false,
      status: upstreamStatusFromHttp(response.status),
      message: `Storage upload signing rejected with HTTP ${String(response.status)}${bodyText.length > 0 ? `: ${bodyText.slice(0, 200)}` : ""}`,
    };
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch {
    return {
      ok: false,
      status: 502,
      message: "Storage upload signing returned malformed JSON",
    };
  }

  const parsed = SignedUploadResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      status: 502,
      message: "Storage upload signing response missed url",
    };
  }

  const uploadUrl = normalizeStorageUrl(config.supabaseUrl, parsed.data.url);
  let token = parsed.data.token ?? null;
  if (token === null) {
    try {
      token = new URL(uploadUrl).searchParams.get("token");
    } catch {
      token = null;
    }
  }
  if (token === null || token.length === 0) {
    return {
      ok: false,
      status: 502,
      message: "Storage upload signing response missed upload token",
    };
  }

  return { ok: true, uploadUrl, token };
}

type DownloadBoundedResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly kind: "not_found"; readonly message: string }
  | { readonly ok: false; readonly kind: "too_large"; readonly message: string }
  | {
      readonly ok: false;
      readonly kind: "upstream_error";
      readonly status: 502 | 503;
      readonly message: string;
    };

async function downloadStorageObjectBounded(
  config: ResolvedMediaStorageConfig,
  storageKey: string,
  maxBytes: number = MAX_MEDIA_BYTES,
): Promise<DownloadBoundedResult> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/authenticated/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
  let response: Response;
  try {
    response = await config.fetchFn(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
        apikey: config.supabaseServiceRoleKey,
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "network error";
    return {
      ok: false,
      kind: "upstream_error",
      status: 503,
      message: `Storage object download failed: ${detail}`,
    };
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    if (isStorageObjectNotFound(response.status, bodyText)) {
      return {
        ok: false,
        kind: "not_found",
        message:
          "Uploaded object not found in storage; complete the upload and retry finalize",
      };
    }
    return {
      ok: false,
      kind: "upstream_error",
      status: upstreamStatusFromHttp(response.status),
      message: `Storage object download failed with HTTP ${String(response.status)}`,
    };
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        kind: "too_large",
        message: `Uploaded object exceeds maximum size of ${String(maxBytes)} bytes`,
      };
    }
  }

  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      return {
        ok: false,
        kind: "too_large",
        message: `Uploaded object exceeds maximum size of ${String(maxBytes)} bytes`,
      };
    }
    return { ok: true, bytes: buffer };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          kind: "too_large",
          message: `Uploaded object exceeds maximum size of ${String(maxBytes)} bytes`,
        };
      }
      chunks.push(chunk);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : "stream error";
    return {
      ok: false,
      kind: "upstream_error",
      status: 503,
      message: `Storage object read failed: ${detail}`,
    };
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function createSignedReadUrls(
  config: ResolvedMediaStorageConfig,
  storageKeys: readonly string[],
  expiresInSeconds: number = SIGNED_MEDIA_URL_TTL_SECONDS,
): Promise<
  | { readonly ok: true; readonly urlsByKey: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly status: 502 | 503; readonly message: string }
> {
  if (storageKeys.length === 0) {
    return { ok: true, urlsByKey: new Map() };
  }

  const endpoint = `${config.supabaseUrl}/storage/v1/object/sign/${MEDIA_BUCKET}`;
  let response: Response;
  try {
    response = await config.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
        apikey: config.supabaseServiceRoleKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expiresIn: expiresInSeconds,
        paths: storageKeys,
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "network error";
    return {
      ok: false,
      status: 503,
      message: `Storage read URL signing failed: ${detail}`,
    };
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    return {
      ok: false,
      status: upstreamStatusFromHttp(response.status),
      message: `Storage read URL signing failed with HTTP ${String(response.status)}${bodyText.length > 0 ? `: ${bodyText.slice(0, 200)}` : ""}`,
    };
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch {
    return {
      ok: false,
      status: 502,
      message: "Storage read URL signing returned malformed JSON",
    };
  }

  const parsed = SignedReadBatchResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      status: 502,
      message: "Storage read URL signing returned unexpected payload",
    };
  }

  const urlsByKey = new Map<string, string>();
  for (const entry of parsed.data) {
    if (
      (entry.error !== null && entry.error !== undefined) ||
      entry.signedURL === null ||
      entry.signedURL === undefined ||
      entry.signedURL.length === 0
    ) {
      return {
        ok: false,
        status: 502,
        message: `Storage object ${entry.path} is unavailable for signed read: ${entry.error ?? "missing signedURL"}`,
      };
    }
    urlsByKey.set(
      entry.path,
      normalizeStorageUrl(config.supabaseUrl, entry.signedURL),
    );
  }

  for (const key of storageKeys) {
    if (!urlsByKey.has(key)) {
      return {
        ok: false,
        status: 502,
        message: `Storage signing response omitted key ${key}`,
      };
    }
  }

  return { ok: true, urlsByKey };
}

export async function deleteStorageObject(
  config: ResolvedMediaStorageConfig,
  storageKey: string,
): Promise<
  | { readonly ok: true; readonly alreadyAbsent: boolean }
  | { readonly ok: false; readonly status: 502 | 503; readonly message: string }
> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
  let response: Response;
  try {
    response = await config.fetchFn(endpoint, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
        apikey: config.supabaseServiceRoleKey,
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "network error";
    return {
      ok: false,
      status: 503,
      message: `Storage delete failed: ${detail}`,
    };
  }

  if (response.ok) {
    return { ok: true, alreadyAbsent: false };
  }

  const bodyText = await response.text().catch(() => "");
  if (isStorageObjectNotFound(response.status, bodyText)) {
    return { ok: true, alreadyAbsent: true };
  }

  return {
    ok: false,
    status: upstreamStatusFromHttp(response.status),
    message: `Storage delete failed with HTTP ${String(response.status)}${bodyText.length > 0 ? `: ${bodyText.slice(0, 200)}` : ""}`,
  };
}

function toDocumentMedia(
  row: typeof documentMedia.$inferSelect,
): DocumentMedia {
  return DocumentMediaSchema.parse({
    id: row.id,
    spaceId: row.spaceId,
    storageKey: row.storageKey,
    contentHash: row.contentHash,
    mimeType: MediaMimeSchema.parse(row.mimeType),
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    origin: MediaOriginSchema.parse(row.origin),
    sourceUrl: row.sourceUrl,
    status: MediaStatusSchema.parse(row.status),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

async function retirePendingMediaRow(
  spaceDb: SpaceDb,
  principal: Pick<SpacePrincipal, "spaceId" | "userId">,
  mediaId: string,
  reason: "upload_sign_failed" | "rejected" | "expired_pending",
  nowDate: Date,
): Promise<boolean> {
  const clearUploadWindow = reason === "upload_sign_failed";
  const retired = await spaceDb.client<{ readonly id: string }[]>`
    update public.document_media m
       set deleted_at = ${nowDate.toISOString()}::timestamptz,
           expires_at = null,
           upload_url_expires_at = case
             when ${clearUploadWindow}::boolean then null
             else m.upload_url_expires_at
           end,
           pending_document_id = null,
           pending_snapshot_id = null,
           retirement_reason = ${reason}
     where m.space_id = ${principal.spaceId}::uuid
       and m.id = ${mediaId}::uuid
       and m.status = 'pending'
       and m.deleted_at is null
       and exists (
         select 1
         from public.spaces s
         where s.id = m.space_id
           and s.owner_id = ${principal.userId}::uuid
       )
    returning m.id
  `;
  return retired.length > 0;
}

async function enqueueSpaceDeletedOrphan(
  spaceDb: SpaceDb,
  config: ResolvedMediaStorageConfig,
  spaceId: string,
  mediaId: string,
  storageKey: string,
  nowDate: Date,
): Promise<void> {
  const recheckAfter = new Date(
    nowDate.getTime() + FALLBACK_SIGNED_UPLOAD_URL_TTL_MS,
  );
  await spaceDb.client`
    select private.enqueue_media_purge(
      ${spaceId}::uuid,
      ${mediaId}::uuid,
      ${storageKey},
      'space_deleted_during_finalize',
      ${nowDate.toISOString()}::timestamptz,
      ${recheckAfter.toISOString()}::timestamptz
    )
  `;
  const deleteOutcome = await deleteStorageObject(config, storageKey);
  if (!deleteOutcome.ok) {
    logWarn("media.orphan_immediate_delete_failed", {
      spaceId,
      mediaId,
      storageKey,
      status: deleteOutcome.status,
      error: deleteOutcome.message,
    });
  }
}

async function lockOwnedEntitledSpace(
  tx: AlmetiaDb,
  principal: Pick<SpacePrincipal, "spaceId" | "userId">,
): Promise<"ok" | "not_found" | "payment_required"> {
  const jwtPayload = JSON.stringify({
    role: "authenticated",
    sub: principal.userId,
  });
  await tx.execute(
    sql`select set_config('request.jwt.claims', ${jwtPayload}, true), set_config('request.jwt.claim.sub', ${principal.userId}, true)`,
  );
  const spaceRows = await tx.execute<{ readonly entitled: boolean }>(
    sql`select private.space_is_entitled(id) as entitled
        from public.spaces
        where id = ${principal.spaceId}::uuid
          and owner_id = ${principal.userId}::uuid
        for key share`,
  );
  if (spaceRows.length === 0) {
    return "not_found";
  }
  return spaceRows[0]?.entitled === true ? "ok" : "payment_required";
}

async function checkDocumentTargetAndCap(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  snapshotId: string | undefined,
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "not_found" | "bad_request";
      readonly message: string;
    }
> {
  const [docRow] = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  if (docRow === undefined) {
    return { ok: false, kind: "not_found", message: "Document not found" };
  }

  if (snapshotId !== undefined) {
    const [snapRow] = await tx
      .select({ id: documentSnapshots.id })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, documentId),
          eq(documentSnapshots.id, snapshotId),
          isNull(documentSnapshots.deletedAt),
        ),
      )
      .limit(1);
    if (snapRow === undefined) {
      return {
        ok: false,
        kind: "not_found",
        message: "Document Snapshot not found",
      };
    }
  }

  const [countRow] = await tx
    .select({
      count: sql<number>`count(distinct ${documentMediaLinks.mediaId})::int`,
    })
    .from(documentMediaLinks)
    .where(
      and(
        eq(documentMediaLinks.spaceId, spaceId),
        eq(documentMediaLinks.documentId, documentId),
      ),
    );
  if ((countRow?.count ?? 0) >= MAX_MEDIA_PER_DOCUMENT) {
    return {
      ok: false,
      kind: "bad_request",
      message: `Document media limit exceeded (max ${String(MAX_MEDIA_PER_DOCUMENT)} per Document)`,
    };
  }

  return { ok: true };
}

/** Reserves a private Document Media row and returns a short-lived signed upload URL. */
export async function reserveMediaUpload(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: MediaCreateUploadInput,
  deps?: MediaStorageDeps,
): Promise<MediaServiceOutcome<MediaCreateUploadResult>> {
  const config = resolveMediaStorageConfig(deps);
  if (config === null) {
    return {
      kind: "upstream_error",
      status: 503,
      message: "Document media storage is not configured",
    };
  }

  const nowDate = new Date((deps?.nowMs ?? Date.now)());
  const expiresAt = new Date(
    nowDate.getTime() + PENDING_MEDIA_TTL_MINUTES * 60_000,
  );
  const mediaId = randomUUID();
  const storageKey = storageKeyFor(principal.spaceId, mediaId);

  const reserved = await spaceDb.db.transaction(
    async (tx): Promise<MediaServiceOutcome<{ readonly mediaId: string }>> => {
      const spaceState = await lockOwnedEntitledSpace(tx, principal);
      if (spaceState === "not_found") {
        return { kind: "not_found", message: "Space not found" };
      }
      if (spaceState === "payment_required") {
        return {
          kind: "payment_required",
          message:
            "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to resume writes.",
        };
      }

      if (input.documentId !== undefined) {
        const target = await checkDocumentTargetAndCap(
          tx,
          principal.spaceId,
          input.documentId,
          input.snapshotId,
        );
        if (!target.ok) {
          return { kind: target.kind, message: target.message };
        }
      }

      await tx.insert(documentMedia).values({
        id: mediaId,
        spaceId: principal.spaceId,
        storageKey,
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        origin: input.origin,
        sourceUrl: input.sourceUrl ?? null,
        status: "pending",
        expiresAt,
        uploadUrlExpiresAt: new Date(
          nowDate.getTime() + FALLBACK_SIGNED_UPLOAD_URL_TTL_MS,
        ),
        pendingDocumentId: input.documentId ?? null,
        pendingSnapshotId: input.snapshotId ?? null,
      });

      return { kind: "ok", value: { mediaId } };
    },
  );

  if (reserved.kind !== "ok") {
    return reserved;
  }

  const signed = await createSignedUploadUrl(config, storageKey);
  if (!signed.ok) {
    await retirePendingMediaRow(
      spaceDb,
      principal,
      mediaId,
      "upload_sign_failed",
      nowDate,
    );
    return {
      kind: "upstream_error",
      status: signed.status,
      message: signed.message,
    };
  }

  const uploadUrlExpiresAt = parseSignedUploadExpiry(signed.token, nowDate);
  await spaceDb.client`
    update public.document_media
       set upload_url_expires_at = ${uploadUrlExpiresAt.toISOString()}::timestamptz
     where space_id = ${principal.spaceId}::uuid
       and id = ${mediaId}::uuid
       and status = 'pending'
       and deleted_at is null
  `;

  return {
    kind: "ok",
    value: {
      mediaId,
      storageKey,
      uploadUrl: signed.uploadUrl,
      token: signed.token,
      expiresAt: expiresAt.toISOString(),
    },
  };
}

async function finalizeReadyMediaRow(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  readyRow: typeof documentMedia.$inferSelect,
  input: MediaFinalizeInput,
  nowDate: Date,
  deduplicated: boolean,
): Promise<MediaServiceOutcome<MediaFinalizeResult>> {
  if (
    readyRow.expiresAt !== null &&
    readyRow.expiresAt.getTime() <= nowDate.getTime()
  ) {
    return {
      kind: "bad_request",
      message: "Unattached media reservation has expired",
    };
  }
  if (
    input.expectedSha256 !== undefined &&
    readyRow.contentHash !== input.expectedSha256
  ) {
    return {
      kind: "bad_request",
      message: "SHA-256 checksum does not match finalized media",
    };
  }

  if (input.documentId !== undefined) {
    const attachDocumentId = input.documentId;
    try {
      const linked = await withSpaceTransaction(
        spaceDb,
        sessionClaimsForPrincipal(principal),
        async (tx) => {
          await tx
            .insert(documentMediaLinks)
            .values({
              spaceId: principal.spaceId,
              mediaId: readyRow.id,
              documentId: attachDocumentId,
              snapshotId: input.snapshotId ?? null,
            })
            .onConflictDoNothing();
          const [refreshed] = await tx
            .select()
            .from(documentMedia)
            .where(
              and(
                eq(documentMedia.spaceId, principal.spaceId),
                eq(documentMedia.id, readyRow.id),
              ),
            )
            .limit(1);
          return refreshed ?? readyRow;
        },
      );
      return {
        kind: "ok",
        value: { media: toDocumentMedia(linked), deduplicated },
      };
    } catch (err) {
      const code = extractPgErrorCode(err);
      if (code === "P0002" || code === "23503") {
        return {
          kind: "not_found",
          message: "Target Document or Snapshot is unavailable",
        };
      }
      if (code === "54000") {
        return {
          kind: "bad_request",
          message: `Document media limit exceeded (max ${String(MAX_MEDIA_PER_DOCUMENT)} per Document)`,
        };
      }
      throw err;
    }
  }

  return {
    kind: "ok",
    value: { media: toDocumentMedia(readyRow), deduplicated },
  };
}

/** Verifies uploaded bytes, deduplicates per Space, links to target Document, and cleans orphans. */
export async function finalizeMediaUpload(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: MediaFinalizeInput,
  deps?: MediaStorageDeps,
): Promise<MediaServiceOutcome<MediaFinalizeResult>> {
  const config = resolveMediaStorageConfig(deps);
  if (config === null) {
    return {
      kind: "upstream_error",
      status: 503,
      message: "Document media storage is not configured",
    };
  }

  const nowDate = new Date((deps?.nowMs ?? Date.now)());

  const initial = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const [row] = await tx
        .select()
        .from(documentMedia)
        .where(
          and(
            eq(documentMedia.spaceId, principal.spaceId),
            eq(documentMedia.id, input.mediaId),
          ),
        )
        .limit(1);

      if (row === undefined) {
        return { kind: "not_found" as const };
      }

      if (row.deduplicatedToMediaId !== null) {
        const [winner] = await tx
          .select()
          .from(documentMedia)
          .where(
            and(
              eq(documentMedia.spaceId, principal.spaceId),
              eq(documentMedia.id, row.deduplicatedToMediaId),
              eq(documentMedia.status, "ready"),
              isNull(documentMedia.deletedAt),
            ),
          )
          .limit(1);
        return { kind: "dedup_repeat" as const, row, winner: winner ?? null };
      }

      return { kind: "loaded" as const, row };
    },
    { accessMode: "read only" },
  );

  if (initial.kind === "not_found") {
    return { kind: "not_found", message: "Document media not found" };
  }

  if (initial.kind === "dedup_repeat") {
    if (initial.winner === null) {
      return {
        kind: "not_found",
        message: "Document media is no longer available",
      };
    }
    return finalizeReadyMediaRow(
      spaceDb,
      principal,
      initial.winner,
      input,
      nowDate,
      true,
    );
  }

  const row = initial.row;

  if (row.status === "ready" && row.deletedAt === null) {
    return finalizeReadyMediaRow(
      spaceDb,
      principal,
      row,
      input,
      nowDate,
      false,
    );
  }

  if (row.deletedAt !== null) {
    return {
      kind: "bad_request",
      message: "Upload reservation was retired and cannot be finalized",
    };
  }

  if (row.expiresAt !== null && row.expiresAt.getTime() <= nowDate.getTime()) {
    await retirePendingMediaRow(
      spaceDb,
      principal,
      row.id,
      "expired_pending",
      nowDate,
    );
    return {
      kind: "bad_request",
      message: "Upload reservation has expired",
    };
  }

  if (
    row.pendingDocumentId !== null &&
    input.documentId !== undefined &&
    row.pendingDocumentId !== input.documentId
  ) {
    return {
      kind: "bad_request",
      message: "documentId does not match upload reservation",
    };
  }
  if (
    row.pendingSnapshotId !== null &&
    input.snapshotId !== undefined &&
    row.pendingSnapshotId !== input.snapshotId
  ) {
    return {
      kind: "bad_request",
      message: "snapshotId does not match upload reservation",
    };
  }

  const targetDocumentId = row.pendingDocumentId ?? input.documentId ?? null;
  const targetSnapshotId = row.pendingSnapshotId ?? input.snapshotId ?? null;

  const downloaded = await downloadStorageObjectBounded(
    config,
    row.storageKey,
    MAX_MEDIA_BYTES,
  );
  if (!downloaded.ok) {
    switch (downloaded.kind) {
      case "not_found":
        return { kind: "conflict", message: downloaded.message };
      case "upstream_error":
        return {
          kind: "upstream_error",
          status: downloaded.status,
          message: downloaded.message,
        };
      case "too_large":
        await retirePendingMediaRow(
          spaceDb,
          principal,
          row.id,
          "rejected",
          nowDate,
        );
        return { kind: "bad_request", message: downloaded.message };
      default: {
        const exhaustive: never = downloaded;
        return exhaustive;
      }
    }
  }

  const inspection = inspectImageBytes(downloaded.bytes);
  if (!inspection.ok) {
    await retirePendingMediaRow(
      spaceDb,
      principal,
      row.id,
      "rejected",
      nowDate,
    );
    return { kind: "bad_request", message: inspection.message };
  }

  const declaredMime: MediaMime = MediaMimeSchema.parse(row.mimeType);
  if (inspection.mimeType !== declaredMime) {
    await retirePendingMediaRow(
      spaceDb,
      principal,
      row.id,
      "rejected",
      nowDate,
    );
    return {
      kind: "bad_request",
      message: `Uploaded image format (${inspection.mimeType}) does not match declared MIME type (${declaredMime})`,
    };
  }

  const actualHash = createHash("sha256")
    .update(downloaded.bytes)
    .digest("hex");
  if (
    input.expectedSha256 !== undefined &&
    actualHash !== input.expectedSha256
  ) {
    await retirePendingMediaRow(
      spaceDb,
      principal,
      row.id,
      "rejected",
      nowDate,
    );
    return {
      kind: "bad_request",
      message: "Uploaded image SHA-256 checksum does not match expectedSha256",
    };
  }

  if (deps?.beforePublish !== undefined) {
    await deps.beforePublish();
  }

  type PublishResult =
    | {
        readonly kind: "ok";
        readonly value: MediaFinalizeResult;
      }
    | { readonly kind: "space_deleted" }
    | { readonly kind: "payment_required" }
    | { readonly kind: "expired" }
    | { readonly kind: "unattached_expired" }
    | { readonly kind: "retired" }
    | { readonly kind: "target_unavailable"; readonly message: string }
    | { readonly kind: "cap_exceeded"; readonly message: string };

  let publishOutcome: PublishResult;
  try {
    publishOutcome = await spaceDb.db.transaction(
      async (tx): Promise<PublishResult> => {
        const spaceState = await lockOwnedEntitledSpace(tx, principal);
        if (spaceState === "not_found") {
          return { kind: "space_deleted" };
        }
        if (spaceState === "payment_required") {
          return { kind: "payment_required" };
        }

        await tx.execute(
          sql`select pg_advisory_xact_lock(
            pg_catalog.hashtext(${`almetia:media:dedup:${principal.spaceId}`}),
            pg_catalog.hashtext(${actualHash})
          )`,
        );

        if (targetDocumentId !== null) {
          const docLock = await tx.execute<{
            readonly deleted_at: Date | null;
          }>(
            sql`select deleted_at from public.documents where space_id = ${principal.spaceId}::uuid and id = ${targetDocumentId}::uuid for update`,
          );
          const lockedDoc = docLock[0];
          if (lockedDoc === undefined || lockedDoc.deleted_at !== null) {
            return {
              kind: "target_unavailable",
              message: "Target Document is no longer available",
            };
          }
          if (targetSnapshotId !== null) {
            const snapLock = await tx.execute<{
              readonly deleted_at: Date | null;
            }>(
              sql`select deleted_at from public.document_snapshots where space_id = ${principal.spaceId}::uuid and document_id = ${targetDocumentId}::uuid and id = ${targetSnapshotId}::uuid for share`,
            );
            const lockedSnap = snapLock[0];
            if (lockedSnap === undefined || lockedSnap.deleted_at !== null) {
              return {
                kind: "target_unavailable",
                message: "Target Document Snapshot is no longer available",
              };
            }
          }
        }

        await tx.execute(
          sql`select id from public.document_media where space_id = ${principal.spaceId}::uuid and id = ${row.id}::uuid for update`,
        );
        const [current] = await tx
          .select()
          .from(documentMedia)
          .where(
            and(
              eq(documentMedia.spaceId, principal.spaceId),
              eq(documentMedia.id, row.id),
            ),
          )
          .limit(1);

        if (current === undefined) {
          return { kind: "space_deleted" };
        }
        if (current.status === "ready" && current.deletedAt === null) {
          if (
            current.expiresAt !== null &&
            current.expiresAt.getTime() <= nowDate.getTime()
          ) {
            return { kind: "unattached_expired" };
          }
          if (targetDocumentId !== null) {
            await tx
              .insert(documentMediaLinks)
              .values({
                spaceId: principal.spaceId,
                mediaId: current.id,
                documentId: targetDocumentId,
                snapshotId: targetSnapshotId,
              })
              .onConflictDoNothing();
            const [refreshedCurrent] = await tx
              .select()
              .from(documentMedia)
              .where(
                and(
                  eq(documentMedia.spaceId, principal.spaceId),
                  eq(documentMedia.id, current.id),
                ),
              )
              .limit(1);
            return {
              kind: "ok",
              value: {
                media: toDocumentMedia(refreshedCurrent ?? current),
                deduplicated: false,
              },
            };
          }
          return {
            kind: "ok",
            value: { media: toDocumentMedia(current), deduplicated: false },
          };
        }
        if (current.deduplicatedToMediaId !== null) {
          await tx.execute(
            sql`select id
                from public.document_media
                where space_id = ${principal.spaceId}::uuid
                  and id = ${current.deduplicatedToMediaId}::uuid
                for update`,
          );
          const [winner] = await tx
            .select()
            .from(documentMedia)
            .where(
              and(
                eq(documentMedia.spaceId, principal.spaceId),
                eq(documentMedia.id, current.deduplicatedToMediaId),
                eq(documentMedia.status, "ready"),
                isNull(documentMedia.deletedAt),
              ),
            )
            .limit(1);
          if (winner === undefined) {
            return { kind: "retired" };
          }
          if (
            winner.expiresAt !== null &&
            winner.expiresAt.getTime() <= nowDate.getTime()
          ) {
            return { kind: "unattached_expired" };
          }
          if (targetDocumentId !== null) {
            await tx
              .insert(documentMediaLinks)
              .values({
                spaceId: principal.spaceId,
                mediaId: winner.id,
                documentId: targetDocumentId,
                snapshotId: targetSnapshotId,
              })
              .onConflictDoNothing();
            const [refreshedWinner] = await tx
              .select()
              .from(documentMedia)
              .where(
                and(
                  eq(documentMedia.spaceId, principal.spaceId),
                  eq(documentMedia.id, winner.id),
                ),
              )
              .limit(1);
            return {
              kind: "ok",
              value: {
                media: toDocumentMedia(refreshedWinner ?? winner),
                deduplicated: true,
              },
            };
          }
          return {
            kind: "ok",
            value: { media: toDocumentMedia(winner), deduplicated: true },
          };
        }
        if (current.deletedAt !== null) {
          return { kind: "retired" };
        }
        if (
          current.expiresAt !== null &&
          current.expiresAt.getTime() <= nowDate.getTime()
        ) {
          return { kind: "expired" };
        }

        const lockedExisting = await tx.execute<{ readonly id: string }>(
          sql`select id
              from public.document_media
              where space_id = ${principal.spaceId}::uuid
                and content_hash = ${actualHash}
                and status = 'ready'
                and deleted_at is null
              limit 1
              for update`,
        );
        const existingId = lockedExisting[0]?.id;
        const [existingMatch] =
          existingId === undefined
            ? []
            : await tx
                .select()
                .from(documentMedia)
                .where(
                  and(
                    eq(documentMedia.spaceId, principal.spaceId),
                    eq(documentMedia.id, existingId),
                    eq(documentMedia.status, "ready"),
                    isNull(documentMedia.deletedAt),
                  ),
                )
                .limit(1);

        let canonicalWinner = existingMatch;
        if (
          canonicalWinner !== undefined &&
          canonicalWinner.expiresAt !== null &&
          canonicalWinner.expiresAt.getTime() <= nowDate.getTime()
        ) {
          const retiredUnattached = await tx
            .update(documentMedia)
            .set({
              deletedAt: nowDate,
              expiresAt: null,
              retirementReason: "expired_unattached",
            })
            .where(
              and(
                eq(documentMedia.spaceId, principal.spaceId),
                eq(documentMedia.id, canonicalWinner.id),
                isNull(documentMedia.deletedAt),
                isNotNull(documentMedia.expiresAt),
                lte(documentMedia.expiresAt, nowDate),
                sql`not exists (
                  select 1
                  from public.document_media_links l
                  where l.space_id = ${documentMedia.spaceId}
                    and l.media_id = ${documentMedia.id}
                )`,
              ),
            )
            .returning({ id: documentMedia.id });
          if (retiredUnattached.length > 0) {
            canonicalWinner = undefined;
          } else {
            const [reloaded] = await tx
              .select()
              .from(documentMedia)
              .where(
                and(
                  eq(documentMedia.spaceId, principal.spaceId),
                  eq(documentMedia.id, canonicalWinner.id),
                  eq(documentMedia.status, "ready"),
                  isNull(documentMedia.deletedAt),
                ),
              )
              .limit(1);
            canonicalWinner = reloaded;
          }
        }

        if (canonicalWinner !== undefined) {
          if (targetDocumentId !== null) {
            await tx
              .insert(documentMediaLinks)
              .values({
                spaceId: principal.spaceId,
                mediaId: canonicalWinner.id,
                documentId: targetDocumentId,
                snapshotId: targetSnapshotId,
              })
              .onConflictDoNothing();
          } else if (canonicalWinner.expiresAt !== null) {
            const refreshedExpiry = new Date(
              Math.max(
                canonicalWinner.expiresAt.getTime(),
                nowDate.getTime() + UNATTACHED_MEDIA_TTL_HOURS * 3_600_000,
              ),
            );
            await tx
              .update(documentMedia)
              .set({ expiresAt: refreshedExpiry })
              .where(
                and(
                  eq(documentMedia.spaceId, principal.spaceId),
                  eq(documentMedia.id, canonicalWinner.id),
                ),
              );
          }

          await tx
            .update(documentMedia)
            .set({
              deletedAt: nowDate,
              expiresAt: null,
              pendingDocumentId: null,
              pendingSnapshotId: null,
              deduplicatedToMediaId: canonicalWinner.id,
              retirementReason: "dedup_loser",
            })
            .where(
              and(
                eq(documentMedia.spaceId, principal.spaceId),
                eq(documentMedia.id, current.id),
              ),
            );

          const [refreshedWinner] = await tx
            .select()
            .from(documentMedia)
            .where(
              and(
                eq(documentMedia.spaceId, principal.spaceId),
                eq(documentMedia.id, canonicalWinner.id),
              ),
            )
            .limit(1);

          return {
            kind: "ok",
            value: {
              media: toDocumentMedia(refreshedWinner ?? canonicalWinner),
              deduplicated: true,
            },
          };
        }

        const unattachedExpiry =
          targetDocumentId === null
            ? new Date(
                nowDate.getTime() + UNATTACHED_MEDIA_TTL_HOURS * 3_600_000,
              )
            : null;

        const [published] = await tx
          .update(documentMedia)
          .set({
            status: "ready",
            contentHash: actualHash,
            mimeType: inspection.mimeType,
            byteSize: inspection.byteSize,
            width: inspection.width,
            height: inspection.height,
            expiresAt: unattachedExpiry,
            pendingDocumentId: null,
            pendingSnapshotId: null,
          })
          .where(
            and(
              eq(documentMedia.spaceId, principal.spaceId),
              eq(documentMedia.id, current.id),
            ),
          )
          .returning();

        if (published === undefined) {
          return { kind: "space_deleted" };
        }

        if (targetDocumentId !== null) {
          await tx
            .insert(documentMediaLinks)
            .values({
              spaceId: principal.spaceId,
              mediaId: published.id,
              documentId: targetDocumentId,
              snapshotId: targetSnapshotId,
            })
            .onConflictDoNothing();
        }

        return {
          kind: "ok",
          value: { media: toDocumentMedia(published), deduplicated: false },
        };
      },
    );
  } catch (err) {
    const code = extractPgErrorCode(err);
    if (code === "54000") {
      publishOutcome = {
        kind: "cap_exceeded",
        message: `Document media limit exceeded (max ${String(MAX_MEDIA_PER_DOCUMENT)} per Document)`,
      };
    } else if (code === "P0002" || code === "23503") {
      publishOutcome = {
        kind: "target_unavailable",
        message: "Target Document or Snapshot is no longer available",
      };
    } else {
      throw err;
    }
  }

  switch (publishOutcome.kind) {
    case "ok":
      return { kind: "ok", value: publishOutcome.value };
    case "space_deleted":
      await enqueueSpaceDeletedOrphan(
        spaceDb,
        config,
        principal.spaceId,
        row.id,
        row.storageKey,
        nowDate,
      );
      return {
        kind: "not_found",
        message: "Space or upload reservation no longer exists",
      };
    case "payment_required":
      return {
        kind: "payment_required",
        message:
          "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to resume writes.",
      };
    case "expired":
      await retirePendingMediaRow(
        spaceDb,
        principal,
        row.id,
        "expired_pending",
        nowDate,
      );
      return {
        kind: "bad_request",
        message: "Upload reservation has expired",
      };
    case "unattached_expired":
      return {
        kind: "bad_request",
        message: "Unattached media reservation has expired",
      };
    case "retired":
      return {
        kind: "bad_request",
        message: "Upload reservation was retired and cannot be finalized",
      };
    case "target_unavailable":
      await retirePendingMediaRow(
        spaceDb,
        principal,
        row.id,
        "rejected",
        nowDate,
      );
      return { kind: "not_found", message: publishOutcome.message };
    case "cap_exceeded":
      await retirePendingMediaRow(
        spaceDb,
        principal,
        row.id,
        "rejected",
        nowDate,
      );
      return { kind: "bad_request", message: publishOutcome.message };
    default: {
      const exhaustive: never = publishOutcome;
      return exhaustive;
    }
  }
}

/** Resolves visible ready Document Media IDs into 600s signed download URLs under Space or source:read Agent Grant RLS. */
export async function resolveMediaUrls(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: MediaResolveInput,
  deps?: MediaStorageDeps,
): Promise<MediaServiceOutcome<MediaResolveResult>> {
  const config = resolveMediaStorageConfig(deps);
  if (config === null) {
    return {
      kind: "upstream_error",
      status: 503,
      message: "Document media storage is not configured",
    };
  }

  if (
    principal.grantId !== undefined &&
    !(
      principal.grantOperations?.includes("source:read") === true &&
      principalHasScope(principal, "source:read")
    )
  ) {
    return {
      kind: "forbidden",
      message: "Agent Grant requires source:read to resolve Document Media",
    };
  }

  const nowDate = new Date((deps?.nowMs ?? Date.now)());
  const requestedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of input.mediaIds) {
    const normalized = id.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      requestedIds.push(normalized);
    }
  }

  const visibleRows = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    (tx) =>
      tx
        .select()
        .from(documentMedia)
        .where(
          and(
            eq(documentMedia.spaceId, principal.spaceId),
            inArray(documentMedia.id, requestedIds),
            eq(documentMedia.status, "ready"),
            isNull(documentMedia.deletedAt),
            or(
              isNull(documentMedia.expiresAt),
              gt(documentMedia.expiresAt, nowDate),
            ),
          ),
        ),
    { accessMode: "read only" },
  );

  if (visibleRows.length === 0) {
    return { kind: "ok", value: { items: [] } };
  }

  const byId = new Map(
    visibleRows.map((row) => [row.id.toLowerCase(), row] as const),
  );
  const orderedRows: (typeof documentMedia.$inferSelect)[] = [];
  for (const id of requestedIds) {
    const match = byId.get(id);
    if (match !== undefined) {
      orderedRows.push(match);
    }
  }

  const signed = await createSignedReadUrls(
    config,
    orderedRows.map((row) => row.storageKey),
    SIGNED_MEDIA_URL_TTL_SECONDS,
  );
  if (!signed.ok) {
    return {
      kind: "upstream_error",
      status: signed.status,
      message: signed.message,
    };
  }

  const expiresAtIso = new Date(
    nowDate.getTime() + SIGNED_MEDIA_URL_TTL_SECONDS * 1000,
  ).toISOString();

  const items: ResolvedMediaItem[] = [];
  for (const row of orderedRows) {
    const signedUrl = signed.urlsByKey.get(row.storageKey);
    if (
      signedUrl === undefined ||
      row.contentHash === null ||
      row.width === null ||
      row.height === null
    ) {
      return {
        kind: "upstream_error",
        status: 502,
        message: `Document media ${row.id} is incomplete`,
      };
    }
    items.push({
      mediaId: row.id,
      mimeType: MediaMimeSchema.parse(row.mimeType),
      byteSize: row.byteSize,
      width: row.width,
      height: row.height,
      contentHash: row.contentHash,
      url: signedUrl,
      expiresAt: expiresAtIso,
    });
  }

  return { kind: "ok", value: { items } };
}
