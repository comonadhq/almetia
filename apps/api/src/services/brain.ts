import { createHash, randomUUID } from "node:crypto";
import { clearDailyQuoteForSubject } from "./daily-quote";
import {
  type AlmetiaDb,
  chunks,
  documentSnapshots,
  documents,
  highlights,
  knowledgeLinks,
  learningEnrolments,
  notes,
  projectItems,
  recallCards,
  reviewEvents,
} from "@almetia/db";
import {
  AiService,
  FakeAiLayer,
  type GhostreaderInput,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  clampEventReviewedAt,
  foldRecallCard,
  type RecallCardState,
  type RecallEvent,
  type ReviewInput,
  selectDailyQueue,
} from "@almetia/domain-recall";
import { logWarn } from "@almetia/logger";
import {
  type ApiScope,
  contentHashMaterial,
  type HighlightAnchor,
  HighlightAnchorSchema,
  type HighlightProvenance,
  HighlightProvenanceSchema,
  type HighlightUpdateInput,
  type NoteLinkInput,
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
  or,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { Data, Effect, type Layer } from "effect";
import { z } from "zod";
import { resolveVisibleCitations } from "./citations";
import {
  reserveReviewClientEventLock,
  resolveDocumentEligibilityStatuses,
  resolveSpaceProjectPauseScope,
  setLearningEnrolment,
  subjectKeyFromColumns,
} from "./learning";
import { upsertNoteWithLinks } from "./notes";

const StoredReviewCardSchema = z.object({
  id: z.string(),
  mode: z.enum(["cloze", "qa"]),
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
  | { readonly kind: "not_enrolled"; readonly message: string }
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
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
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
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt.toISOString(),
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

  return {
    kind: "ok",
    value: {
      highlight: serializeHighlightRow(row),
      deduplicated: false,
      recallCardCreated: false,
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

export interface HighlightDeleteResult {
  readonly highlightId: string;
  readonly deletedAt: string;
  readonly recallCardsDeleted: number;
  readonly enrolmentsDeleted: number;
}

async function refreshHighlightChunk(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string | null,
  highlightId: string,
  text: string,
  note: string | null,
): Promise<void> {
  const chunkContent = note ? `${text}\n\nNote: ${note}` : text;
  const embedding = await embedQueryText(chunkContent);
  const vector = embedding.length === 1536 ? [...embedding] : null;
  const updatedChunks = await tx
    .update(chunks)
    .set({
      content: chunkContent,
      embedding: vector,
    })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.highlightId, highlightId),
        isNull(chunks.deletedAt),
      ),
    )
    .returning({ id: chunks.id });
  if (updatedChunks.length === 0) {
    await tx.insert(chunks).values({
      spaceId,
      documentId,
      highlightId,
      chunkIndex: 0,
      content: chunkContent,
      embedding: vector,
    });
  }
}

export async function updateAgentHighlight(
  tx: AlmetiaDb,
  spaceId: string,
  input: HighlightUpdateInput,
  allowedScopes: ReadonlySet<ApiScope>,
): Promise<StandaloneHighlightOutcome<{ readonly highlight: HighlightDto }>> {
  const { id, note, color, isFavorite, ...otherFields } = input;
  if (Object.keys(otherFields).length > 0) {
    return {
      kind: "bad_request",
      message:
        "Agent Grants can change a Highlight's note, color, and favorite status",
    };
  }
  const target = and(
    eq(highlights.spaceId, spaceId),
    eq(highlights.id, id),
    isNull(highlights.deletedAt),
  );
  const [existing] = await tx
    .select({ note: highlights.note })
    .from(highlights)
    .where(target)
    .for("update");
  if (existing === undefined) {
    return { kind: "not_found", message: "Highlight not found" };
  }
  const [updated] = await tx
    .update(highlights)
    .set({ note, color, isFavorite })
    .where(target)
    .returning();
  if (updated === undefined) {
    return { kind: "not_found", message: "Highlight not found" };
  }
  if (updated.note !== existing.note) {
    const chunkContent = updated.note
      ? `${updated.text}\n\nNote: ${updated.note}`
      : updated.text;
    const embedding = await embedQueryText(chunkContent);
    if (embedding.length === 1536) {
      const vectorLiteral = `[${embedding.join(",")}]`;
      await tx.execute(
        sql`select private.set_agent_chunk_embedding('highlight', ${updated.id}::uuid, ${vectorLiteral}::extensions.vector(1536))`,
      );
    }
  }
  const citations = await resolveVisibleCitations(
    tx,
    spaceId,
    { highlightIds: [updated.id] },
    { allowedScopes },
  );
  const visible = citations.highlights.get(updated.id);
  return {
    kind: "ok",
    value: {
      highlight: {
        ...serializeHighlightRow(updated),
        documentId: visible?.documentId ?? null,
        convertedFromDocumentId: null,
        anchor: visible?.anchor ?? null,
      },
    },
  };
}

export async function updateHighlightById(
  tx: AlmetiaDb,
  spaceId: string,
  input: HighlightUpdateInput,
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

  if (existing.documentId === null) {
    if (input.chapter !== undefined) {
      return {
        kind: "bad_request",
        message: "Standalone Highlights cannot set chapter",
      };
    }
    const nextText =
      input.text !== undefined ? input.text.trim() : existing.text;
    const nextNote = input.note !== undefined ? input.note : existing.note;
    const nextColor = input.color !== undefined ? input.color : existing.color;
    const nextIsFavorite =
      input.isFavorite !== undefined ? input.isFavorite : existing.isFavorite;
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
            isFavorite: nextIsFavorite,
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
      await refreshHighlightChunk(
        tx,
        spaceId,
        null,
        updated.id,
        nextText,
        nextNote,
      );
    }
    return {
      kind: "ok",
      value: { highlight: serializeHighlightRow(updated) },
    };
  }

  if (
    input.provenance !== undefined ||
    input.attributedTo !== undefined ||
    input.attributedWork !== undefined ||
    input.attributedUrl !== undefined ||
    input.attributedLocator !== undefined
  ) {
    return {
      kind: "bad_request",
      message:
        "Document Highlights cannot set standalone provenance or attribution",
    };
  }

  const nextText = input.text !== undefined ? input.text.trim() : existing.text;
  const nextNote = input.note !== undefined ? input.note : existing.note;
  const nextColor = input.color !== undefined ? input.color : existing.color;
  const nextChapter =
    input.chapter !== undefined ? input.chapter : existing.chapter;
  const nextIsFavorite =
    input.isFavorite !== undefined ? input.isFavorite : existing.isFavorite;
  const nextContentHash = sha256Hex(
    contentHashMaterial(
      {
        kind: "document",
        documentKey: existing.documentId,
        locationStart: existing.locationStart,
      },
      nextText,
    ),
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
          chapter: nextChapter,
          isFavorite: nextIsFavorite,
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
      const collidingRows = await tx
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.documentId, existing.documentId),
            eq(highlights.contentHash, nextContentHash),
            ne(highlights.id, existing.id),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1);
      const collider = collidingRows[0];
      if (collider !== undefined) {
        return {
          kind: "conflict",
          reason: "target_conflict",
          existingHighlightId: collider.id,
          message:
            "Another Highlight on this Document already uses this text at this location",
        };
      }
    }
    throw error;
  }

  if (updated === undefined) {
    return { kind: "not_found", message: "Highlight not found" };
  }

  if (nextText !== existing.text || nextNote !== existing.note) {
    await refreshHighlightChunk(
      tx,
      spaceId,
      existing.documentId,
      updated.id,
      nextText,
      nextNote,
    );
  }

  return {
    kind: "ok",
    value: { highlight: serializeHighlightRow(updated) },
  };
}

export async function deleteHighlightById(
  tx: AlmetiaDb,
  spaceId: string,
  highlightId: string,
): Promise<HighlightDeleteResult | null> {
  const existingRows = await tx
    .select({ id: highlights.id })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, highlightId),
        isNull(highlights.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const existing = existingRows[0];
  if (existing === undefined) {
    return null;
  }

  const now = new Date();
  await tx
    .update(highlights)
    .set({ deletedAt: now })
    .where(
      and(eq(highlights.spaceId, spaceId), eq(highlights.id, existing.id)),
    );

  const deletedCards = await tx
    .update(recallCards)
    .set({ deletedAt: now })
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        eq(recallCards.highlightId, existing.id),
        isNull(recallCards.deletedAt),
      ),
    )
    .returning({ id: recallCards.id });

  const deletedEnrolments = await tx
    .update(learningEnrolments)
    .set({ deletedAt: now })
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        eq(learningEnrolments.highlightId, existing.id),
        isNull(learningEnrolments.deletedAt),
      ),
    )
    .returning({ id: learningEnrolments.id });

  await tx
    .update(chunks)
    .set({ deletedAt: now })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.highlightId, existing.id),
        isNull(chunks.deletedAt),
      ),
    );

  await tx
    .update(projectItems)
    .set({ deletedAt: now })
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.highlightId, existing.id),
        isNull(projectItems.deletedAt),
      ),
    );

  const linkMatch = or(
    and(
      eq(knowledgeLinks.fromType, "highlight"),
      eq(knowledgeLinks.fromId, existing.id),
    ),
    and(
      eq(knowledgeLinks.toType, "highlight"),
      eq(knowledgeLinks.toId, existing.id),
    ),
  );
  if (linkMatch !== undefined) {
    await tx
      .update(knowledgeLinks)
      .set({ deletedAt: now })
      .where(
        and(
          eq(knowledgeLinks.spaceId, spaceId),
          linkMatch,
          isNull(knowledgeLinks.deletedAt),
        ),
      );
  }

  await clearDailyQuoteForSubject(tx, spaceId, {
    kind: "highlight",
    highlightId: existing.id,
  });

  return {
    highlightId: existing.id,
    deletedAt: now.toISOString(),
    recallCardsDeleted: deletedCards.length,
    enrolmentsDeleted: deletedEnrolments.length,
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
    readonly noteId?: string | undefined;
    readonly createOnly?: boolean | undefined;
    readonly title: string;
    readonly slug: string;
    readonly bodyMarkdown: string;
    readonly links?: readonly NoteLinkInput[] | undefined;
  },
) {
  return upsertNoteWithLinks(tx, spaceId, input);
}

export async function getDailyRecallQueue(
  tx: AlmetiaDb,
  spaceId: string,
  limit: number,
  now: Date = new Date(),
  options?: { readonly isAgent?: boolean },
) {
  const isAgent = options?.isAgent ?? false;
  const [rows, activeEnrolments, pauseScope] = await Promise.all([
    tx
      .select({
        card: recallCards,
        highlightText: highlights.text,
        highlightNote: highlights.note,
        highlightAttributedWork: highlights.attributedWork,
        highlightAttributedTo: highlights.attributedTo,
        documentId: documents.id,
        documentTitle: documents.title,
        documentAuthor: documents.author,
        documentReadingStatus: documents.readingStatus,
        documentBrainStatus: documents.brainStatus,
        documentIsUnreadNone: isAgent
          ? sql<boolean>`coalesce(private.highlight_from_unread_none_document(${recallCards.highlightId}), false)`.as(
              "document_is_unread_none",
            )
          : sql<boolean>`false`.as("document_is_unread_none"),
        noteTitle: notes.title,
      })
      .from(recallCards)
      .leftJoin(highlights, eq(highlights.id, recallCards.highlightId))
      .leftJoin(documents, eq(documents.id, highlights.documentId))
      .leftJoin(notes, eq(notes.id, recallCards.noteId))
      .where(
        and(eq(recallCards.spaceId, spaceId), isNull(recallCards.deletedAt)),
      )
      .orderBy(desc(recallCards.dueAt)),
    tx
      .select({
        highlightId: learningEnrolments.highlightId,
        noteId: learningEnrolments.noteId,
        pausedByProject: isAgent
          ? sql<boolean>`private.subject_paused_by_project(${learningEnrolments.highlightId}, ${learningEnrolments.noteId})`.as(
              "paused_by_project",
            )
          : sql<boolean>`false`.as("paused_by_project"),
      })
      .from(learningEnrolments)
      .where(
        and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.status, "active"),
          isNull(learningEnrolments.deletedAt),
        ),
      ),
    isAgent
      ? Promise.resolve(null)
      : resolveSpaceProjectPauseScope(tx, spaceId),
  ]);

  const activeSubjectKeys = new Set<string>();
  const agentPausedSubjectKeys = new Set<string>();
  for (const row of activeEnrolments) {
    const key = subjectKeyFromColumns(row.highlightId, row.noteId);
    if (key !== null) {
      activeSubjectKeys.add(key);
      if (row.pausedByProject) {
        agentPausedSubjectKeys.add(key);
      }
    }
  }

  const candidates = rows.map((row) => {
    const subjectKey = subjectKeyFromColumns(
      row.card.highlightId,
      row.card.noteId,
    );
    const docStatuses = resolveDocumentEligibilityStatuses(row);
    const pausedByProject =
      subjectKey !== null &&
      (isAgent
        ? agentPausedSubjectKeys.has(subjectKey)
        : (pauseScope?.pausedOnlySubjectKeys.has(subjectKey) ?? false));
    return {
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
      enrolled: subjectKey !== null && activeSubjectKeys.has(subjectKey),
      pausedByProject,
      documentReadingStatus: docStatuses.documentReadingStatus,
      documentBrainStatus: docStatuses.documentBrainStatus,
      front: row.card.front,
      back: row.card.back,
      highlightId: row.card.highlightId,
      highlightNote: row.highlightNote,
      documentId: row.documentId,
      documentTitle:
        row.documentTitle ??
        row.highlightAttributedWork ??
        row.highlightAttributedTo ??
        row.noteTitle,
      documentAuthor: row.documentAuthor ?? row.highlightAttributedTo,
    };
  });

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
  if (input.eventId !== undefined) {
    await reserveReviewClientEventLock(tx, spaceId, input.eventId);
  }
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

  const findExistingEvent = async (clientEventId: string) => {
    const existingEvents = await tx
      .select({
        id: reviewEvents.id,
        mode: reviewEvents.mode,
        cardId: reviewEvents.cardId,
        rating: reviewEvents.rating,
        clientEventId: reviewEvents.clientEventId,
        resultSnapshot: reviewEvents.resultSnapshot,
      })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, spaceId),
          eq(reviewEvents.clientEventId, clientEventId),
        ),
      )
      .limit(1);
    return existingEvents[0];
  };

  if (input.eventId !== undefined) {
    const existingEvent = await findExistingEvent(input.eventId);
    if (existingEvent !== undefined) {
      if (
        existingEvent.mode === "recall" &&
        existingEvent.cardId === existing.id &&
        existingEvent.rating === input.rating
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
              existingEvent.resultSnapshot,
            ),
            existingEvent.id,
            existingEvent.clientEventId,
            true,
          ),
        };
      }
      return {
        kind: "conflict",
        error: new ReviewConflict({
          eventId: input.eventId,
          cardId: existing.id,
          existingCardId: existingEvent.cardId ?? existing.id,
          existingRating: existingEvent.rating ?? input.rating,
          rating: input.rating,
          message:
            "Review eventId was already submitted for another card or rating",
        }),
      };
    }
  }

  const enrolmentWhere =
    existing.highlightId !== null
      ? and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.highlightId, existing.highlightId),
          eq(learningEnrolments.status, "active"),
          isNull(learningEnrolments.deletedAt),
        )
      : and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.noteId, existing.noteId ?? ""),
          eq(learningEnrolments.status, "active"),
          isNull(learningEnrolments.deletedAt),
        );
  const activeEnrolment = await tx
    .select({ id: learningEnrolments.id })
    .from(learningEnrolments)
    .where(enrolmentWhere)
    .limit(1);
  if (activeEnrolment[0] === undefined) {
    return {
      kind: "not_enrolled",
      message: "Subject is not actively enrolled in learning",
    };
  }

  const resolvedEventId = input.eventId ?? randomUUID();
  const parsedClientReviewedAt =
    input.reviewedAt === undefined
      ? null
      : input.reviewedAt instanceof Date
        ? input.reviewedAt
        : new Date(input.reviewedAt);

  const clampedAt = clampEventReviewedAt(
    parsedClientReviewedAt,
    existing.createdAt,
    now,
  );

  const priorRows = await tx
    .select({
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
        eq(reviewEvents.cardId, existing.id),
        eq(reviewEvents.mode, "recall"),
      ),
    );

  const ledgerEvents: RecallEvent[] = [];
  for (const row of priorRows) {
    const rating = asReviewRating(row.rating);
    if (rating === null) continue;
    ledgerEvents.push({
      mode: "recall",
      clientEventId: row.clientEventId,
      cardId: existing.id,
      rating,
      clientReviewedAt: row.clientReviewedAt,
      receivedAt: row.receivedAt,
      durationMs: row.durationMs,
    });
  }
  ledgerEvents.push({
    mode: "recall",
    clientEventId: resolvedEventId,
    cardId: existing.id,
    rating: input.rating,
    clientReviewedAt: parsedClientReviewedAt,
    receivedAt: now,
    durationMs: input.reviewDurationMs ?? null,
  });

  const folded = foldRecallCard(
    {
      id: existing.id,
      mode: existingMode,
      createdAt: existing.createdAt,
      muted: existing.muted,
    },
    ledgerEvents,
  );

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
          and(
            eq(recallCards.spaceId, spaceId),
            eq(recallCards.id, existing.id),
          ),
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
        ...folded,
        syncSeq: updatedCard.syncSeq,
        syncXid: updatedCard.syncXid,
      });

      const fullSnapshot = {
        ...nextCardSnapshot,
        elapsedDays: folded.elapsedDays,
        lastReviewAt: folded.lastReviewAt
          ? folded.lastReviewAt.toISOString()
          : null,
      };

      const insertedEvents = await sp
        .insert(reviewEvents)
        .values({
          spaceId,
          clientEventId: resolvedEventId,
          mode: "recall",
          highlightId: existing.highlightId,
          noteId: existing.noteId,
          cardId: existing.id,
          rating: input.rating,
          surface: null,
          reviewedAt: clampedAt,
          clientReviewedAt: parsedClientReviewedAt,
          receivedAt: now,
          durationMs: input.reviewDurationMs ?? null,
          resultSnapshot: fullSnapshot,
        })
        .onConflictDoNothing({
          target: [reviewEvents.spaceId, reviewEvents.clientEventId],
        })
        .returning({
          id: reviewEvents.id,
          clientEventId: reviewEvents.clientEventId,
        });

      const insertedEvent = insertedEvents[0];
      if (insertedEvent === undefined) {
        return sp.rollback();
      }

      return {
        cardSnapshot: nextCardSnapshot,
        reviewLogId: insertedEvent.id,
        clientEventId: insertedEvent.clientEventId,
      };
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }

  if (written === null) {
    const racedEvent = await findExistingEvent(resolvedEventId);
    if (
      racedEvent !== undefined &&
      racedEvent.mode === "recall" &&
      racedEvent.cardId === existing.id &&
      racedEvent.rating === input.rating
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
            racedEvent.resultSnapshot,
          ),
          racedEvent.id,
          racedEvent.clientEventId,
          true,
        ),
      };
    }
    return {
      kind: "conflict",
      error: new ReviewConflict({
        eventId: resolvedEventId,
        cardId: existing.id,
        existingCardId: racedEvent?.cardId ?? existing.id,
        existingRating: racedEvent?.rating ?? input.rating,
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

export function draftRecallCard(
  highlightText: string,
  context: string,
  preferredMode: RecallMode,
) {
  return Effect.runPromise(
    Effect.provide(
      Effect.flatMap(AiService, (svc) =>
        svc.draftRecallCard({
          highlightText,
          context,
          preferredMode,
        }),
      ),
      resolveAiLayer(),
    ),
  );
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
    const drafted = await draftRecallCard(hl.text, context, input.mode);
    front = drafted.front;
    back = drafted.back;
  }

  const lockedActive = await tx
    .select({ id: highlights.id })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, hl.id),
        isNull(highlights.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (lockedActive[0] === undefined) {
    return null;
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

  const enrolmentOutcome = await setLearningEnrolment(tx, spaceId, {
    subject: { kind: "highlight", highlightId: hl.id },
    status: "active",
  });
  if (enrolmentOutcome.kind === "not_found") {
    throw new Error("Highlight deleted before enrolment could complete");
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
