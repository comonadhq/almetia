import { createHash } from "node:crypto";
import { escapeMarkdownImageDestination } from "@almetia/connectors";
import {
  type AlmetiaDb,
  bootSpaceDb,
  captureEvents,
  documentMedia,
  documentMediaLinks,
  documents,
  documentSnapshots,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  AiService,
  embedTextsWithFallback,
  enrichDocument,
  FakeAiLayer,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  chunkMarkdown,
  claimSnapshotMediaRehost,
  createGuardedRenderedFallbackFromEnv,
  EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
  embedDocumentTitleCandidates,
  extractHtmlImageUrls,
  extractMarkdownImageUrls,
  extractUrl,
  type FetchSettled,
  IngestionError,
  isPlaceholderDocumentTitle,
  makeDefaultWebFetchLayer,
  markSnapshotMediaRehostDispatched,
  type RehostStorageClient,
  repairLatestSnapshotChunks,
  replaceDocumentSnapshotChunks,
  rewriteMarkdownImageUrls,
  sanitize,
  stageEmbeddedMediaForBatch,
  stripUnresolvedEmbeddedImagePlaceholders,
  TITLE_SOURCE_EXTRACTED,
  titleEmbeddingUpdate,
  type WebFetchService,
} from "@almetia/domain-ingestion";
import {
  DB_QUEUE_CONCURRENCY_LIMIT,
  DB_QUEUE_NAME,
  dispatchJobResult,
  JOB_SCHEMAS,
  type JobTransport,
  selectTransport,
} from "@almetia/jobs";
import { logError, logInfo, logWarn } from "@almetia/logger";
import {
  formatMediaRef,
  GrantScopeKindSchema,
  MAX_MEDIA_PER_DOCUMENT,
  SnapshotMediaRehostStateSchema,
} from "@almetia/schemas";
import { queue, schedules, schemaTask } from "@trigger.dev/sdk/v3";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Cause, Effect, Exit, type Layer, Option } from "effect";
import { z } from "zod";

export const almetiaDbQueue = queue({
  name: DB_QUEUE_NAME,
  concurrencyLimit: DB_QUEUE_CONCURRENCY_LIMIT,
});

function resolveAiLayer() {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (apiKey !== undefined && apiKey.trim().length > 0) {
    return makeGatewayAiLayer({ apiKey });
  }
  return FakeAiLayer;
}

export async function runCacheAndEnrichPipeline(
  rawUrl: string,
  options?: {
    readonly webFetchLayer?: Layer.Layer<WebFetchService>;
    readonly aiLayer?: ReturnType<typeof resolveAiLayer>;
  },
) {
  const extracted = await Effect.runPromise(
    Effect.provide(
      extractUrl(rawUrl),
      options?.webFetchLayer ??
        makeDefaultWebFetchLayer(createGuardedRenderedFallbackFromEnv()),
    ),
  );
  const chunks = chunkMarkdown(extracted.markdown);
  const aiLayer = options?.aiLayer ?? resolveAiLayer();
  const enrichment = await Effect.runPromise(
    Effect.provide(
      enrichDocument({ title: extracted.title, markdown: extracted.markdown }),
      aiLayer,
    ),
  );
  const embeddings = await Effect.runPromise(
    Effect.provide(
      Effect.flatMap(AiService, (svc) =>
        svc.embedTexts(chunks.map((c) => c.content)),
      ),
      aiLayer,
    ),
  );
  return { extracted, chunks, enrichment, embeddings };
}

export interface CacheDocumentPayload {
  readonly spaceId: string;
  readonly documentId: string;
}

interface AgentCaptureClaim {
  readonly captureEventId: string;
  readonly claimToken: string;
}

export async function lockAgentCapture(
  tx: AlmetiaDb,
  claim: AgentCaptureClaim,
) {
  const [row] = await tx.execute(sql`
    select public.lock_capture_grant(${claim.captureEventId}::uuid, ${claim.claimToken}::uuid) as scope
  `);
  return GrantScopeKindSchema.nullable().parse(row?.scope);
}

export interface CacheDocumentDeps {
  readonly spaceDb: SpaceDb;
  readonly webFetchLayer?: Layer.Layer<WebFetchService>;
  readonly aiLayer?: Layer.Layer<AiService>;
  readonly jobTransport?: JobTransport;
  readonly mediaStorage?: RehostStorageClient | null | undefined;
}

async function syncLinkedCaptureEvents(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  outcome:
    | { readonly kind: "completed" }
    | {
        readonly kind: "failed";
        readonly errorCode: string;
        readonly errorMessage: string;
      },
): Promise<void> {
  const linked = await tx
    .select({
      id: captureEvents.id,
      grantId: captureEvents.grantId,
      claimToken: captureEvents.claimToken,
      resolvedToInbox: captureEvents.resolvedToInbox,
    })
    .from(captureEvents)
    .where(
      and(
        eq(captureEvents.spaceId, spaceId),
        eq(captureEvents.resultDocumentId, documentId),
        eq(captureEvents.state, "processing"),
        isNotNull(captureEvents.claimToken),
      ),
    );

  for (const row of linked) {
    if (row.claimToken === null) continue;
    const inactive =
      row.grantId !== null &&
      (await lockAgentCapture(tx, {
        captureEventId: row.id,
        claimToken: row.claimToken,
      })) === null;
    const result = inactive
      ? {
          kind: "failed" as const,
          errorCode: "grant_inactive",
          errorMessage: "This connection can no longer save here",
        }
      : outcome;
    if (result.kind === "completed") {
      await tx.execute(sql`
        select id from public.complete_capture_event(
          ${spaceId}::uuid,
          ${row.id}::uuid,
          ${row.claimToken}::uuid,
          ${documentId}::uuid,
          null::uuid,
          null::uuid,
          ${row.resolvedToInbox}::boolean,
          false::boolean
        )
      `);
    } else {
      await tx.execute(sql`
        select id from public.fail_capture_event(
          ${spaceId}::uuid,
          ${row.id}::uuid,
          ${row.claimToken}::uuid,
          ${result.errorCode}::text,
          ${result.errorMessage}::text,
          ${row.resolvedToInbox}::boolean,
          false::boolean
        )
      `);
    }
  }
}

async function lookupSpaceOwnerId(
  spaceDb: SpaceDb,
  spaceId: string,
): Promise<string | null> {
  const rows = await spaceDb.client<{ readonly owner_id: string }[]>`
    select owner_id from public.spaces where id = ${spaceId} limit 1
  `;
  return rows[0]?.owner_id ?? null;
}

async function findLatestSnapshotId(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<string> {
  const latestSnaps = await tx
    .select({ id: documentSnapshots.id })
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        eq(documentSnapshots.documentId, documentId),
        isNull(documentSnapshots.deletedAt),
      ),
    )
    .orderBy(desc(documentSnapshots.capturedAt))
    .limit(1);
  return latestSnaps[0]?.id ?? "";
}

const PlainRecordSchema = z.record(z.string(), z.unknown());

function parseMetadataRecord(value: unknown): Record<string, unknown> {
  const parsed = PlainRecordSchema.safeParse(value);
  return parsed.success ? { ...parsed.data } : {};
}

function hasAttachedTranscript(metadata: unknown): boolean {
  return parseMetadataRecord(metadata).hasTranscript === true;
}

async function resolveStaleOutcome(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  fallbackAttempts: number,
): Promise<FetchSettled> {
  const currentRows = await tx
    .select({
      fetchStatus: documents.fetchStatus,
      fetchError: documents.fetchError,
      fetchAttempts: documents.fetchAttempts,
    })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  const current = currentRows[0];
  if (current?.fetchStatus === "ready") {
    const snapshotId = await findLatestSnapshotId(tx, spaceId, documentId);
    return {
      status: "ready",
      documentId,
      snapshotId,
    };
  }
  return {
    status: "failed",
    documentId,
    error: "stale_attempt",
    attempts: current?.fetchAttempts ?? fallbackAttempts,
  };
}

type ClaimResult =
  | { readonly kind: "missing" }
  | {
      readonly kind: "already_ready";
      readonly snapshotId: string;
      readonly needsRehostDispatchRecovery: boolean;
    }
  | { readonly kind: "already_fetching"; readonly attempts: number }
  | { readonly kind: "already_blocked"; readonly attempts: number }
  | {
      readonly kind: "already_failed";
      readonly error: string;
      readonly attempts: number;
    }
  | { readonly kind: "missing_url"; readonly attempts: number }
  | {
      readonly kind: "claimed";
      readonly title: string;
      readonly author: string | null;
      readonly canonicalUrl: string;
      readonly attempts: number;
    };

function formatFetchError(err: IngestionError | undefined): string {
  if (err === undefined) return "fetch_failed";
  const code = err.code;
  if (
    code === "blocked_target" ||
    code === "body_too_large" ||
    code === "too_many_redirects" ||
    code === "invalid_redirect"
  ) {
    return code;
  }
  const detail = code !== undefined ? `${code}: ${err.message}` : err.message;
  return detail.slice(0, 500);
}

function hasPendingRehostDispatch(
  metadata: unknown,
  snapshotId: string,
): boolean {
  if (snapshotId.length === 0) return false;
  const record = parseMetadataRecord(metadata);
  const parsedState = SnapshotMediaRehostStateSchema.safeParse(
    record.mediaRehost,
  );
  if (parsedState.success) {
    return (
      parsedState.data.status === "queued" &&
      !parsedState.data.dispatchConfirmed
    );
  }
  return (
    record.rehostDispatchPending === true &&
    (record.mediaRehost === undefined || record.mediaRehost === null)
  );
}

export async function dispatchSnapshotMediaRehostBestEffort(
  deps: CacheDocumentDeps,
  spaceId: string,
  documentId: string,
  snapshotId: string,
): Promise<void> {
  if (deps.jobTransport === undefined || snapshotId.length === 0) return;
  const rehostClaim = await claimSnapshotMediaRehost(deps.spaceDb, {
    spaceId,
    documentId,
    snapshotId,
  }).catch(() => null);
  if (rehostClaim !== null && rehostClaim.claimed) {
    const dispatchOutcome = await dispatchJobResult(
      deps.jobTransport,
      "document.rehost_media",
      {
        spaceId,
        documentId,
        snapshotId,
        claimToken: rehostClaim.claimToken,
      },
      { retryNonce: rehostClaim.claimToken },
    );
    if (dispatchOutcome.ok) {
      await markSnapshotMediaRehostDispatched(deps.spaceDb, {
        spaceId,
        documentId,
        claimToken: rehostClaim.claimToken,
      }).catch(() => undefined);
    }
  }
}

export async function executeCacheDocumentUrl(
  payload: CacheDocumentPayload,
  deps: CacheDocumentDeps,
  agentClaim?: AgentCaptureClaim,
): Promise<FetchSettled> {
  const ownerId = await lookupSpaceOwnerId(deps.spaceDb, payload.spaceId);
  if (ownerId === null) {
    return {
      status: "failed",
      documentId: payload.documentId,
      error: "space_not_found",
      attempts: 0,
    };
  }

  const claim = await withSpaceTransaction<ClaimResult>(
    deps.spaceDb,
    { userId: ownerId, role: "authenticated" },
    async (tx) => {
      if (agentClaim && (await lockAgentCapture(tx, agentClaim)) === null)
        return { kind: "already_failed", error: "grant_inactive", attempts: 0 };
      const claimedRows = await tx
        .update(documents)
        .set({
          fetchStatus: "fetching",
          fetchError: null,
          fetchAttempts: sql`${documents.fetchAttempts} + 1`,
        })
        .where(
          and(
            eq(documents.spaceId, payload.spaceId),
            eq(documents.id, payload.documentId),
            inArray(documents.kind, ["web", "video"]),
            eq(documents.fetchStatus, "pending"),
            or(
              isNull(documents.fetchError),
              ne(documents.fetchError, "blocked_target"),
            ),
            isNotNull(documents.canonicalUrl),
            sql`btrim(${documents.canonicalUrl}) <> ''`,
            isNull(documents.deletedAt),
          ),
        )
        .returning({
          title: documents.title,
          author: documents.author,
          canonicalUrl: documents.canonicalUrl,
          fetchAttempts: documents.fetchAttempts,
        });

      const claimed = claimedRows[0];
      if (claimed !== undefined && claimed.canonicalUrl !== null) {
        return {
          kind: "claimed",
          title: claimed.title,
          author: claimed.author,
          canonicalUrl: claimed.canonicalUrl,
          attempts: claimed.fetchAttempts,
        };
      }

      const existingRows = await tx
        .select({
          id: documents.id,
          canonicalUrl: documents.canonicalUrl,
          fetchStatus: documents.fetchStatus,
          fetchError: documents.fetchError,
          fetchAttempts: documents.fetchAttempts,
          metadata: documents.metadata,
        })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, payload.spaceId),
            eq(documents.id, payload.documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);

      const doc = existingRows[0];
      if (doc === undefined) {
        return { kind: "missing" };
      }

      if (doc.fetchStatus === "ready") {
        const snapshotId = await findLatestSnapshotId(
          tx,
          payload.spaceId,
          payload.documentId,
        );
        return {
          kind: "already_ready",
          snapshotId,
          needsRehostDispatchRecovery: hasPendingRehostDispatch(
            doc.metadata,
            snapshotId,
          ),
        };
      }

      if (doc.fetchStatus === "fetching") {
        return { kind: "already_fetching", attempts: doc.fetchAttempts };
      }

      if (doc.fetchError === "blocked_target") {
        return { kind: "already_blocked", attempts: doc.fetchAttempts };
      }

      if (doc.fetchStatus === "failed") {
        return {
          kind: "already_failed",
          error: doc.fetchError ?? "fetch_failed",
          attempts: doc.fetchAttempts,
        };
      }

      if (doc.canonicalUrl === null || doc.canonicalUrl.trim().length === 0) {
        if (hasAttachedTranscript(doc.metadata)) {
          const snapshotId = await findLatestSnapshotId(
            tx,
            payload.spaceId,
            payload.documentId,
          );
          if (snapshotId.length > 0) {
            const readyRows = await tx
              .update(documents)
              .set({
                fetchStatus: "ready",
                fetchError: null,
              })
              .where(
                and(
                  eq(documents.spaceId, payload.spaceId),
                  eq(documents.id, payload.documentId),
                  eq(documents.fetchStatus, "pending"),
                  isNull(documents.deletedAt),
                ),
              )
              .returning({ id: documents.id });
            if (readyRows[0] !== undefined) {
              await syncLinkedCaptureEvents(
                tx,
                payload.spaceId,
                payload.documentId,
                { kind: "completed" },
              );
              return {
                kind: "already_ready",
                snapshotId,
                needsRehostDispatchRecovery: hasPendingRehostDispatch(
                  doc.metadata,
                  snapshotId,
                ),
              };
            }
          }
        }
        const updated = await tx
          .update(documents)
          .set({
            fetchStatus: "failed",
            fetchError: "missing_url",
            fetchAttempts: sql`${documents.fetchAttempts} + 1`,
          })
          .where(
            and(
              eq(documents.spaceId, payload.spaceId),
              eq(documents.id, payload.documentId),
              eq(documents.fetchStatus, "pending"),
              isNull(documents.deletedAt),
            ),
          )
          .returning({ fetchAttempts: documents.fetchAttempts });
        if (updated[0] === undefined) {
          return { kind: "already_fetching", attempts: doc.fetchAttempts };
        }
        return {
          kind: "missing_url",
          attempts: updated[0].fetchAttempts,
        };
      }

      return { kind: "already_fetching", attempts: doc.fetchAttempts };
    },
  );

  switch (claim.kind) {
    case "missing":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: "document_not_found",
        attempts: 0,
      };
    case "already_ready":
      if (claim.needsRehostDispatchRecovery) {
        await dispatchSnapshotMediaRehostBestEffort(
          deps,
          payload.spaceId,
          payload.documentId,
          claim.snapshotId,
        );
      }
      return {
        status: "ready",
        documentId: payload.documentId,
        snapshotId: claim.snapshotId,
      };
    case "already_fetching":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: "already_fetching",
        attempts: claim.attempts,
      };
    case "already_blocked":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: "blocked_target",
        attempts: claim.attempts,
      };
    case "already_failed":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: claim.error,
        attempts: claim.attempts,
      };
    case "missing_url":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: "missing_url",
        attempts: claim.attempts,
      };
    case "claimed":
      break;
    default: {
      const unhandled: never = claim;
      return unhandled;
    }
  }

  const inactive = new Error("Capture permission ended");
  const checkPermission = async (tx: AlmetiaDb) => {
    if (agentClaim && (await lockAgentCapture(tx, agentClaim)) === null)
      throw inactive;
  };
  const markInactive = async (error: unknown) => {
    if (error !== inactive) throw error;
    return withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({ fetchStatus: "failed", fetchError: "grant_inactive" })
          .where(
            and(
              eq(documents.spaceId, payload.spaceId),
              eq(documents.id, payload.documentId),
              eq(documents.fetchStatus, "fetching"),
              eq(documents.fetchAttempts, claim.attempts),
              isNull(documents.deletedAt),
            ),
          );
        return {
          outcome: {
            status: "failed",
            documentId: payload.documentId,
            error: "grant_inactive",
            attempts: claim.attempts,
          },
          committed: false,
          hasRehostableMedia: false,
        } as const;
      },
    );
  };
  const exit = await Effect.runPromiseExit(
    Effect.provide(
      extractUrl(claim.canonicalUrl),
      deps.webFetchLayer ??
        makeDefaultWebFetchLayer(createGuardedRenderedFallbackFromEnv()),
    ),
  );

  if (Exit.isFailure(exit)) {
    const failure = Option.getOrUndefined(Cause.failureOption(exit.cause));
    const fetchError = formatFetchError(
      failure instanceof IngestionError ? failure : undefined,
    );
    const settledFailure = await withSpaceTransaction<{
      readonly outcome: FetchSettled;
      readonly committed: boolean;
    }>(deps.spaceDb, { userId: ownerId, role: "authenticated" }, async (tx) => {
      await checkPermission(tx);
      const currentRows = await tx
        .select({
          id: documents.id,
          metadata: documents.metadata,
        })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, payload.spaceId),
            eq(documents.id, payload.documentId),
            eq(documents.fetchStatus, "fetching"),
            eq(documents.fetchAttempts, claim.attempts),
            isNull(documents.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      const current = currentRows[0];
      if (current === undefined) {
        return {
          outcome: await resolveStaleOutcome(
            tx,
            payload.spaceId,
            payload.documentId,
            claim.attempts,
          ),
          committed: false,
        };
      }

      if (hasAttachedTranscript(current.metadata)) {
        const existingSnapId = await findLatestSnapshotId(
          tx,
          payload.spaceId,
          payload.documentId,
        );
        if (existingSnapId.length > 0) {
          await tx
            .update(documents)
            .set({
              fetchStatus: "ready",
              fetchError: null,
            })
            .where(
              and(
                eq(documents.spaceId, payload.spaceId),
                eq(documents.id, payload.documentId),
                eq(documents.fetchStatus, "fetching"),
                eq(documents.fetchAttempts, claim.attempts),
                isNull(documents.deletedAt),
              ),
            );
          await checkPermission(tx);
          await syncLinkedCaptureEvents(
            tx,
            payload.spaceId,
            payload.documentId,
            { kind: "completed" },
          );
          return {
            outcome: {
              status: "ready",
              documentId: payload.documentId,
              snapshotId: existingSnapId,
            },
            committed: true,
          };
        }
      }

      const failedRows = await tx
        .update(documents)
        .set({
          fetchStatus: "failed",
          fetchError,
        })
        .where(
          and(
            eq(documents.spaceId, payload.spaceId),
            eq(documents.id, payload.documentId),
            eq(documents.fetchStatus, "fetching"),
            eq(documents.fetchAttempts, claim.attempts),
            isNull(documents.deletedAt),
          ),
        )
        .returning({ id: documents.id });
      if (failedRows[0] === undefined) {
        return {
          outcome: await resolveStaleOutcome(
            tx,
            payload.spaceId,
            payload.documentId,
            claim.attempts,
          ),
          committed: false,
        };
      }
      const errorCode = fetchError.split(":")[0]?.trim() || fetchError;
      await checkPermission(tx);
      await syncLinkedCaptureEvents(tx, payload.spaceId, payload.documentId, {
        kind: "failed",
        errorCode,
        errorMessage: fetchError,
      });
      return {
        outcome: {
          status: "failed",
          documentId: payload.documentId,
          error: fetchError,
          attempts: claim.attempts,
        },
        committed: true,
      };
    }).catch(markInactive);
    if (settledFailure.committed && settledFailure.outcome.status === "ready") {
      logInfo("task.document.cache_url.ready", {
        spaceId: payload.spaceId,
        documentId: payload.documentId,
        snapshotId: settledFailure.outcome.snapshotId,
        attempts: claim.attempts,
        preservedTranscriptOnFetchError: fetchError,
      });
    } else if (
      settledFailure.committed &&
      settledFailure.outcome.status === "failed"
    ) {
      logError("task.document.cache_url.failed", {
        spaceId: payload.spaceId,
        documentId: payload.documentId,
        attempts: claim.attempts,
        error: fetchError,
      });
    }
    return settledFailure.outcome;
  }

  const extracted = exit.value;
  let stagedMarkdown = extracted.markdown;
  let stagedContentHash = extracted.contentHash;
  const stagedMediaLinks: {
    readonly mediaId: string;
    readonly contentHash: string;
  }[] = [];

  if (
    extracted.embeddedMedia !== undefined &&
    extracted.embeddedMedia.length > 0
  ) {
    const existingLinked = await withSpaceTransaction<{
      readonly mediaIds: ReadonlySet<string>;
      readonly mediaIdByHash: ReadonlyMap<string, string>;
    }>(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      async (tx) => {
        const rows = await tx
          .selectDistinct({
            mediaId: documentMediaLinks.mediaId,
            contentHash: documentMedia.contentHash,
          })
          .from(documentMediaLinks)
          .leftJoin(
            documentMedia,
            and(
              eq(documentMedia.spaceId, documentMediaLinks.spaceId),
              eq(documentMedia.id, documentMediaLinks.mediaId),
              eq(documentMedia.status, "ready"),
              isNull(documentMedia.deletedAt),
              or(
                isNull(documentMedia.expiresAt),
                sql`${documentMedia.expiresAt} > now()`,
              ),
            ),
          )
          .where(
            and(
              eq(documentMediaLinks.spaceId, payload.spaceId),
              eq(documentMediaLinks.documentId, payload.documentId),
            ),
          );
        const mediaIds = new Set<string>();
        const mediaIdByHash = new Map<string, string>();
        for (const row of rows) {
          mediaIds.add(row.mediaId);
          if (row.contentHash !== null && !mediaIdByHash.has(row.contentHash)) {
            mediaIdByHash.set(row.contentHash, row.mediaId);
          }
        }
        return { mediaIds, mediaIdByHash };
      },
      { accessMode: "read only" },
    );

    const rewrites = new Map<string, string>();
    const hashByMediaId = new Map<string, string>();
    const assetsToStage: (typeof extracted.embeddedMedia)[number][] = [];
    const stagedAssetHashes: string[] = [];
    const plannedNewHashes = new Set<string>();
    let remainingNewMediaSlots = Math.max(
      0,
      MAX_MEDIA_PER_DOCUMENT - existingLinked.mediaIds.size,
    );

    for (const asset of extracted.embeddedMedia) {
      const hash = createHash("sha256").update(asset.bytes).digest("hex");
      const alreadyLinkedMediaId = existingLinked.mediaIdByHash.get(hash);
      if (alreadyLinkedMediaId !== undefined) {
        rewrites.set(
          asset.placeholderUri,
          formatMediaRef(alreadyLinkedMediaId),
        );
        hashByMediaId.set(alreadyLinkedMediaId, hash);
        continue;
      }
      if (plannedNewHashes.has(hash)) {
        assetsToStage.push(asset);
        stagedAssetHashes.push(hash);
        continue;
      }
      if (remainingNewMediaSlots > 0) {
        plannedNewHashes.add(hash);
        remainingNewMediaSlots -= 1;
        assetsToStage.push(asset);
        stagedAssetHashes.push(hash);
      }
    }

    if (assetsToStage.length > 0) {
      const stageOutcome = await stageEmbeddedMediaForBatch(deps.spaceDb, {
        spaceId: payload.spaceId,
        assets: assetsToStage,
        storage: deps.mediaStorage,
      });
      if (stageOutcome.kind === "ok") {
        for (let idx = 0; idx < assetsToStage.length; idx += 1) {
          const asset = assetsToStage[idx];
          const hash = stagedAssetHashes[idx];
          if (asset === undefined || hash === undefined) continue;
          const mediaId = stageOutcome.staged.mediaIdByContentHash.get(hash);
          if (mediaId !== undefined) {
            rewrites.set(asset.placeholderUri, formatMediaRef(mediaId));
            hashByMediaId.set(mediaId, hash);
          }
        }
      }
    }

    const rewritten =
      rewrites.size > 0
        ? rewriteMarkdownImageUrls(stagedMarkdown, rewrites, {
            includeSchemes: EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
          })
        : stagedMarkdown;
    stagedMarkdown = stripUnresolvedEmbeddedImagePlaceholders(rewritten);
    for (const [mediaId, contentHash] of hashByMediaId.entries()) {
      if (stagedMarkdown.includes(formatMediaRef(mediaId))) {
        stagedMediaLinks.push({ mediaId, contentHash });
      }
    }
  } else if (
    EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES.some((scheme) =>
      stagedMarkdown.toLowerCase().includes(scheme),
    )
  ) {
    stagedMarkdown = stripUnresolvedEmbeddedImagePlaceholders(stagedMarkdown);
  }
  if (stagedMarkdown !== extracted.markdown) {
    stagedContentHash = createHash("sha256")
      .update(stagedMarkdown, "utf8")
      .digest("hex");
  }

  const sanitizedHtml = sanitize(extracted.sanitizedHtml);
  const extractedChunks = chunkMarkdown(stagedMarkdown);
  const chunkEmbeddings = await embedTextsWithFallback(
    extractedChunks.map((chunk) => chunk.content),
    { aiLayer: deps.aiLayer },
  );
  const expectedAuthor = claim.author ?? extracted.author;
  const titleCandidates = await embedDocumentTitleCandidates(
    (texts) => embedTextsWithFallback(texts, { aiLayer: deps.aiLayer }),
    [
      { title: extracted.title, author: expectedAuthor },
      { title: claim.title, author: expectedAuthor },
    ],
  );

  const settledReady = await withSpaceTransaction<{
    readonly outcome: FetchSettled;
    readonly committed: boolean;
    readonly hasRehostableMedia: boolean;
  }>(deps.spaceDb, { userId: ownerId, role: "authenticated" }, async (tx) => {
    await checkPermission(tx);
    const currentDocRows = await tx
      .select({
        title: documents.title,
        author: documents.author,
        metadata: documents.metadata,
        kind: documents.kind,
      })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, payload.spaceId),
          eq(documents.id, payload.documentId),
          eq(documents.fetchStatus, "fetching"),
          eq(documents.fetchAttempts, claim.attempts),
          isNull(documents.deletedAt),
        ),
      )
      .for("update")
      .limit(1);

    const currentDoc = currentDocRows[0];
    if (currentDoc === undefined) {
      return {
        outcome: await resolveStaleOutcome(
          tx,
          payload.spaceId,
          payload.documentId,
          claim.attempts,
        ),
        committed: false,
        hasRehostableMedia: false,
      };
    }

    const existingMetadata = parseMetadataRecord(currentDoc.metadata);
    const titleDecision = isPlaceholderDocumentTitle({
      title: currentDoc.title,
      canonicalUrl: claim.canonicalUrl,
      documentKind: extracted.documentKind,
      extractedTitle: extracted.title,
      titleSource: existingMetadata.titleSource,
    });
    const nextTitle =
      titleDecision.kind === "replace" ? titleDecision.title : currentDoc.title;

    const existingHasTranscript =
      extracted.documentKind === "video" &&
      existingMetadata.hasTranscript === true;
    const mergedMetadata =
      extracted.metadata !== undefined
        ? {
            ...existingMetadata,
            ...extracted.metadata,
            ...(existingHasTranscript
              ? {
                  hasTranscript: true,
                  ...(existingMetadata.transcriptSource !== undefined
                    ? { transcriptSource: existingMetadata.transcriptSource }
                    : {}),
                  ...(existingMetadata.transcriptFormat !== undefined
                    ? { transcriptFormat: existingMetadata.transcriptFormat }
                    : {}),
                  ...(existingMetadata.transcriptAttachedAt !== undefined
                    ? {
                        transcriptAttachedAt:
                          existingMetadata.transcriptAttachedAt,
                      }
                    : {}),
                }
              : {}),
          }
        : undefined;
    let snapshotMarkdown = stagedMarkdown;
    let snapshotContentHash = stagedContentHash;
    let prependedFeedMediaCount = 0;
    if (!existingHasTranscript) {
      const parsedFeedMedia = z
        .array(z.string().url())
        .max(10)
        .safeParse(existingMetadata.feedMediaUrls);
      if (parsedFeedMedia.success) {
        const existingImageUrls = new Set<string>(
          extractMarkdownImageUrls(snapshotMarkdown),
        );
        const missingFeedUrls: string[] = [];
        for (const url of parsedFeedMedia.data) {
          if (!url.startsWith("https://") && !url.startsWith("http://")) {
            continue;
          }
          if (existingImageUrls.has(url)) {
            continue;
          }
          existingImageUrls.add(url);
          missingFeedUrls.push(escapeMarkdownImageDestination(url));
        }
        if (missingFeedUrls.length > 0) {
          const prefix = missingFeedUrls
            .map((escapedUrl) => `![](${escapedUrl})`)
            .join("\n\n");
          snapshotMarkdown =
            snapshotMarkdown.length > 0
              ? `${prefix}\n\n${snapshotMarkdown}`
              : prefix;
          snapshotContentHash = createHash("sha256")
            .update(snapshotMarkdown, "utf8")
            .digest("hex");
          prependedFeedMediaCount = missingFeedUrls.length;
        }
      }
    }

    const hasYouTubeThumbnail =
      extracted.documentKind === "video" &&
      typeof extracted.metadata?.thumbnailUrl === "string" &&
      extracted.metadata.thumbnailUrl.trim().length > 0;
    const hasRehostableMedia =
      (!existingHasTranscript &&
        (extracted.imageUrls.length > 0 ||
          (extracted.sanitizedHtml.length > 0 &&
            extractHtmlImageUrls(
              extracted.sanitizedHtml,
              extracted.canonicalUrl,
            ).length > 0) ||
          prependedFeedMediaCount > 0)) ||
      hasYouTubeThumbnail;

    const baseMetadata =
      titleDecision.kind === "replace"
        ? {
            ...(mergedMetadata ?? existingMetadata),
            titleSource: TITLE_SOURCE_EXTRACTED,
          }
        : mergedMetadata;
    let nextMetadata: Record<string, unknown> | undefined = baseMetadata;
    if (hasRehostableMedia) {
      const restMetadata: Record<string, unknown> = {
        ...(baseMetadata ?? existingMetadata),
      };
      delete restMetadata.mediaRehost;
      nextMetadata = {
        ...restMetadata,
        rehostDispatchPending: true,
      };
    }

    const nextAuthor = currentDoc.author ?? extracted.author;
    const updatedRows = await tx
      .update(documents)
      .set({
        title: nextTitle,
        author: nextAuthor,
        ...titleEmbeddingUpdate(
          titleCandidates,
          { title: currentDoc.title, author: currentDoc.author },
          { title: nextTitle, author: nextAuthor },
        ),
        fetchStatus: "ready",
        fetchError: null,
        ...(extracted.documentKind !== undefined
          ? { kind: extracted.documentKind }
          : {}),
        ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        ...(!existingHasTranscript ? { wordCount: extracted.wordCount } : {}),
      })
      .where(
        and(
          eq(documents.spaceId, payload.spaceId),
          eq(documents.id, payload.documentId),
          eq(documents.fetchStatus, "fetching"),
          eq(documents.fetchAttempts, claim.attempts),
          isNull(documents.deletedAt),
        ),
      )
      .returning({ id: documents.id });

    if (updatedRows[0] === undefined) {
      return {
        outcome: await resolveStaleOutcome(
          tx,
          payload.spaceId,
          payload.documentId,
          claim.attempts,
        ),
        committed: false,
        hasRehostableMedia: false,
      };
    }

    if (existingHasTranscript) {
      const existingSnapId = await findLatestSnapshotId(
        tx,
        payload.spaceId,
        payload.documentId,
      );
      await checkPermission(tx);
      await syncLinkedCaptureEvents(tx, payload.spaceId, payload.documentId, {
        kind: "completed",
      });
      return {
        outcome: {
          status: "ready",
          documentId: payload.documentId,
          snapshotId: existingSnapId,
        },
        committed: true,
        hasRehostableMedia: hasYouTubeThumbnail,
      };
    }

    let acceptedMediaLinks: {
      readonly mediaId: string;
      readonly contentHash: string;
    }[] = [];
    if (stagedMediaLinks.length > 0) {
      const txExistingRows = await tx
        .selectDistinct({ mediaId: documentMediaLinks.mediaId })
        .from(documentMediaLinks)
        .where(
          and(
            eq(documentMediaLinks.spaceId, payload.spaceId),
            eq(documentMediaLinks.documentId, payload.documentId),
          ),
        );
      const txExistingMediaIds = new Set(
        txExistingRows.map((row) => row.mediaId),
      );
      const readyMediaRows = await tx
        .select({ id: documentMedia.id })
        .from(documentMedia)
        .where(
          and(
            eq(documentMedia.spaceId, payload.spaceId),
            inArray(
              documentMedia.id,
              stagedMediaLinks.map((link) => link.mediaId),
            ),
            eq(documentMedia.status, "ready"),
            isNull(documentMedia.deletedAt),
            or(
              isNull(documentMedia.expiresAt),
              sql`${documentMedia.expiresAt} > now()`,
            ),
          ),
        );
      const readyMediaIds = new Set(readyMediaRows.map((row) => row.id));
      let txRemainingNewSlots = Math.max(
        0,
        MAX_MEDIA_PER_DOCUMENT - txExistingMediaIds.size,
      );
      const droppedMediaIds = new Set<string>();
      for (const link of stagedMediaLinks) {
        if (!readyMediaIds.has(link.mediaId)) {
          droppedMediaIds.add(link.mediaId);
          continue;
        }
        if (txExistingMediaIds.has(link.mediaId)) {
          acceptedMediaLinks.push(link);
          continue;
        }
        if (txRemainingNewSlots > 0) {
          txRemainingNewSlots -= 1;
          acceptedMediaLinks.push(link);
        } else {
          droppedMediaIds.add(link.mediaId);
        }
      }
      if (droppedMediaIds.size > 0) {
        const dropRewrites = new Map<string, string>();
        for (const droppedId of droppedMediaIds) {
          dropRewrites.set(
            formatMediaRef(droppedId),
            `almetia-inline-media:dropped/${droppedId}`,
          );
        }
        snapshotMarkdown = stripUnresolvedEmbeddedImagePlaceholders(
          rewriteMarkdownImageUrls(snapshotMarkdown, dropRewrites, {
            includeSchemes: ["almetia-media:"],
          }),
        );
        snapshotContentHash = createHash("sha256")
          .update(snapshotMarkdown, "utf8")
          .digest("hex");
      }
      acceptedMediaLinks = acceptedMediaLinks.toSorted(
        (a, b) =>
          a.contentHash.localeCompare(b.contentHash) ||
          a.mediaId.localeCompare(b.mediaId),
      );
    }

    const insertedSnaps = await tx
      .insert(documentSnapshots)
      .values({
        spaceId: payload.spaceId,
        documentId: payload.documentId,
        markdownContent: snapshotMarkdown,
        sanitizedHtml,
        extractedWith: extracted.extractedWith,
        contentHash: snapshotContentHash,
      })
      .returning({ id: documentSnapshots.id });

    const snap = insertedSnaps[0];
    if (snap === undefined) {
      throw new Error("Failed to persist document snapshot");
    }

    for (const link of acceptedMediaLinks) {
      await tx
        .insert(documentMediaLinks)
        .values({
          spaceId: payload.spaceId,
          mediaId: link.mediaId,
          documentId: payload.documentId,
          snapshotId: snap.id,
        })
        .onConflictDoNothing();
    }

    await replaceDocumentSnapshotChunks(tx, {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      markdownContent: snapshotMarkdown,
      chunks: extractedChunks,
      embeddings: chunkEmbeddings,
    });

    await checkPermission(tx);
    await syncLinkedCaptureEvents(tx, payload.spaceId, payload.documentId, {
      kind: "completed",
    });

    return {
      outcome: {
        status: "ready",
        documentId: payload.documentId,
        snapshotId: snap.id,
      },
      committed: true,
      hasRehostableMedia,
    };
  }).catch(markInactive);

  if (settledReady.committed && settledReady.outcome.status === "ready") {
    logInfo("task.document.cache_url.ready", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      snapshotId: settledReady.outcome.snapshotId,
      attempts: claim.attempts,
    });

    if (
      settledReady.outcome.snapshotId !== null &&
      settledReady.hasRehostableMedia
    ) {
      await dispatchSnapshotMediaRehostBestEffort(
        deps,
        payload.spaceId,
        payload.documentId,
        settledReady.outcome.snapshotId,
      );
    }
  }

  return settledReady.outcome;
}

export const cacheDocumentUrlTask = schemaTask({
  id: "document.cache_url",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.cache_url"],
  run: async (payload) => {
    logInfo("task.document.cache_url.started", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
    });
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required for document.cache_url task");
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    const transportResult = selectTransport(process.env);
    const jobTransport = transportResult.ok
      ? transportResult.transport
      : undefined;
    try {
      return await executeCacheDocumentUrl(payload, {
        spaceDb,
        ...(jobTransport !== undefined ? { jobTransport } : {}),
      });
    } finally {
      await spaceDb.close();
    }
  },
});

export const STALL_TIMEOUT_MS = 15 * 60 * 1000;

export interface SweepStalledOptions {
  readonly now?: Date;
  readonly timeoutMs?: number;
  readonly spaceId?: string;
}

export async function sweepStalled(
  spaceDb: SpaceDb,
  options: SweepStalledOptions = {},
): Promise<{
  readonly stalledDocumentIds: readonly string[];
  readonly expiredCaptureIds: readonly string[];
}> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const timeoutMs = options.timeoutMs ?? STALL_TIMEOUT_MS;
  const cutoff = new Date(now.getTime() - timeoutMs);
  const cutoffIso = cutoff.toISOString();

  const spaceRows =
    options.spaceId !== undefined
      ? await spaceDb.client<
          { readonly space_id: string; readonly owner_id: string }[]
        >`
          select distinct s.id as space_id, s.owner_id
          from public.spaces s
          join public.documents d on d.space_id = s.id
          where s.id = ${options.spaceId}
            and d.deleted_at is null
            and d.fetch_status in ('pending', 'fetching')
            and d.updated_at < ${cutoffIso}::timestamptz
        `
      : await spaceDb.client<
          { readonly space_id: string; readonly owner_id: string }[]
        >`
          select distinct s.id as space_id, s.owner_id
          from public.spaces s
          join public.documents d on d.space_id = s.id
          where d.deleted_at is null
            and d.fetch_status in ('pending', 'fetching')
            and d.updated_at < ${cutoffIso}::timestamptz
        `;

  const stalledDocumentIds: string[] = [];
  for (const row of spaceRows) {
    const updated = await withSpaceTransaction(
      spaceDb,
      { userId: row.owner_id, role: "authenticated" },
      async (tx) => {
        const stalledCandidates = await tx
          .select({
            id: documents.id,
            metadata: documents.metadata,
          })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, row.space_id),
              inArray(documents.fetchStatus, ["pending", "fetching"]),
              lt(documents.updatedAt, cutoff),
              isNull(documents.deletedAt),
            ),
          )
          .for("update");
        const stalledRows: { readonly id: string }[] = [];
        for (const item of stalledCandidates) {
          if (hasAttachedTranscript(item.metadata)) {
            const existingSnapId = await findLatestSnapshotId(
              tx,
              row.space_id,
              item.id,
            );
            if (existingSnapId.length > 0) {
              await tx
                .update(documents)
                .set({
                  fetchStatus: "ready",
                  fetchError: null,
                })
                .where(
                  and(
                    eq(documents.spaceId, row.space_id),
                    eq(documents.id, item.id),
                    inArray(documents.fetchStatus, ["pending", "fetching"]),
                    isNull(documents.deletedAt),
                  ),
                );
              await syncLinkedCaptureEvents(tx, row.space_id, item.id, {
                kind: "completed",
              });
              continue;
            }
          }
          const markedFailed = await tx
            .update(documents)
            .set({
              fetchStatus: "failed",
              fetchError: "stalled",
            })
            .where(
              and(
                eq(documents.spaceId, row.space_id),
                eq(documents.id, item.id),
                inArray(documents.fetchStatus, ["pending", "fetching"]),
                isNull(documents.deletedAt),
              ),
            )
            .returning({ id: documents.id });
          if (markedFailed[0] !== undefined) {
            await syncLinkedCaptureEvents(tx, row.space_id, item.id, {
              kind: "failed",
              errorCode: "stalled",
              errorMessage: "stalled",
            });
            stalledRows.push({ id: item.id });
          }
        }
        return stalledRows;
      },
    );
    for (const item of updated) {
      stalledDocumentIds.push(item.id);
    }
  }

  const expiredCaptureSpaces =
    options.spaceId !== undefined
      ? await spaceDb.client<
          { readonly space_id: string; readonly owner_id: string }[]
        >`
          select distinct s.id as space_id, s.owner_id
          from public.spaces s
          join public.capture_events ce on ce.space_id = s.id
          left join public.documents d
            on d.space_id = ce.space_id
            and d.id = ce.result_document_id
            and d.deleted_at is null
          where s.id = ${options.spaceId}
            and ce.state = 'processing'
            and ce.claim_token is not null
            and ce.lease_expires_at is not null
            and ce.lease_expires_at < ${nowIso}::timestamptz
            and (d.id is null or d.fetch_status not in ('pending', 'fetching'))
        `
      : await spaceDb.client<
          { readonly space_id: string; readonly owner_id: string }[]
        >`
          select distinct s.id as space_id, s.owner_id
          from public.spaces s
          join public.capture_events ce on ce.space_id = s.id
          left join public.documents d
            on d.space_id = ce.space_id
            and d.id = ce.result_document_id
            and d.deleted_at is null
          where ce.state = 'processing'
            and ce.claim_token is not null
            and ce.lease_expires_at is not null
            and ce.lease_expires_at < ${nowIso}::timestamptz
            and (d.id is null or d.fetch_status not in ('pending', 'fetching'))
        `;

  const expiredCaptureIds: string[] = [];
  for (const row of expiredCaptureSpaces) {
    const failedIds = await withSpaceTransaction(
      spaceDb,
      { userId: row.owner_id, role: "authenticated" },
      async (tx) => {
        const candidates = await tx.execute(sql`
          select
            ce.id::text as id,
            ce.claim_token::text as claim_token,
            ce.resolved_to_inbox
          from public.capture_events ce
          left join public.documents d
            on d.space_id = ce.space_id
            and d.id = ce.result_document_id
            and d.deleted_at is null
          where ce.space_id = ${row.space_id}::uuid
            and ce.state = 'processing'
            and ce.claim_token is not null
            and ce.lease_expires_at is not null
            and ce.lease_expires_at < ${nowIso}::timestamptz
            and (d.id is null or d.fetch_status not in ('pending', 'fetching'))
        `);
        const parsed = z
          .array(
            z.object({
              id: z.string(),
              claim_token: z.string(),
              resolved_to_inbox: z.boolean(),
            }),
          )
          .parse(Array.from(candidates));
        const transitioned: string[] = [];
        for (const item of parsed) {
          const updatedRaw = await tx.execute(sql`
            select id::text as id
            from public.fail_capture_event(
              ${row.space_id}::uuid,
              ${item.id}::uuid,
              ${item.claim_token}::uuid,
              'lease_expired'::text,
              'Capture lease expired before completion'::text,
              ${item.resolved_to_inbox}::boolean,
              false::boolean
            )
          `);
          if (Array.from(updatedRaw).length > 0) {
            transitioned.push(item.id);
          }
        }
        return transitioned;
      },
    );
    for (const id of failedIds) {
      expiredCaptureIds.push(id);
    }
  }

  if (stalledDocumentIds.length > 0 || expiredCaptureIds.length > 0) {
    logInfo("task.document.sweep_stalled.completed", {
      count: stalledDocumentIds.length,
      expiredCaptureCount: expiredCaptureIds.length,
    });
  }

  return { stalledDocumentIds, expiredCaptureIds };
}

export const sweepStalledDocumentsTask = schedules.task({
  id: "document.sweep_stalled",
  cron: "*/5 * * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for document.sweep_stalled task",
      );
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      return await sweepStalled(spaceDb);
    } finally {
      await spaceDb.close();
    }
  },
});

export const enrichDocumentTask = schemaTask({
  id: "document.enrich",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.enrich"],
  run: async (payload) => {
    logInfo("task.document.enrich.started", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      snapshotId: payload.snapshotId,
    });
    return { status: "dispatched", snapshotId: payload.snapshotId };
  },
});

export interface RepairLegacyDocumentSnapshotsOptions {
  readonly spaceId?: string | undefined;
  readonly limit?: number | undefined;
  readonly aiLayer?: ReturnType<typeof resolveAiLayer> | undefined;
}

export interface RepairLegacyDocumentSnapshotsResult {
  readonly scanned: number;
  readonly repairedDocumentIds: readonly string[];
}

const SNAPSHOT_TRIM_WS_CLASS =
  "\\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
const SNAPSHOT_TRIM_EDGE_RE = `^[${SNAPSHOT_TRIM_WS_CLASS}]+|[${SNAPSHOT_TRIM_WS_CLASS}]+$`;

export async function repairLegacyDocumentSnapshots(
  spaceDb: SpaceDb,
  options: RepairLegacyDocumentSnapshotsOptions = {},
): Promise<RepairLegacyDocumentSnapshotsResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 200));
  const aiLayer = options.aiLayer ?? resolveAiLayer();
  const embedTexts = (texts: readonly string[]) =>
    embedTextsWithFallback(texts, { aiLayer });

  const candidates =
    options.spaceId !== undefined
      ? await spaceDb.client<
          {
            readonly space_id: string;
            readonly owner_id: string;
            readonly document_id: string;
          }[]
        >`
          with latest_snaps as (
            select distinct on (ds.space_id, ds.document_id)
              ds.space_id,
              ds.document_id,
              char_length(
                regexp_replace(
                  replace(ds.markdown_content, E'\r\n', E'\n'),
                  ${SNAPSHOT_TRIM_EDGE_RE},
                  '',
                  'g'
                )
              ) as body_len
            from public.document_snapshots ds
            where ds.space_id = ${options.spaceId}::uuid
              and ds.deleted_at is null
            order by ds.space_id, ds.document_id, ds.captured_at desc, ds.id desc
          ),
          ordered_chunks as (
            select
              c.space_id,
              c.document_id,
              char_length(c.content) as chunk_len,
              case
                when (c.anchor->>'charStart') ~ '^[0-9]+$' then (c.anchor->>'charStart')::int
                else null
              end as char_start,
              case
                when (c.anchor->>'charEnd') ~ '^[0-9]+$' then (c.anchor->>'charEnd')::int
                else null
              end as char_end,
              lag(
                case
                  when (c.anchor->>'charEnd') ~ '^[0-9]+$' then (c.anchor->>'charEnd')::int
                  else null
                end
              ) over (
                partition by c.space_id, c.document_id
                order by c.chunk_index asc, c.id asc
              ) as prev_char_end,
              c.embedding is null as is_null_embedding
            from public.chunks c
            where c.space_id = ${options.spaceId}::uuid
              and c.highlight_id is null
              and c.note_id is null
              and c.deleted_at is null
          ),
          body_chunks as (
            select
              oc.space_id,
              oc.document_id,
              count(*)::int as chunk_count,
              coalesce(max(oc.chunk_len), 0)::int as max_chunk_len,
              max(oc.char_end) as max_char_end,
              bool_or(oc.is_null_embedding) as has_null_embedding,
              bool_or(
                oc.prev_char_end is not null
                and (
                  oc.char_start is null
                  or (oc.char_start >= oc.prev_char_end and oc.char_start - oc.prev_char_end < 160)
                )
              ) as has_non_overlapping
            from ordered_chunks oc
            group by oc.space_id, oc.document_id
          )
          select
            ls.space_id::text as space_id,
            s.owner_id::text as owner_id,
            ls.document_id::text as document_id
          from latest_snaps ls
          join public.spaces s on s.id = ls.space_id
          join public.documents d
            on d.space_id = ls.space_id
            and d.id = ls.document_id
            and d.deleted_at is null
          left join body_chunks bc
            on bc.space_id = ls.space_id
            and bc.document_id = ls.document_id
          where ls.body_len > 0
            and (
              s.plan in ('pro', 'core', 'beta', 'comp')
              or (
                s.plan = 'trial'
                and s.trial_ends_at is not null
                and s.trial_ends_at > now()
              )
            )
            and (
              bc.chunk_count is null
              or bc.max_chunk_len > 1360
              or bc.has_non_overlapping
              or (ls.body_len > 12000 and (bc.max_char_end is null or bc.max_char_end < ls.body_len))
              or bc.has_null_embedding
            )
          order by
            case
              when bc.chunk_count is null
                or bc.max_chunk_len > 1360
                or bc.has_non_overlapping
                or (ls.body_len > 12000 and (bc.max_char_end is null or bc.max_char_end < ls.body_len))
              then 0
              else 1
            end asc,
            d.updated_at desc,
            d.id asc
          limit ${limit}
        `
      : await spaceDb.client<
          {
            readonly space_id: string;
            readonly owner_id: string;
            readonly document_id: string;
          }[]
        >`
          with latest_snaps as (
            select distinct on (ds.space_id, ds.document_id)
              ds.space_id,
              ds.document_id,
              char_length(
                regexp_replace(
                  replace(ds.markdown_content, E'\r\n', E'\n'),
                  ${SNAPSHOT_TRIM_EDGE_RE},
                  '',
                  'g'
                )
              ) as body_len
            from public.document_snapshots ds
            where ds.deleted_at is null
            order by ds.space_id, ds.document_id, ds.captured_at desc, ds.id desc
          ),
          ordered_chunks as (
            select
              c.space_id,
              c.document_id,
              char_length(c.content) as chunk_len,
              case
                when (c.anchor->>'charStart') ~ '^[0-9]+$' then (c.anchor->>'charStart')::int
                else null
              end as char_start,
              case
                when (c.anchor->>'charEnd') ~ '^[0-9]+$' then (c.anchor->>'charEnd')::int
                else null
              end as char_end,
              lag(
                case
                  when (c.anchor->>'charEnd') ~ '^[0-9]+$' then (c.anchor->>'charEnd')::int
                  else null
                end
              ) over (
                partition by c.space_id, c.document_id
                order by c.chunk_index asc, c.id asc
              ) as prev_char_end,
              c.embedding is null as is_null_embedding
            from public.chunks c
            where c.highlight_id is null
              and c.note_id is null
              and c.deleted_at is null
          ),
          body_chunks as (
            select
              oc.space_id,
              oc.document_id,
              count(*)::int as chunk_count,
              coalesce(max(oc.chunk_len), 0)::int as max_chunk_len,
              max(oc.char_end) as max_char_end,
              bool_or(oc.is_null_embedding) as has_null_embedding,
              bool_or(
                oc.prev_char_end is not null
                and (
                  oc.char_start is null
                  or (oc.char_start >= oc.prev_char_end and oc.char_start - oc.prev_char_end < 160)
                )
              ) as has_non_overlapping
            from ordered_chunks oc
            group by oc.space_id, oc.document_id
          )
          select
            ls.space_id::text as space_id,
            s.owner_id::text as owner_id,
            ls.document_id::text as document_id
          from latest_snaps ls
          join public.spaces s on s.id = ls.space_id
          join public.documents d
            on d.space_id = ls.space_id
            and d.id = ls.document_id
            and d.deleted_at is null
          left join body_chunks bc
            on bc.space_id = ls.space_id
            and bc.document_id = ls.document_id
          where ls.body_len > 0
            and (
              s.plan in ('pro', 'core', 'beta', 'comp')
              or (
                s.plan = 'trial'
                and s.trial_ends_at is not null
                and s.trial_ends_at > now()
              )
            )
            and (
              bc.chunk_count is null
              or bc.max_chunk_len > 1360
              or bc.has_non_overlapping
              or (ls.body_len > 12000 and (bc.max_char_end is null or bc.max_char_end < ls.body_len))
              or bc.has_null_embedding
            )
          order by
            case
              when bc.chunk_count is null
                or bc.max_chunk_len > 1360
                or bc.has_non_overlapping
                or (ls.body_len > 12000 and (bc.max_char_end is null or bc.max_char_end < ls.body_len))
              then 0
              else 1
            end asc,
            d.updated_at desc,
            d.id asc
          limit ${limit}
        `;

  const repairedDocumentIds: string[] = [];
  for (const row of candidates) {
    try {
      const repaired = await withSpaceTransaction(
        spaceDb,
        { userId: row.owner_id, role: "authenticated" },
        (tx) =>
          repairLatestSnapshotChunks(
            tx,
            row.space_id,
            row.document_id,
            embedTexts,
          ),
      );
      if (repaired) {
        repairedDocumentIds.push(row.document_id);
      }
    } catch (error) {
      logWarn("task.document.repair_legacy_chunks.document_failed", {
        spaceId: row.space_id,
        documentId: row.document_id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (repairedDocumentIds.length > 0) {
    logInfo("task.document.repair_legacy_chunks.completed", {
      scanned: candidates.length,
      repaired: repairedDocumentIds.length,
    });
  }

  return { scanned: candidates.length, repairedDocumentIds };
}

export const repairLegacyDocumentSnapshotsTask = schedules.task({
  id: "document.repair_legacy_chunks",
  cron: "*/15 * * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for document.repair_legacy_chunks task",
      );
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      return await repairLegacyDocumentSnapshots(spaceDb);
    } finally {
      await spaceDb.close();
    }
  },
});
