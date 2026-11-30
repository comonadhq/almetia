import { createHash, randomUUID } from "node:crypto";
import {
  type AlmetiaDb,
  chunks,
  documents,
  highlights,
  knowledgeLinks,
  notes,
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
import type {
  BrainState,
  KnowledgeRelation,
  RecallMode,
  ReviewRating,
} from "@almetia/schemas";
import { and, desc, eq, isNull, TransactionRollbackError } from "drizzle-orm";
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

function hashHighlight(documentId: string, text: string): string {
  return createHash("sha256")
    .update(`${documentId}:${text.trim().toLowerCase()}`)
    .digest("hex");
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
  },
) {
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
    .limit(1);
  const doc = docRows[0];
  if (doc === undefined) return null;

  const contentHash = hashHighlight(doc.id, input.text);
  const existing = await tx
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
  if (existing[0] !== undefined) {
    return {
      highlight: {
        id: existing[0].id,
        documentId: existing[0].documentId,
        text: existing[0].text,
        note: existing[0].note,
        color: existing[0].color,
        createdAt: existing[0].createdAt.toISOString(),
      },
      deduplicated: true,
      recallCardCreated: false,
    };
  }

  const inserted = await tx
    .insert(highlights)
    .values({
      spaceId,
      documentId: doc.id,
      text: input.text,
      note: input.note ?? null,
      color: input.color ?? null,
      locationStart: input.locationStart ?? null,
      locationEnd: input.locationEnd ?? null,
      chapter: input.chapter ?? null,
      contentHash,
    })
    .returning();
  const row = inserted[0];
  if (row === undefined) {
    throw new Error("Failed to insert highlight");
  }

  const chunkContent = input.note
    ? `${input.text}\n\nNote: ${input.note}`
    : input.text;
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
    highlight: {
      id: row.id,
      documentId: row.documentId,
      text: row.text,
      note: row.note,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
    },
    deduplicated: false,
    recallCardCreated,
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
    documentTitle: row.documentTitle,
    documentAuthor: row.documentAuthor,
  }));

  const selected = selectDailyQueue(candidates, { now, limit });
  return selected.map((item) => ({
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
  }));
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
      documentTitle: documents.title,
    })
    .from(highlights)
    .innerJoin(documents, eq(documents.id, highlights.documentId))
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
    const drafted = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(AiService, (svc) =>
          svc.draftRecallCard({
            highlightText: hl.text,
            context: hl.documentTitle,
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
