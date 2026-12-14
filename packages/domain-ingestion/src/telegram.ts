import { createHash } from "node:crypto";
import {
  type AlmetiaDb,
  chunks,
  documents,
  highlights,
  projectItems,
  sources,
} from "@almetia/db";
import {
  prepareHighlight,
  type TelegramCapturePayload,
  TelegramCapturePayloadSchema,
  type TelegramCaptureTextPayload,
  TelegramCaptureTextPayloadSchema,
  type TelegramCaptureUrlsPayload,
  TelegramCaptureUrlsPayloadSchema,
} from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import { attachDocumentsToProjectInTx } from "./email";
import { canonicalizeUrl, type ExtractedDocument } from "./extract";
import {
  type DocumentTitleIdentity,
  type TitleEmbeddingCandidate,
  titleEmbeddingFor,
} from "./persist";

export {
  type TelegramCapturePayload,
  TelegramCapturePayloadSchema,
  type TelegramCaptureTextPayload,
  TelegramCaptureTextPayloadSchema,
  type TelegramCaptureUrlsPayload,
  TelegramCaptureUrlsPayloadSchema,
};

export const TELEGRAM_SOURCE_NAME = "Telegram Bot" as const;

export interface MaterializedTelegramUrlsResult {
  readonly sourceId: string;
  readonly firstDocumentId: string | null;
  readonly documentIds: readonly string[];
  readonly cacheUrlDocumentIds: readonly string[];
  readonly retriedDocumentIds: readonly string[];
  readonly documentsCreated: number;
  readonly documentsMatched: number;
}

export interface MaterializedTelegramTextResult {
  readonly highlightId: string;
  readonly created: boolean;
}

export const TITLE_SOURCE_URL_FALLBACK = "url_fallback" as const;
export const TITLE_SOURCE_EXTRACTED = "extracted" as const;
export const TITLE_SOURCE_USER = "user" as const;

const YOUTUBE_PLACEHOLDER_TITLE = "watch (www.youtube.com)";

export function derivePlaceholderTitleFromUrl(canonicalUrl: string): string {
  try {
    const parsed = new URL(canonicalUrl);
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const last = segments[segments.length - 1];
    if (last && last.length > 0) {
      const decoded = decodeURIComponent(last).replace(/[-_]+/g, " ").trim();
      if (decoded.length > 0) {
        return `${decoded} (${parsed.hostname})`.slice(0, 300);
      }
    }
    return parsed.hostname.slice(0, 300);
  } catch {
    return canonicalUrl.slice(0, 300);
  }
}

export interface TitleCheckInput {
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly documentKind: ExtractedDocument["documentKind"];
  readonly extractedTitle: string;
  readonly titleSource?: unknown;
}

export type TitleDecision =
  | { readonly kind: "replace"; readonly title: string }
  | { readonly kind: "keep" };

function urlFallbackTitles(canonicalUrl: string): readonly string[] {
  const fallbacks = [
    canonicalUrl,
    canonicalUrl.slice(0, 300),
    derivePlaceholderTitleFromUrl(canonicalUrl),
  ];
  try {
    return [...fallbacks, new URL(canonicalUrl).hostname.slice(0, 300)];
  } catch {
    return fallbacks;
  }
}

export function isPlaceholderDocumentTitle(
  input: TitleCheckInput,
): TitleDecision {
  if (
    input.titleSource === TITLE_SOURCE_USER ||
    input.titleSource === TITLE_SOURCE_EXTRACTED
  ) {
    return { kind: "keep" };
  }
  const fallbacks =
    input.canonicalUrl === null ? [] : urlFallbackTitles(input.canonicalUrl);
  const extractedTitle = input.extractedTitle.trim();
  if (extractedTitle.length === 0 || fallbacks.includes(extractedTitle)) {
    return { kind: "keep" };
  }
  const isUrlFallback = fallbacks.includes(input.title);
  const isYoutubePlaceholder =
    input.documentKind === "video" && input.title === YOUTUBE_PLACEHOLDER_TITLE;
  return isUrlFallback || isYoutubePlaceholder
    ? { kind: "replace", title: extractedTitle }
    : { kind: "keep" };
}

export async function ensureTelegramSourceInTx(
  tx: AlmetiaDb,
  spaceId: string,
): Promise<string> {
  await tx
    .insert(sources)
    .values({
      spaceId,
      kind: "telegram",
      name: TELEGRAM_SOURCE_NAME,
      externalId: null,
      cursor: {},
    })
    .onConflictDoNothing();

  const existing = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.spaceId, spaceId),
        eq(sources.kind, "telegram"),
        eq(sources.name, TELEGRAM_SOURCE_NAME),
        isNull(sources.externalId),
        isNull(sources.deletedAt),
      ),
    )
    .limit(1);

  const row = existing[0];
  if (row === undefined) {
    throw new Error("Unable to resolve Telegram Source row");
  }
  return row.id;
}

export interface TelegramUrlDocumentPlan extends DocumentTitleIdentity {
  readonly canonicalUrl: string;
}

export function planTelegramUrlDocuments(
  payload: TelegramCaptureUrlsPayload,
): readonly TelegramUrlDocumentPlan[] {
  const plans: TelegramUrlDocumentPlan[] = [];
  const seenCanonical = new Set<string>();
  for (const rawUrl of payload.urls) {
    let canonical: string;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        continue;
      }
      canonical = canonicalizeUrl(parsed.toString());
    } catch {
      continue;
    }
    if (seenCanonical.has(canonical)) continue;
    seenCanonical.add(canonical);
    plans.push({
      canonicalUrl: canonical,
      title: derivePlaceholderTitleFromUrl(canonical),
      author: payload.attribution,
    });
  }
  return plans;
}

export async function materializeTelegramUrlsInTx(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly payload: TelegramCaptureUrlsPayload;
    readonly activeProjectId: string | null;
    readonly titleEmbeddings?: readonly TitleEmbeddingCandidate[] | undefined;
  },
): Promise<MaterializedTelegramUrlsResult> {
  const sourceId = await ensureTelegramSourceInTx(tx, input.spaceId);
  const documentIds: string[] = [];
  const cacheUrlDocumentIds: string[] = [];
  const retriedDocumentIds: string[] = [];
  let documentsCreated = 0;
  let documentsMatched = 0;

  for (const plan of planTelegramUrlDocuments(input.payload)) {
    const canonical = plan.canonicalUrl;

    const metadata: Record<string, unknown> = {
      titleSource: TITLE_SOURCE_URL_FALLBACK,
      telegramUpdateId: input.payload.updateId,
      telegramMessageId: input.payload.messageId,
      ...(input.payload.attribution !== null
        ? { attribution: input.payload.attribution }
        : {}),
      ...(input.payload.sentAtIso !== null
        ? { sentAt: input.payload.sentAtIso }
        : {}),
    };

    const inserted = await tx
      .insert(documents)
      .values({
        spaceId: input.spaceId,
        sourceId,
        kind: "web",
        title: plan.title,
        author: plan.author,
        titleEmbedding: titleEmbeddingFor(input.titleEmbeddings ?? [], plan),
        canonicalUrl: canonical,
        externalId: `telegram:${String(input.payload.updateId)}:${createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16)}`,
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "pending",
        metadata,
      })
      .onConflictDoNothing()
      .returning({ id: documents.id });

    if (inserted[0] !== undefined) {
      documentsCreated += 1;
      documentIds.push(inserted[0].id);
      cacheUrlDocumentIds.push(inserted[0].id);
    } else {
      const existingRows = await tx
        .select({
          id: documents.id,
          fetchStatus: documents.fetchStatus,
          fetchError: documents.fetchError,
          fetchAttempts: documents.fetchAttempts,
        })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, input.spaceId),
            eq(documents.canonicalUrl, canonical),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      const existing = existingRows[0];
      if (existing !== undefined) {
        documentsMatched += 1;
        documentIds.push(existing.id);
        if (existing.fetchStatus === "pending") {
          cacheUrlDocumentIds.push(existing.id);
          if (existing.fetchAttempts > 0) {
            retriedDocumentIds.push(existing.id);
          }
        } else if (
          existing.fetchStatus === "failed" &&
          existing.fetchError !== "blocked_target"
        ) {
          const reset = await tx
            .update(documents)
            .set({ fetchStatus: "pending", fetchError: null })
            .where(
              and(
                eq(documents.spaceId, input.spaceId),
                eq(documents.id, existing.id),
                eq(documents.fetchStatus, "failed"),
              ),
            )
            .returning({ id: documents.id });
          if (reset[0] !== undefined) {
            cacheUrlDocumentIds.push(existing.id);
            retriedDocumentIds.push(existing.id);
          }
        }
      }
    }
  }

  await attachDocumentsToProjectInTx(
    tx,
    input.spaceId,
    input.activeProjectId,
    documentIds,
  );

  return {
    sourceId,
    firstDocumentId: documentIds[0] ?? null,
    documentIds,
    cacheUrlDocumentIds,
    retriedDocumentIds,
    documentsCreated,
    documentsMatched,
  };
}

export async function materializeTelegramTextHighlightInTx(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly payload: TelegramCaptureTextPayload;
    readonly activeProjectId: string | null;
    readonly embedding: readonly number[] | null;
  },
): Promise<MaterializedTelegramTextResult> {
  const attributedTo =
    input.payload.attribution ??
    (input.payload.username !== null
      ? `@${input.payload.username}`
      : input.payload.firstName);

  const prepared = prepareHighlight({
    kind: "standalone",
    text: input.payload.text,
    note: null,
    color: null,
    provenance: "unverified",
    attribution: {
      attributedTo,
      attributedWork: "Telegram",
      attributedUrl: null,
      attributedLocator: `telegram:msg:${String(input.payload.messageId)}`,
    },
  });

  const contentHash = createHash("sha256")
    .update(prepared.hashMaterial, "utf8")
    .digest("hex");

  const inserted = await tx
    .insert(highlights)
    .values({
      spaceId: input.spaceId,
      documentId: null,
      text: prepared.text,
      note: prepared.note,
      color: prepared.color,
      provenance: prepared.originColumns.provenance,
      attributedTo: prepared.originColumns.attributedTo,
      attributedWork: prepared.originColumns.attributedWork,
      attributedUrl: prepared.originColumns.attributedUrl,
      attributedLocator: prepared.originColumns.attributedLocator,
      contentHash,
    })
    .onConflictDoNothing()
    .returning({ id: highlights.id });

  let highlightId: string;
  let created = false;
  if (inserted[0] !== undefined) {
    highlightId = inserted[0].id;
    created = true;
    await tx.insert(chunks).values({
      spaceId: input.spaceId,
      documentId: null,
      highlightId,
      chunkIndex: 0,
      content: prepared.text,
      embedding:
        input.embedding !== null && input.embedding.length === 1536
          ? [...input.embedding]
          : null,
    });
  } else {
    const existingRows = await tx
      .select({ id: highlights.id })
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, input.spaceId),
          isNull(highlights.documentId),
          isNull(highlights.convertedFromDocumentId),
          eq(highlights.contentHash, contentHash),
          isNull(highlights.deletedAt),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (existing === undefined) {
      throw new Error(
        "Telegram Standalone Highlight insert conflict did not resolve row",
      );
    }
    highlightId = existing.id;
  }

  if (input.activeProjectId !== null) {
    await tx
      .insert(projectItems)
      .values({
        spaceId: input.spaceId,
        projectId: input.activeProjectId,
        documentId: null,
        highlightId,
        noteId: null,
      })
      .onConflictDoNothing();
  }

  return { highlightId, created };
}
