import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  AiService,
  enrichDocument,
  FakeAiLayer,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  chunkMarkdown,
  extractUrl,
  type FetchSettled,
  IngestionError,
  makeDefaultWebFetchLayer,
  sanitize,
  type WebFetchService,
} from "@almetia/domain-ingestion";
import {
  DB_QUEUE_CONCURRENCY_LIMIT,
  DB_QUEUE_NAME,
  JOB_SCHEMAS,
} from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import { queue, schedules, schemaTask } from "@trigger.dev/sdk/v3";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { Cause, Effect, Exit, type Layer, Option } from "effect";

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
      options?.webFetchLayer ?? makeDefaultWebFetchLayer(),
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

export interface CacheDocumentDeps {
  readonly spaceDb: SpaceDb;
  readonly webFetchLayer?: Layer.Layer<WebFetchService>;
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

type ClaimResult =
  | { readonly kind: "missing" }
  | { readonly kind: "already_blocked"; readonly attempts: number }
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

export async function executeCacheDocumentUrl(
  payload: CacheDocumentPayload,
  deps: CacheDocumentDeps,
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
      const existingRows = await tx
        .select({
          id: documents.id,
          title: documents.title,
          author: documents.author,
          canonicalUrl: documents.canonicalUrl,
          fetchError: documents.fetchError,
          fetchAttempts: documents.fetchAttempts,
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

      if (doc.fetchError === "blocked_target") {
        return { kind: "already_blocked", attempts: doc.fetchAttempts };
      }

      if (doc.canonicalUrl === null || doc.canonicalUrl.trim().length === 0) {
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
              isNull(documents.deletedAt),
            ),
          )
          .returning({ fetchAttempts: documents.fetchAttempts });
        return {
          kind: "missing_url",
          attempts: updated[0]?.fetchAttempts ?? doc.fetchAttempts + 1,
        };
      }

      const claimed = await tx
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
            isNull(documents.deletedAt),
          ),
        )
        .returning({ fetchAttempts: documents.fetchAttempts });

      return {
        kind: "claimed",
        title: doc.title,
        author: doc.author,
        canonicalUrl: doc.canonicalUrl,
        attempts: claimed[0]?.fetchAttempts ?? doc.fetchAttempts + 1,
      };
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
    case "already_blocked":
      return {
        status: "failed",
        documentId: payload.documentId,
        error: "blocked_target",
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

  const exit = await Effect.runPromiseExit(
    Effect.provide(
      extractUrl(claim.canonicalUrl),
      deps.webFetchLayer ?? makeDefaultWebFetchLayer(),
    ),
  );

  if (Exit.isFailure(exit)) {
    const failure = Option.getOrUndefined(Cause.failureOption(exit.cause));
    const fetchError = formatFetchError(
      failure instanceof IngestionError ? failure : undefined,
    );
    await withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({
            fetchStatus: "failed",
            fetchError,
          })
          .where(
            and(
              eq(documents.spaceId, payload.spaceId),
              eq(documents.id, payload.documentId),
              isNull(documents.deletedAt),
            ),
          );
      },
    );
    logError("task.document.cache_url.failed", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      attempts: claim.attempts,
      error: fetchError,
    });
    return {
      status: "failed",
      documentId: payload.documentId,
      error: fetchError,
      attempts: claim.attempts,
    };
  }

  const extracted = exit.value;
  const sanitizedHtml = sanitize(extracted.sanitizedHtml);

  const snapshotId = await withSpaceTransaction(
    deps.spaceDb,
    { userId: ownerId, role: "authenticated" },
    async (tx) => {
      const insertedSnaps = await tx
        .insert(documentSnapshots)
        .values({
          spaceId: payload.spaceId,
          documentId: payload.documentId,
          markdownContent: extracted.markdown,
          sanitizedHtml,
          extractedWith: extracted.extractedWith,
          contentHash: extracted.contentHash,
        })
        .returning({ id: documentSnapshots.id });

      const snap = insertedSnaps[0];
      if (snap === undefined) {
        throw new Error("Failed to persist document snapshot");
      }

      const nextTitle =
        claim.title === claim.canonicalUrl ? extracted.title : claim.title;

      await tx
        .update(documents)
        .set({
          title: nextTitle,
          author: claim.author ?? extracted.author,
          fetchStatus: "ready",
          fetchError: null,
          wordCount: extracted.wordCount,
        })
        .where(
          and(
            eq(documents.spaceId, payload.spaceId),
            eq(documents.id, payload.documentId),
            isNull(documents.deletedAt),
          ),
        );

      return snap.id;
    },
  );

  logInfo("task.document.cache_url.ready", {
    spaceId: payload.spaceId,
    documentId: payload.documentId,
    snapshotId,
    attempts: claim.attempts,
  });

  return {
    status: "ready",
    documentId: payload.documentId,
    snapshotId,
  };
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
    try {
      return await executeCacheDocumentUrl(payload, { spaceDb });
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
): Promise<{ readonly stalledDocumentIds: readonly string[] }> {
  const now = options.now ?? new Date();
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
      async (tx) =>
        tx
          .update(documents)
          .set({
            fetchStatus: "failed",
            fetchError: "stalled",
          })
          .where(
            and(
              eq(documents.spaceId, row.space_id),
              inArray(documents.fetchStatus, ["pending", "fetching"]),
              lt(documents.updatedAt, cutoff),
              isNull(documents.deletedAt),
            ),
          )
          .returning({ id: documents.id }),
    );
    for (const item of updated) {
      stalledDocumentIds.push(item.id);
    }
  }

  if (stalledDocumentIds.length > 0) {
    logInfo("task.document.sweep_stalled.completed", {
      count: stalledDocumentIds.length,
    });
  }

  return { stalledDocumentIds };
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
