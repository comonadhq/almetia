import { createHash, randomUUID } from "node:crypto";
import {
  type AlmetiaDb,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  knowledgeLinks,
  notes,
  projectItems,
  recallCards,
  reviewLogs,
} from "@almetia/db";
import {
  AiService,
  FakeAiLayer,
  type GhostreaderInput,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  canEnrollDocumentForRecall,
  clampReviewedAt,
  type RecallCardState,
  type ReviewInput,
  scheduleRecallCard,
  selectDailyQueue,
} from "@almetia/domain-recall";
import { logWarn } from "@almetia/logger";
import {
  type BrainState,
  contentHashMaterial,
  type HighlightAnchor,
  HighlightAnchorSchema,
  type HighlightProvenance,
  HighlightProvenanceSchema,
  type KnowledgeRelation,
  type PreparedHighlight,
  prepareHighlight,
  type RecallMode,
  type ReviewRating,
  type StandaloneHighlightCreateInput,
  type StandaloneHighlightUpdateInput,
} from "@almetia/schemas";
import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  ne,
  TransactionRollbackError,
} from "drizzle-orm";
import { Data, Effect, type Layer } from "effect";
import { z } from "zod";

const StoredReviewCardSchema = z.object({
  id: z.string(),
  mode: z.enum(["passive_resurface", "cloze", "qa"]),
  dueAt: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  scheduledDays: z.number(),
  reps: z.number(),
  lapses: z.number(),
  state: z.number(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
});

export type { ReviewInput };

export class ReviewConflict extends Data.TaggedError("ReviewConflict")<{
  readonly eventId: string;
  readonly cardId: string;
  readonly existingCardId: string;
  readonly existingRating: number;
  readonly rating: ReviewRating;
  readonly message: string;
}> {}

export interface ReviewResult {
  readonly card: {
    readonly id: string;
    readonly mode: RecallMode;
    readonly dueAt: string;
    readonly stability: number;
    readonly difficulty: number;
    readonly scheduledDays: number;
    readonly reps: number;
    readonly lapses: number;
    readonly state: number;
    readonly syncSeq?: number | undefined;
    readonly syncXid?: number | undefined;
  };
  readonly reviewLogId: string;
  readonly eventId: string;
  readonly deduplicated: boolean;
}

export type SubmitRecallReviewOutcome =
  | { readonly kind: "ok"; readonly value: ReviewResult }
  | { readonly kind: "not_found" }
  | { readonly kind: "conflict"; readonly error: ReviewConflict };

function resolveAiLayer(): Layer.Layer<AiService> {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (apiKey !== undefined && apiKey.trim().length > 0) {
    return makeGatewayAiLayer({ apiKey });
  }
  return FakeAiLayer;
}

export async function embedBatchTexts(
  texts: readonly string[],
  aiLayer: Layer.Layer<AiService> = resolveAiLayer(),
): Promise<readonly (readonly number[])[]> {
  if (texts.length === 0) return [];
  const program = Effect.flatMap(AiService, (svc) =>
    svc.embedTexts(texts),
  ).pipe(
    Effect.catchTag("AiError", (err) =>
      Effect.sync(() => {
        logWarn("ai.embed.degraded", {
          count: texts.length,
          operation: err.operation,
          message: err.message,
        });
        return texts.map((): readonly number[] => []);
      }),
    ),
  );
  return Effect.runPromise(Effect.provide(program, aiLayer));
}

export async function embedQueryText(text: string): Promise<readonly number[]> {
  const vectors = await embedBatchTexts([text]);
  return vectors[0] ?? [];
}

export async function askGhostreaderWithAi(input: GhostreaderInput) {
  return Effect.runPromise(
    Effect.provide(
      Effect.flatMap(AiService, (svc) => svc.askGhostreader(input)),
      resolveAiLayer(),
    ),
  );
}

function sha256Hex(material: string): string {
  return createHash("sha256").update(material, "utf8").digest("hex");
}

function isPgErrorCode(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if ("code" in current && current.code === code) {
        return true;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return false;
}

function asBrainState(value: string | null | undefined): BrainState | null {
  if (value === "none" || value === "reference" || value === "evergreen") {
    return value;
  }
  return null;
}

function asRecallMode(value: string): RecallMode {
  if (value === "cloze" || value === "qa") return value;
  return "passive_resurface";
}

function asHighlightProvenance(
  value: string | null | undefined,
): HighlightProvenance | null {
  const parsed = HighlightProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseHighlightAnchor(value: unknown): HighlightAnchor | null {
  const parsed = HighlightAnchorSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface HighlightDto {
  readonly id: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly provenance: HighlightProvenance | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly anchor: HighlightAnchor | null;
  readonly createdAt: string;
}

export type CreateHighlightOutcome =
  | {
      readonly kind: "ok";
      readonly value: {
        readonly highlight: HighlightDto;
        readonly deduplicated: boolean;
        readonly recallCardCreated: boolean;
      };
    }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "invalid_anchor"; readonly message: string };

export type StandaloneHighlightOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "bad_request"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly reason: "target_conflict";
      readonly existingHighlightId: string;
      readonly message: string;
    };

export interface DocumentDeleteConversionResult {
  readonly documentId: string;
  readonly deletedAt: string;
  readonly convertedHighlightCount: number;
  readonly convertedHighlightIds: readonly string[];
}

function serializeHighlightRow(
  row: typeof highlights.$inferSelect,
): HighlightDto {
  return {
    id: row.id,
    documentId: row.documentId,
    text: row.text,
    note: row.note,
    color: row.color,
    locationStart: row.locationStart,
    provenance: asHighlightProvenance(row.provenance),
    attributedTo: row.attributedTo,
    attributedWork: row.attributedWork,
    attributedUrl: row.attributedUrl,
    attributedLocator: row.attributedLocator,
    convertedFromDocumentId: row.convertedFromDocumentId,
    anchor: parseHighlightAnchor(row.anchor),
    createdAt: row.createdAt.toISOString(),
  };
}

function matchesStandalonePayload(
  existing: typeof highlights.$inferSelect,
  prepared: PreparedHighlight,
): boolean {
  return (
    existing.text === prepared.text &&
    existing.note === prepared.note &&
    existing.color === prepared.color &&
    existing.provenance === prepared.originColumns.provenance &&
    existing.attributedTo === prepared.originColumns.attributedTo &&
    existing.attributedWork === prepared.originColumns.attributedWork &&
    existing.attributedUrl === prepared.originColumns.attributedUrl &&
    existing.attributedLocator === prepared.originColumns.attributedLocator
  );
}

async function findActiveDirectStandaloneByHash(
  tx: AlmetiaDb,
  spaceId: string,
  contentHash: string,
  excludeId?: string,
): Promise<typeof highlights.$inferSelect | undefined> {
  const conditions = [
    eq(highlights.spaceId, spaceId),
    isNull(highlights.documentId),
    isNull(highlights.convertedFromDocumentId),
    eq(highlights.contentHash, contentHash),
    isNull(highlights.deletedAt),
  ];
  if (excludeId !== undefined) {
    conditions.push(ne(highlights.id, excludeId));
  }
  const rows = await tx
    .select()
    .from(highlights)
    .where(and(...conditions))
    .limit(1);
  return rows[0];
}

export async function createHighlightAndIndex(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly documentId: string;
    readonly text: string;
    readonly note?: string | null | undefined;
    readonly color?: string | null | undefined;
    readonly locationStart?: string | null | undefined;
    readonly locationEnd?: string | null | undefined;
    readonly chapter?: string | null | undefined;
    readonly anchor?: HighlightAnchor | null | undefined;
  },
): Promise<CreateHighlightOutcome> {
  const docRows = await tx
    .select({ id: documents.id, brainStatus: documents.brainStatus })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, input.documentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  const doc = docRows[0];
  if (doc === undefined) {
    return { kind: "not_found", message: "Document not found" };
  }

  if (input.anchor !== undefined && input.anchor !== null) {
    const snapRows = await tx
      .select({ id: documentSnapshots.id })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.id, input.anchor.snapshotId),
          eq(documentSnapshots.documentId, doc.id),
          isNull(documentSnapshots.deletedAt),
        ),
      )
      .limit(1);
    if (snapRows[0] === undefined) {
      return {
        kind: "invalid_anchor",
        message: "Anchor snapshot does not belong to this Document",
      };
    }
  }

  const prepared = prepareHighlight({
    kind: "document",
    documentId: doc.id,
    text: input.text,
    note: input.note,
    color: input.color,
    locationStart: input.locationStart,
    locationEnd: input.locationEnd,
    chapter: input.chapter,
    anchor: input.anchor,
  });
  const contentHash = sha256Hex(prepared.hashMaterial);

  const findExisting = async () => {
    const rows = await tx
      .select()
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          eq(highlights.documentId, doc.id),
          eq(highlights.contentHash, contentHash),
          isNull(highlights.deletedAt),
        ),
      )
      .limit(1);
    return rows[0];
  };

  const existing = await findExisting();
  if (existing !== undefined) {
    return {
      kind: "ok",
      value: {
        highlight: serializeHighlightRow(existing),
        deduplicated: true,
        recallCardCreated: false,
      },
    };
  }

  let row: typeof highlights.$inferSelect | undefined;
  try {
    const inserted = await tx.transaction(async (sp) =>
      sp
        .insert(highlights)
        .values({
          spaceId,
          documentId: doc.id,
          text: prepared.text,
          note: prepared.note,
          color: prepared.color,
          locationStart: prepared.locationStart,
          locationEnd: prepared.locationEnd,
          chapter: prepared.chapter,
          anchor: prepared.anchor ?? {},
          contentHash,
        })
        .returning(),
    );
    row = inserted[0];
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      const raced = await findExisting();
      if (raced !== undefined) {
        return {
          kind: "ok",
          value: {
            highlight: serializeHighlightRow(raced),
            deduplicated: true,
            recallCardCreated: false,
          },
        };
      }
    }
    throw error;
  }

  if (row === undefined) {
    throw new Error("Failed to insert highlight");
  }

  const chunkContent = prepared.note
    ? `${prepared.text}\n\nNote: ${prepared.note}`
    : prepared.text;
  const embedding = await embedQueryText(chunkContent);
  await tx.insert(chunks).values({
    spaceId,
    documentId: doc.id,
    highlightId: row.id,
    chunkIndex: 0,
    content: chunkContent,
    embedding: embedding.length === 1536 ? [...embedding] : null,
  });

  let recallCardCreated = false;
  const brainStatus = asBrainState(doc.brainStatus);
  if (brainStatus !== null && canEnrollDocumentForRecall(brainStatus)) {
    await tx.insert(recallCards).values({
      spaceId,
      highlightId: row.id,
      mode: "passive_resurface",
      front: row.text,
      back: row.note,
    });
    recallCardCreated = true;
  }

  return {
    kind: "ok",
    value: {
      highlight: serializeHighlightRow(row),
      deduplicated: false,
      recallCardCreated,
    },
  };
}

export async function createStandaloneHighlight(
  tx: AlmetiaDb,
  spaceId: string,
  input: StandaloneHighlightCreateInput,
): Promise<
  StandaloneHighlightOutcome<{
    readonly highlight: HighlightDto;
    readonly deduplicated: boolean;
    readonly recallCardCreated: false;
  }>
> {
  const prepared = prepareHighlight({
    kind: "standalone",
    text: input.text,
    note: input.note,
    color: input.color,
    provenance: input.provenance,
    attribution: {
      attributedTo: input.attributedTo,
      attributedWork: input.attributedWork,
      attributedUrl: input.attributedUrl,
      attributedLocator: input.attributedLocator,
    },
  });
  const contentHash = sha256Hex(prepared.hashMaterial);

  const existing = await findActiveDirectStandaloneByHash(
    tx,
    spaceId,
    contentHash,
  );
  if (existing !== undefined) {
    if (matchesStandalonePayload(existing, prepared)) {
      return {
        kind: "ok",
        value: {
          highlight: serializeHighlightRow(existing),
          deduplicated: true,
          recallCardCreated: false,
        },
      };
    }
    return {
      kind: "conflict",
      reason: "target_conflict",
      existingHighlightId: existing.id,
      message:
        "A Standalone Highlight with matching text already exists with different attributes",
    };
  }

  let row: typeof highlights.$inferSelect | undefined;
  try {
    const inserted = await tx.transaction(async (sp) =>
      sp
        .insert(highlights)
        .values({
          spaceId,
          documentId: null,
          text: prepared.text,
          note: prepared.note,
          color: prepared.color,
          provenance: prepared.originColumns.provenance,
          attributedTo: prepared.originColumns.attributedTo,
          attributedWork: prepared.originColumns.attributedWork,
          attributedUrl: prepared.originColumns.attributedUrl,
          attributedLocator: prepared.originColumns.attributedLocator,
          convertedFromDocumentId: null,
          anchor: {},
          contentHash,
        })
        .returning(),
    );
    row = inserted[0];
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      const raced = await findActiveDirectStandaloneByHash(
        tx,
        spaceId,
        contentHash,
      );
      if (raced !== undefined) {
        if (matchesStandalonePayload(raced, prepared)) {
          return {
            kind: "ok",
            value: {
              highlight: serializeHighlightRow(raced),
              deduplicated: true,
              recallCardCreated: false,
            },
          };
        }
        return {
          kind: "conflict",
          reason: "target_conflict",
          existingHighlightId: raced.id,
          message:
            "A Standalone Highlight with matching text already exists with different attributes",
        };
      }
    }
    throw error;
  }

  if (row === undefined) {
    throw new Error("Failed to insert standalone highlight");
  }

  const chunkContent = prepared.note
    ? `${prepared.text}\n\nNote: ${prepared.note}`
    : prepared.text;
  const embedding = await embedQueryText(chunkContent);
  await tx.insert(chunks).values({
    spaceId,
    documentId: null,
    highlightId: row.id,
    chunkIndex: 0,
    content: chunkContent,
    embedding: embedding.length === 1536 ? [...embedding] : null,
  });

  return {
    kind: "ok",
    value: {
      highlight: serializeHighlightRow(row),
      deduplicated: false,
      recallCardCreated: false,
    },
  };
}

export async function updateStandaloneHighlight(
  tx: AlmetiaDb,
  spaceId: string,
  input: StandaloneHighlightUpdateInput,
): Promise<StandaloneHighlightOutcome<{ readonly highlight: HighlightDto }>> {
  const existingRows = await tx
    .select()
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, input.id),
        isNull(highlights.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const existing = existingRows[0];
  if (existing === undefined) {
    return { kind: "not_found", message: "Highlight not found" };
  }
  if (existing.documentId !== null) {
    return {
      kind: "bad_request",
      message:
        "Highlight belongs to a Document and cannot be updated as a Standalone Highlight",
    };
  }

  const nextText = input.text !== undefined ? input.text.trim() : existing.text;
  const nextNote = input.note !== undefined ? input.note : existing.note;
  const nextColor = input.color !== undefined ? input.color : existing.color;
  const nextProvenance =
    input.provenance ??
    asHighlightProvenance(existing.provenance) ??
    "unverified";
  const nextAttributedTo =
    input.attributedTo !== undefined
      ? input.attributedTo
      : existing.attributedTo;
  const nextAttributedWork =
    input.attributedWork !== undefined
      ? input.attributedWork
      : existing.attributedWork;
  const nextAttributedUrl =
    input.attributedUrl !== undefined
      ? input.attributedUrl
      : existing.attributedUrl;
  const nextAttributedLocator =
    input.attributedLocator !== undefined
      ? input.attributedLocator
      : existing.attributedLocator;
  const nextContentHash = sha256Hex(
    contentHashMaterial({ kind: "standalone" }, nextText),
  );

  let updated: typeof highlights.$inferSelect | undefined;
  try {
    const rows = await tx.transaction(async (sp) =>
      sp
        .update(highlights)
        .set({
          text: nextText,
          note: nextNote,
          color: nextColor,
          provenance: nextProvenance,
          attributedTo: nextAttributedTo,
          attributedWork: nextAttributedWork,
          attributedUrl: nextAttributedUrl,
          attributedLocator: nextAttributedLocator,
          contentHash: nextContentHash,
        })
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, existing.id),
            isNull(highlights.deletedAt),
          ),
        )
        .returning(),
    );
    updated = rows[0];
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      const collider = await findActiveDirectStandaloneByHash(
        tx,
        spaceId,
        nextContentHash,
        existing.id,
      );
      if (collider !== undefined) {
        return {
          kind: "conflict",
          reason: "target_conflict",
          existingHighlightId: collider.id,
          message: "Another Standalone Highlight already uses this text",
        };
      }
    }
    throw error;
  }

  if (updated === undefined) {
    return { kind: "not_found", message: "Highlight not found" };
  }

  if (nextText !== existing.text || nextNote !== existing.note) {
    const chunkContent = nextNote
      ? `${nextText}\n\nNote: ${nextNote}`
      : nextText;
    const embedding = await embedQueryText(chunkContent);
    const updatedChunks = await tx
      .update(chunks)
      .set({
        content: chunkContent,
        embedding: embedding.length === 1536 ? [...embedding] : null,
      })
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.highlightId, updated.id),
          isNull(chunks.deletedAt),
        ),
      )
      .returning({ id: chunks.id });
    if (updatedChunks.length === 0) {
      await tx.insert(chunks).values({
        spaceId,
        documentId: null,
        highlightId: updated.id,
        chunkIndex: 0,
        content: chunkContent,
        embedding: embedding.length === 1536 ? [...embedding] : null,
      });
    }
  }

  return {
    kind: "ok",
    value: { highlight: serializeHighlightRow(updated) },
  };
}

export async function deleteDocumentConvertingHighlights(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<DocumentDeleteConversionResult | null> {
  const docRows = await tx
    .select({
      id: documents.id,
      title: documents.title,
      author: documents.author,
      canonicalUrl: documents.canonicalUrl,
    })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const doc = docRows[0];
  if (doc === undefined) {
    return null;
  }

  const docHighlights = await tx
    .select({
      id: highlights.id,
      text: highlights.text,
      locationStart: highlights.locationStart,
      chapter: highlights.chapter,
    })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.documentId, doc.id),
        isNull(highlights.deletedAt),
      ),
    )
    .orderBy(asc(highlights.id))
    .for("update");

  for (const hl of docHighlights) {
    const standaloneHash = sha256Hex(
      contentHashMaterial({ kind: "standalone" }, hl.text),
    );
    await tx
      .update(highlights)
      .set({
        documentId: null,
        convertedFromDocumentId: doc.id,
        provenance: "verified",
        attributedTo: doc.author,
        attributedWork: doc.title,
        attributedUrl: doc.canonicalUrl,
        attributedLocator: hl.locationStart ?? hl.chapter ?? null,
        locationStart: null,
        locationEnd: null,
        chapter: null,
        anchor: {},
        contentHash: standaloneHash,
      })
      .where(and(eq(highlights.spaceId, spaceId), eq(highlights.id, hl.id)));
  }

  const now = new Date();

  await tx
    .update(chunks)
    .set({ documentId: null })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.documentId, doc.id),
        isNotNull(chunks.highlightId),
        isNull(chunks.deletedAt),
      ),
    );

  await tx
    .update(chunks)
    .set({ deletedAt: now })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.documentId, doc.id),
        isNull(chunks.highlightId),
        isNull(chunks.deletedAt),
      ),
    );

  await tx
    .update(documentSnapshots)
    .set({ deletedAt: now })
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        eq(documentSnapshots.documentId, doc.id),
        isNull(documentSnapshots.deletedAt),
      ),
    );

  await tx
    .update(projectItems)
    .set({ deletedAt: now })
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.documentId, doc.id),
        isNull(projectItems.deletedAt),
      ),
    );

  await tx
    .update(documents)
    .set({ deletedAt: now })
    .where(and(eq(documents.spaceId, spaceId), eq(documents.id, doc.id)));

  return {
    documentId: doc.id,
    deletedAt: now.toISOString(),
    convertedHighlightCount: docHighlights.length,
    convertedHighlightIds: docHighlights.map((hl) => hl.id),
  };
}

export async function upsertEvergreenNote(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly title: string;
    readonly slug: string;
    readonly bodyMarkdown: string;
    readonly links?: readonly {
      readonly toType: "document" | "highlight" | "note";
      readonly toId: string;
      readonly relation: KnowledgeRelation;
    }[];
  },
) {
  const existing = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.slug, input.slug),
        isNull(notes.deletedAt),
      ),
    )
    .limit(1);

  let noteRow = existing[0];
  if (noteRow === undefined) {
    const inserted = await tx
      .insert(notes)
      .values({
        spaceId,
        title: input.title,
        slug: input.slug,
        bodyMarkdown: input.bodyMarkdown,
      })
      .returning();
    noteRow = inserted[0];
  } else {
    const updated = await tx
      .update(notes)
      .set({ title: input.title, bodyMarkdown: input.bodyMarkdown })
      .where(and(eq(notes.spaceId, spaceId), eq(notes.id, noteRow.id)))
      .returning();
    noteRow = updated[0];
  }

  if (noteRow === undefined) {
    throw new Error("Failed to upsert note");
  }

  await tx
    .delete(chunks)
    .where(and(eq(chunks.spaceId, spaceId), eq(chunks.noteId, noteRow.id)));

  const searchable = `${noteRow.title}\n\n${noteRow.bodyMarkdown}`;
  const embedding = await embedQueryText(searchable);
  await tx.insert(chunks).values({
    spaceId,
    noteId: noteRow.id,
    chunkIndex: 0,
    content: searchable,
    embedding: embedding.length === 1536 ? [...embedding] : null,
  });

  let linksCreated = 0;
  for (const link of input.links ?? []) {
    await tx.insert(knowledgeLinks).values({
      spaceId,
      fromType: "note",
      fromId: noteRow.id,
      toType: link.toType,
      toId: link.toId,
      relation: link.relation,
    });
    linksCreated += 1;
  }

  return {
    note: {
      id: noteRow.id,
      title: noteRow.title,
      slug: noteRow.slug,
      bodyMarkdown: noteRow.bodyMarkdown,
      createdAt: noteRow.createdAt.toISOString(),
      updatedAt: noteRow.updatedAt.toISOString(),
    },
    linksCreated,
  };
}

export async function getDailyRecallQueue(
  tx: AlmetiaDb,
  spaceId: string,
  limit: number,
  now: Date = new Date(),
) {
  const rows = await tx
    .select({
      card: recallCards,
      highlightText: highlights.text,
      highlightNote: highlights.note,
      highlightAttributedWork: highlights.attributedWork,
      highlightAttributedTo: highlights.attributedTo,
      documentId: documents.id,
      documentTitle: documents.title,
      documentAuthor: documents.author,
      documentBrainStatus: documents.brainStatus,
    })
    .from(recallCards)
    .leftJoin(highlights, eq(highlights.id, recallCards.highlightId))
    .leftJoin(documents, eq(documents.id, highlights.documentId))
    .where(and(eq(recallCards.spaceId, spaceId), isNull(recallCards.deletedAt)))
    .orderBy(desc(recallCards.dueAt));

  const candidates = rows.map((row) => ({
    card: {
      id: row.card.id,
      mode: asRecallMode(row.card.mode),
      dueAt: row.card.dueAt,
      stability: row.card.stability,
      difficulty: row.card.difficulty,
      elapsedDays: row.card.elapsedDays,
      scheduledDays: row.card.scheduledDays,
      reps: row.card.reps,
      lapses: row.card.lapses,
      state: row.card.state,
      lastReviewAt: row.card.lastReviewAt,
      muted: row.card.muted,
    } satisfies RecallCardState,
    documentBrainStatus: asBrainState(row.documentBrainStatus),
    front: row.card.front,
    back: row.card.back,
    highlightId: row.card.highlightId,
    highlightNote: row.highlightNote,
    documentId: row.documentId,
    documentTitle:
      row.documentTitle ??
      row.highlightAttributedWork ??
      row.highlightAttributedTo,
    documentAuthor: row.documentAuthor ?? row.highlightAttributedTo,
  }));

  const allDue = selectDailyQueue(candidates, {
    now,
    limit: candidates.length,
  });
  const selected = allDue.slice(0, Math.max(0, limit));
  return {
    totalDue: allDue.length,
    cards: selected.map((item) => ({
      id: item.card.id,
      mode: item.card.mode,
      front: item.front,
      back: item.back,
      dueAt: item.card.dueAt.toISOString(),
      reps: item.card.reps,
      lapses: item.card.lapses,
      stability: item.card.stability,
      difficulty: item.card.difficulty,
      state: item.card.state,
      highlightId: item.highlightId,
      highlightNote: item.highlightNote,
      documentId: item.documentId,
      documentTitle: item.documentTitle,
      documentAuthor: item.documentAuthor,
    })),
  };
}

function serializeCardResult(card: {
  readonly id: string;
  readonly mode: RecallMode;
  readonly dueAt: Date;
  readonly stability: number;
  readonly difficulty: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly syncSeq?: number | undefined;
  readonly syncXid?: number | undefined;
}): ReviewResult["card"] {
  return {
    id: card.id,
    mode: card.mode,
    dueAt: card.dueAt.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    scheduledDays: card.scheduledDays,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    ...(card.syncSeq !== undefined ? { syncSeq: card.syncSeq } : {}),
    ...(card.syncXid !== undefined ? { syncXid: card.syncXid } : {}),
  };
}

function resolveReplayCard(
  fallback: {
    readonly id: string;
    readonly mode: RecallMode;
    readonly dueAt: Date;
    readonly stability: number;
    readonly difficulty: number;
    readonly scheduledDays: number;
    readonly reps: number;
    readonly lapses: number;
    readonly state: number;
    readonly syncSeq?: number | undefined;
    readonly syncXid?: number | undefined;
  },
  storedSnapshot: Record<string, unknown> | null,
): ReviewResult["card"] {
  const parsed = StoredReviewCardSchema.safeParse(storedSnapshot);
  if (parsed.success) {
    return parsed.data;
  }
  return serializeCardResult(fallback);
}

function buildReviewResult(
  card: ReviewResult["card"],
  reviewLogId: string,
  eventId: string,
  deduplicated: boolean,
): ReviewResult {
  return {
    card,
    reviewLogId,
    eventId,
    deduplicated,
  };
}

export async function submitRecallReview(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly eventId?: string | undefined;
    readonly reviewedAt?: string | Date | undefined;
    readonly reviewDurationMs?: number | undefined;
  },
  now: Date = new Date(),
): Promise<SubmitRecallReviewOutcome> {
  const rows = await tx
    .select()
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        eq(recallCards.id, input.cardId),
        isNull(recallCards.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const existing = rows[0];
  if (existing === undefined) {
    return { kind: "not_found" };
  }

  const existingMode = asRecallMode(existing.mode);

  if (input.eventId !== undefined) {
    const existingLogs = await tx
      .select({
        id: reviewLogs.id,
        cardId: reviewLogs.cardId,
        rating: reviewLogs.rating,
        clientEventId: reviewLogs.clientEventId,
        resultSnapshot: reviewLogs.resultSnapshot,
      })
      .from(reviewLogs)
      .where(
        and(
          eq(reviewLogs.spaceId, spaceId),
          eq(reviewLogs.clientEventId, input.eventId),
        ),
      )
      .limit(1);
    const existingLog = existingLogs[0];
    if (existingLog !== undefined) {
      if (
        existingLog.cardId === existing.id &&
        existingLog.rating === input.rating
      ) {
        return {
          kind: "ok",
          value: buildReviewResult(
            resolveReplayCard(
              {
                id: existing.id,
                mode: existingMode,
                dueAt: existing.dueAt,
                stability: existing.stability,
                difficulty: existing.difficulty,
                scheduledDays: existing.scheduledDays,
                reps: existing.reps,
                lapses: existing.lapses,
                state: existing.state,
                syncSeq: existing.syncSeq,
                syncXid: existing.syncXid,
              },
              existingLog.resultSnapshot,
            ),
            existingLog.id,
            existingLog.clientEventId,
            true,
          ),
        };
      }
      return {
        kind: "conflict",
        error: new ReviewConflict({
          eventId: input.eventId,
          cardId: existing.id,
          existingCardId: existingLog.cardId,
          existingRating: existingLog.rating,
          rating: input.rating,
          message:
            "Review eventId was already submitted for another card or rating",
        }),
      };
    }
  }

  const resolvedEventId = input.eventId ?? randomUUID();
  const parsedClientReviewedAt =
    input.reviewedAt === undefined
      ? undefined
      : input.reviewedAt instanceof Date
        ? input.reviewedAt
        : new Date(input.reviewedAt);

  const clamped = clampReviewedAt(
    {
      cardId: existing.id,
      rating: input.rating,
      eventId: resolvedEventId,
      reviewedAt: parsedClientReviewedAt,
      reviewDurationMs: input.reviewDurationMs,
    },
    {
      cardCreatedAt: existing.createdAt,
      lastReviewedAt: existing.lastReviewAt,
      receivedAt: now,
    },
  );

  const state: RecallCardState = {
    id: existing.id,
    mode: existingMode,
    dueAt: existing.dueAt,
    stability: existing.stability,
    difficulty: existing.difficulty,
    elapsedDays: existing.elapsedDays,
    scheduledDays: existing.scheduledDays,
    reps: existing.reps,
    lapses: existing.lapses,
    state: existing.state,
    lastReviewAt: existing.lastReviewAt,
    muted: existing.muted,
  };

  const scheduled = scheduleRecallCard(state, input.rating, clamped.reviewedAt);

  type ReviewWriteResult = {
    readonly cardSnapshot: ReviewResult["card"];
    readonly reviewLogId: string;
    readonly clientEventId: string;
  };

  let written: ReviewWriteResult | null = null;
  try {
    written = await tx.transaction(async (sp) => {
      const updatedCards = await sp
        .update(recallCards)
        .set({
          dueAt: scheduled.nextCard.dueAt,
          stability: scheduled.nextCard.stability,
          difficulty: scheduled.nextCard.difficulty,
          elapsedDays: scheduled.nextCard.elapsedDays,
          scheduledDays: scheduled.nextCard.scheduledDays,
          reps: scheduled.nextCard.reps,
          lapses: scheduled.nextCard.lapses,
          state: scheduled.nextCard.state,
          lastReviewAt: scheduled.nextCard.lastReviewAt,
        })
        .where(
          and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, state.id)),
        )
        .returning({
          syncSeq: recallCards.syncSeq,
          syncXid: recallCards.syncXid,
        });
      const updatedCard = updatedCards[0];
      if (updatedCard === undefined) {
        throw new Error("Recall card missing during review update");
      }

      const nextCardSnapshot = serializeCardResult({
        ...scheduled.nextCard,
        syncSeq: updatedCard.syncSeq,
        syncXid: updatedCard.syncXid,
      });

      const insertedLogs = await sp
        .insert(reviewLogs)
        .values({
          spaceId,
          cardId: state.id,
          clientEventId: resolvedEventId,
          rating: scheduled.reviewLog.rating,
          reviewedAt: scheduled.reviewLog.reviewedAt,
          clientReviewedAt: clamped.clientReviewedAt,
          resultSnapshot: nextCardSnapshot,
          elapsedDays: scheduled.reviewLog.elapsedDays,
          scheduledDays: scheduled.reviewLog.scheduledDays,
          reviewDurationMs: input.reviewDurationMs ?? null,
        })
        .onConflictDoNothing({
          target: [reviewLogs.spaceId, reviewLogs.clientEventId],
        })
        .returning({
          id: reviewLogs.id,
          clientEventId: reviewLogs.clientEventId,
        });

      const insertedLog = insertedLogs[0];
      if (insertedLog === undefined) {
        return sp.rollback();
      }

      return {
        cardSnapshot: nextCardSnapshot,
        reviewLogId: insertedLog.id,
        clientEventId: insertedLog.clientEventId,
      };
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }

  if (written === null) {
    const racedLogs = await tx
      .select({
        id: reviewLogs.id,
        cardId: reviewLogs.cardId,
        rating: reviewLogs.rating,
        clientEventId: reviewLogs.clientEventId,
        resultSnapshot: reviewLogs.resultSnapshot,
      })
      .from(reviewLogs)
      .where(
        and(
          eq(reviewLogs.spaceId, spaceId),
          eq(reviewLogs.clientEventId, resolvedEventId),
        ),
      )
      .limit(1);
    const racedLog = racedLogs[0];
    if (
      racedLog !== undefined &&
      racedLog.cardId === existing.id &&
      racedLog.rating === input.rating
    ) {
      return {
        kind: "ok",
        value: buildReviewResult(
          resolveReplayCard(
            {
              id: existing.id,
              mode: existingMode,
              dueAt: existing.dueAt,
              stability: existing.stability,
              difficulty: existing.difficulty,
              scheduledDays: existing.scheduledDays,
              reps: existing.reps,
              lapses: existing.lapses,
              state: existing.state,
              syncSeq: existing.syncSeq,
              syncXid: existing.syncXid,
            },
            racedLog.resultSnapshot,
          ),
          racedLog.id,
          racedLog.clientEventId,
          true,
        ),
      };
    }
    return {
      kind: "conflict",
      error: new ReviewConflict({
        eventId: resolvedEventId,
        cardId: existing.id,
        existingCardId: racedLog?.cardId ?? existing.id,
        existingRating: racedLog?.rating ?? input.rating,
        rating: input.rating,
        message:
          "Review eventId was already submitted for another card or rating",
      }),
    };
  }

  return {
    kind: "ok",
    value: buildReviewResult(
      written.cardSnapshot,
      written.reviewLogId,
      written.clientEventId,
      false,
    ),
  };
}

export async function upgradeHighlightToActiveCard(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly highlightId: string;
    readonly mode: "cloze" | "qa";
    readonly front?: string | undefined;
    readonly back?: string | undefined;
  },
) {
  const hlRows = await tx
    .select({
      id: highlights.id,
      text: highlights.text,
      note: highlights.note,
      attributedWork: highlights.attributedWork,
      attributedTo: highlights.attributedTo,
      documentTitle: documents.title,
    })
    .from(highlights)
    .leftJoin(documents, eq(documents.id, highlights.documentId))
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, input.highlightId),
        isNull(highlights.deletedAt),
      ),
    )
    .limit(1);
  const hl = hlRows[0];
  if (hl === undefined) return null;

  let front = input.front;
  let back = input.back ?? null;
  if (front === undefined) {
    const context =
      hl.documentTitle ??
      hl.attributedWork ??
      hl.attributedTo ??
      "Standalone Highlight";
    const drafted = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(AiService, (svc) =>
          svc.draftRecallCard({
            highlightText: hl.text,
            context,
            preferredMode: input.mode,
          }),
        ),
        resolveAiLayer(),
      ),
    );
    front = drafted.front;
    back = drafted.back;
  }

  const inserted = await tx
    .insert(recallCards)
    .values({
      spaceId,
      highlightId: hl.id,
      mode: input.mode,
      front,
      back,
    })
    .returning();
  const created = inserted[0];
  if (created === undefined) {
    throw new Error("Failed to create active recall card");
  }

  return {
    card: {
      id: created.id,
      highlightId: created.highlightId,
      mode: created.mode,
      front: created.front,
      back: created.back,
      dueAt: created.dueAt.toISOString(),
    },
  };
}
