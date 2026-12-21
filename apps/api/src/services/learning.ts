import {
  agentGrants,
  type AlmetiaDb,
  documents,
  highlights,
  learningEnrolments,
  notes,
  pendingAgentReviews,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
} from "@almetia/db";
import {
  clampEventReviewedAt,
  classifyPendingAgentReviewReplay,
  classifyReviewReplay,
  foldRecallCard,
  type PendingAgentReviewAction,
  planDailyReview,
  selectExtraPractice,
  type RecallCardState,
  type RecallEvent,
  resolvePendingAgentReview as decidePendingAgentReview,
  type StoredReviewEventFingerprint,
} from "@almetia/domain-recall";
import {
  type AgentGrantId,
  type ApiScope,
  type ExtraPracticeInput,
  type ExtraPracticeResult,
  decodeRecallCursor,
  encodeRecallCursor,
  ClientEventIdSchema,
  type CreateRecallCardInput,
  type DailyReviewQueryInput,
  type ExposureSurface,
  fromSubjectColumns,
  type ItemSubject,
  type LearningBulkPauseProjectInput,
  type LearningEnrolmentStatus,
  type LearningListEnrolmentsInput,
  type LearningSetEnrolmentInput,
  type LearningSubject,
  type ListPendingAgentReviewsInput,
  type ObservedReviewEvidence,
  ObservedReviewEvidenceSchema,
  type PendingAgentReview,
  type PendingAgentReviewStatus,
  PendingAgentReviewStatusSchema,
  type RecallMode,
  type RecordReviewEventsInput,
  type ResolvePendingAgentReviewInput,
  type ReviewEventInput,
  type ReviewEventOutcome,
  type ReviewMode,
  type ReviewRating,
  resolveProjectHighlights,
  toLearningSubjectColumns,
} from "@almetia/schemas";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  isNotNull,
  or,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { z } from "zod";
import {
  type ProjectOutcome,
  type ProjectSummaryDto,
  updateProject,
} from "./projects";

export interface LearningEnrolmentDto {
  readonly id: string;
  readonly spaceId: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly status: LearningEnrolmentStatus;
  readonly enrolledAt: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
}

export interface LearningBulkPauseResult {
  readonly projectId: string;
  readonly status: LearningEnrolmentStatus;
  readonly updatedCount: number;
  readonly enrolmentIds: readonly string[];
}

export interface RecallCardDetailDto {
  readonly id: string;
  readonly spaceId: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly mode: RecallMode;
  readonly front: string;
  readonly back: string | null;
  readonly dueAt: string;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly lastReviewAt: string | null;
  readonly muted: boolean;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
}

export interface DailyReviewRecallItemDto {
  readonly cardId: string;
  readonly subject: LearningSubject;
  readonly mode: RecallMode;
  readonly front: string;
  readonly back: string | null;
  readonly dueAt: string;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly lastReviewAt: string | null;
  readonly documentId: string | null;
  readonly documentTitle: string | null;
  readonly documentAuthor: string | null;
  readonly noteTitle: string | null;
}

export interface DailyReviewRediscoverItemDto {
  readonly subject: LearningSubject;
  readonly text: string;
  readonly note: string | null;
  readonly title: string | null;
  readonly author: string | null;
  readonly documentId: string | null;
  readonly isFavorite: boolean;
  readonly lastSeenAt: string | null;
  readonly createdAt: string;
}

export interface DailyReviewReflectItemDto {
  readonly subject: LearningSubject;
  readonly text: string;
  readonly note: string | null;
  readonly title: string | null;
  readonly author: string | null;
  readonly documentId: string | null;
  readonly lastReflectedAt: string | null;
  readonly createdAt: string;
}

export interface DailyReviewPlanDto {
  readonly dueRecallIds?: readonly string[];
  readonly nextRecallCursor?: string;
  readonly projectId: string | null;
  readonly projectPaused: boolean;
  readonly seed: number;
  readonly totalDueRecall: number;
  readonly recall: readonly DailyReviewRecallItemDto[];
  readonly rediscover: readonly DailyReviewRediscoverItemDto[];
  readonly reflect: readonly DailyReviewReflectItemDto[];
}

export type LearningOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found"; readonly message: string };

const RecallCardSnapshotSchema = z.strictObject({
  id: z.uuid(),
  mode: z.enum(["cloze", "qa"]),
  dueAt: z.iso.datetime(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number().int().nonnegative(),
  scheduledDays: z.number().int().nonnegative(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  state: z.number().int().min(0).max(3),
  lastReviewAt: z.iso.datetime().nullable(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
});

type RecallCardSnapshot = z.infer<typeof RecallCardSnapshotSchema>;

function asRecallMode(value: string): RecallMode {
  return value === "qa" ? "qa" : "cloze";
}

function asEnrolmentStatus(value: string): LearningEnrolmentStatus {
  return value === "paused" ? "paused" : "active";
}

function asReviewMode(value: string): ReviewMode {
  switch (value) {
    case "rediscover":
    case "recall":
    case "reflect":
    case "exposure":
      return value;
    default:
      return "rediscover";
  }
}

function asExposureSurface(value: string | null): ExposureSurface | null {
  switch (value) {
    case "widget":
    case "reader":
    case "search":
    case "agent":
    case "digest":
      return value;
    default:
      return null;
  }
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

export function learningSubjectKey(subject: LearningSubject): string {
  switch (subject.kind) {
    case "highlight":
      return `highlight:${subject.highlightId}`;
    case "note":
      return `note:${subject.noteId}`;
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export function subjectKeyFromColumns(
  highlightId: string | null,
  noteId: string | null,
): string | null {
  if (highlightId !== null && noteId === null) {
    return `highlight:${highlightId}`;
  }
  if (noteId !== null && highlightId === null) {
    return `note:${noteId}`;
  }
  return null;
}

function serializeEnrolment(row: {
  readonly id: string;
  readonly spaceId: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly status: string;
  readonly enrolledAt: Date;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: Date;
}): LearningEnrolmentDto {
  return {
    id: row.id,
    spaceId: row.spaceId,
    highlightId: row.highlightId,
    noteId: row.noteId,
    status: asEnrolmentStatus(row.status),
    enrolledAt: row.enrolledAt.toISOString(),
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeCardSnapshot(
  card: RecallCardState,
  sync: { readonly syncSeq: number; readonly syncXid: number },
): RecallCardSnapshot {
  return {
    id: card.id,
    mode: card.mode,
    dueAt: card.dueAt.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsedDays: card.elapsedDays,
    scheduledDays: card.scheduledDays,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    lastReviewAt: card.lastReviewAt ? card.lastReviewAt.toISOString() : null,
    syncSeq: sync.syncSeq,
    syncXid: sync.syncXid,
  };
}

export async function loadActiveSubjectCreatedAt(
  tx: AlmetiaDb,
  spaceId: string,
  subject: LearningSubject,
  options?: { readonly lockForShare?: boolean; readonly isAgent?: boolean },
): Promise<Date | null> {
  if (options?.isAgent === true) {
    const highlightId =
      subject.kind === "highlight" ? subject.highlightId : null;
    const noteId = subject.kind === "note" ? subject.noteId : null;
    const rows = Array.from(
      await tx.execute<{ created_at: Date | string | null }>(
        sql`select private.grant_recall_write_subject_created_at(${highlightId}::uuid, ${noteId}::uuid) as created_at`,
      ),
    );
    const raw = rows[0]?.created_at ?? null;
    if (raw === null) return null;
    return raw instanceof Date ? raw : new Date(raw);
  }
  const lockForShare = options?.lockForShare ?? false;
  switch (subject.kind) {
    case "highlight": {
      const baseQuery = tx
        .select({ createdAt: highlights.createdAt })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, subject.highlightId),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1);
      const rows = lockForShare
        ? await baseQuery.for("share")
        : await baseQuery;
      return rows[0]?.createdAt ?? null;
    }
    case "note": {
      const baseQuery = tx
        .select({ createdAt: notes.createdAt })
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, spaceId),
            eq(notes.id, subject.noteId),
            isNull(notes.deletedAt),
          ),
        )
        .limit(1);
      const rows = lockForShare
        ? await baseQuery.for("share")
        : await baseQuery;
      return rows[0]?.createdAt ?? null;
    }
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export interface SpaceProjectPauseScope {
  readonly projectsById: ReadonlyMap<
    string,
    { readonly id: string; readonly learningPaused: boolean }
  >;
  readonly subjectKeysByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pausedOnlySubjectKeys: ReadonlySet<string>;
}

export async function resolveSpaceProjectPauseScope(
  tx: AlmetiaDb,
  spaceId: string,
  options?: { readonly isAgent?: boolean },
): Promise<SpaceProjectPauseScope> {
  const isAgent = options?.isAgent ?? false;
  const activeProjectRows = await tx
    .select({
      id: projects.id,
      learningPaused: projects.learningPaused,
    })
    .from(projects)
    .where(and(eq(projects.spaceId, spaceId), isNull(projects.deletedAt)));

  const projectsById = new Map(activeProjectRows.map((row) => [row.id, row]));
  const subjectKeysByProject = new Map<string, Set<string>>();
  for (const row of activeProjectRows) {
    subjectKeysByProject.set(row.id, new Set<string>());
  }

  if (activeProjectRows.length === 0) {
    return {
      projectsById,
      subjectKeysByProject,
      pausedOnlySubjectKeys: new Set<string>(),
    };
  }

  const membershipRows = await tx
    .select({
      projectId: projectItems.projectId,
      documentId: projectItems.documentId,
      highlightId: projectItems.highlightId,
      noteId: projectItems.noteId,
    })
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        inArray(
          projectItems.projectId,
          activeProjectRows.map((row) => row.id),
        ),
        isNull(projectItems.deletedAt),
      ),
    );

  const itemsByProject = new Map<string, ItemSubject[]>();
  const allDocIds = new Set<string>();
  const allHlIds = new Set<string>();
  const allNoteIds = new Set<string>();

  for (const row of membershipRows) {
    const parsed = fromSubjectColumns({
      documentId: row.documentId,
      highlightId: row.highlightId,
      noteId: row.noteId,
    });
    if (!parsed.ok) continue;
    const list = itemsByProject.get(row.projectId) ?? [];
    list.push(parsed.value);
    itemsByProject.set(row.projectId, list);
    switch (parsed.value.kind) {
      case "document":
        allDocIds.add(parsed.value.documentId);
        break;
      case "highlight":
        allHlIds.add(parsed.value.highlightId);
        break;
      case "note":
        allNoteIds.add(parsed.value.noteId);
        break;
      default: {
        const exhaustive: never = parsed.value;
        return exhaustive;
      }
    }
  }

  const activeDocIds =
    allDocIds.size > 0
      ? isAgent
        ? new Set(
            Array.from(
              await tx.execute<{ id: string }>(
                sql`select id::text as id from private.grant_document_ids('recall:read') as id`,
              ),
            )
              .map((r) => r.id)
              .filter((id) => allDocIds.has(id)),
          )
        : new Set(
            (
              await tx
                .select({ id: documents.id })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, spaceId),
                    inArray(documents.id, Array.from(allDocIds)),
                    isNull(documents.deletedAt),
                  ),
                )
            ).map((r) => r.id),
          )
      : new Set<string>();

  const activeNoteIds =
    allNoteIds.size > 0
      ? isAgent
        ? new Set(
            Array.from(
              await tx.execute<{ id: string }>(
                sql`select id::text as id from private.grant_note_ids('recall:read') as id`,
              ),
            )
              .map((r) => r.id)
              .filter((id) => allNoteIds.has(id)),
          )
        : new Set(
            (
              await tx
                .select({ id: notes.id })
                .from(notes)
                .where(
                  and(
                    eq(notes.spaceId, spaceId),
                    inArray(notes.id, Array.from(allNoteIds)),
                    isNull(notes.deletedAt),
                  ),
                )
            ).map((r) => r.id),
          )
      : new Set<string>();

  const highlightFilters = [];
  if (allHlIds.size > 0) {
    highlightFilters.push(inArray(highlights.id, Array.from(allHlIds)));
  }
  if (activeDocIds.size > 0) {
    highlightFilters.push(
      inArray(highlights.documentId, Array.from(activeDocIds)),
    );
  }

  const activeHighlights =
    highlightFilters.length > 0
      ? isAgent
        ? Array.from(
            await tx.execute<{ id: string; document_id: string | null }>(
              sql`select highlight_id::text as id, document_id::text as document_id from private.grant_recall_highlight_links()`,
            ),
          )
            .map((row) => ({
              id: row.id,
              documentId: row.document_id,
            }))
            .filter(
              (row) =>
                allHlIds.has(row.id) ||
                (row.documentId !== null && activeDocIds.has(row.documentId)),
            )
        : await tx
            .select({ id: highlights.id, documentId: highlights.documentId })
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                isNull(highlights.deletedAt),
                or(...highlightFilters),
              ),
            )
      : [];

  const subjectMembershipCounts = new Map<
    string,
    { paused: number; active: number }
  >();

  for (const project of activeProjectRows) {
    const rawItems = itemsByProject.get(project.id) ?? [];
    const filteredItems = rawItems.filter((item) => {
      switch (item.kind) {
        case "document":
          return activeDocIds.has(item.documentId);
        case "highlight":
          return true;
        case "note":
          return activeNoteIds.has(item.noteId);
        default: {
          const exhaustive: never = item;
          return exhaustive;
        }
      }
    });

    const projectSet = subjectKeysByProject.get(project.id);
    if (projectSet === undefined) continue;

    const resolvedHighlights = resolveProjectHighlights({
      items: filteredItems,
      highlights: activeHighlights,
    });
    for (const hl of resolvedHighlights) {
      projectSet.add(`highlight:${hl.highlightId}`);
    }
    for (const item of filteredItems) {
      if (item.kind === "note") {
        projectSet.add(`note:${item.noteId}`);
      }
    }

    for (const key of projectSet) {
      const counts = subjectMembershipCounts.get(key) ?? {
        paused: 0,
        active: 0,
      };
      if (project.learningPaused) {
        counts.paused += 1;
      } else {
        counts.active += 1;
      }
      subjectMembershipCounts.set(key, counts);
    }
  }

  const pausedOnlySubjectKeys = new Set<string>();
  for (const [key, counts] of subjectMembershipCounts.entries()) {
    if (counts.paused > 0 && counts.active === 0) {
      pausedOnlySubjectKeys.add(key);
    }
  }

  return {
    projectsById,
    subjectKeysByProject,
    pausedOnlySubjectKeys,
  };
}

export async function retireLearning(
  tx: AlmetiaDb,
  spaceId: string,
  subject: LearningSubject,
  now: Date,
) {
  const cardMatch =
    subject.kind === "highlight"
      ? eq(recallCards.highlightId, subject.highlightId)
      : eq(recallCards.noteId, subject.noteId);
  const enrolmentMatch =
    subject.kind === "highlight"
      ? eq(learningEnrolments.highlightId, subject.highlightId)
      : eq(learningEnrolments.noteId, subject.noteId);
  const pendingMatch =
    subject.kind === "highlight"
      ? eq(pendingAgentReviews.highlightId, subject.highlightId)
      : eq(pendingAgentReviews.noteId, subject.noteId);
  await tx
    .update(pendingAgentReviews)
    .set({ status: "dismissed", resolvedAt: now })
    .where(
      and(
        eq(pendingAgentReviews.spaceId, spaceId),
        pendingMatch,
        eq(pendingAgentReviews.status, "pending"),
      ),
    );
  const cards = await tx
    .update(recallCards)
    .set({ deletedAt: now })
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        cardMatch,
        isNull(recallCards.deletedAt),
      ),
    )
    .returning({ id: recallCards.id });
  const enrolments = await tx
    .update(learningEnrolments)
    .set({ deletedAt: now })
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        enrolmentMatch,
        isNull(learningEnrolments.deletedAt),
      ),
    )
    .returning({ id: learningEnrolments.id });
  return { cardCount: cards.length, enrolmentCount: enrolments.length };
}

export async function lastRetirement(
  tx: AlmetiaDb,
  spaceId: string,
  subject: LearningSubject,
) {
  const [retired] = await tx
    .select({ id: learningEnrolments.id })
    .from(learningEnrolments)
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        subject.kind === "highlight"
          ? eq(learningEnrolments.highlightId, subject.highlightId)
          : eq(learningEnrolments.noteId, subject.noteId),
        isNotNull(learningEnrolments.deletedAt),
      ),
    )
    .orderBy(desc(learningEnrolments.syncSeq))
    .limit(1);
  return retired?.id;
}

export async function setLearningEnrolment(
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningSetEnrolmentInput,
  now: Date = new Date(),
  intent: "set" | "add_card" = "set",
): Promise<LearningOutcome<{ readonly enrolment: LearningEnrolmentDto }>> {
  const subjectCreatedAt = await loadActiveSubjectCreatedAt(
    tx,
    spaceId,
    input.subject,
    { lockForShare: true },
  );
  if (subjectCreatedAt === null) {
    return { kind: "not_found", message: "Learning subject not found" };
  }

  const missing = {
    kind: "not_found",
    message: "Learning Enrolment no longer available",
  } as const;
  if (
    intent === "set" &&
    input.enrolmentId === undefined &&
    (await lastRetirement(tx, spaceId, input.subject)) !== undefined
  )
    return missing;
  const subjectCols = toLearningSubjectColumns(input.subject);
  const subjectWhere =
    subjectCols.highlightId !== null
      ? and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.highlightId, subjectCols.highlightId),
          isNull(learningEnrolments.deletedAt),
        )
      : and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.noteId, subjectCols.noteId ?? ""),
          isNull(learningEnrolments.deletedAt),
        );

  const upsertOnce = async (db: AlmetiaDb) => {
    const existingRows = await db
      .select()
      .from(learningEnrolments)
      .where(subjectWhere)
      .limit(1)
      .for("update");
    const existing = existingRows[0];
    if (
      input.enrolmentId !== undefined &&
      (existing?.id ?? null) !== input.enrolmentId
    )
      return undefined;
    if (existing !== undefined) {
      const updated = await db
        .update(learningEnrolments)
        .set({
          status: input.status,
          ...(input.status === "active" && existing.status !== "active"
            ? { enrolledAt: now }
            : {}),
        })
        .where(
          and(
            eq(learningEnrolments.spaceId, spaceId),
            eq(learningEnrolments.id, existing.id),
          ),
        )
        .returning();
      const row = updated[0];
      if (row === undefined) {
        throw new Error("Failed to update learning enrolment");
      }
      return serializeEnrolment(row);
    }

    if (input.status === "paused") return undefined;
    const inserted = await db
      .insert(learningEnrolments)
      .values({
        spaceId,
        highlightId: subjectCols.highlightId,
        noteId: subjectCols.noteId,
        status: input.status,
        enrolledAt: now,
      })
      .returning();
    const row = inserted[0];
    if (row === undefined) {
      throw new Error("Failed to insert learning enrolment");
    }
    return serializeEnrolment(row);
  };

  try {
    const enrolment = await tx.transaction(async (sp) => upsertOnce(sp));
    return enrolment === undefined
      ? missing
      : { kind: "ok", value: { enrolment } };
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      const enrolment = await upsertOnce(tx);
      return enrolment === undefined
        ? missing
        : { kind: "ok", value: { enrolment } };
    }
    throw error;
  }
}

export async function listLearningEnrolments(
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningListEnrolmentsInput,
  options?: { readonly isAgent?: boolean },
): Promise<
  LearningOutcome<{ readonly enrolments: readonly LearningEnrolmentDto[] }>
> {
  let allowedSubjectKeys: ReadonlySet<string> | null = null;
  if (input.projectId !== undefined) {
    const scope = await resolveSpaceProjectPauseScope(tx, spaceId, {
      isAgent: options?.isAgent ?? false,
    });
    if (!scope.projectsById.has(input.projectId)) {
      return { kind: "not_found", message: "Project not found" };
    }
    allowedSubjectKeys =
      scope.subjectKeysByProject.get(input.projectId) ?? new Set<string>();
  }

  const hasSubjectFilter =
    input.highlightIds !== undefined || input.noteIds !== undefined;
  const filterHighlightIds = input.highlightIds ?? [];
  const filterNoteIds = input.noteIds ?? [];
  if (
    hasSubjectFilter &&
    filterHighlightIds.length === 0 &&
    filterNoteIds.length === 0
  ) {
    return {
      kind: "ok",
      value: {
        enrolments: [],
      },
    };
  }

  const conditions = [
    eq(learningEnrolments.spaceId, spaceId),
    isNull(learningEnrolments.deletedAt),
  ];
  if (input.status !== undefined) {
    conditions.push(eq(learningEnrolments.status, input.status));
  }
  if (filterHighlightIds.length > 0 && filterNoteIds.length > 0) {
    const subjectCond = or(
      inArray(learningEnrolments.highlightId, filterHighlightIds),
      inArray(learningEnrolments.noteId, filterNoteIds),
    );
    if (subjectCond !== undefined) {
      conditions.push(subjectCond);
    }
  } else if (filterHighlightIds.length > 0) {
    conditions.push(
      inArray(learningEnrolments.highlightId, filterHighlightIds),
    );
  } else if (filterNoteIds.length > 0) {
    conditions.push(inArray(learningEnrolments.noteId, filterNoteIds));
  }

  const rows = await tx
    .select()
    .from(learningEnrolments)
    .where(and(...conditions))
    .orderBy(desc(learningEnrolments.updatedAt), asc(learningEnrolments.id));

  const filtered =
    allowedSubjectKeys === null
      ? rows
      : rows.filter((row) => {
          const key = subjectKeyFromColumns(row.highlightId, row.noteId);
          return key !== null && allowedSubjectKeys.has(key);
        });

  return {
    kind: "ok",
    value: {
      enrolments: filtered.slice(0, input.limit).map(serializeEnrolment),
    },
  };
}

export async function bulkPauseProjectLearning(
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningBulkPauseProjectInput,
  now: Date = new Date(),
): Promise<LearningOutcome<LearningBulkPauseResult>> {
  const scope = await resolveSpaceProjectPauseScope(tx, spaceId);
  if (!scope.projectsById.has(input.projectId)) {
    return { kind: "not_found", message: "Project not found" };
  }

  const projectSubjects =
    scope.subjectKeysByProject.get(input.projectId) ?? new Set<string>();
  if (projectSubjects.size === 0) {
    return {
      kind: "ok",
      value: {
        projectId: input.projectId,
        status: input.status,
        updatedCount: 0,
        enrolmentIds: [],
      },
    };
  }

  const highlightIds: string[] = [];
  const noteIds: string[] = [];
  for (const key of projectSubjects) {
    if (key.startsWith("highlight:")) {
      highlightIds.push(key.slice("highlight:".length));
    } else if (key.startsWith("note:")) {
      noteIds.push(key.slice("note:".length));
    }
  }

  const subjectFilters = [];
  if (highlightIds.length > 0) {
    subjectFilters.push(inArray(learningEnrolments.highlightId, highlightIds));
  }
  if (noteIds.length > 0) {
    subjectFilters.push(inArray(learningEnrolments.noteId, noteIds));
  }
  if (subjectFilters.length === 0) {
    return {
      kind: "ok",
      value: {
        projectId: input.projectId,
        status: input.status,
        updatedCount: 0,
        enrolmentIds: [],
      },
    };
  }

  const updated = await tx
    .update(learningEnrolments)
    .set({
      status: input.status,
      ...(input.status === "active" ? { enrolledAt: now } : {}),
    })
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        isNull(learningEnrolments.deletedAt),
        eq(
          learningEnrolments.status,
          input.status === "active" ? "paused" : "active",
        ),
        input.enrolmentIds
          ? sql`${learningEnrolments.id} = any(${sql.param(input.enrolmentIds)}::uuid[])`
          : sql`not exists (
              select 1 from public.learning_enrolments retired
              where retired.space_id = ${spaceId} and retired.deleted_at is not null
                and (retired.highlight_id = ${learningEnrolments.highlightId}
                  or retired.note_id = ${learningEnrolments.noteId})
            )`,
        or(...subjectFilters),
      ),
    )
    .returning({ id: learningEnrolments.id });

  return {
    kind: "ok",
    value: {
      projectId: input.projectId,
      status: input.status,
      updatedCount: updated.length,
      enrolmentIds: updated.map((row) => row.id),
    },
  };
}

export async function setProjectLearningPaused(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly projectId: string;
    readonly learningPaused: boolean;
  },
): Promise<ProjectOutcome<ProjectSummaryDto>> {
  return updateProject(tx, spaceId, {
    id: input.projectId,
    learningPaused: input.learningPaused,
  });
}

export async function createRecallCard(
  tx: AlmetiaDb,
  spaceId: string,
  input: CreateRecallCardInput,
  now: Date = new Date(),
): Promise<
  LearningOutcome<{
    readonly card: RecallCardDetailDto;
    readonly enrolment: LearningEnrolmentDto;
  }>
> {
  const subjectCreatedAt = await loadActiveSubjectCreatedAt(
    tx,
    spaceId,
    input.subject,
    { lockForShare: true },
  );
  if (subjectCreatedAt === null) {
    return { kind: "not_found", message: "Learning subject not found" };
  }

  const cols = toLearningSubjectColumns(input.subject);
  const inserted = await tx
    .insert(recallCards)
    .values({
      spaceId,
      highlightId: cols.highlightId,
      noteId: cols.noteId,
      mode: input.mode,
      front: input.front,
      back: input.back ?? null,
      dueAt: now,
    })
    .returning();
  const created = inserted[0];
  if (created === undefined) {
    throw new Error("Failed to create Recall Card");
  }

  const enrolled = await setLearningEnrolment(
    tx,
    spaceId,
    { subject: input.subject, status: "active" },
    now,
    "add_card",
  );
  if (enrolled.kind !== "ok") {
    return enrolled;
  }

  return {
    kind: "ok",
    value: {
      card: {
        id: created.id,
        spaceId: created.spaceId,
        highlightId: created.highlightId,
        noteId: created.noteId,
        mode: asRecallMode(created.mode),
        front: created.front,
        back: created.back,
        dueAt: created.dueAt.toISOString(),
        stability: created.stability,
        difficulty: created.difficulty,
        elapsedDays: created.elapsedDays,
        scheduledDays: created.scheduledDays,
        reps: created.reps,
        lapses: created.lapses,
        state: created.state,
        lastReviewAt: created.lastReviewAt
          ? created.lastReviewAt.toISOString()
          : null,
        muted: created.muted,
        syncSeq: created.syncSeq,
        syncXid: created.syncXid,
        createdAt: created.createdAt.toISOString(),
      },
      enrolment: enrolled.value.enrolment,
    },
  };
}

const PENDING_AGENT_REVIEW_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function parseStoredEvidence(raw: unknown): ObservedReviewEvidence | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const parsed = ObservedReviewEvidenceSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function asPendingStatus(value: string): PendingAgentReviewStatus {
  const parsed = PendingAgentReviewStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "pending";
}

interface StoredReviewEventRow {
  readonly id: string;
  readonly clientEventId: string;
  readonly mode: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly cardId: string | null;
  readonly rating: number | null;
  readonly surface: string | null;
  readonly clientReviewedAt: Date | null;
  readonly reviewedAt: Date;
  readonly durationMs: number | null;
  readonly resultSnapshot: Record<string, unknown> | null;
  readonly grantId: string | null;
  readonly evidence: Record<string, unknown> | null;
}

interface StoredPendingAgentReviewRow {
  readonly id: string;
  readonly spaceId: string;
  readonly grantId: string;
  readonly clientEventId: string;
  readonly cardId: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly proposedRating: number;
  readonly reviewedAt: Date;
  readonly durationMs: number | null;
  readonly evidence: Record<string, unknown>;
  readonly status: string;
  readonly resolvedRating: number | null;
  readonly resolvedEventId: string | null;
  readonly resolvedAt: Date | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

async function resolveCardSnapshotForEvent(
  tx: AlmetiaDb,
  spaceId: string,
  existing: Pick<StoredReviewEventRow, "cardId" | "resultSnapshot">,
): Promise<RecallCardSnapshot | undefined> {
  const parsedSnapshot = RecallCardSnapshotSchema.safeParse(
    existing.resultSnapshot,
  );
  if (parsedSnapshot.success) {
    return parsedSnapshot.data;
  }
  if (existing.cardId === null) {
    return undefined;
  }
  const cardRows = await tx
    .select()
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        eq(recallCards.id, existing.cardId),
      ),
    )
    .limit(1);
  const current = cardRows[0];
  if (current === undefined) {
    return undefined;
  }
  return {
    id: current.id,
    mode: asRecallMode(current.mode),
    dueAt: current.dueAt.toISOString(),
    stability: current.stability,
    difficulty: current.difficulty,
    elapsedDays: current.elapsedDays,
    scheduledDays: current.scheduledDays,
    reps: current.reps,
    lapses: current.lapses,
    state: current.state,
    lastReviewAt: current.lastReviewAt
      ? current.lastReviewAt.toISOString()
      : null,
    syncSeq: current.syncSeq,
    syncXid: current.syncXid,
  };
}

async function resolveDuplicateOutcome(
  tx: AlmetiaDb,
  spaceId: string,
  existing: StoredReviewEventRow,
  incoming: ReviewEventInput,
): Promise<ReviewEventOutcome> {
  const fingerprint: StoredReviewEventFingerprint = {
    clientEventId: existing.clientEventId,
    mode: asReviewMode(existing.mode),
    highlightId: existing.highlightId,
    noteId: existing.noteId,
    cardId: existing.cardId,
    rating: asReviewRating(existing.rating),
    surface: asExposureSurface(existing.surface),
    clientReviewedAt: existing.clientReviewedAt,
    reviewedAt: existing.reviewedAt,
    durationMs: existing.durationMs,
    evidence: parseStoredEvidence(existing.evidence),
  };

  const classification = classifyReviewReplay(fingerprint, incoming);
  if (classification.kind === "conflict") {
    return {
      clientEventId: incoming.clientEventId,
      status: "conflict",
      message: classification.reason,
    };
  }

  const card =
    incoming.mode === "recall"
      ? await resolveCardSnapshotForEvent(tx, spaceId, existing)
      : undefined;

  return {
    clientEventId: incoming.clientEventId,
    status: "duplicate",
    eventId: existing.id,
    ...(card !== undefined ? { card } : {}),
  };
}

async function resolvePendingReplayOutcome(
  tx: AlmetiaDb,
  spaceId: string,
  existingPending: StoredPendingAgentReviewRow,
  existingEvent: StoredReviewEventRow | undefined,
  incoming: ReviewEventInput,
  now: Date,
): Promise<ReviewEventOutcome> {
  const proposedRating = asReviewRating(existingPending.proposedRating);
  const evidence = parseStoredEvidence(existingPending.evidence);
  if (proposedRating === null || evidence === null) {
    return {
      clientEventId: incoming.clientEventId,
      status: "conflict",
      message: "Stored pending agent review payload is invalid",
    };
  }

  const classification = classifyPendingAgentReviewReplay(
    {
      cardId: existingPending.cardId,
      proposedRating,
      reviewedAt: existingPending.reviewedAt,
      durationMs: existingPending.durationMs,
      evidence,
    },
    incoming,
  );
  if (classification.kind === "conflict") {
    return {
      clientEventId: incoming.clientEventId,
      status: "conflict",
      message: classification.reason,
    };
  }

  const status = asPendingStatus(existingPending.status);
  if (status === "pending") {
    if (existingPending.expiresAt.getTime() > now.getTime()) {
      return {
        clientEventId: incoming.clientEventId,
        status: "pending_confirmation",
        pendingReviewId: existingPending.id,
        expiresAt: existingPending.expiresAt.toISOString(),
      };
    }
    return {
      clientEventId: incoming.clientEventId,
      status: "duplicate",
      eventId: existingPending.id,
    };
  }

  if (status === "dismissed") {
    return {
      clientEventId: incoming.clientEventId,
      status: "duplicate",
      eventId: existingPending.id,
    };
  }

  if (existingEvent !== undefined) {
    const card = await resolveCardSnapshotForEvent(tx, spaceId, existingEvent);
    return {
      clientEventId: incoming.clientEventId,
      status: "duplicate",
      eventId: existingEvent.id,
      ...(card !== undefined ? { card } : {}),
    };
  }

  return {
    clientEventId: incoming.clientEventId,
    status: "duplicate",
    eventId: existingPending.resolvedEventId ?? existingPending.id,
  };
}

export async function reserveReviewClientEventLock(
  tx: AlmetiaDb,
  spaceId: string,
  clientEventId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${spaceId}::uuid::text || ':' || ${clientEventId}::uuid::text, 0))`,
  );
}

async function insertReviewEventRow(
  sp: AlmetiaDb,
  row: {
    readonly spaceId: string;
    readonly clientEventId: string;
    readonly mode: ReviewMode;
    readonly highlightId: string | null;
    readonly noteId: string | null;
    readonly cardId: string | null;
    readonly rating: ReviewRating | null;
    readonly surface: ExposureSurface | null;
    readonly reviewedAt: Date;
    readonly clientReviewedAt: Date | null;
    readonly receivedAt: Date;
    readonly durationMs: number | null;
    readonly resultSnapshot: RecallCardSnapshot | null;
    readonly grantId: string | null;
    readonly evidence: ObservedReviewEvidence | null;
  },
): Promise<string | null> {
  const resultSnapshotJson =
    row.resultSnapshot === null ? null : JSON.stringify(row.resultSnapshot);
  const evidenceJson =
    row.evidence === null ? null : JSON.stringify(row.evidence);
  const inserted = Array.from(
    await sp.execute<{ id: string }>(sql`
      insert into public.review_events (
        space_id,
        client_event_id,
        mode,
        highlight_id,
        note_id,
        card_id,
        rating,
        surface,
        reviewed_at,
        client_reviewed_at,
        received_at,
        duration_ms,
        result_snapshot,
        grant_id,
        evidence
      ) values (
        ${row.spaceId}::uuid,
        ${row.clientEventId}::uuid,
        ${row.mode}::text,
        ${row.highlightId}::uuid,
        ${row.noteId}::uuid,
        ${row.cardId}::uuid,
        ${row.rating}::smallint,
        ${row.surface}::text,
        ${row.reviewedAt.toISOString()}::timestamptz,
        ${row.clientReviewedAt ? row.clientReviewedAt.toISOString() : null}::timestamptz,
        ${row.receivedAt.toISOString()}::timestamptz,
        ${row.durationMs}::integer,
        ${resultSnapshotJson}::jsonb,
        ${row.grantId}::uuid,
        ${evidenceJson}::jsonb
      )
      on conflict (space_id, client_event_id) do nothing
      returning id::text as id
    `),
  );
  return inserted[0]?.id ?? null;
}

async function recordSingleReviewEvent(
  tx: AlmetiaDb,
  spaceId: string,
  event: ReviewEventInput,
  now: Date,
  options?: { readonly grantId?: AgentGrantId | undefined },
): Promise<ReviewEventOutcome> {
  const grantId = options?.grantId;
  const isAgent = grantId !== undefined;

  const findExistingReviewEvent = async (): Promise<
    StoredReviewEventRow | undefined
  > => {
    const rows = await tx
      .select({
        id: reviewEvents.id,
        clientEventId: reviewEvents.clientEventId,
        mode: reviewEvents.mode,
        highlightId: reviewEvents.highlightId,
        noteId: reviewEvents.noteId,
        cardId: reviewEvents.cardId,
        rating: reviewEvents.rating,
        surface: reviewEvents.surface,
        clientReviewedAt: reviewEvents.clientReviewedAt,
        reviewedAt: reviewEvents.reviewedAt,
        durationMs: reviewEvents.durationMs,
        resultSnapshot: reviewEvents.resultSnapshot,
        grantId: reviewEvents.grantId,
        evidence: reviewEvents.evidence,
      })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, spaceId),
          eq(reviewEvents.clientEventId, event.clientEventId),
        ),
      )
      .limit(1);
    return rows[0];
  };

  const findExistingPending = async (): Promise<
    StoredPendingAgentReviewRow | undefined
  > => {
    const rows = await tx
      .select({
        id: pendingAgentReviews.id,
        spaceId: pendingAgentReviews.spaceId,
        grantId: pendingAgentReviews.grantId,
        clientEventId: pendingAgentReviews.clientEventId,
        cardId: pendingAgentReviews.cardId,
        highlightId: pendingAgentReviews.highlightId,
        noteId: pendingAgentReviews.noteId,
        proposedRating: pendingAgentReviews.proposedRating,
        reviewedAt: pendingAgentReviews.reviewedAt,
        durationMs: pendingAgentReviews.durationMs,
        evidence: pendingAgentReviews.evidence,
        status: pendingAgentReviews.status,
        resolvedRating: pendingAgentReviews.resolvedRating,
        resolvedEventId: pendingAgentReviews.resolvedEventId,
        resolvedAt: pendingAgentReviews.resolvedAt,
        expiresAt: pendingAgentReviews.expiresAt,
        createdAt: pendingAgentReviews.createdAt,
      })
      .from(pendingAgentReviews)
      .where(
        and(
          eq(pendingAgentReviews.spaceId, spaceId),
          eq(pendingAgentReviews.clientEventId, event.clientEventId),
        ),
      )
      .limit(1);
    return rows[0];
  };

  const resolveExistingReplay =
    async (): Promise<ReviewEventOutcome | null> => {
      const [existingPending, existingEvent] = await Promise.all([
        findExistingPending(),
        findExistingReviewEvent(),
      ]);
      if (existingPending !== undefined) {
        return resolvePendingReplayOutcome(
          tx,
          spaceId,
          existingPending,
          existingEvent,
          event,
          now,
        );
      }
      if (existingEvent !== undefined) {
        return resolveDuplicateOutcome(tx, spaceId, existingEvent, event);
      }
      return null;
    };

  const existingReplay = await resolveExistingReplay();
  if (existingReplay !== null) {
    return existingReplay;
  }

  const clientReviewedAt = new Date(event.reviewedAt);

  if (event.mode === "recall") {
    if (isAgent && event.evidence === undefined) {
      return {
        clientEventId: event.clientEventId,
        status: "rejected",
        reason: "mode_not_allowed",
        message:
          "evidence_required: Agent recall reviews require observed evidence",
      };
    }

    if (isAgent && event.evidence?.confidence === "unclear") {
      const unclearEvidence = event.evidence;
      let pendingOutcome: ReviewEventOutcome | null = null;
      try {
        pendingOutcome = await tx.transaction(async (sp) => {
          const cardRows = await sp
            .select()
            .from(recallCards)
            .where(
              and(
                eq(recallCards.spaceId, spaceId),
                eq(recallCards.id, event.cardId),
                isNull(recallCards.deletedAt),
              ),
            )
            .limit(1)
            .for("share");
          const card = cardRows[0];
          if (card === undefined) {
            return {
              clientEventId: event.clientEventId,
              status: "rejected" as const,
              reason: "card_not_found" as const,
              message: "Recall Card not found",
            };
          }

          const subject: LearningSubject | null =
            card.highlightId !== null
              ? { kind: "highlight", highlightId: card.highlightId }
              : card.noteId !== null
                ? { kind: "note", noteId: card.noteId }
                : null;
          if (subject === null) {
            return {
              clientEventId: event.clientEventId,
              status: "rejected" as const,
              reason: "subject_not_found" as const,
              message: "Recall Card has no active subject",
            };
          }

          const subjectCreatedAt = await loadActiveSubjectCreatedAt(
            sp,
            spaceId,
            subject,
            { isAgent: true },
          );
          if (subjectCreatedAt === null) {
            return {
              clientEventId: event.clientEventId,
              status: "rejected" as const,
              reason: "subject_not_found" as const,
              message: "Learning subject not found",
            };
          }

          const enrolmentWhere =
            subject.kind === "highlight"
              ? and(
                  eq(learningEnrolments.spaceId, spaceId),
                  eq(learningEnrolments.highlightId, subject.highlightId),
                  eq(learningEnrolments.status, "active"),
                  isNull(learningEnrolments.deletedAt),
                )
              : and(
                  eq(learningEnrolments.spaceId, spaceId),
                  eq(learningEnrolments.noteId, subject.noteId),
                  eq(learningEnrolments.status, "active"),
                  isNull(learningEnrolments.deletedAt),
                );
          const activeEnrolment = await sp
            .select({ id: learningEnrolments.id })
            .from(learningEnrolments)
            .where(enrolmentWhere)
            .limit(1);
          if (activeEnrolment[0] === undefined) {
            return {
              clientEventId: event.clientEventId,
              status: "rejected" as const,
              reason: "not_enrolled" as const,
              message: "Subject is not actively enrolled in learning",
            };
          }

          const expiresAt = new Date(
            now.getTime() + PENDING_AGENT_REVIEW_TTL_MS,
          );
          const inserted = await sp
            .insert(pendingAgentReviews)
            .values({
              spaceId,
              grantId,
              clientEventId: event.clientEventId,
              cardId: card.id,
              highlightId: card.highlightId,
              noteId: card.noteId,
              proposedRating: event.rating,
              reviewedAt: clientReviewedAt,
              durationMs: event.durationMs ?? null,
              evidence: unclearEvidence,
              status: "pending",
              expiresAt,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({
              target: [
                pendingAgentReviews.spaceId,
                pendingAgentReviews.clientEventId,
              ],
            })
            .returning({
              id: pendingAgentReviews.id,
              expiresAt: pendingAgentReviews.expiresAt,
            });
          const insertedPending = inserted[0];
          if (insertedPending === undefined) {
            return sp.rollback();
          }

          return {
            clientEventId: event.clientEventId,
            status: "pending_confirmation" as const,
            pendingReviewId: insertedPending.id,
            expiresAt: insertedPending.expiresAt.toISOString(),
          };
        });
      } catch (error) {
        if (
          !(error instanceof TransactionRollbackError) &&
          !isPgErrorCode(error, "23505")
        ) {
          throw error;
        }
      }

      if (pendingOutcome !== null) {
        return pendingOutcome;
      }

      const raced = await resolveExistingReplay();
      if (raced !== null) {
        return raced;
      }
      return {
        clientEventId: event.clientEventId,
        status: "conflict",
        message:
          "clientEventId already used by another review event in this Space",
      };
    }

    let recordedOutcome: ReviewEventOutcome | null = null;
    try {
      recordedOutcome = await tx.transaction(async (sp) => {
        const cardRows = await sp
          .select()
          .from(recallCards)
          .where(
            and(
              eq(recallCards.spaceId, spaceId),
              eq(recallCards.id, event.cardId),
              isNull(recallCards.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        const card = cardRows[0];
        if (card === undefined) {
          return {
            clientEventId: event.clientEventId,
            status: "rejected" as const,
            reason: "card_not_found" as const,
            message: "Recall Card not found",
          };
        }

        const subject: LearningSubject | null =
          card.highlightId !== null
            ? { kind: "highlight", highlightId: card.highlightId }
            : card.noteId !== null
              ? { kind: "note", noteId: card.noteId }
              : null;
        if (subject === null) {
          return {
            clientEventId: event.clientEventId,
            status: "rejected" as const,
            reason: "subject_not_found" as const,
            message: "Recall Card has no active subject",
          };
        }

        const subjectCreatedAt = await loadActiveSubjectCreatedAt(
          sp,
          spaceId,
          subject,
          { isAgent },
        );
        if (subjectCreatedAt === null) {
          return {
            clientEventId: event.clientEventId,
            status: "rejected" as const,
            reason: "subject_not_found" as const,
            message: "Learning subject not found",
          };
        }

        const enrolmentWhere =
          subject.kind === "highlight"
            ? and(
                eq(learningEnrolments.spaceId, spaceId),
                eq(learningEnrolments.highlightId, subject.highlightId),
                eq(learningEnrolments.status, "active"),
                isNull(learningEnrolments.deletedAt),
              )
            : and(
                eq(learningEnrolments.spaceId, spaceId),
                eq(learningEnrolments.noteId, subject.noteId),
                eq(learningEnrolments.status, "active"),
                isNull(learningEnrolments.deletedAt),
              );
        const activeEnrolment = await sp
          .select({ id: learningEnrolments.id })
          .from(learningEnrolments)
          .where(enrolmentWhere)
          .limit(1);
        if (activeEnrolment[0] === undefined) {
          return {
            clientEventId: event.clientEventId,
            status: "rejected" as const,
            reason: "not_enrolled" as const,
            message: "Subject is not actively enrolled in learning",
          };
        }

        const existingCardEvents = await sp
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
              eq(reviewEvents.cardId, card.id),
              eq(reviewEvents.mode, "recall"),
            ),
          );

        const ledgerEvents: RecallEvent[] = [];
        for (const row of existingCardEvents) {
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

        const newRecallEvent: RecallEvent = {
          mode: "recall",
          clientEventId: event.clientEventId.toLowerCase(),
          cardId: card.id,
          rating: event.rating,
          clientReviewedAt,
          receivedAt: now,
          durationMs: event.durationMs ?? null,
        };
        ledgerEvents.push(newRecallEvent);

        const folded = foldRecallCard(
          {
            id: card.id,
            mode: asRecallMode(card.mode),
            createdAt: card.createdAt,
            muted: card.muted,
          },
          ledgerEvents,
        );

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
            and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, card.id)),
          )
          .returning({
            syncSeq: recallCards.syncSeq,
            syncXid: recallCards.syncXid,
          });
        const updatedCard = updatedCards[0];
        if (updatedCard === undefined) {
          throw new Error("Recall card missing during fold update");
        }

        const snapshot = serializeCardSnapshot(folded, updatedCard);
        const clampedAt = clampEventReviewedAt(
          clientReviewedAt,
          card.createdAt,
          now,
        );

        const insertedEventId = await insertReviewEventRow(sp, {
          spaceId,
          clientEventId: event.clientEventId,
          mode: "recall",
          highlightId: card.highlightId,
          noteId: card.noteId,
          cardId: card.id,
          rating: event.rating,
          surface: null,
          reviewedAt: clampedAt,
          clientReviewedAt,
          receivedAt: now,
          durationMs: event.durationMs ?? null,
          resultSnapshot: snapshot,
          grantId: grantId ?? null,
          evidence: event.evidence ?? null,
        });

        if (insertedEventId === null) {
          return sp.rollback();
        }

        return {
          clientEventId: event.clientEventId,
          status: "recorded" as const,
          eventId: insertedEventId,
          card: snapshot,
        };
      });
    } catch (error) {
      if (
        !(error instanceof TransactionRollbackError) &&
        !isPgErrorCode(error, "23505")
      ) {
        throw error;
      }
    }

    if (recordedOutcome !== null) {
      return recordedOutcome;
    }

    const raced = await resolveExistingReplay();
    if (raced !== null) {
      return raced;
    }
    if (isAgent) {
      return {
        clientEventId: event.clientEventId,
        status: "conflict",
        message:
          "clientEventId already used by another review event in this Space",
      };
    }
    throw new Error("Review event race failed without stored row");
  }

  let nonRecallOutcome: ReviewEventOutcome | null = null;
  try {
    nonRecallOutcome = await tx.transaction(async (sp) => {
      const subjectCreatedAt = await loadActiveSubjectCreatedAt(
        sp,
        spaceId,
        event.subject,
        { isAgent },
      );
      if (subjectCreatedAt === null) {
        return {
          clientEventId: event.clientEventId,
          status: "rejected" as const,
          reason: "subject_not_found" as const,
          message: "Learning subject not found",
        };
      }

      const cols = toLearningSubjectColumns(event.subject);
      const clampedAt = clampEventReviewedAt(
        clientReviewedAt,
        subjectCreatedAt,
        now,
      );
      const surface = event.mode === "exposure" ? event.surface : null;
      const durationMs =
        event.mode === "exposure" ? null : (event.durationMs ?? null);

      const insertedEventId = await insertReviewEventRow(sp, {
        spaceId,
        clientEventId: event.clientEventId,
        mode: event.mode,
        highlightId: cols.highlightId,
        noteId: cols.noteId,
        cardId: null,
        rating: null,
        surface,
        reviewedAt: clampedAt,
        clientReviewedAt,
        receivedAt: now,
        durationMs,
        resultSnapshot: null,
        grantId: grantId ?? null,
        evidence: null,
      });

      if (insertedEventId === null) {
        return sp.rollback();
      }

      return {
        clientEventId: event.clientEventId,
        status: "recorded" as const,
        eventId: insertedEventId,
      };
    });
  } catch (error) {
    if (
      !(error instanceof TransactionRollbackError) &&
      !isPgErrorCode(error, "23505")
    ) {
      throw error;
    }
  }

  if (nonRecallOutcome !== null) {
    return nonRecallOutcome;
  }

  const raced = await resolveExistingReplay();
  if (raced !== null) {
    return raced;
  }
  if (isAgent) {
    return {
      clientEventId: event.clientEventId,
      status: "conflict",
      message:
        "clientEventId already used by another review event in this Space",
    };
  }
  throw new Error("Non-recall review event race failed without stored row");
}

export async function recordReviewEvents(
  tx: AlmetiaDb,
  spaceId: string,
  input: RecordReviewEventsInput,
  now: Date = new Date(),
  options?: { readonly grantId?: AgentGrantId | undefined },
): Promise<{ readonly outcomes: readonly ReviewEventOutcome[] }> {
  const uniqueEventIds = [
    ...new Set(input.events.map((event) => event.clientEventId.toLowerCase())),
  ].sort();
  for (const clientEventId of uniqueEventIds) {
    await reserveReviewClientEventLock(tx, spaceId, clientEventId);
  }
  const outcomes: ReviewEventOutcome[] = [];
  for (const event of input.events) {
    outcomes.push(
      await recordSingleReviewEvent(tx, spaceId, event, now, options),
    );
  }
  return { outcomes };
}

function hydratePendingAgentReviewRow(row: {
  readonly pending: StoredPendingAgentReviewRow;
  readonly grantLabel: string | null;
  readonly cardFront: string | null;
  readonly cardBack: string | null;
  readonly highlightText: string | null;
  readonly noteTitle: string | null;
  readonly noteBodyMarkdown: string | null;
}): PendingAgentReview {
  const { pending } = row;
  const subject: LearningSubject =
    pending.highlightId !== null
      ? { kind: "highlight", highlightId: pending.highlightId }
      : { kind: "note", noteId: pending.noteId ?? "" };
  const passageText =
    pending.highlightId !== null
      ? row.highlightText
      : (row.noteBodyMarkdown ?? row.noteTitle);
  const proposedRating = asReviewRating(pending.proposedRating) ?? 3;
  const resolvedRating = asReviewRating(pending.resolvedRating);
  return {
    id: pending.id,
    spaceId: pending.spaceId,
    grantId: pending.grantId,
    grantLabel: row.grantLabel ?? "Agent",
    clientEventId: ClientEventIdSchema.parse(pending.clientEventId),
    cardId: pending.cardId,
    subject,
    cardFront: row.cardFront ?? "",
    cardBack: row.cardBack ?? null,
    passageText: passageText ?? null,
    proposedRating,
    reviewedAt: pending.reviewedAt.toISOString(),
    durationMs: pending.durationMs,
    evidence: ObservedReviewEvidenceSchema.parse(pending.evidence),
    status: asPendingStatus(pending.status),
    resolvedRating,
    resolvedEventId: pending.resolvedEventId,
    resolvedAt: pending.resolvedAt ? pending.resolvedAt.toISOString() : null,
    expiresAt: pending.expiresAt.toISOString(),
    createdAt: pending.createdAt.toISOString(),
  };
}

async function loadPendingAgentReviewById(
  tx: AlmetiaDb,
  spaceId: string,
  id: string,
): Promise<PendingAgentReview | null> {
  const rows = await tx
    .select({
      pending: pendingAgentReviews,
      grantLabel: agentGrants.label,
      cardFront: recallCards.front,
      cardBack: recallCards.back,
      highlightText: highlights.text,
      noteTitle: notes.title,
      noteBodyMarkdown: notes.bodyMarkdown,
    })
    .from(pendingAgentReviews)
    .leftJoin(
      agentGrants,
      and(
        eq(agentGrants.spaceId, spaceId),
        eq(agentGrants.id, pendingAgentReviews.grantId),
      ),
    )
    .leftJoin(
      recallCards,
      and(
        eq(recallCards.spaceId, spaceId),
        eq(recallCards.id, pendingAgentReviews.cardId),
      ),
    )
    .leftJoin(
      highlights,
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, pendingAgentReviews.highlightId),
      ),
    )
    .leftJoin(
      notes,
      and(eq(notes.spaceId, spaceId), eq(notes.id, pendingAgentReviews.noteId)),
    )
    .where(
      and(
        eq(pendingAgentReviews.spaceId, spaceId),
        eq(pendingAgentReviews.id, id),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return hydratePendingAgentReviewRow(row);
}

export async function listPendingAgentReviews(
  tx: AlmetiaDb,
  spaceId: string,
  input: ListPendingAgentReviewsInput,
  now: Date = new Date(),
): Promise<{ readonly pendingReviews: readonly PendingAgentReview[] }> {
  const targetStatus = input.status ?? "pending";
  const conditions = [
    eq(pendingAgentReviews.spaceId, spaceId),
    eq(pendingAgentReviews.status, targetStatus),
  ];
  if (!input.includeExpired && targetStatus === "pending") {
    conditions.push(gt(pendingAgentReviews.expiresAt, now));
  }

  const rows = await tx
    .select({
      pending: pendingAgentReviews,
      grantLabel: agentGrants.label,
      cardFront: recallCards.front,
      cardBack: recallCards.back,
      highlightText: highlights.text,
      noteTitle: notes.title,
      noteBodyMarkdown: notes.bodyMarkdown,
    })
    .from(pendingAgentReviews)
    .leftJoin(
      agentGrants,
      and(
        eq(agentGrants.spaceId, spaceId),
        eq(agentGrants.id, pendingAgentReviews.grantId),
      ),
    )
    .leftJoin(
      recallCards,
      and(
        eq(recallCards.spaceId, spaceId),
        eq(recallCards.id, pendingAgentReviews.cardId),
      ),
    )
    .leftJoin(
      highlights,
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, pendingAgentReviews.highlightId),
      ),
    )
    .leftJoin(
      notes,
      and(eq(notes.spaceId, spaceId), eq(notes.id, pendingAgentReviews.noteId)),
    )
    .where(and(...conditions))
    .orderBy(desc(pendingAgentReviews.createdAt), asc(pendingAgentReviews.id))
    .limit(input.limit);

  return {
    pendingReviews: rows.map((row) => hydratePendingAgentReviewRow(row)),
  };
}

export type ResolvePendingAgentReviewOutcome =
  | {
      readonly kind: "ok";
      readonly value: {
        readonly pendingReview: PendingAgentReview;
        readonly eventId: string | null;
        readonly card: RecallCardSnapshot | null;
      };
    }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "not_enrolled"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly reason: "already_resolved" | "expired" | "event_conflict";
      readonly message: string;
    };

export async function resolvePendingAgentReview(
  tx: AlmetiaDb,
  spaceId: string,
  input: ResolvePendingAgentReviewInput,
  now: Date = new Date(),
): Promise<ResolvePendingAgentReviewOutcome> {
  const lookupRows = await tx
    .select({ clientEventId: pendingAgentReviews.clientEventId })
    .from(pendingAgentReviews)
    .where(
      and(
        eq(pendingAgentReviews.spaceId, spaceId),
        eq(pendingAgentReviews.id, input.id),
      ),
    )
    .limit(1);
  const lookup = lookupRows[0];
  if (lookup === undefined) {
    return { kind: "not_found", message: "Pending agent review not found" };
  }
  await reserveReviewClientEventLock(tx, spaceId, lookup.clientEventId);

  const lockedRows = await tx
    .select()
    .from(pendingAgentReviews)
    .where(
      and(
        eq(pendingAgentReviews.spaceId, spaceId),
        eq(pendingAgentReviews.id, input.id),
      ),
    )
    .limit(1)
    .for("update");
  const pendingRow = lockedRows[0];
  if (pendingRow === undefined) {
    return { kind: "not_found", message: "Pending agent review not found" };
  }

  const proposedRating = asReviewRating(pendingRow.proposedRating);
  if (proposedRating === null) {
    return {
      kind: "conflict",
      reason: "event_conflict",
      message: "Pending agent review has an invalid proposed rating",
    };
  }

  let action: PendingAgentReviewAction;
  switch (input.action) {
    case "accept":
      action = { kind: "accept" };
      break;
    case "adjust": {
      if (input.rating === undefined) {
        return {
          kind: "conflict",
          reason: "event_conflict",
          message: "Adjusted resolution requires a rating between 1 and 4",
        };
      }
      action = { kind: "adjust", rating: input.rating };
      break;
    }
    case "dismiss":
      action = { kind: "dismiss" };
      break;
    default: {
      const unreachable: never = input.action;
      return unreachable;
    }
  }

  const decision = decidePendingAgentReview(
    {
      status: asPendingStatus(pendingRow.status),
      proposedRating,
      expiresAt: pendingRow.expiresAt,
    },
    action,
    now,
  );
  if (!decision.ok) {
    return {
      kind: "conflict",
      reason: decision.reason,
      message: decision.message,
    };
  }

  if (!decision.shouldRecordReviewEvent) {
    await tx
      .update(pendingAgentReviews)
      .set({
        status: decision.nextStatus,
        resolvedRating: null,
        resolvedEventId: null,
        resolvedAt: now,
      })
      .where(
        and(
          eq(pendingAgentReviews.spaceId, spaceId),
          eq(pendingAgentReviews.id, pendingRow.id),
        ),
      );
    const updated = await loadPendingAgentReviewById(
      tx,
      spaceId,
      pendingRow.id,
    );
    if (updated === null) {
      throw new Error("Pending agent review missing after dismiss update");
    }
    return {
      kind: "ok",
      value: {
        pendingReview: updated,
        eventId: null,
        card: null,
      },
    };
  }

  let outcome: ResolvePendingAgentReviewOutcome | null = null;
  try {
    outcome = await tx.transaction(async (sp) => {
      const cardRows = await sp
        .select()
        .from(recallCards)
        .where(
          and(
            eq(recallCards.spaceId, spaceId),
            eq(recallCards.id, pendingRow.cardId),
            isNull(recallCards.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const card = cardRows[0];
      if (card === undefined) {
        return {
          kind: "not_found" as const,
          message: "Recall Card not found",
        };
      }

      const subject: LearningSubject | null =
        card.highlightId !== null
          ? { kind: "highlight", highlightId: card.highlightId }
          : card.noteId !== null
            ? { kind: "note", noteId: card.noteId }
            : null;
      if (subject === null) {
        return {
          kind: "not_found" as const,
          message: "Recall Card has no active subject",
        };
      }

      const subjectCreatedAt = await loadActiveSubjectCreatedAt(
        sp,
        spaceId,
        subject,
      );
      if (subjectCreatedAt === null) {
        return {
          kind: "not_found" as const,
          message: "Learning subject not found",
        };
      }

      const enrolmentWhere =
        subject.kind === "highlight"
          ? and(
              eq(learningEnrolments.spaceId, spaceId),
              eq(learningEnrolments.highlightId, subject.highlightId),
              eq(learningEnrolments.status, "active"),
              isNull(learningEnrolments.deletedAt),
            )
          : and(
              eq(learningEnrolments.spaceId, spaceId),
              eq(learningEnrolments.noteId, subject.noteId),
              eq(learningEnrolments.status, "active"),
              isNull(learningEnrolments.deletedAt),
            );
      const activeEnrolment = await sp
        .select({ id: learningEnrolments.id })
        .from(learningEnrolments)
        .where(enrolmentWhere)
        .limit(1);
      if (activeEnrolment[0] === undefined) {
        return {
          kind: "not_enrolled" as const,
          message: "Subject is not actively enrolled in learning",
        };
      }

      const existingCardEvents = await sp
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
            eq(reviewEvents.cardId, card.id),
            eq(reviewEvents.mode, "recall"),
          ),
        );

      const ledgerEvents: RecallEvent[] = [];
      for (const row of existingCardEvents) {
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

      ledgerEvents.push({
        mode: "recall",
        clientEventId: pendingRow.clientEventId.toLowerCase(),
        cardId: card.id,
        rating: decision.effectiveRating,
        clientReviewedAt: pendingRow.reviewedAt,
        receivedAt: now,
        durationMs: pendingRow.durationMs,
      });

      const folded = foldRecallCard(
        {
          id: card.id,
          mode: asRecallMode(card.mode),
          createdAt: card.createdAt,
          muted: card.muted,
        },
        ledgerEvents,
      );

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
          and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, card.id)),
        )
        .returning({
          syncSeq: recallCards.syncSeq,
          syncXid: recallCards.syncXid,
        });
      const updatedCard = updatedCards[0];
      if (updatedCard === undefined) {
        throw new Error("Recall card missing during pending resolution fold");
      }

      const snapshot = serializeCardSnapshot(folded, updatedCard);
      const clampedAt = clampEventReviewedAt(
        pendingRow.reviewedAt,
        card.createdAt,
        now,
      );

      const insertedEvents = await sp
        .insert(reviewEvents)
        .values({
          spaceId,
          clientEventId: pendingRow.clientEventId,
          mode: "recall",
          highlightId: card.highlightId,
          noteId: card.noteId,
          cardId: card.id,
          rating: decision.effectiveRating,
          surface: null,
          reviewedAt: clampedAt,
          clientReviewedAt: pendingRow.reviewedAt,
          receivedAt: now,
          durationMs: pendingRow.durationMs,
          resultSnapshot: snapshot,
          grantId: pendingRow.grantId,
          evidence: pendingRow.evidence,
        })
        .onConflictDoNothing({
          target: [reviewEvents.spaceId, reviewEvents.clientEventId],
        })
        .returning({ id: reviewEvents.id });

      const insertedEvent = insertedEvents[0];
      if (insertedEvent === undefined) {
        return sp.rollback();
      }

      await sp
        .update(pendingAgentReviews)
        .set({
          status: decision.nextStatus,
          resolvedRating: decision.effectiveRating,
          resolvedEventId: insertedEvent.id,
          resolvedAt: now,
        })
        .where(
          and(
            eq(pendingAgentReviews.spaceId, spaceId),
            eq(pendingAgentReviews.id, pendingRow.id),
          ),
        );

      const hydrated = await loadPendingAgentReviewById(
        sp,
        spaceId,
        pendingRow.id,
      );
      if (hydrated === null) {
        throw new Error("Pending agent review missing after resolution");
      }

      return {
        kind: "ok" as const,
        value: {
          pendingReview: hydrated,
          eventId: insertedEvent.id,
          card: snapshot,
        },
      };
    });
  } catch (error) {
    if (
      !(error instanceof TransactionRollbackError) &&
      !isPgErrorCode(error, "23505")
    ) {
      throw error;
    }
  }

  if (outcome !== null) {
    return outcome;
  }

  return {
    kind: "conflict",
    reason: "event_conflict",
    message: "A Review Event already exists for this clientEventId",
  };
}

export const resolvePendingGrade = resolvePendingAgentReview;

export function resolveDocumentEligibilityStatuses(row: {
  readonly documentReadingStatus: string | null;
  readonly documentBrainStatus: string | null;
  readonly documentIsUnreadNone: boolean;
}): {
  readonly documentReadingStatus: string | null;
  readonly documentBrainStatus: string | null;
} {
  if (
    row.documentReadingStatus === null &&
    row.documentBrainStatus === null &&
    row.documentIsUnreadNone
  ) {
    return {
      documentReadingStatus: "inbox",
      documentBrainStatus: "none",
    };
  }
  return {
    documentReadingStatus: row.documentReadingStatus,
    documentBrainStatus: row.documentBrainStatus,
  };
}

async function loadReviewCandidates(
  tx: AlmetiaDb,
  spaceId: string,
  input: Pick<DailyReviewQueryInput, "projectId">,
  isAgent: boolean,
  now: Date,
) {
  const pauseScope = await resolveSpaceProjectPauseScope(tx, spaceId, {
    isAgent,
  });

  let targetProjectSubjects: ReadonlySet<string> | null = null;
  if (input.projectId !== undefined) {
    const project = pauseScope.projectsById.get(input.projectId);
    if (!project) return "missing";
    if (project.learningPaused) return "paused";
    targetProjectSubjects =
      pauseScope.subjectKeysByProject.get(project.id) ?? new Set<string>();
  }

  const enrolmentRows = await tx
    .select({
      highlightId: learningEnrolments.highlightId,
      noteId: learningEnrolments.noteId,
      status: learningEnrolments.status,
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
    );

  const activeSubjectKeys = new Set<string>();
  const agentPausedSubjectKeys = new Set<string>();
  const enrolledHighlightIds: string[] = [];
  const enrolledNoteIds: string[] = [];

  for (const row of enrolmentRows) {
    const key = subjectKeyFromColumns(row.highlightId, row.noteId);
    if (key === null) continue;
    if (targetProjectSubjects !== null && !targetProjectSubjects.has(key)) {
      continue;
    }
    activeSubjectKeys.add(key);
    if (row.pausedByProject) {
      agentPausedSubjectKeys.add(key);
    }
    if (row.highlightId !== null) {
      enrolledHighlightIds.push(row.highlightId);
    } else if (row.noteId !== null) {
      enrolledNoteIds.push(row.noteId);
    }
  }

  if (activeSubjectKeys.size === 0) return "empty";

  const highlightRows =
    enrolledHighlightIds.length > 0
      ? await tx
          .select({
            id: highlights.id,
            text: highlights.text,
            note: highlights.note,
            documentId: highlights.documentId,
            attributedWork: highlights.attributedWork,
            attributedTo: highlights.attributedTo,
            isFavorite: highlights.isFavorite,
            createdAt: highlights.createdAt,
            documentTitle: documents.title,
            documentAuthor: documents.author,
            documentDeletedAt: documents.deletedAt,
            documentReadingStatus: documents.readingStatus,
            documentBrainStatus: documents.brainStatus,
            documentIsUnreadNone: isAgent
              ? sql<boolean>`private.highlight_from_unread_none_document(${highlights.id})`.as(
                  "document_is_unread_none",
                )
              : sql<boolean>`false`.as("document_is_unread_none"),
          })
          .from(highlights)
          .leftJoin(documents, eq(documents.id, highlights.documentId))
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              inArray(highlights.id, enrolledHighlightIds),
              isNull(highlights.deletedAt),
            ),
          )
      : [];

  const noteRows =
    enrolledNoteIds.length > 0
      ? await tx
          .select({
            id: notes.id,
            title: notes.title,
            bodyMarkdown: notes.bodyMarkdown,
            createdAt: notes.createdAt,
          })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              inArray(notes.id, enrolledNoteIds),
              isNull(notes.deletedAt),
            ),
          )
      : [];

  const highlightById = new Map(highlightRows.map((row) => [row.id, row]));
  const noteById = new Map(noteRows.map((row) => [row.id, row]));

  const cardRows = await tx
    .select({
      card: recallCards,
      documentIsUnreadNone: isAgent
        ? sql<boolean>`coalesce(private.highlight_from_unread_none_document(${recallCards.highlightId}), false)`.as(
            "document_is_unread_none",
          )
        : sql<boolean>`false`.as("document_is_unread_none"),
    })
    .from(recallCards)
    .where(
      and(eq(recallCards.spaceId, spaceId), isNull(recallCards.deletedAt)),
    );

  const eventRows = await tx
    .select({
      mode: reviewEvents.mode,
      rating: reviewEvents.rating,
      cardId: reviewEvents.cardId,
      highlightId: reviewEvents.highlightId,
      noteId: reviewEvents.noteId,
      reviewedAt: reviewEvents.reviewedAt,
    })
    .from(reviewEvents)
    .where(eq(reviewEvents.spaceId, spaceId));

  const lastSeenByKey = new Map<string, Date>();
  const lastReflectedByKey = new Map<string, Date>();

  const misses = new Map<string, number>();
  const cutoff = now.getTime() - 30 * 86_400_000;
  for (const row of eventRows) {
    if (
      row.mode === "recall" &&
      row.cardId &&
      row.rating === 1 &&
      row.reviewedAt.getTime() >= cutoff &&
      row.reviewedAt <= now
    ) {
      misses.set(row.cardId, (misses.get(row.cardId) ?? 0) + 1);
    }
    const key = subjectKeyFromColumns(row.highlightId, row.noteId);
    if (key === null || !activeSubjectKeys.has(key)) continue;
    if (row.mode === "reflect") {
      const prev = lastReflectedByKey.get(key);
      if (prev === undefined || row.reviewedAt.getTime() > prev.getTime()) {
        lastReflectedByKey.set(key, row.reviewedAt);
      }
    } else if (row.mode === "rediscover" || row.mode === "recall") {
      const prev = lastSeenByKey.get(key);
      if (prev === undefined || row.reviewedAt.getTime() > prev.getTime()) {
        lastSeenByKey.set(key, row.reviewedAt);
      }
    }
  }

  const isPausedByProject = (key: string) =>
    input.projectId === undefined &&
    (isAgent
      ? agentPausedSubjectKeys.has(key)
      : pauseScope.pausedOnlySubjectKeys.has(key));

  const recallCandidates = cardRows
    .map(({ card: cardRow, documentIsUnreadNone }) => {
      const key = subjectKeyFromColumns(cardRow.highlightId, cardRow.noteId);
      if (key === null || !activeSubjectKeys.has(key)) return null;
      const subject: LearningSubject =
        cardRow.highlightId !== null
          ? { kind: "highlight", highlightId: cardRow.highlightId }
          : { kind: "note", noteId: cardRow.noteId ?? "" };
      const hl =
        cardRow.highlightId !== null
          ? highlightById.get(cardRow.highlightId)
          : undefined;
      const nt =
        cardRow.noteId !== null ? noteById.get(cardRow.noteId) : undefined;
      if (
        (!isAgent && hl === undefined && nt === undefined) ||
        hl?.documentDeletedAt
      )
        return null;

      const docStatuses =
        hl !== undefined
          ? resolveDocumentEligibilityStatuses(hl)
          : resolveDocumentEligibilityStatuses({
              documentReadingStatus: null,
              documentBrainStatus: null,
              documentIsUnreadNone,
            });

      return {
        subjectKey: key,
        enrolled: true,
        recentMissCount: misses.get(cardRow.id) ?? 0,
        pausedByProject: isPausedByProject(key),
        documentReadingStatus: docStatuses.documentReadingStatus,
        documentBrainStatus: docStatuses.documentBrainStatus,
        card: {
          id: cardRow.id,
          mode: asRecallMode(cardRow.mode),
          dueAt: cardRow.dueAt,
          stability: cardRow.stability,
          difficulty: cardRow.difficulty,
          elapsedDays: cardRow.elapsedDays,
          scheduledDays: cardRow.scheduledDays,
          reps: cardRow.reps,
          lapses: cardRow.lapses,
          state: cardRow.state,
          lastReviewAt: cardRow.lastReviewAt,
          muted: cardRow.muted,
        } satisfies RecallCardState,
        subject,
        front: cardRow.front,
        back: cardRow.back,
        documentId: hl?.documentId ?? null,
        documentTitle:
          hl !== undefined
            ? (hl.documentTitle ?? hl.attributedWork ?? hl.attributedTo ?? null)
            : null,
        documentAuthor:
          hl !== undefined
            ? (hl.documentAuthor ?? hl.attributedTo ?? null)
            : null,
        noteTitle: nt?.title ?? null,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return {
    recallCandidates,
    highlightRows,
    noteRows,
    highlightById,
    noteById,
    lastSeenByKey,
    lastReflectedByKey,
    isPausedByProject,
  };
}

export async function getExtraPractice(
  tx: AlmetiaDb,
  spaceId: string,
  input: ExtraPracticeInput,
  now: Date,
  allowed: ReadonlySet<ApiScope>,
): Promise<LearningOutcome<ExtraPracticeResult>> {
  const pool = await loadReviewCandidates(tx, spaceId, input, false, now);
  if (pool === "missing")
    return { kind: "not_found", message: "Project not found" };
  if (pool === "paused" || pool === "empty")
    return { kind: "ok", value: { questions: [] } };
  const topic = input.topic?.toLowerCase();
  const documentsVisible = allowed.has("documents:read");
  const candidates = pool.recallCandidates.filter((item) => {
    const isHighlight = item.subject.kind === "highlight";
    if (!allowed.has(isHighlight ? "highlights:read" : "brain:read"))
      return false;
    if (!topic) return true;
    const subjectText =
      item.subject.kind === "highlight"
        ? pool.highlightById.get(item.subject.highlightId)?.text
        : pool.noteById.get(item.subject.noteId)?.bodyMarkdown;
    return [
      item.front,
      item.back,
      item.noteTitle,
      subjectText,
      ...(documentsVisible ? [item.documentTitle, item.documentAuthor] : []),
    ].some((value) => value?.toLowerCase().includes(topic));
  });
  const questions = selectExtraPractice(candidates).map((item) => ({
    cardId: item.card.id,
    mode: item.card.mode,
    front: item.front,
    back: item.back,
    subject: item.subject,
    documentId: documentsVisible ? item.documentId : null,
    title: item.noteTitle ?? (documentsVisible ? item.documentTitle : null),
    author: documentsVisible ? item.documentAuthor : null,
  }));
  return { kind: "ok", value: { questions } };
}

export async function getDailyReviewPlan(
  tx: AlmetiaDb,
  spaceId: string,
  input: DailyReviewQueryInput,
  now: Date = new Date(),
  options?: { readonly isAgent?: boolean },
): Promise<LearningOutcome<DailyReviewPlanDto>> {
  const isAgent = options?.isAgent ?? false;
  const seed =
    input.seed ??
    now.getUTCFullYear() * 10000 +
      (now.getUTCMonth() + 1) * 100 +
      now.getUTCDate();

  const includeIds = !isAgent && input.recallIndex === "ids";
  const pool = await loadReviewCandidates(tx, spaceId, input, isAgent, now);
  if (pool === "missing")
    return { kind: "not_found", message: "Project not found" };
  if (pool === "paused" || pool === "empty")
    return {
      kind: "ok",
      value: {
        projectId: input.projectId ?? null,
        projectPaused: pool === "paused",
        seed,
        ...(includeIds ? { dueRecallIds: [] } : {}),
        totalDueRecall: 0,
        recall: [],
        rediscover: [],
        reflect: [],
      },
    };
  const {
    recallCandidates,
    highlightRows,
    noteRows,
    lastSeenByKey,
    lastReflectedByKey,
    isPausedByProject,
  } = pool;
  const rediscoverCandidates = [
    ...highlightRows.map((hl) => {
      const key = `highlight:${hl.id}`;
      const docStatuses = resolveDocumentEligibilityStatuses(hl);
      return {
        subjectKey: key,
        enrolled: true,
        pausedByProject: isPausedByProject(key),
        documentReadingStatus: docStatuses.documentReadingStatus,
        documentBrainStatus: docStatuses.documentBrainStatus,
        isFavorite: hl.isFavorite,
        lastSeenAt: lastSeenByKey.get(key) ?? null,
        createdAt: hl.createdAt,
        subject: { kind: "highlight" as const, highlightId: hl.id },
        text: hl.text,
        note: hl.note,
        title: hl.documentTitle ?? hl.attributedWork ?? hl.attributedTo ?? null,
        author: hl.documentAuthor ?? hl.attributedTo ?? null,
        documentId: hl.documentId,
      };
    }),
    ...noteRows.map((nt) => {
      const key = `note:${nt.id}`;
      return {
        subjectKey: key,
        enrolled: true,
        pausedByProject: isPausedByProject(key),
        isFavorite: false,
        lastSeenAt: lastSeenByKey.get(key) ?? null,
        createdAt: nt.createdAt,
        subject: { kind: "note" as const, noteId: nt.id },
        text: nt.bodyMarkdown,
        note: null,
        title: nt.title,
        author: null,
        documentId: null,
      };
    }),
  ];

  const reflectCandidates = [
    ...highlightRows.map((hl) => {
      const key = `highlight:${hl.id}`;
      const docStatuses = resolveDocumentEligibilityStatuses(hl);
      return {
        subjectKey: key,
        enrolled: true,
        pausedByProject: isPausedByProject(key),
        documentReadingStatus: docStatuses.documentReadingStatus,
        documentBrainStatus: docStatuses.documentBrainStatus,
        lastReflectedAt: lastReflectedByKey.get(key) ?? null,
        createdAt: hl.createdAt,
        subject: { kind: "highlight" as const, highlightId: hl.id },
        text: hl.text,
        note: hl.note,
        title: hl.documentTitle ?? hl.attributedWork ?? hl.attributedTo ?? null,
        author: hl.documentAuthor ?? hl.attributedTo ?? null,
        documentId: hl.documentId,
      };
    }),
    ...noteRows.map((nt) => {
      const key = `note:${nt.id}`;
      return {
        subjectKey: key,
        enrolled: true,
        pausedByProject: isPausedByProject(key),
        lastReflectedAt: lastReflectedByKey.get(key) ?? null,
        createdAt: nt.createdAt,
        subject: { kind: "note" as const, noteId: nt.id },
        text: nt.bodyMarkdown,
        note: null,
        title: nt.title,
        author: null,
        documentId: null,
      };
    }),
  ];

  const plan = planDailyReview({
    ...(!isAgent && input.resumeReflect?.seed === seed
      ? {
          reserveReflectKeys:
            input.resumeReflect.subjects.map(learningSubjectKey),
        }
      : {}),
    after: input.recallCursor
      ? decodeRecallCursor(input.recallCursor)
      : undefined,
    recall: recallCandidates,
    rediscover: rediscoverCandidates,
    reflect: reflectCandidates,
    now,
    limits: {
      recall: input.recallLimit,
      rediscover: input.rediscoverLimit,
      reflect: input.reflectLimit,
    },
    seed,
  });

  const last = plan.recall.at(-1)?.card;
  return {
    kind: "ok",
    value: {
      projectId: input.projectId ?? null,
      projectPaused: false,
      seed,
      ...(plan.hasMoreRecall && last
        ? {
            nextRecallCursor: encodeRecallCursor({
              cardId: last.id,
              dueAt: last.dueAt.toISOString(),
            }),
          }
        : {}),
      ...(includeIds ? { dueRecallIds: plan.dueRecallIds } : {}),
      totalDueRecall: plan.totalDueRecall,
      recall: plan.recall.map((item) => ({
        cardId: item.card.id,
        subject: item.subject,
        mode: item.card.mode,
        front: item.front,
        back: item.back,
        dueAt: item.card.dueAt.toISOString(),
        stability: item.card.stability,
        difficulty: item.card.difficulty,
        elapsedDays: item.card.elapsedDays,
        scheduledDays: item.card.scheduledDays,
        reps: item.card.reps,
        lapses: item.card.lapses,
        state: item.card.state,
        lastReviewAt: item.card.lastReviewAt
          ? item.card.lastReviewAt.toISOString()
          : null,
        documentId: item.documentId,
        documentTitle: item.documentTitle,
        documentAuthor: item.documentAuthor,
        noteTitle: item.noteTitle,
      })),
      rediscover: plan.rediscover.map((item) => ({
        subject: item.subject,
        text: item.text,
        note: item.note,
        title: item.title,
        author: item.author,
        documentId: item.documentId,
        isFavorite: item.isFavorite,
        lastSeenAt: item.lastSeenAt ? item.lastSeenAt.toISOString() : null,
        createdAt: item.createdAt.toISOString(),
      })),
      reflect: plan.reflect.map((item) => ({
        subject: item.subject,
        text: item.text,
        note: item.note,
        title: item.title,
        author: item.author,
        documentId: item.documentId,
        lastReflectedAt: item.lastReflectedAt
          ? item.lastReflectedAt.toISOString()
          : null,
        createdAt: item.createdAt.toISOString(),
      })),
    },
  };
}
