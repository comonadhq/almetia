import {
  type AlmetiaDb,
  chunks,
  documentMedia,
  documentMediaLinks,
  documents,
  documentSnapshots,
  highlights,
  knowledgeLinks,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
  type SpaceDb,
  sources,
  spaces,
  tags,
  withSpaceTransaction,
} from "@almetia/db";
import {
  chunkMarkdown,
  type EmbedTextsFn,
  embedDocumentTitleCandidates,
  type TitleEmbeddingCandidate,
  titleEmbeddingFor,
  titleEmbeddingUpdate,
} from "@almetia/domain-ingestion";
import { foldRecallCard, type RecallEvent } from "@almetia/domain-recall";
import {
  type ExportBundleV1,
  type ExportCreateInput,
  type ExportDocument,
  type ExportHighlight,
  type ExportKnowledgeLink,
  type ExportLearningEnrolment,
  type ExportManifestV1,
  ExportManifestV1Schema,
  type ExportMediaDownload,
  type ExportMediaItem,
  exportMediaPathFor,
  type ExportNote,
  type ExportProject,
  type ExportProjectItem,
  type ExportRecallCard,
  type ExportRestoreInput,
  type ExportRestoreSummary,
  type ExportReviewEvent,
  type ExportSnapshot,
  type ExportSource,
  type ExportTag,
  filterExportManifestForProject,
  type KnowledgeEntityType,
  MAX_FEEDS_PER_SPACE,
  MediaMimeSchema,
  MediaOriginSchema,
  type RecallMode,
  renderExportBundle,
  type ReviewRating,
  SIGNED_MEDIA_URL_TTL_SECONDS,
  SPACE_DELETE_CONFIRMATION,
  type SpaceDeleteInput,
  type SpaceDeleteResult,
  storageKeyFor,
} from "@almetia/schemas";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  type FetchLike,
  sessionClaimsForPrincipal,
  type SpacePrincipal,
} from "../auth/jwks";
import { SPACE_BILLING_LOCK_NAMESPACE } from "./billing";
import { embedBatchTexts } from "./brain";
import {
  createSignedReadUrls,
  type MediaStorageDeps,
  resolveMediaStorageConfig,
} from "./media";

export type CancelStripeSubscriptionResult =
  | { readonly ok: true; readonly cancelled: boolean }
  | {
      readonly ok: false;
      readonly status: 502 | 503;
      readonly message: string;
    };

export type CancelStripeSubscriptionFn = (input: {
  readonly spaceId: string;
  readonly userId: string;
  readonly tx?: AlmetiaDb | undefined;
}) => Promise<CancelStripeSubscriptionResult>;

export interface SpaceDeleteDeps {
  readonly supabaseUrl?: string | undefined;
  readonly supabaseServiceRoleKey?: string | undefined;
  readonly requireAuthAdmin?: boolean | undefined;
  readonly fetchFn?: FetchLike | undefined;
  readonly cancelStripeSubscription?: CancelStripeSubscriptionFn | undefined;
}

export type ExportCreateOutcome =
  | { readonly kind: "ok"; readonly value: ExportBundleV1 }
  | { readonly kind: "not_found"; readonly message: string };

export type ExportRestoreOutcome =
  | { readonly kind: "ok"; readonly value: ExportRestoreSummary }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

export type SpaceDeleteOutcome =
  | { readonly kind: "ok"; readonly value: SpaceDeleteResult }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "forbidden"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "upstream_error";
      readonly status: 502 | 503;
      readonly message: string;
    };

class RestoreAbortError extends Error {
  readonly kind: "bad_request" | "conflict";

  constructor(kind: "bad_request" | "conflict", message: string) {
    super(message);
    this.name = "RestoreAbortError";
    this.kind = kind;
  }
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

function assertUniqueIds(
  label: string,
  items: readonly { readonly id: string }[],
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      throw new RestoreAbortError(
        "bad_request",
        `Manifest contains duplicate ${label} ID: ${item.id}`,
      );
    }
    seen.add(item.id);
  }
}

/** Exports a Space or single Project as a deterministic `formatVersion: 1` manifest and Markdown bundle. */
export async function createSpaceExport(
  tx: AlmetiaDb,
  spaceId: string,
  input: ExportCreateInput,
  exportedAtIso: string = new Date().toISOString(),
): Promise<ExportCreateOutcome> {
  const [spaceRow] = await tx
    .select({ id: spaces.id, name: spaces.name })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  if (spaceRow === undefined) {
    return { kind: "not_found", message: "Space not found" };
  }

  if (input.projectId !== undefined) {
    const [targetProject] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.spaceId, spaceId),
          eq(projects.id, input.projectId),
          isNull(projects.deletedAt),
        ),
      )
      .limit(1);
    if (targetProject === undefined) {
      return { kind: "not_found", message: "Project not found" };
    }
  }

  const exportedAtDate = new Date(exportedAtIso);
  const [
    sourceRows,
    projectRows,
    docRows,
    snapshotRows,
    mediaRows,
    mediaLinkRows,
    highlightRows,
    noteRows,
    tagRows,
    projectItemRows,
    linkRows,
    enrolmentRows,
    cardRows,
    reviewEventRows,
  ] = await Promise.all([
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.spaceId, spaceId), isNull(sources.deletedAt)))
      .orderBy(asc(sources.id)),
    tx
      .select()
      .from(projects)
      .where(and(eq(projects.spaceId, spaceId), isNull(projects.deletedAt)))
      .orderBy(asc(projects.id)),
    tx
      .select()
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId), isNull(documents.deletedAt)))
      .orderBy(asc(documents.id)),
    tx
      .select()
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          isNull(documentSnapshots.deletedAt),
        ),
      )
      .orderBy(asc(documentSnapshots.id)),
    tx
      .select()
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, spaceId),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
          or(
            isNull(documentMedia.expiresAt),
            gt(documentMedia.expiresAt, exportedAtDate),
          ),
        ),
      )
      .orderBy(asc(documentMedia.id)),
    tx
      .select()
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.spaceId, spaceId))
      .orderBy(asc(documentMediaLinks.id)),
    tx
      .select()
      .from(highlights)
      .where(and(eq(highlights.spaceId, spaceId), isNull(highlights.deletedAt)))
      .orderBy(asc(highlights.id)),
    tx
      .select()
      .from(notes)
      .where(and(eq(notes.spaceId, spaceId), isNull(notes.deletedAt)))
      .orderBy(asc(notes.id)),
    tx
      .select()
      .from(tags)
      .where(and(eq(tags.spaceId, spaceId), isNull(tags.deletedAt)))
      .orderBy(asc(tags.id)),
    tx
      .select()
      .from(projectItems)
      .where(
        and(eq(projectItems.spaceId, spaceId), isNull(projectItems.deletedAt)),
      )
      .orderBy(asc(projectItems.id)),
    tx
      .select()
      .from(knowledgeLinks)
      .where(
        and(
          eq(knowledgeLinks.spaceId, spaceId),
          isNull(knowledgeLinks.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeLinks.id)),
    tx
      .select()
      .from(learningEnrolments)
      .where(
        and(
          eq(learningEnrolments.spaceId, spaceId),
          isNull(learningEnrolments.deletedAt),
        ),
      )
      .orderBy(asc(learningEnrolments.id)),
    tx
      .select()
      .from(recallCards)
      .where(
        and(eq(recallCards.spaceId, spaceId), isNull(recallCards.deletedAt)),
      )
      .orderBy(asc(recallCards.id)),
    tx
      .select()
      .from(reviewEvents)
      .where(eq(reviewEvents.spaceId, spaceId))
      .orderBy(asc(reviewEvents.id)),
  ]);

  const activeSourceIds = new Set(sourceRows.map((row) => row.id));
  const activeProjectIds = new Set(projectRows.map((row) => row.id));
  const activeDocIds = new Set(docRows.map((row) => row.id));
  const activeNoteIds = new Set(noteRows.map((row) => row.id));

  const activeHighlights = highlightRows.filter(
    (row) => row.documentId === null || activeDocIds.has(row.documentId),
  );
  const activeHighlightIds = new Set(activeHighlights.map((row) => row.id));

  const activeCards = cardRows.filter(
    (row) =>
      (row.highlightId !== null && activeHighlightIds.has(row.highlightId)) ||
      (row.noteId !== null && activeNoteIds.has(row.noteId)),
  );
  const activeCardIds = new Set(activeCards.map((row) => row.id));

  const entityExists = (type: string, id: string): boolean => {
    if (type === "document") return activeDocIds.has(id);
    if (type === "highlight") return activeHighlightIds.has(id);
    if (type === "note") return activeNoteIds.has(id);
    return false;
  };

  const readyMediaById = new Map<string, ExportMediaItem>();
  for (const row of mediaRows) {
    if (row.contentHash === null || row.width === null || row.height === null) {
      throw new Error(
        `Invariant violation: ready Document Media ${row.id} is missing contentHash or dimensions`,
      );
    }
    const mimeType = MediaMimeSchema.parse(row.mimeType);
    readyMediaById.set(row.id, {
      id: row.id,
      path: exportMediaPathFor(row.id, mimeType),
      contentHash: row.contentHash,
      mimeType,
      byteSize: row.byteSize,
      width: row.width,
      height: row.height,
      origin: MediaOriginSchema.parse(row.origin),
      sourceUrl: row.sourceUrl,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  const docWideMediaIdsByDoc = new Map<string, Set<string>>();
  const snapMediaIdsBySnap = new Map<string, Set<string>>();
  for (const link of mediaLinkRows) {
    if (!readyMediaById.has(link.mediaId)) continue;
    if (link.snapshotId === null) {
      const existing = docWideMediaIdsByDoc.get(link.documentId);
      if (existing !== undefined) {
        existing.add(link.mediaId);
      } else {
        docWideMediaIdsByDoc.set(link.documentId, new Set([link.mediaId]));
      }
    } else {
      const existing = snapMediaIdsBySnap.get(link.snapshotId);
      if (existing !== undefined) {
        existing.add(link.mediaId);
      } else {
        snapMediaIdsBySnap.set(link.snapshotId, new Set([link.mediaId]));
      }
    }
  }

  const exportedMediaIds = new Set<string>();
  const exportedDocuments = docRows.map((row) => {
    const mediaIds = Array.from(docWideMediaIdsByDoc.get(row.id) ?? []).sort();
    for (const id of mediaIds) {
      exportedMediaIds.add(id);
    }
    return {
      id: row.id,
      sourceId:
        row.sourceId !== null && activeSourceIds.has(row.sourceId)
          ? row.sourceId
          : null,
      kind: row.kind,
      title: row.title,
      author: row.author,
      canonicalUrl: row.canonicalUrl,
      asin: row.asin,
      externalId: row.externalId,
      readingStatus: row.readingStatus,
      brainStatus: row.brainStatus,
      fetchStatus: row.fetchStatus,
      readingProgress: row.readingProgress,
      lastReadAt: row.lastReadAt?.toISOString() ?? null,
      wordCount: row.wordCount,
      aiSummary: row.aiSummary,
      metadata: row.metadata,
      mediaIds,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });

  const exportedSnapshots = snapshotRows
    .filter((row) => activeDocIds.has(row.documentId))
    .map((row) => {
      const mediaIds = Array.from(snapMediaIdsBySnap.get(row.id) ?? []).sort();
      for (const id of mediaIds) {
        exportedMediaIds.add(id);
      }
      return {
        id: row.id,
        documentId: row.documentId,
        markdownContent: row.markdownContent,
        sanitizedHtml: row.sanitizedHtml,
        extractedWith: row.extractedWith,
        contentHash: row.contentHash,
        mediaIds,
        capturedAt: row.capturedAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });

  const exportedMedia = Array.from(exportedMediaIds)
    .sort()
    .flatMap((id) => {
      const item = readyMediaById.get(id);
      return item === undefined ? [] : [item];
    });

  const rawManifest = {
    formatVersion: 1 as const,
    exportedAt: exportedAtIso,
    scope: { kind: "space" as const },
    space: {
      id: spaceRow.id,
      name: spaceRow.name,
    },
    sources: sourceRows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      externalId: row.externalId,
      cursor: row.cursor,
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    projects: projectRows.map((row) => ({
      id: row.id,
      name: row.name,
      descriptionMarkdown: row.descriptionMarkdown,
      emailAlias: row.emailAlias,
      status: row.status,
      learningPaused: row.learningPaused,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    documents: exportedDocuments,
    snapshots: exportedSnapshots,
    media: exportedMedia,
    highlights: activeHighlights.map((row) => ({
      id: row.id,
      documentId: row.documentId,
      text: row.text,
      note: row.note,
      color: row.color,
      locationStart: row.locationStart,
      locationEnd: row.locationEnd,
      chapter: row.chapter,
      anchor: row.anchor,
      provenance: row.provenance,
      attributedTo: row.attributedTo,
      attributedWork: row.attributedWork,
      attributedUrl: row.attributedUrl,
      attributedLocator: row.attributedLocator,
      convertedFromDocumentId: row.convertedFromDocumentId,
      contentHash: row.contentHash,
      importExternalId: row.importExternalId,
      importExternalIds: row.importExternalIds,
      importContentHash: row.importContentHash,
      isFavorite: row.isFavorite,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    notes: noteRows.map((row) => ({
      id: row.id,
      title: row.title,
      slug: row.slug,
      bodyMarkdown: row.bodyMarkdown,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    tags: tagRows.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    projectItems: projectItemRows
      .filter(
        (row) =>
          activeProjectIds.has(row.projectId) &&
          ((row.documentId !== null && activeDocIds.has(row.documentId)) ||
            (row.highlightId !== null &&
              activeHighlightIds.has(row.highlightId)) ||
            (row.noteId !== null && activeNoteIds.has(row.noteId))),
      )
      .map((row) => ({
        id: row.id,
        projectId: row.projectId,
        documentId: row.documentId,
        highlightId: row.highlightId,
        noteId: row.noteId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    knowledgeLinks: linkRows
      .filter(
        (row) =>
          entityExists(row.fromType, row.fromId) &&
          entityExists(row.toType, row.toId),
      )
      .map((row) => ({
        id: row.id,
        fromType: row.fromType,
        fromId: row.fromId,
        toType: row.toType,
        toId: row.toId,
        relation: row.relation,
        createdAt: row.createdAt.toISOString(),
      })),
    learningEnrolments: enrolmentRows
      .filter(
        (row) =>
          (row.highlightId !== null &&
            activeHighlightIds.has(row.highlightId)) ||
          (row.noteId !== null && activeNoteIds.has(row.noteId)),
      )
      .map((row) => ({
        id: row.id,
        highlightId: row.highlightId,
        noteId: row.noteId,
        status: row.status,
        enrolledAt: row.enrolledAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    recallCards: activeCards.map((row) => ({
      id: row.id,
      highlightId: row.highlightId,
      noteId: row.noteId,
      mode: row.mode,
      front: row.front,
      back: row.back,
      dueAt: row.dueAt.toISOString(),
      stability: row.stability,
      difficulty: row.difficulty,
      elapsedDays: row.elapsedDays,
      scheduledDays: row.scheduledDays,
      reps: row.reps,
      lapses: row.lapses,
      state: row.state,
      lastReviewAt: row.lastReviewAt?.toISOString() ?? null,
      muted: row.muted,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    reviewEvents: reviewEventRows
      .filter(
        (row) =>
          (row.cardId === null || activeCardIds.has(row.cardId)) &&
          ((row.highlightId !== null &&
            activeHighlightIds.has(row.highlightId)) ||
            (row.noteId !== null && activeNoteIds.has(row.noteId))),
      )
      .map((row) => ({
        id: row.id,
        clientEventId: row.clientEventId,
        mode: row.mode,
        highlightId: row.highlightId,
        noteId: row.noteId,
        cardId: row.cardId,
        rating: row.rating,
        surface: row.surface,
        reviewedAt: row.reviewedAt.toISOString(),
        clientReviewedAt: row.clientReviewedAt?.toISOString() ?? null,
        receivedAt: row.receivedAt.toISOString(),
        durationMs: row.durationMs,
        resultSnapshot: row.resultSnapshot,
        createdAt: row.createdAt.toISOString(),
      })),
  };

  const fullManifest = ExportManifestV1Schema.parse(rawManifest);

  if (input.projectId !== undefined) {
    const filtered = filterExportManifestForProject(
      fullManifest,
      input.projectId,
    );
    if (filtered === null) {
      return { kind: "not_found", message: "Project not found" };
    }
    return { kind: "ok", value: renderExportBundle(filtered) };
  }

  return { kind: "ok", value: renderExportBundle(fullManifest) };
}

export type AttachExportMediaDownloadsOutcome =
  | { readonly kind: "ok"; readonly value: ExportBundleV1 }
  | {
      readonly kind: "upstream_error";
      readonly status: 502 | 503;
      readonly message: string;
    };

/** Signs short-lived 600s Storage download URLs for every media item in an exported bundle, failing closed if any object is unavailable. */
export async function attachExportMediaDownloads(
  bundle: ExportBundleV1,
  spaceId: string,
  deps?: MediaStorageDeps,
): Promise<AttachExportMediaDownloadsOutcome> {
  if (bundle.manifest.media.length === 0) {
    return { kind: "ok", value: bundle };
  }

  const config = resolveMediaStorageConfig(deps);
  if (config === null) {
    return {
      kind: "upstream_error",
      status: 503,
      message: "Document media storage is not configured for media export",
    };
  }

  const nowMs = (deps?.nowMs ?? Date.now)();
  const storageKeys = bundle.manifest.media.map((item) =>
    storageKeyFor(spaceId, item.id),
  );
  const signed = await createSignedReadUrls(
    config,
    storageKeys,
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
    nowMs + SIGNED_MEDIA_URL_TTL_SECONDS * 1000,
  ).toISOString();
  const mediaDownloads: ExportMediaDownload[] = [];
  for (const item of bundle.manifest.media) {
    const key = storageKeyFor(spaceId, item.id);
    const url = signed.urlsByKey.get(key);
    if (url === undefined) {
      return {
        kind: "upstream_error",
        status: 502,
        message: `Missing signed export URL for Document Media ${item.id}`,
      };
    }
    mediaDownloads.push({
      mediaId: item.id,
      path: item.path,
      contentHash: item.contentHash,
      byteSize: item.byteSize,
      url,
      expiresAt: expiresAtIso,
    });
  }

  return {
    kind: "ok",
    value: {
      ...bundle,
      mediaDownloads,
    },
  };
}

async function fetchActiveIds(
  tx: AlmetiaDb,
  spaceId: string,
  table: "sources" | "projects" | "documents" | "highlights" | "notes",
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return new Set();
  switch (table) {
    case "sources": {
      const rows = await tx
        .select({ id: sources.id })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, spaceId),
            inArray(sources.id, uniqueIds),
            isNull(sources.deletedAt),
          ),
        );
      return new Set(rows.map((r) => r.id));
    }
    case "projects": {
      const rows = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, spaceId),
            inArray(projects.id, uniqueIds),
            isNull(projects.deletedAt),
          ),
        );
      return new Set(rows.map((r) => r.id));
    }
    case "documents": {
      const rows = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            inArray(documents.id, uniqueIds),
            isNull(documents.deletedAt),
          ),
        );
      return new Set(rows.map((r) => r.id));
    }
    case "highlights": {
      const rows = await tx
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            inArray(highlights.id, uniqueIds),
            isNull(highlights.deletedAt),
          ),
        );
      return new Set(rows.map((r) => r.id));
    }
    case "notes": {
      const rows = await tx
        .select({ id: notes.id })
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, spaceId),
            inArray(notes.id, uniqueIds),
            isNull(notes.deletedAt),
          ),
        );
      return new Set(rows.map((r) => r.id));
    }
    default: {
      const exhaustive: never = table;
      return exhaustive;
    }
  }
}

async function upsertSources(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportSource[],
): Promise<number> {
  if (items.length === 0) return 0;
  const hasRssSources = items.some((item) => item.kind === "rss");
  if (hasRssSources) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`feeds:${spaceId}`}, 0))`,
    );
  }
  const existingRows = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.spaceId, spaceId),
        inArray(
          sources.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));
  for (const item of items) {
    const values = {
      kind: item.kind,
      name: item.name,
      externalId: item.externalId,
      ...(item.cursor !== undefined ? { cursor: item.cursor } : {}),
      lastSyncedAt:
        item.lastSyncedAt !== null ? new Date(item.lastSyncedAt) : null,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(sources)
        .set(values)
        .where(and(eq(sources.spaceId, spaceId), eq(sources.id, item.id)));
    } else {
      await tx.insert(sources).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  if (hasRssSources) {
    const activeRssRows = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(sources)
      .where(
        and(
          eq(sources.spaceId, spaceId),
          eq(sources.kind, "rss"),
          isNull(sources.deletedAt),
        ),
      );
    if ((activeRssRows[0]?.count ?? 0) > MAX_FEEDS_PER_SPACE) {
      throw new RestoreAbortError(
        "conflict",
        `Feed limit of ${String(MAX_FEEDS_PER_SPACE)} active subscriptions per Space reached`,
      );
    }
  }
  return items.length;
}

async function upsertProjects(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportProject[],
): Promise<number> {
  if (items.length === 0) return 0;
  const existingRows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        inArray(
          projects.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));
  const aliasResetIds = items
    .filter((item) => existingIds.has(item.id) && item.emailAlias !== undefined)
    .map((item) => item.id);
  if (aliasResetIds.length > 0) {
    await tx
      .update(projects)
      .set({ emailAlias: null })
      .where(
        and(eq(projects.spaceId, spaceId), inArray(projects.id, aliasResetIds)),
      );
  }
  for (const item of items) {
    const values = {
      name: item.name,
      descriptionMarkdown: item.descriptionMarkdown,
      ...(item.emailAlias !== undefined ? { emailAlias: item.emailAlias } : {}),
      status: item.status,
      learningPaused: item.learningPaused,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(projects)
        .set(values)
        .where(and(eq(projects.spaceId, spaceId), eq(projects.id, item.id)));
    } else {
      await tx.insert(projects).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertTags(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportTag[],
): Promise<number> {
  if (items.length === 0) return 0;
  const existingRows = await tx
    .select({ id: tags.id })
    .from(tags)
    .where(
      and(
        eq(tags.spaceId, spaceId),
        inArray(
          tags.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));
  for (const item of items) {
    const values = {
      name: item.name,
      slug: item.slug,
      color: item.color,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(tags)
        .set(values)
        .where(and(eq(tags.spaceId, spaceId), eq(tags.id, item.id)));
    } else {
      await tx.insert(tags).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertDocuments(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportDocument[],
  titleCandidates: readonly TitleEmbeddingCandidate[],
): Promise<number> {
  if (items.length === 0) return 0;
  const referencedSources = items
    .map((item) => item.sourceId)
    .filter((id): id is string => id !== null);
  const validSources = await fetchActiveIds(
    tx,
    spaceId,
    "sources",
    referencedSources,
  );
  for (const sourceId of referencedSources) {
    if (!validSources.has(sourceId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Document references unknown or foreign sourceId: ${sourceId}`,
      );
    }
  }

  const existingRows = await tx
    .select({
      id: documents.id,
      title: documents.title,
      author: documents.author,
    })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        inArray(
          documents.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingById = new Map(existingRows.map((row) => [row.id, row]));

  for (const item of items) {
    const values = {
      sourceId: item.sourceId,
      kind: item.kind,
      title: item.title,
      author: item.author,
      canonicalUrl: item.canonicalUrl,
      asin: item.asin,
      externalId: item.externalId,
      readingStatus: item.readingStatus,
      brainStatus: item.brainStatus,
      fetchStatus: item.fetchStatus,
      readingProgress: item.readingProgress,
      lastReadAt: item.lastReadAt !== null ? new Date(item.lastReadAt) : null,
      wordCount: item.wordCount,
      aiSummary: item.aiSummary,
      metadata: item.metadata,
      deletedAt: null,
    };
    const existing = existingById.get(item.id);
    if (existing !== undefined) {
      await tx
        .update(documents)
        .set({
          ...values,
          ...titleEmbeddingUpdate(titleCandidates, existing, item),
        })
        .where(and(eq(documents.spaceId, spaceId), eq(documents.id, item.id)));
    } else {
      await tx.insert(documents).values({
        id: item.id,
        spaceId,
        ...values,
        titleEmbedding: titleEmbeddingFor(titleCandidates, item),
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertSnapshots(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportSnapshot[],
): Promise<number> {
  if (items.length === 0) return 0;
  const docIds = items.map((item) => item.documentId);
  const validDocs = await fetchActiveIds(tx, spaceId, "documents", docIds);
  for (const docId of docIds) {
    if (!validDocs.has(docId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Snapshot references unknown or foreign documentId: ${docId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: documentSnapshots.id })
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        inArray(
          documentSnapshots.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      documentId: item.documentId,
      markdownContent: item.markdownContent,
      sanitizedHtml: item.sanitizedHtml,
      extractedWith: item.extractedWith,
      contentHash: item.contentHash,
      capturedAt: new Date(item.capturedAt),
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(documentSnapshots)
        .set(values)
        .where(
          and(
            eq(documentSnapshots.spaceId, spaceId),
            eq(documentSnapshots.id, item.id),
          ),
        );
    } else {
      await tx.insert(documentSnapshots).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertHighlights(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportHighlight[],
): Promise<number> {
  if (items.length === 0) return 0;
  const docIds = items
    .map((item) => item.documentId)
    .filter((id): id is string => id !== null);
  const validDocs = await fetchActiveIds(tx, spaceId, "documents", docIds);
  for (const docId of docIds) {
    if (!validDocs.has(docId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Highlight references unknown or foreign documentId: ${docId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: highlights.id })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        inArray(
          highlights.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      documentId: item.documentId,
      text: item.text,
      note: item.note,
      color: item.color,
      locationStart: item.locationStart,
      locationEnd: item.locationEnd,
      chapter: item.chapter,
      anchor: item.anchor,
      provenance: item.provenance,
      attributedTo: item.attributedTo,
      attributedWork: item.attributedWork,
      attributedUrl: item.attributedUrl,
      attributedLocator: item.attributedLocator,
      convertedFromDocumentId: item.convertedFromDocumentId,
      contentHash: item.contentHash,
      importExternalId: item.importExternalId,
      importExternalIds: item.importExternalIds,
      importContentHash: item.importContentHash,
      isFavorite: item.isFavorite,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(highlights)
        .set(values)
        .where(
          and(eq(highlights.spaceId, spaceId), eq(highlights.id, item.id)),
        );
    } else {
      await tx.insert(highlights).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertNotes(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportNote[],
): Promise<number> {
  if (items.length === 0) return 0;
  const existingRows = await tx
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        inArray(
          notes.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      title: item.title,
      slug: item.slug,
      bodyMarkdown: item.bodyMarkdown,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(notes)
        .set(values)
        .where(and(eq(notes.spaceId, spaceId), eq(notes.id, item.id)));
    } else {
      await tx.insert(notes).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertProjectItems(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportProjectItem[],
): Promise<number> {
  if (items.length === 0) return 0;
  const [validProjects, validDocs, validHighlights, validNotes] =
    await Promise.all([
      fetchActiveIds(
        tx,
        spaceId,
        "projects",
        items.map((item) => item.projectId),
      ),
      fetchActiveIds(
        tx,
        spaceId,
        "documents",
        items
          .map((item) => item.documentId)
          .filter((id): id is string => id !== null),
      ),
      fetchActiveIds(
        tx,
        spaceId,
        "highlights",
        items
          .map((item) => item.highlightId)
          .filter((id): id is string => id !== null),
      ),
      fetchActiveIds(
        tx,
        spaceId,
        "notes",
        items
          .map((item) => item.noteId)
          .filter((id): id is string => id !== null),
      ),
    ]);

  for (const item of items) {
    if (!validProjects.has(item.projectId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Project item references unknown or foreign projectId: ${item.projectId}`,
      );
    }
    if (item.documentId !== null && !validDocs.has(item.documentId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Project item references unknown or foreign documentId: ${item.documentId}`,
      );
    }
    if (item.highlightId !== null && !validHighlights.has(item.highlightId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Project item references unknown or foreign highlightId: ${item.highlightId}`,
      );
    }
    if (item.noteId !== null && !validNotes.has(item.noteId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Project item references unknown or foreign noteId: ${item.noteId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: projectItems.id })
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        inArray(
          projectItems.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      projectId: item.projectId,
      documentId: item.documentId,
      highlightId: item.highlightId,
      noteId: item.noteId,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(projectItems)
        .set(values)
        .where(
          and(eq(projectItems.spaceId, spaceId), eq(projectItems.id, item.id)),
        );
    } else {
      await tx.insert(projectItems).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

function collectTypedIds(
  items: readonly ExportKnowledgeLink[],
  targetType: KnowledgeEntityType,
): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.fromType === targetType) out.push(item.fromId);
    if (item.toType === targetType) out.push(item.toId);
  }
  return out;
}

async function upsertKnowledgeLinks(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportKnowledgeLink[],
): Promise<number> {
  if (items.length === 0) return 0;
  const [validDocs, validHighlights, validNotes] = await Promise.all([
    fetchActiveIds(
      tx,
      spaceId,
      "documents",
      collectTypedIds(items, "document"),
    ),
    fetchActiveIds(
      tx,
      spaceId,
      "highlights",
      collectTypedIds(items, "highlight"),
    ),
    fetchActiveIds(tx, spaceId, "notes", collectTypedIds(items, "note")),
  ]);

  const hasEntity = (type: KnowledgeEntityType, id: string): boolean => {
    switch (type) {
      case "document":
        return validDocs.has(id);
      case "highlight":
        return validHighlights.has(id);
      case "note":
        return validNotes.has(id);
      default: {
        const exhaustive: never = type;
        return exhaustive;
      }
    }
  };

  for (const item of items) {
    if (!hasEntity(item.fromType, item.fromId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Knowledge link references unknown or foreign ${item.fromType}: ${item.fromId}`,
      );
    }
    if (!hasEntity(item.toType, item.toId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Knowledge link references unknown or foreign ${item.toType}: ${item.toId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: knowledgeLinks.id })
    .from(knowledgeLinks)
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        inArray(
          knowledgeLinks.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      fromType: item.fromType,
      fromId: item.fromId,
      toType: item.toType,
      toId: item.toId,
      relation: item.relation,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(knowledgeLinks)
        .set(values)
        .where(
          and(
            eq(knowledgeLinks.spaceId, spaceId),
            eq(knowledgeLinks.id, item.id),
          ),
        );
    } else {
      await tx.insert(knowledgeLinks).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
      });
    }
  }
  return items.length;
}

async function upsertLearningEnrolments(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportLearningEnrolment[],
): Promise<number> {
  if (items.length === 0) return 0;
  const [validHighlights, validNotes] = await Promise.all([
    fetchActiveIds(
      tx,
      spaceId,
      "highlights",
      items
        .map((item) => item.highlightId)
        .filter((id): id is string => id !== null),
    ),
    fetchActiveIds(
      tx,
      spaceId,
      "notes",
      items
        .map((item) => item.noteId)
        .filter((id): id is string => id !== null),
    ),
  ]);

  for (const item of items) {
    if (item.highlightId !== null && !validHighlights.has(item.highlightId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Learning enrolment references unknown or foreign highlightId: ${item.highlightId}`,
      );
    }
    if (item.noteId !== null && !validNotes.has(item.noteId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Learning enrolment references unknown or foreign noteId: ${item.noteId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: learningEnrolments.id })
    .from(learningEnrolments)
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        inArray(
          learningEnrolments.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      highlightId: item.highlightId,
      noteId: item.noteId,
      status: item.status,
      enrolledAt: new Date(item.enrolledAt),
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(learningEnrolments)
        .set(values)
        .where(
          and(
            eq(learningEnrolments.spaceId, spaceId),
            eq(learningEnrolments.id, item.id),
          ),
        );
    } else {
      await tx.insert(learningEnrolments).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function upsertRecallCards(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportRecallCard[],
): Promise<number> {
  if (items.length === 0) return 0;
  const [validHighlights, validNotes] = await Promise.all([
    fetchActiveIds(
      tx,
      spaceId,
      "highlights",
      items
        .map((item) => item.highlightId)
        .filter((id): id is string => id !== null),
    ),
    fetchActiveIds(
      tx,
      spaceId,
      "notes",
      items
        .map((item) => item.noteId)
        .filter((id): id is string => id !== null),
    ),
  ]);

  for (const item of items) {
    if (item.highlightId !== null && !validHighlights.has(item.highlightId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Recall card references unknown or foreign highlightId: ${item.highlightId}`,
      );
    }
    if (item.noteId !== null && !validNotes.has(item.noteId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Recall card references unknown or foreign noteId: ${item.noteId}`,
      );
    }
  }

  const existingRows = await tx
    .select({ id: recallCards.id })
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        inArray(
          recallCards.id,
          items.map((item) => item.id),
        ),
      ),
    );
  const existingIds = new Set(existingRows.map((row) => row.id));

  for (const item of items) {
    const values = {
      highlightId: item.highlightId,
      noteId: item.noteId,
      mode: item.mode,
      front: item.front,
      back: item.back,
      dueAt: new Date(item.dueAt),
      stability: item.stability,
      difficulty: item.difficulty,
      elapsedDays: item.elapsedDays,
      scheduledDays: item.scheduledDays,
      reps: item.reps,
      lapses: item.lapses,
      state: item.state,
      lastReviewAt:
        item.lastReviewAt !== null ? new Date(item.lastReviewAt) : null,
      muted: item.muted,
      deletedAt: null,
    };
    if (existingIds.has(item.id)) {
      await tx
        .update(recallCards)
        .set(values)
        .where(
          and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, item.id)),
        );
    } else {
      await tx.insert(recallCards).values({
        id: item.id,
        spaceId,
        ...values,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
      });
    }
  }
  return items.length;
}

async function replayReviewEvents(
  tx: AlmetiaDb,
  spaceId: string,
  items: readonly ExportReviewEvent[],
): Promise<{
  readonly inserted: number;
  readonly skipped: number;
  readonly insertedRecallCardIds: ReadonlySet<string>;
}> {
  if (items.length === 0) {
    return { inserted: 0, skipped: 0, insertedRecallCardIds: new Set() };
  }

  const seenClientIds = new Set<string>();
  for (const item of items) {
    if (seenClientIds.has(item.clientEventId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Manifest contains duplicate review_event clientEventId: ${item.clientEventId}`,
      );
    }
    seenClientIds.add(item.clientEventId);
  }

  const cardIds = Array.from(
    new Set(
      items
        .map((item) => item.cardId)
        .filter((id): id is string => id !== null),
    ),
  );
  const [validHighlights, validNotes, cardRows] = await Promise.all([
    fetchActiveIds(
      tx,
      spaceId,
      "highlights",
      items
        .map((item) => item.highlightId)
        .filter((id): id is string => id !== null),
    ),
    fetchActiveIds(
      tx,
      spaceId,
      "notes",
      items
        .map((item) => item.noteId)
        .filter((id): id is string => id !== null),
    ),
    cardIds.length > 0
      ? tx
          .select({
            id: recallCards.id,
            highlightId: recallCards.highlightId,
            noteId: recallCards.noteId,
          })
          .from(recallCards)
          .where(
            and(
              eq(recallCards.spaceId, spaceId),
              inArray(recallCards.id, cardIds),
              isNull(recallCards.deletedAt),
            ),
          )
      : Promise.resolve([]),
  ]);
  const cardsById = new Map(cardRows.map((row) => [row.id, row]));

  for (const item of items) {
    if (item.highlightId !== null && !validHighlights.has(item.highlightId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Review event references unknown or foreign highlightId: ${item.highlightId}`,
      );
    }
    if (item.noteId !== null && !validNotes.has(item.noteId)) {
      throw new RestoreAbortError(
        "bad_request",
        `Review event references unknown or foreign noteId: ${item.noteId}`,
      );
    }
    if (item.cardId !== null) {
      const card = cardsById.get(item.cardId);
      if (card === undefined) {
        throw new RestoreAbortError(
          "bad_request",
          `Review event references unknown or foreign cardId: ${item.cardId}`,
        );
      }
      if (
        card.highlightId !== item.highlightId ||
        card.noteId !== item.noteId
      ) {
        throw new RestoreAbortError(
          "bad_request",
          `Review event cardId ${item.cardId} does not match subject`,
        );
      }
    }
  }

  const existingByClientRows = await tx
    .select({
      id: reviewEvents.id,
      clientEventId: reviewEvents.clientEventId,
    })
    .from(reviewEvents)
    .where(
      and(
        eq(reviewEvents.spaceId, spaceId),
        inArray(
          reviewEvents.clientEventId,
          items.map((item) => item.clientEventId),
        ),
      ),
    );
  const existingByClient = new Map(
    existingByClientRows.map((row) => [row.clientEventId, row.id]),
  );

  let inserted = 0;
  let skipped = 0;
  const insertedRecallCardIds = new Set<string>();

  for (const item of items) {
    const existingForClient = existingByClient.get(item.clientEventId);
    if (existingForClient !== undefined && existingForClient !== item.id) {
      throw new RestoreAbortError(
        "conflict",
        `Review event clientEventId ${item.clientEventId} already belongs to another event`,
      );
    }

    const insertedRows = await tx
      .insert(reviewEvents)
      .values({
        id: item.id,
        spaceId,
        clientEventId: item.clientEventId,
        mode: item.mode,
        highlightId: item.highlightId,
        noteId: item.noteId,
        cardId: item.cardId,
        rating: item.rating,
        surface: item.surface,
        reviewedAt: new Date(item.reviewedAt),
        clientReviewedAt:
          item.clientReviewedAt !== null
            ? new Date(item.clientReviewedAt)
            : null,
        receivedAt: new Date(item.receivedAt),
        durationMs: item.durationMs,
        resultSnapshot: item.resultSnapshot,
        createdAt: new Date(item.createdAt),
      })
      .onConflictDoNothing({ target: reviewEvents.id })
      .returning({ id: reviewEvents.id });

    if (insertedRows.length === 1) {
      inserted += 1;
      if (item.mode === "recall" && item.cardId !== null) {
        insertedRecallCardIds.add(item.cardId);
      }
      continue;
    }

    // Verify ownership under RLS: an invisible conflict belongs to another Space.
    const [ownExisting] = await tx
      .select()
      .from(reviewEvents)
      .where(
        and(eq(reviewEvents.spaceId, spaceId), eq(reviewEvents.id, item.id)),
      )
      .limit(1);
    if (ownExisting === undefined) {
      throw new RestoreAbortError(
        "conflict",
        `Review event ID collides with another Space: ${item.id}`,
      );
    }
    const payloadMatches =
      ownExisting.clientEventId === item.clientEventId &&
      ownExisting.mode === item.mode &&
      ownExisting.highlightId === item.highlightId &&
      ownExisting.noteId === item.noteId &&
      ownExisting.cardId === item.cardId &&
      ownExisting.rating === item.rating &&
      ownExisting.surface === item.surface &&
      ownExisting.reviewedAt.getTime() ===
        new Date(item.reviewedAt).getTime() &&
      ownExisting.durationMs === item.durationMs;
    if (!payloadMatches) {
      throw new RestoreAbortError(
        "conflict",
        `Review event ${item.id} conflicts with an existing record`,
      );
    }
    skipped += 1;
  }

  return { inserted, skipped, insertedRecallCardIds };
}

function asRecallMode(value: string): RecallMode {
  return value === "qa" ? "qa" : "cloze";
}

function asReviewRating(value: number | null): ReviewRating | null {
  switch (value) {
    case 1:
    case 2:
    case 3:
    case 4:
      return value;
    default:
      return null;
  }
}

async function reconcileRestoredRecallCards(
  tx: AlmetiaDb,
  spaceId: string,
  manifest: ExportManifestV1,
  insertedRecallCardIds: ReadonlySet<string>,
): Promise<void> {
  const touchedCardIds = Array.from(
    new Set([
      ...manifest.recallCards.map((card) => card.id),
      ...insertedRecallCardIds,
    ]),
  );
  if (touchedCardIds.length === 0) return;

  const cardRows = await tx
    .select({
      id: recallCards.id,
      mode: recallCards.mode,
      createdAt: recallCards.createdAt,
      muted: recallCards.muted,
    })
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        inArray(recallCards.id, touchedCardIds),
        isNull(recallCards.deletedAt),
      ),
    )
    .orderBy(asc(recallCards.id))
    .for("update");
  if (cardRows.length === 0) return;

  const dbEventRows = await tx
    .select({
      cardId: reviewEvents.cardId,
      clientEventId: reviewEvents.clientEventId,
      rating: reviewEvents.rating,
      clientReviewedAt: reviewEvents.clientReviewedAt,
      receivedAt: reviewEvents.receivedAt,
      durationMs: reviewEvents.durationMs,
    })
    .from(reviewEvents)
    .where(
      and(
        eq(reviewEvents.spaceId, spaceId),
        inArray(reviewEvents.cardId, touchedCardIds),
        eq(reviewEvents.mode, "recall"),
      ),
    );

  const dbEventsByCard = new Map<string, (typeof dbEventRows)[number][]>();
  for (const row of dbEventRows) {
    if (row.cardId === null) continue;
    const list = dbEventsByCard.get(row.cardId);
    if (list !== undefined) {
      list.push(row);
    } else {
      dbEventsByCard.set(row.cardId, [row]);
    }
  }

  const manifestEventIdsByCard = new Map<string, Set<string>>();
  for (const ev of manifest.reviewEvents) {
    if (ev.mode !== "recall" || ev.cardId === null) continue;
    const set = manifestEventIdsByCard.get(ev.cardId);
    const canonicalId = ev.clientEventId.toLowerCase();
    if (set !== undefined) {
      set.add(canonicalId);
    } else {
      manifestEventIdsByCard.set(ev.cardId, new Set([canonicalId]));
    }
  }

  const manifestCardIds = new Set(manifest.recallCards.map((card) => card.id));

  for (const card of cardRows) {
    const dbCardEvents = dbEventsByCard.get(card.id) ?? [];
    if (dbCardEvents.length === 0) continue;

    const manifestEventIds = manifestEventIdsByCard.get(card.id);
    const hasRetainedExtraEvent = dbCardEvents.some(
      (ev) => !manifestEventIds?.has(ev.clientEventId.toLowerCase()),
    );
    const receivedNewEventsWithoutManifestCard =
      !manifestCardIds.has(card.id) && insertedRecallCardIds.has(card.id);
    if (!hasRetainedExtraEvent && !receivedNewEventsWithoutManifestCard) {
      continue;
    }

    const ledgerEvents: RecallEvent[] = [];
    for (const row of dbCardEvents) {
      const rating = asReviewRating(row.rating);
      if (rating === null) continue;
      ledgerEvents.push({
        mode: "recall",
        clientEventId: row.clientEventId,
        cardId: card.id,
        rating,
        clientReviewedAt: row.clientReviewedAt,
        receivedAt: row.receivedAt,
        durationMs: row.durationMs,
      });
    }
    if (ledgerEvents.length === 0) continue;

    const folded = foldRecallCard(
      {
        id: card.id,
        mode: asRecallMode(card.mode),
        createdAt: card.createdAt,
        muted: card.muted,
      },
      ledgerEvents,
    );

    await tx
      .update(recallCards)
      .set({
        dueAt: folded.dueAt,
        stability: folded.stability,
        difficulty: folded.difficulty,
        elapsedDays: folded.elapsedDays,
        scheduledDays: folded.scheduledDays,
        reps: folded.reps,
        lapses: folded.lapses,
        state: folded.state,
        lastReviewAt: folded.lastReviewAt,
      })
      .where(
        and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, card.id)),
      );
  }
}

interface PendingChunkInsert {
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly chunkIndex: number;
  readonly content: string;
  readonly anchor: Record<string, unknown>;
}

async function rebuildRestoredChunks(
  tx: AlmetiaDb,
  spaceId: string,
  manifest: ExportManifestV1,
  embedTexts: EmbedTextsFn,
): Promise<number> {
  const docIds = Array.from(
    new Set([
      ...manifest.documents.map((doc) => doc.id),
      ...manifest.snapshots.map((snap) => snap.documentId),
    ]),
  );
  const highlightIds = manifest.highlights.map((hl) => hl.id);
  const noteIds = manifest.notes.map((note) => note.id);

  if (docIds.length > 0) {
    await tx
      .delete(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          inArray(chunks.documentId, docIds),
          isNull(chunks.highlightId),
          isNull(chunks.noteId),
        ),
      );
  }
  if (highlightIds.length > 0) {
    await tx
      .delete(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          inArray(chunks.highlightId, highlightIds),
        ),
      );
  }
  if (noteIds.length > 0) {
    await tx
      .delete(chunks)
      .where(and(eq(chunks.spaceId, spaceId), inArray(chunks.noteId, noteIds)));
  }

  const pending: PendingChunkInsert[] = [];

  if (docIds.length > 0) {
    const snapRows = await tx
      .select({
        id: documentSnapshots.id,
        documentId: documentSnapshots.documentId,
        markdownContent: documentSnapshots.markdownContent,
        capturedAt: documentSnapshots.capturedAt,
      })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          inArray(documentSnapshots.documentId, docIds),
          isNull(documentSnapshots.deletedAt),
        ),
      )
      .orderBy(asc(documentSnapshots.capturedAt), asc(documentSnapshots.id));

    const latestByDoc = new Map<string, string>();
    for (const snap of snapRows) {
      latestByDoc.set(snap.documentId, snap.markdownContent);
    }
    for (const [documentId, markdownContent] of latestByDoc) {
      for (const tc of chunkMarkdown(markdownContent)) {
        pending.push({
          documentId,
          highlightId: null,
          noteId: null,
          chunkIndex: tc.chunkIndex,
          content: tc.content,
          anchor: { ...tc.anchor },
        });
      }
    }
  }

  for (const highlight of manifest.highlights) {
    const content =
      highlight.note !== null && highlight.note.length > 0
        ? `${highlight.text}\n\nNote: ${highlight.note}`
        : highlight.text;
    pending.push({
      documentId: highlight.documentId,
      highlightId: highlight.id,
      noteId: null,
      chunkIndex: 0,
      content,
      anchor: {},
    });
  }

  for (const note of manifest.notes) {
    const searchable = `${note.title}\n\n${note.bodyMarkdown}`;
    const noteChunks = chunkMarkdown(searchable);
    if (noteChunks.length === 0) {
      pending.push({
        documentId: null,
        highlightId: null,
        noteId: note.id,
        chunkIndex: 0,
        content: searchable,
        anchor: {},
      });
    } else {
      for (const tc of noteChunks) {
        pending.push({
          documentId: null,
          highlightId: null,
          noteId: note.id,
          chunkIndex: tc.chunkIndex,
          content: tc.content,
          anchor: { ...tc.anchor },
        });
      }
    }
  }

  if (pending.length === 0) return 0;

  const embeddings = await embedTexts(pending.map((item) => item.content));
  const rowsToInsert = pending.map((item, idx) => {
    const vector = embeddings[idx] ?? [];
    return {
      spaceId,
      documentId: item.documentId,
      highlightId: item.highlightId,
      noteId: item.noteId,
      chunkIndex: item.chunkIndex,
      content: item.content,
      anchor: item.anchor,
      embedding: vector.length === 1536 ? [...vector] : null,
    };
  });

  const BATCH_SIZE = 200;
  for (let start = 0; start < rowsToInsert.length; start += BATCH_SIZE) {
    await tx
      .insert(chunks)
      .values(rowsToInsert.slice(start, start + BATCH_SIZE));
  }

  return rowsToInsert.length;
}

/** Restores a `formatVersion: 1` manifest atomically into the caller's Space preserving all UUIDs. */
export async function restoreSpaceExport(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: ExportRestoreInput,
  options?: { readonly embedTexts?: EmbedTextsFn | undefined },
): Promise<ExportRestoreOutcome> {
  const { manifest } = input;
  const embedTexts = options?.embedTexts ?? ((texts) => embedBatchTexts(texts));
  const titleCandidates = await embedDocumentTitleCandidates(
    embedTexts,
    manifest.documents,
  );

  try {
    const summary = await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        assertUniqueIds("source", manifest.sources);
        assertUniqueIds("project", manifest.projects);
        assertUniqueIds("tag", manifest.tags);
        assertUniqueIds("document", manifest.documents);
        assertUniqueIds("snapshot", manifest.snapshots);
        assertUniqueIds("highlight", manifest.highlights);
        assertUniqueIds("note", manifest.notes);
        assertUniqueIds("projectItem", manifest.projectItems);
        assertUniqueIds("knowledgeLink", manifest.knowledgeLinks);
        assertUniqueIds("learningEnrolment", manifest.learningEnrolments);
        assertUniqueIds("recallCard", manifest.recallCards);
        assertUniqueIds("reviewEvent", manifest.reviewEvents);

        const sourcesCount = await upsertSources(
          tx,
          actor.spaceId,
          manifest.sources,
        );
        const projectsCount = await upsertProjects(
          tx,
          actor.spaceId,
          manifest.projects,
        );
        const tagsCount = await upsertTags(tx, actor.spaceId, manifest.tags);
        const documentsCount = await upsertDocuments(
          tx,
          actor.spaceId,
          manifest.documents,
          titleCandidates,
        );
        const snapshotsCount = await upsertSnapshots(
          tx,
          actor.spaceId,
          manifest.snapshots,
        );
        const highlightsCount = await upsertHighlights(
          tx,
          actor.spaceId,
          manifest.highlights,
        );
        const notesCount = await upsertNotes(tx, actor.spaceId, manifest.notes);
        const projectItemsCount = await upsertProjectItems(
          tx,
          actor.spaceId,
          manifest.projectItems,
        );
        const knowledgeLinksCount = await upsertKnowledgeLinks(
          tx,
          actor.spaceId,
          manifest.knowledgeLinks,
        );
        const learningEnrolmentsCount = await upsertLearningEnrolments(
          tx,
          actor.spaceId,
          manifest.learningEnrolments,
        );
        const recallCardsCount = await upsertRecallCards(
          tx,
          actor.spaceId,
          manifest.recallCards,
        );
        const reviewResult = await replayReviewEvents(
          tx,
          actor.spaceId,
          manifest.reviewEvents,
        );
        await reconcileRestoredRecallCards(
          tx,
          actor.spaceId,
          manifest,
          reviewResult.insertedRecallCardIds,
        );
        const chunksRebuilt = await rebuildRestoredChunks(
          tx,
          actor.spaceId,
          manifest,
          embedTexts,
        );

        return {
          formatVersion: 1 as const,
          spaceId: actor.spaceId,
          restored: {
            sources: sourcesCount,
            projects: projectsCount,
            documents: documentsCount,
            snapshots: snapshotsCount,
            highlights: highlightsCount,
            notes: notesCount,
            tags: tagsCount,
            projectItems: projectItemsCount,
            knowledgeLinks: knowledgeLinksCount,
            learningEnrolments: learningEnrolmentsCount,
            recallCards: recallCardsCount,
            reviewEvents: reviewResult.inserted,
            chunksRebuilt,
          },
          skippedReviewEvents: reviewResult.skipped,
        };
      },
    );
    return { kind: "ok", value: summary };
  } catch (error) {
    if (error instanceof RestoreAbortError) {
      return { kind: error.kind, message: error.message };
    }
    const pgCode = extractPgErrorCode(error);
    if (pgCode === "23505") {
      return {
        kind: "conflict",
        message:
          "Restore conflicts with an existing primary key or unique value",
      };
    }
    if (pgCode === "23503" || pgCode === "23514") {
      return {
        kind: "bad_request",
        message: "Restore payload violates referential or column invariants",
      };
    }
    throw error;
  }
}

/** Deletes the caller's Space and account: interactive JWT only, Stripe cancel first, Auth Admin first when configured. */
export async function deleteOwnerSpace(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: SpaceDeleteInput,
  deps?: SpaceDeleteDeps,
): Promise<SpaceDeleteOutcome> {
  if (principal.kind !== "jwt") {
    return {
      kind: "forbidden",
      message: "Space deletion requires an interactive owner session",
    };
  }
  if (input.confirmation !== SPACE_DELETE_CONFIRMATION) {
    return {
      kind: "bad_request",
      message: `Confirmation must equal ${SPACE_DELETE_CONFIRMATION}`,
    };
  }

  const supabaseUrl = deps?.supabaseUrl?.trim();
  const serviceRoleKey = deps?.supabaseServiceRoleKey?.trim();
  const hasAuthAdmin =
    supabaseUrl !== undefined &&
    supabaseUrl.length > 0 &&
    serviceRoleKey !== undefined &&
    serviceRoleKey.length > 0;

  if (!hasAuthAdmin && deps?.requireAuthAdmin === true) {
    return {
      kind: "upstream_error",
      status: 503,
      message: "Account deletion requires Supabase Auth Admin configuration",
    };
  }

  return spaceDb.db.transaction(async (lockTx) => {
    await lockTx.execute(sql`
      select pg_advisory_xact_lock(
        hashtext(${SPACE_BILLING_LOCK_NAMESPACE}),
        hashtext(${principal.spaceId})
      )
    `);

    const existingSpace = await lockTx
      .select({ id: spaces.id })
      .from(spaces)
      .where(
        and(
          eq(spaces.id, principal.spaceId),
          eq(spaces.ownerId, principal.userId),
        ),
      )
      .limit(1);
    if (existingSpace[0] === undefined) {
      return { kind: "not_found", message: "Space not found" };
    }

    let stripeCancelled = false;
    if (deps?.cancelStripeSubscription !== undefined) {
      let cancelResult: CancelStripeSubscriptionResult;
      try {
        cancelResult = await deps.cancelStripeSubscription({
          spaceId: principal.spaceId,
          userId: principal.userId,
          tx: lockTx,
        });
      } catch {
        return {
          kind: "upstream_error",
          status: 502,
          message: "Stripe subscription cancellation failed",
        };
      }
      if (!cancelResult.ok) {
        return {
          kind: "upstream_error",
          status: cancelResult.status,
          message: cancelResult.message,
        };
      }
      stripeCancelled = cancelResult.cancelled;
    }

    if (
      supabaseUrl !== undefined &&
      supabaseUrl.length > 0 &&
      serviceRoleKey !== undefined &&
      serviceRoleKey.length > 0
    ) {
      const fetchFn = deps?.fetchFn ?? fetch;
      const baseUrl = supabaseUrl.replace(/\/+$/, "");
      const endpoint = `${baseUrl}/auth/v1/admin/users/${encodeURIComponent(principal.userId)}`;
      let resp: Response;
      try {
        resp = await fetchFn(endpoint, {
          method: "DELETE",
          headers: {
            apikey: serviceRoleKey,
            authorization: `Bearer ${serviceRoleKey}`,
          },
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        return {
          kind: "upstream_error",
          status: 502,
          message: "Auth account deletion failed",
        };
      }
      if (!resp.ok && resp.status !== 404) {
        return {
          kind: "upstream_error",
          status: 502,
          message: "Auth account deletion failed",
        };
      }
      if (resp.status === 404) {
        try {
          await lockTx.execute(
            sql`select * from private.delete_space_account_for_user(${principal.userId}::uuid)`,
          );
        } catch (err) {
          if (extractPgErrorCode(err) !== "P0002") {
            throw err;
          }
        }
      }
      return {
        kind: "ok",
        value: {
          deleted: true,
          spaceId: principal.spaceId,
          userId: principal.userId,
          deletionPath: "auth_admin",
          stripeCancelled,
        },
      };
    }

    try {
      await lockTx.execute(
        sql`select * from private.delete_space_account_for_user(${principal.userId}::uuid)`,
      );
    } catch (err) {
      if (extractPgErrorCode(err) === "P0002") {
        return { kind: "not_found", message: "Space not found" };
      }
      throw err;
    }

    return {
      kind: "ok",
      value: {
        deleted: true,
        spaceId: principal.spaceId,
        userId: principal.userId,
        deletionPath: "rpc",
        stripeCancelled,
      },
    };
  });
}
