import {
  type AlmetiaDb,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
} from "@almetia/db";
import {
  clampEventReviewedAt,
  classifyReviewReplay,
  foldRecallCard,
  planDailyReview,
  type RecallCardState,
  type RecallEvent,
  type StoredReviewEventFingerprint,
} from "@almetia/domain-recall";
import {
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
  type RecallMode,
  type RecordReviewEventsInput,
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
  inArray,
  isNull,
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

async function loadActiveSubjectCreatedAt(
  tx: AlmetiaDb,
  spaceId: string,
  subject: LearningSubject,
  options?: { readonly lockForShare?: boolean },
): Promise<Date | null> {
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

export async function setLearningEnrolment(
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningSetEnrolmentInput,
  now: Date = new Date(),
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
    return { kind: "ok", value: { enrolment } };
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      const enrolment = await upsertOnce(tx);
      return { kind: "ok", value: { enrolment } };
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

async function resolveDuplicateOutcome(
  tx: AlmetiaDb,
  spaceId: string,
  existing: {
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
  },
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
  };

  const classification = classifyReviewReplay(fingerprint, incoming);
  if (classification.kind === "conflict") {
    return {
      clientEventId: incoming.clientEventId,
      status: "conflict",
      message: classification.reason,
    };
  }

  let card: RecallCardSnapshot | undefined;
  if (incoming.mode === "recall") {
    const parsedSnapshot = RecallCardSnapshotSchema.safeParse(
      existing.resultSnapshot,
    );
    if (parsedSnapshot.success) {
      card = parsedSnapshot.data;
    } else if (existing.cardId !== null) {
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
      if (current !== undefined) {
        card = {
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
    }
  }

  return {
    clientEventId: incoming.clientEventId,
    status: "duplicate",
    eventId: existing.id,
    ...(card !== undefined ? { card } : {}),
  };
}

async function recordSingleReviewEvent(
  tx: AlmetiaDb,
  spaceId: string,
  event: ReviewEventInput,
  now: Date,
): Promise<ReviewEventOutcome> {
  const findExisting = async () => {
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

  const existing = await findExisting();
  if (existing !== undefined) {
    return resolveDuplicateOutcome(tx, spaceId, existing, event);
  }

  const clientReviewedAt = new Date(event.reviewedAt);

  if (event.mode === "recall") {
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

        const insertedEvents = await sp
          .insert(reviewEvents)
          .values({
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
          })
          .onConflictDoNothing({
            target: [reviewEvents.spaceId, reviewEvents.clientEventId],
          })
          .returning({ id: reviewEvents.id });

        const insertedEvent = insertedEvents[0];
        if (insertedEvent === undefined) {
          return sp.rollback();
        }

        return {
          clientEventId: event.clientEventId,
          status: "recorded" as const,
          eventId: insertedEvent.id,
          card: snapshot,
        };
      });
    } catch (error) {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    }

    if (recordedOutcome !== null) {
      return recordedOutcome;
    }

    const raced = await findExisting();
    if (raced !== undefined) {
      return resolveDuplicateOutcome(tx, spaceId, raced, event);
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

      const insertedEvents = await sp
        .insert(reviewEvents)
        .values({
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
        })
        .onConflictDoNothing({
          target: [reviewEvents.spaceId, reviewEvents.clientEventId],
        })
        .returning({ id: reviewEvents.id });

      const insertedEvent = insertedEvents[0];
      if (insertedEvent === undefined) {
        return sp.rollback();
      }

      return {
        clientEventId: event.clientEventId,
        status: "recorded" as const,
        eventId: insertedEvent.id,
      };
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }

  if (nonRecallOutcome !== null) {
    return nonRecallOutcome;
  }

  const raced = await findExisting();
  if (raced !== undefined) {
    return resolveDuplicateOutcome(tx, spaceId, raced, event);
  }
  throw new Error("Non-recall review event race failed without stored row");
}

export async function recordReviewEvents(
  tx: AlmetiaDb,
  spaceId: string,
  input: RecordReviewEventsInput,
  now: Date = new Date(),
): Promise<{ readonly outcomes: readonly ReviewEventOutcome[] }> {
  const outcomes: ReviewEventOutcome[] = [];
  for (const event of input.events) {
    outcomes.push(await recordSingleReviewEvent(tx, spaceId, event, now));
  }
  return { outcomes };
}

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

  const pauseScope = await resolveSpaceProjectPauseScope(tx, spaceId, {
    isAgent,
  });

  let targetProjectSubjects: ReadonlySet<string> | null = null;
  if (input.projectId !== undefined) {
    const project = pauseScope.projectsById.get(input.projectId);
    if (project === undefined) {
      return { kind: "not_found", message: "Project not found" };
    }
    if (project.learningPaused) {
      return {
        kind: "ok",
        value: {
          projectId: project.id,
          projectPaused: true,
          seed,
          totalDueRecall: 0,
          recall: [],
          rediscover: [],
          reflect: [],
        },
      };
    }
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

  if (activeSubjectKeys.size === 0) {
    return {
      kind: "ok",
      value: {
        projectId: input.projectId ?? null,
        projectPaused: false,
        seed,
        totalDueRecall: 0,
        recall: [],
        rediscover: [],
        reflect: [],
      },
    };
  }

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
      highlightId: reviewEvents.highlightId,
      noteId: reviewEvents.noteId,
      reviewedAt: reviewEvents.reviewedAt,
    })
    .from(reviewEvents)
    .where(eq(reviewEvents.spaceId, spaceId));

  const lastSeenByKey = new Map<string, Date>();
  const lastReflectedByKey = new Map<string, Date>();

  for (const row of eventRows) {
    const key = subjectKeyFromColumns(row.highlightId, row.noteId);
    if (key === null || !activeSubjectKeys.has(key)) continue;
    if (row.mode === "reflect") {
      const prev = lastReflectedByKey.get(key);
      if (prev === undefined || row.reviewedAt.getTime() > prev.getTime()) {
        lastReflectedByKey.set(key, row.reviewedAt);
      }
    } else {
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
      if (!isAgent && hl === undefined && nt === undefined) return null;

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

  const allDueRecall = planDailyReview({
    recall: recallCandidates,
    rediscover: [],
    reflect: [],
    now,
    limits: { recall: recallCandidates.length, rediscover: 0, reflect: 0 },
    seed,
  }).recall;

  const plan = planDailyReview({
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

  return {
    kind: "ok",
    value: {
      projectId: input.projectId ?? null,
      projectPaused: false,
      seed,
      totalDueRecall: allDueRecall.length,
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
