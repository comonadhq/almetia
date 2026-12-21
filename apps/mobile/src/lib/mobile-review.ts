import {
  type DailyRediscoverCandidate,
  type DailyReflectCandidate,
  eligibleRecall,
  foldRecallCard,
  planDailyReview,
  type PracticeCandidate,
  type RecallCardState,
  type RecallEvent,
  scheduleRecallCard,
  selectExtraPractice,
} from "@almetia/domain-recall";
import {
  ClientEventIdSchema,
  DocumentTriageSyncOpSchema,
  fromSubjectColumns,
  HighlightDeleteSyncOpSchema,
  type ItemSubject,
  LearningEnrolmentBulkPauseSyncOpSchema,
  LearningEnrolmentSetSyncOpSchema,
  type LearningEnrolmentStatus,
  type LearningSubject,
  parseNoteReferences,
  type PracticeQuestion,
  ProjectItemsAddSyncOpSchema,
  ProjectItemsRemoveSyncOpSchema,
  ProjectLearningPauseSetSyncOpSchema,
  type RecallMode,
  resolveProjectHighlights,
  type ReviewEventInput,
  ReviewEventInputSchema,
  ReviewEventRecordSyncOpSchema,
  type ReviewRating,
  ReviewRatingSchema,
  serializeNoteReference,
  TODAY_REVIEW_LIMITS,
  type UserKnowledgeRelation,
} from "@almetia/schemas";
import {
  compareSyncCursor,
  createClientOpId,
  createReviewEventId,
  type EnqueuedNoteDraft,
  type LocalLearningEnrolmentRow,
  type LocalRecallCardRow,
  type LocalSpaceStore,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  type MobileNoteLinkCandidate,
  saveMobileNoteDraft,
} from "./mobile-notes";
import {
  type MobileSpaceVerificationState,
  notifyMobileSpaceViewChange,
  matchesDocumentTriage,
  resolveAuthorizedMobileSpaceId,
  withAuthorizedMobileSpaceSnapshot,
} from "./mobile-space-view";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

const UuidSchema = z.uuid();

export interface MobileClozeSegment {
  readonly kind: "text" | "cloze";
  readonly text: string;
}

export function parseMobileClozeFront(
  front: string,
): readonly MobileClozeSegment[] {
  const segments: MobileClozeSegment[] = [];
  const pattern = /\{\{c\d+::([^}]+)\}\}/g;
  let lastIndex = 0;
  for (const match of front.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: "text", text: front.slice(lastIndex, start) });
    }
    const answer = match[1];
    if (answer !== undefined) {
      segments.push({ kind: "cloze", text: answer });
    }
    lastIndex = start + match[0].length;
  }
  if (lastIndex < front.length) {
    segments.push({ kind: "text", text: front.slice(lastIndex) });
  }
  return segments;
}

export function formatMobileClozePrompt(
  front: string,
  revealed: boolean,
): string {
  return parseMobileClozeFront(front)
    .map((segment) =>
      segment.kind === "cloze"
        ? revealed
          ? segment.text
          : "[...]"
        : segment.text,
    )
    .join("");
}

export function mobileLearningSubjectKey(subject: LearningSubject): string {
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

function asRecallMode(mode: string): RecallMode {
  return mode === "qa" ? "qa" : "cloze";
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

function parseDateOr(iso: string | null | undefined, fallback: Date): Date {
  if (iso === null || iso === undefined || iso.length === 0) {
    return fallback;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : fallback;
}

function resolveCardSubject(
  card: Pick<LocalRecallCardRow, "highlight_id" | "note_id">,
): LearningSubject | null {
  if (card.highlight_id !== null && card.note_id === null) {
    return { kind: "highlight", highlightId: card.highlight_id };
  }
  if (card.note_id !== null && card.highlight_id === null) {
    return { kind: "note", noteId: card.note_id };
  }
  return null;
}

type PendingEnrolmentMutation =
  | {
      readonly kind: "single";
      readonly subjectKey: string;
      readonly op: z.infer<typeof LearningEnrolmentSetSyncOpSchema>;
      readonly canReplace: boolean;
    }
  | {
      readonly kind: "bulk";
      readonly projectId: string;
      readonly enrolmentIds: ReadonlySet<string> | null;
      readonly status: LearningEnrolmentStatus;
    };

const LegacyRecallOutboxPayloadSchema = z.object({
  cardId: z.string().min(1),
  rating: ReviewRatingSchema,
  eventId: z.string().min(1).optional(),
  reviewedAt: z.string().min(1).optional(),
  reviewDurationMs: z.number().int().nonnegative().optional(),
});

interface PendingReviewOverlay {
  readonly queuedRecallEventsByCard: ReadonlyMap<
    string,
    readonly RecallEvent[]
  >;
  readonly suppressedPendingRecallCardIds: ReadonlySet<string>;
  readonly queuedRediscoverKeys: ReadonlySet<string>;
  readonly queuedReflectKeys: ReadonlySet<string>;
  readonly queuedLastSeenBySubject: ReadonlyMap<string, Date>;
  readonly queuedLastReflectedBySubject: ReadonlyMap<string, Date>;
  readonly enrolmentMutations: readonly PendingEnrolmentMutation[];
  readonly projectPauseOverrides: ReadonlyMap<string, boolean>;
  readonly projectItemMutations: readonly PendingProjectItemMutation[];
  readonly documentTriage: readonly z.infer<
    typeof DocumentTriageSyncOpSchema
  >[];
  readonly deletedHighlightIds: ReadonlySet<string>;
  readonly pendingReviewEventCount: number;
}

interface PendingProjectItemMutation {
  readonly kind: "add" | "remove";
  readonly projectId: string;
  readonly items: readonly ItemSubject[];
}

function itemSubjectKey(subject: ItemSubject): string {
  switch (subject.kind) {
    case "document":
      return `document:${subject.documentId}`;
    case "highlight":
      return `highlight:${subject.highlightId}`;
    case "note":
      return `note:${subject.noteId}`;
    default: {
      const unhandled: never = subject;
      return unhandled;
    }
  }
}

function readPendingReviewOverlay(
  store: LocalSpaceStore,
  spaceId: string,
  now: Date,
): PendingReviewOverlay {
  const queuedRecallEventsByCard = new Map<string, RecallEvent[]>();
  const suppressedPendingRecallCardIds = new Set<string>();
  const queuedRediscoverKeys = new Set<string>();
  const queuedReflectKeys = new Set<string>();
  const queuedLastSeenBySubject = new Map<string, Date>();
  const queuedLastReflectedBySubject = new Map<string, Date>();
  const enrolmentMutations: PendingEnrolmentMutation[] = [];
  const projectPauseOverrides = new Map<string, boolean>();
  const projectItemMutations: PendingProjectItemMutation[] = [];
  const documentTriage: z.infer<typeof DocumentTriageSyncOpSchema>[] = [];
  const deletedHighlightIds = new Set<string>();
  let pendingReviewEventCount = 0;

  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    let raw: unknown;
    try {
      raw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }

    if (item.kind === "submit_review" || item.kind === "recall.review") {
      const parsed = LegacyRecallOutboxPayloadSchema.safeParse(raw);
      if (!parsed.success) continue;
      pendingReviewEventCount += 1;
      suppressedPendingRecallCardIds.add(parsed.data.cardId);
      const reviewedAt = parseDateOr(
        parsed.data.reviewedAt ?? item.created_at,
        now,
      );
      const list = queuedRecallEventsByCard.get(parsed.data.cardId) ?? [];
      list.push({
        mode: "recall",
        clientEventId: parsed.data.eventId ?? item.client_op_id ?? item.id,
        cardId: parsed.data.cardId,
        rating: parsed.data.rating,
        clientReviewedAt: reviewedAt,
        receivedAt: reviewedAt,
        durationMs: parsed.data.reviewDurationMs ?? null,
      });
      queuedRecallEventsByCard.set(parsed.data.cardId, list);
      continue;
    }

    if (item.kind === "review.event.record") {
      const parsed = ReviewEventRecordSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      pendingReviewEventCount += 1;
      const event = parsed.data.event;
      const reviewedAt = parseDateOr(event.reviewedAt, now);
      switch (event.mode) {
        case "recall": {
          const list = queuedRecallEventsByCard.get(event.cardId) ?? [];
          list.push({
            mode: "recall",
            clientEventId: event.clientEventId,
            cardId: event.cardId,
            rating: event.rating,
            clientReviewedAt: reviewedAt,
            receivedAt: reviewedAt,
            durationMs: event.durationMs ?? null,
          });
          queuedRecallEventsByCard.set(event.cardId, list);
          break;
        }
        case "rediscover": {
          const key = mobileLearningSubjectKey(event.subject);
          queuedRediscoverKeys.add(key);
          const prev = queuedLastSeenBySubject.get(key);
          if (prev === undefined || reviewedAt.getTime() > prev.getTime()) {
            queuedLastSeenBySubject.set(key, reviewedAt);
          }
          break;
        }
        case "reflect": {
          const key = mobileLearningSubjectKey(event.subject);
          queuedReflectKeys.add(key);
          const prev = queuedLastReflectedBySubject.get(key);
          if (prev === undefined || reviewedAt.getTime() > prev.getTime()) {
            queuedLastReflectedBySubject.set(key, reviewedAt);
          }
          break;
        }
        case "exposure": {
          break;
        }
        default: {
          const exhaustive: never = event;
          void exhaustive;
        }
      }
      continue;
    }

    if (item.kind === "learning.enrolment.set") {
      const parsed = LearningEnrolmentSetSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      enrolmentMutations.push({
        kind: "single",
        subjectKey: mobileLearningSubjectKey(parsed.data.subject),
        op: parsed.data,
        canReplace:
          item.attempt_count === 0 &&
          item.dispatched === 0 &&
          item.depends_on_op_id === null &&
          !store.isOutboxInFlight(item.id),
      });
      continue;
    }

    if (item.kind === "document.triage") {
      const parsed = DocumentTriageSyncOpSchema.safeParse(raw);
      if (parsed.success) documentTriage.push(parsed.data);
      continue;
    }
    if (item.kind === "project.learning_pause.set") {
      const parsed = ProjectLearningPauseSetSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      projectPauseOverrides.set(
        parsed.data.projectId,
        parsed.data.learningPaused,
      );
      continue;
    }

    if (item.kind === "project.items.add") {
      const parsed = ProjectItemsAddSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      projectItemMutations.push({
        kind: "add",
        projectId: parsed.data.projectId,
        items: parsed.data.items,
      });
      continue;
    }

    if (item.kind === "project.items.remove") {
      const parsed = ProjectItemsRemoveSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      projectItemMutations.push({
        kind: "remove",
        projectId: parsed.data.projectId,
        items: parsed.data.items,
      });
      continue;
    }

    if (item.kind === "learning.enrolment.bulk_pause") {
      const parsed = LearningEnrolmentBulkPauseSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      enrolmentMutations.push({
        kind: "bulk",
        projectId: parsed.data.projectId,
        enrolmentIds: parsed.data.enrolmentIds
          ? new Set(parsed.data.enrolmentIds)
          : null,
        status: parsed.data.status,
      });
      continue;
    }

    if (item.kind === "highlight.delete") {
      const parsed = HighlightDeleteSyncOpSchema.safeParse(raw);
      if (parsed.success) {
        deletedHighlightIds.add(parsed.data.id);
      }
      if (item.pending_highlight_id !== null) {
        deletedHighlightIds.add(item.pending_highlight_id);
      }
    }
  }

  return {
    queuedRecallEventsByCard,
    suppressedPendingRecallCardIds,
    queuedRediscoverKeys,
    queuedReflectKeys,
    queuedLastSeenBySubject,
    queuedLastReflectedBySubject,
    enrolmentMutations,
    projectPauseOverrides,
    projectItemMutations,
    documentTriage,
    deletedHighlightIds,
    pendingReviewEventCount,
  };
}

function foldStoredRecallCard(
  store: LocalSpaceStore,
  card: LocalRecallCardRow,
  queuedEvents: readonly RecallEvent[],
  fallbackNow: Date,
): RecallCardState {
  const syncedEvents: RecallEvent[] = [];
  for (const row of queuedEvents.length
    ? store.listReviewEvents(card.id)
    : []) {
    if (row.mode !== "recall" || row.card_id === null) continue;
    const rating = asReviewRating(row.rating);
    if (rating === null) continue;
    const reviewedAt = parseDateOr(row.reviewed_at, fallbackNow);
    syncedEvents.push({
      mode: "recall",
      clientEventId: row.client_event_id,
      cardId: row.card_id,
      rating,
      clientReviewedAt:
        row.client_reviewed_at !== null
          ? parseDateOr(row.client_reviewed_at, reviewedAt)
          : reviewedAt,
      receivedAt: parseDateOr(row.received_at, reviewedAt),
      durationMs: row.duration_ms,
    });
  }

  const createdAt = parseDateOr(
    card.created_at,
    parseDateOr(card.due_at, fallbackNow),
  );

  if (queuedEvents.length === 0 || card.reps > syncedEvents.length) {
    let projected: RecallCardState = {
      id: card.id,
      mode: asRecallMode(card.mode),
      dueAt: parseDateOr(card.due_at, fallbackNow),
      stability: card.stability,
      difficulty: card.difficulty,
      elapsedDays: card.elapsed_days,
      scheduledDays: card.scheduled_days,
      reps: card.reps,
      lapses: card.lapses,
      state: card.state,
      lastReviewAt:
        card.last_review_at !== null
          ? parseDateOr(card.last_review_at, fallbackNow)
          : null,
      muted: card.muted !== 0,
    };
    if (queuedEvents.length === 0) {
      return projected;
    }
    const syncedIds = new Set(
      syncedEvents.map((event) => event.clientEventId.toLowerCase()),
    );
    const dedupedQueued = new Map<string, RecallEvent>();
    for (const event of queuedEvents) {
      if (event.cardId.toLowerCase() !== card.id.toLowerCase()) {
        continue;
      }
      const canonicalId = event.clientEventId.toLowerCase();
      if (syncedIds.has(canonicalId)) {
        continue;
      }
      const existing = dedupedQueued.get(canonicalId);
      if (
        existing === undefined ||
        event.receivedAt.getTime() < existing.receivedAt.getTime()
      ) {
        dedupedQueued.set(canonicalId, event);
      }
    }
    const floorMs = Math.max(
      createdAt.getTime(),
      projected.lastReviewAt?.getTime() ?? createdAt.getTime(),
    );
    const orderedQueued = [...dedupedQueued.entries()]
      .map(([canonicalEventId, event]) => {
        const receivedMs = event.receivedAt.getTime();
        const upperMs = Math.max(floorMs, receivedMs);
        const clientMs =
          event.clientReviewedAt === null
            ? Number.NaN
            : event.clientReviewedAt.getTime();
        const candidateMs = Number.isFinite(clientMs) ? clientMs : receivedMs;
        const clampedMs = Math.min(upperMs, Math.max(floorMs, candidateMs));
        return { canonicalEventId, event, clampedMs };
      })
      .sort((left, right) => {
        const delta = left.clampedMs - right.clampedMs;
        if (delta !== 0) return delta;
        if (left.canonicalEventId < right.canonicalEventId) return -1;
        if (left.canonicalEventId > right.canonicalEventId) return 1;
        return 0;
      });
    for (const step of orderedQueued) {
      projected = scheduleRecallCard(
        projected,
        step.event.rating,
        new Date(step.clampedMs),
      ).nextCard;
    }
    return projected;
  }

  return foldRecallCard(
    {
      id: card.id,
      mode: asRecallMode(card.mode),
      createdAt,
      muted: card.muted !== 0,
    },
    [...syncedEvents, ...queuedEvents],
  );
}

export function previewMobileRecallGrade(params: {
  readonly store: LocalSpaceStore;
  readonly spaceId: string;
  readonly card: LocalRecallCardRow;
  readonly rating: ReviewRating;
  readonly reviewedAtIso?: string | undefined;
}): RecallCardState {
  return params.store.readSnapshot(() => {
    const reviewedAt = parseDateOr(params.reviewedAtIso, new Date());
    const overlay = readPendingReviewOverlay(
      params.store,
      params.spaceId,
      reviewedAt,
    );
    const queued = overlay.queuedRecallEventsByCard.get(params.card.id) ?? [];
    const syntheticEvent: RecallEvent = {
      mode: "recall",
      clientEventId: "00000000-0000-4000-8000-000000000000",
      cardId: params.card.id,
      rating: params.rating,
      clientReviewedAt: reviewedAt,
      receivedAt: reviewedAt,
      durationMs: null,
    };
    return foldStoredRecallCard(
      params.store,
      params.card,
      [...queued, syntheticEvent],
      reviewedAt,
    );
  });
}

export interface MobileReviewProjectOption {
  readonly id: string;
  readonly name: string;
  readonly learningPaused: boolean;
}

export interface MobileRediscoverItem {
  readonly kind: "rediscover";
  readonly key: string;
  readonly subject: LearningSubject;
  readonly text: string;
  readonly note: string | null;
  readonly title: string | null;
  readonly author: string | null;
  readonly enrolled: boolean;
}

export interface MobileRecallItem extends PracticeQuestion {
  readonly kind: "recall";
  readonly key: string;
  readonly enrolled: boolean;
  readonly foldedState: RecallCardState;
  readonly rawCard: LocalRecallCardRow;
}

export interface MobileReflectItem {
  readonly kind: "reflect";
  readonly key: string;
  readonly subject: LearningSubject;
  readonly text: string;
  readonly note: string | null;
  readonly title: string | null;
  readonly author: string | null;
  readonly enrolled: boolean;
}

export type MobileReviewQueueItem =
  MobileRediscoverItem | MobileRecallItem | MobileReflectItem;

export interface MobileReviewEnrolment {
  readonly row: LocalLearningEnrolmentRow;
  readonly subject: LearningSubject;
  readonly label: string;
  readonly status: LearningEnrolmentStatus;
  readonly pendingOpId: string | null;
  readonly canChange: boolean;
}

function hasServerRevision(row: LocalLearningEnrolmentRow) {
  return row.sync_seq > 0;
}

interface MobilePracticeCandidate extends PracticeCandidate {
  readonly question: PracticeQuestion;
  readonly subjectText: string;
}

export function mobileExtraPractice(
  session: VerifiedMobileReviewSession,
  topic: string,
) {
  const filter = topic.trim().toLowerCase();
  const candidates = filter
    ? session.practice.filter(({ question, subjectText }) =>
        [
          question.front,
          question.back,
          question.title,
          question.author,
          subjectText,
        ].some((value) => value?.toLowerCase().includes(filter)),
      )
    : session.practice;
  return selectExtraPractice(candidates).map((entry) => entry.question);
}

export interface VerifiedMobileReviewSession {
  readonly authorized: boolean;
  readonly scope: string | null;
  readonly spaceId: string | null;
  readonly projectId: string | null;
  readonly projectPaused: boolean;
  readonly projects: readonly MobileReviewProjectOption[];
  readonly totalDueRecall: number;
  readonly dueRecallIds: readonly string[];
  readonly skippedKeys: ReadonlySet<string>;
  readonly completedKeys: ReadonlySet<string>;
  readonly rediscover: readonly MobileRediscoverItem[];
  readonly recall: readonly MobileRecallItem[];
  readonly reflect: readonly MobileReflectItem[];
  readonly items: readonly MobileReviewQueueItem[];
  readonly activeEnrolmentKeys: ReadonlySet<string>;
  readonly enrolments: ReadonlyMap<string, MobileReviewEnrolment>;
  readonly practice: readonly MobilePracticeCandidate[];
  readonly linkCandidates: readonly MobileNoteLinkCandidate[];
  readonly pendingReviewEventCount: number;
}

export function emptyMobileReviewSession(
  projectId: string | null = null,
): VerifiedMobileReviewSession {
  return {
    authorized: false,
    scope: null,
    spaceId: null,
    projectId,
    projectPaused: false,
    projects: [],
    totalDueRecall: 0,
    dueRecallIds: [],
    skippedKeys: new Set(),
    completedKeys: new Set(),
    rediscover: [],
    recall: [],
    reflect: [],
    items: [],
    activeEnrolmentKeys: new Set(),
    enrolments: new Map(),
    practice: [],
    linkCandidates: [],
    pendingReviewEventCount: 0,
  };
}

export function resumeMobileReviewSession(
  previous: VerifiedMobileReviewSession,
  next: VerifiedMobileReviewSession,
): VerifiedMobileReviewSession {
  if (next.scope === null || next.scope !== previous.scope) return next;
  const eligible = new Set(next.items.map((item) => item.key));
  for (const id of next.dueRecallIds) eligible.add(`recall:${id}`);
  const skippedKeys = new Set(
    [...previous.skippedKeys].filter((key) => eligible.has(key)),
  );
  return {
    ...next,
    skippedKeys,
    completedKeys: previous.completedKeys,
    items: next.items.filter(
      (item) => item.kind === "recall" || !previous.completedKeys.has(item.key),
    ),
  };
}

export function mobileReviewRemainder(session: VerifiedMobileReviewSession) {
  const skipped = session.dueRecallIds.filter((id) =>
    session.skippedKeys.has(`recall:${id}`),
  ).length;
  return { skipped, unseen: session.totalDueRecall - skipped };
}

export function advanceMobileReviewSession(
  session: VerifiedMobileReviewSession,
  completedKey: string,
): VerifiedMobileReviewSession {
  const nextRediscover = session.rediscover.filter(
    (item) => item.key !== completedKey,
  );
  const nextRecall = session.recall.filter((item) => item.key !== completedKey);
  const nextReflect = session.reflect.filter(
    (item) => item.key !== completedKey,
  );
  const nextItems = session.items.filter((item) => item.key !== completedKey);
  if (nextItems.length === session.items.length) {
    return session;
  }
  const dueRecallIds = session.dueRecallIds.filter(
    (id) => `recall:${id}` !== completedKey,
  );
  return {
    ...session,
    dueRecallIds,
    totalDueRecall: dueRecallIds.length,
    completedKeys: new Set(session.completedKeys).add(completedKey),
    rediscover: nextRediscover,
    recall: nextRecall,
    reflect: nextReflect,
    items: nextItems,
    pendingReviewEventCount: session.pendingReviewEventCount + 1,
  };
}

export function readVerifiedMobileReviewSession(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly projectId?: string | null | undefined;
  readonly nowIso?: string | undefined;
  readonly seed?: number | undefined;
  readonly limits?: {
    readonly recall?: number | undefined;
    readonly rediscover?: number | undefined;
    readonly reflect?: number | undefined;
  };
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): VerifiedMobileReviewSession {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => emptyMobileReviewSession(params.projectId),
    (store, spaceId) => {
      const now = parseDateOr(params.nowIso, new Date());
      const seed =
        params.seed ??
        now.getUTCFullYear() * 10000 +
          (now.getUTCMonth() + 1) * 100 +
          now.getUTCDate();
      const overlay = readPendingReviewOverlay(store, spaceId, now);

      const docs = store.listDocuments();
      const docsById = new Map(docs.map((doc) => [doc.id, doc]));
      for (const change of overlay.documentTriage) {
        const doc = docsById.get(change.documentId);
        if (!doc || !matchesDocumentTriage(doc, change)) continue;
        docsById.set(doc.id, {
          ...doc,
          reading_status: change.readingStatus ?? doc.reading_status,
          brain_status: change.brainStatus ?? doc.brain_status,
        });
      }
      const highlights = store
        .listHighlights()
        .filter((hl) => !overlay.deletedHighlightIds.has(hl.id));
      const notes = store.listNotes();
      const rawProjects = store.listProjects();
      const projectItems = store.listProjectItems();

      const allProjects = rawProjects.map((project) => ({
        id: project.id,
        name: project.name,
        status: project.status,
        learningPaused:
          overlay.projectPauseOverrides.get(project.id) ??
          project.learning_paused === 1,
      }));
      const projects: MobileReviewProjectOption[] = allProjects
        .filter((project) => project.status === "active")
        .map(({ id, name, learningPaused }) => ({
          id,
          name,
          learningPaused,
        }));
      const projectById = new Map(
        allProjects.map((project) => [project.id, project]),
      );

      const itemsMapByProject = new Map<string, Map<string, ItemSubject>>();
      for (const item of projectItems) {
        const parsed = fromSubjectColumns({
          documentId: item.document_id,
          highlightId: item.highlight_id,
          noteId: item.note_id,
        });
        if (!parsed.ok) continue;
        const map = itemsMapByProject.get(item.project_id) ?? new Map();
        map.set(itemSubjectKey(parsed.value), parsed.value);
        itemsMapByProject.set(item.project_id, map);
      }
      for (const mutation of overlay.projectItemMutations) {
        const map = itemsMapByProject.get(mutation.projectId) ?? new Map();
        for (const subject of mutation.items) {
          const key = itemSubjectKey(subject);
          if (mutation.kind === "add") {
            map.set(key, subject);
          } else {
            map.delete(key);
          }
        }
        itemsMapByProject.set(mutation.projectId, map);
      }
      const itemsByProject = new Map<string, ItemSubject[]>();
      for (const [pid, map] of itemsMapByProject.entries()) {
        itemsByProject.set(pid, [...map.values()]);
      }

      const activeHighlightRefs = highlights.map((hl) => ({
        id: hl.id,
        documentId: hl.document_id,
      }));
      const subjectKeysByProject = new Map<string, Set<string>>();
      const subjectPauseCounts = new Map<
        string,
        { paused: number; active: number }
      >();

      for (const project of allProjects) {
        const rawItems = itemsByProject.get(project.id) ?? [];
        const subjectSet = new Set<string>();
        const resolvedHighlights = resolveProjectHighlights({
          items: rawItems,
          highlights: activeHighlightRefs,
        });
        for (const hl of resolvedHighlights) {
          subjectSet.add(`highlight:${hl.highlightId}`);
        }
        for (const item of rawItems) {
          if (item.kind === "note") {
            subjectSet.add(`note:${item.noteId}`);
          }
        }
        subjectKeysByProject.set(project.id, subjectSet);
        for (const key of subjectSet) {
          const counts = subjectPauseCounts.get(key) ?? {
            paused: 0,
            active: 0,
          };
          if (project.learningPaused) {
            counts.paused += 1;
          } else {
            counts.active += 1;
          }
          subjectPauseCounts.set(key, counts);
        }
      }

      const pausedOnlySubjectKeys = new Set<string>();
      for (const [key, counts] of subjectPauseCounts.entries()) {
        if (counts.paused > 0 && counts.active === 0) {
          pausedOnlySubjectKeys.add(key);
        }
      }

      const targetProjectId = params.projectId ?? null;
      const day = now.toISOString().slice(0, 10);
      const scope = JSON.stringify([
        params.sessionUserId,
        spaceId,
        targetProjectId,
        day,
      ]);
      const targetProjectSubjects =
        targetProjectId === null
          ? null
          : (subjectKeysByProject.get(targetProjectId) ?? new Set<string>());
      const highlightsById = new Map(highlights.map((hl) => [hl.id, hl]));
      const notesById = new Map(notes.map((note) => [note.id, note]));
      const enrolments = new Map<string, MobileReviewEnrolment>();
      for (const row of store.listLearningEnrolments()) {
        const subject = resolveCardSubject(row);
        if (
          !subject ||
          row.space_id !== spaceId ||
          (row.status !== "active" && row.status !== "paused")
        )
          continue;
        const key = mobileLearningSubjectKey(subject);
        if (targetProjectSubjects && !targetProjectSubjects.has(key)) continue;
        const prior = enrolments.get(key)?.row;
        if (
          prior &&
          compareSyncCursor(
            { xid: prior.sync_xid, seq: prior.sync_seq },
            { xid: row.sync_xid, seq: row.sync_seq },
          ) >= 0
        )
          continue;
        const label =
          subject.kind === "highlight"
            ? highlightsById.get(subject.highlightId)?.text
            : notesById.get(subject.noteId)?.title;
        if (label === undefined) continue;
        enrolments.set(key, {
          row,
          subject,
          label,
          status: row.status,
          pendingOpId: null,
          canChange: hasServerRevision(row),
        });
      }
      const activeEnrolmentKeys = new Set<string>();
      for (const mutation of overlay.enrolmentMutations) {
        switch (mutation.kind) {
          case "single": {
            const { subjectKey, op } = mutation;
            const entry = enrolments.get(subjectKey);
            if (!entry) {
              if (
                op.enrolmentId ||
                op.baseSyncSeq !== undefined ||
                op.baseUpdatedAt !== undefined
              )
                break;
              if (op.status === "active") activeEnrolmentKeys.add(subjectKey);
              else activeEnrolmentKeys.delete(subjectKey);
              break;
            }
            if (
              (op.enrolmentId !== undefined &&
                op.enrolmentId !== entry.row.id) ||
              ((op.baseSyncSeq !== undefined || hasServerRevision(entry.row)) &&
                op.baseSyncSeq !== entry.row.sync_seq) ||
              (op.baseUpdatedAt !== undefined &&
                op.baseUpdatedAt !== entry.row.updated_at)
            )
              break;
            enrolments.set(subjectKey, {
              ...entry,
              status: op.status,
              pendingOpId: op.clientOpId,
              canChange:
                entry.canChange &&
                entry.pendingOpId === null &&
                mutation.canReplace &&
                op.enrolmentId === entry.row.id,
            });
            break;
          }
          case "bulk": {
            const subjectSet = subjectKeysByProject.get(mutation.projectId);
            if (subjectSet === undefined) break;
            for (const key of subjectSet) {
              const entry = enrolments.get(key);
              if (
                !entry ||
                (mutation.enrolmentIds &&
                  !mutation.enrolmentIds.has(entry.row.id))
              )
                continue;
              enrolments.set(key, {
                ...entry,
                status: mutation.status,
                canChange: false,
              });
            }
            break;
          }
          default: {
            const exhaustive: never = mutation;
            void exhaustive;
          }
        }
      }
      for (const [key, entry] of enrolments) {
        if (entry.status === "active" && hasServerRevision(entry.row))
          activeEnrolmentKeys.add(key);
      }

      const linkCandidates: MobileNoteLinkCandidate[] = [];
      for (const hl of highlights) {
        const preview =
          hl.text.length > 60 ? `${hl.text.slice(0, 57)}...` : hl.text;
        linkCandidates.push({
          entityType: "highlight",
          entityId: hl.id,
          label: preview,
          subtitle: hl.attributed_work ?? "Highlight",
        });
      }
      for (const doc of docs) {
        linkCandidates.push({
          entityType: "document",
          entityId: doc.id,
          label: doc.title,
          subtitle: doc.author ?? doc.reading_status,
        });
      }
      for (const note of notes) {
        linkCandidates.push({
          entityType: "note",
          entityId: note.id,
          label: note.title,
          subtitle: `/${note.slug}`,
        });
      }

      if (targetProjectId !== null) {
        const targetProject = projectById.get(targetProjectId);
        if (targetProject !== undefined && targetProject.learningPaused) {
          return {
            ...emptyMobileReviewSession(targetProjectId),
            authorized: true,
            scope,
            spaceId,
            projectPaused: true,
            projects,
            activeEnrolmentKeys,
            linkCandidates,
            pendingReviewEventCount: overlay.pendingReviewEventCount,
          };
        }
      }

      const lastSeenBySubject = new Map<string, Date>(
        overlay.queuedLastSeenBySubject,
      );
      const lastReflectedBySubject = new Map<string, Date>(
        overlay.queuedLastReflectedBySubject,
      );
      const recordLastSeen = (key: string, reviewedAt: Date) => {
        const prev = lastSeenBySubject.get(key);
        if (prev === undefined || reviewedAt.getTime() > prev.getTime()) {
          lastSeenBySubject.set(key, reviewedAt);
        }
      };
      const misses = new Map<string, Set<string>>();
      const cutoff = now.getTime() - 30 * 86_400_000;
      function recordMiss(cardId: string, eventId: string, reviewedAt: number) {
        if (!(reviewedAt >= cutoff && reviewedAt <= now.getTime())) return;
        const ids = misses.get(cardId) ?? new Set<string>();
        ids.add(eventId.toLowerCase());
        misses.set(cardId, ids);
      }
      for (const event of store.listReviewEvents()) {
        if (
          event.mode === "recall" &&
          event.rating === 1 &&
          event.card_id !== null
        ) {
          recordMiss(
            event.card_id,
            event.client_event_id,
            Date.parse(event.reviewed_at),
          );
        }
        const key =
          event.highlight_id !== null && event.note_id === null
            ? `highlight:${event.highlight_id}`
            : event.note_id !== null && event.highlight_id === null
              ? `note:${event.note_id}`
              : null;
        if (key === null) continue;
        const reviewedAt = parseDateOr(event.reviewed_at, now);
        if (event.mode === "reflect") {
          const prev = lastReflectedBySubject.get(key);
          if (prev === undefined || reviewedAt.getTime() > prev.getTime()) {
            lastReflectedBySubject.set(key, reviewedAt);
          }
        } else if (event.mode === "rediscover" || event.mode === "recall") {
          recordLastSeen(key, reviewedAt);
        }
      }

      interface RecallCandidateWithMeta extends MobilePracticeCandidate {
        readonly rawCard: LocalRecallCardRow;
      }

      interface RediscoverCandidateWithMeta extends DailyRediscoverCandidate {
        readonly subject: LearningSubject;
        readonly text: string;
        readonly note: string | null;
        readonly title: string | null;
        readonly author: string | null;
      }

      interface ReflectCandidateWithMeta extends DailyReflectCandidate {
        readonly subject: LearningSubject;
        readonly text: string;
        readonly note: string | null;
        readonly title: string | null;
        readonly author: string | null;
      }

      const acknowledgedCardIds = store.listAcknowledgedReviewCardIds();
      const reviewedSubjects = new Set([
        ...overlay.queuedRediscoverKeys,
        ...overlay.queuedReflectKeys,
      ]);
      const recallCandidates: RecallCandidateWithMeta[] = [];
      for (const card of store.listRecallCards()) {
        const subject = resolveCardSubject(card);
        if (subject === null) continue;
        const subjectKey = mobileLearningSubjectKey(subject);
        if (card.last_review_at !== null) {
          recordLastSeen(subjectKey, parseDateOr(card.last_review_at, now));
        }
        const queued = overlay.queuedRecallEventsByCard.get(card.id) ?? [];
        if (
          queued.length ||
          acknowledgedCardIds.has(card.id) ||
          card.last_review_at?.startsWith(day)
        ) {
          reviewedSubjects.add(subjectKey);
        }
        for (const queuedEvent of queued) {
          if (queuedEvent.rating === 1) {
            recordMiss(
              card.id,
              queuedEvent.clientEventId,
              queuedEvent.receivedAt.getTime(),
            );
          }
          recordLastSeen(
            subjectKey,
            queuedEvent.clientReviewedAt ?? queuedEvent.receivedAt,
          );
        }
        if (acknowledgedCardIds.has(card.id)) {
          recordLastSeen(subjectKey, now);
        }
        if (
          acknowledgedCardIds.has(card.id) ||
          overlay.suppressedPendingRecallCardIds.has(card.id)
        ) {
          continue;
        }
        if (
          targetProjectSubjects !== null &&
          !targetProjectSubjects.has(subjectKey)
        ) {
          continue;
        }
        if (
          subject.kind === "highlight" &&
          overlay.deletedHighlightIds.has(subject.highlightId)
        ) {
          continue;
        }
        const hl =
          subject.kind === "highlight"
            ? highlightsById.get(subject.highlightId)
            : undefined;
        const note =
          subject.kind === "note" ? notesById.get(subject.noteId) : undefined;
        const doc =
          hl !== undefined && hl.document_id !== null
            ? docsById.get(hl.document_id)
            : undefined;
        if ((!hl && !note) || (hl && hl.document_id !== null && !doc)) continue;
        const foldedState = foldStoredRecallCard(store, card, queued, now);
        recallCandidates.push({
          card: foldedState,
          subjectKey,
          enrolled: activeEnrolmentKeys.has(subjectKey),
          pausedByProject:
            targetProjectId === null && pausedOnlySubjectKeys.has(subjectKey),
          documentReadingStatus: doc?.reading_status ?? null,
          documentBrainStatus: doc?.brain_status ?? null,
          rawCard: card,
          recentMissCount: misses.get(card.id)?.size ?? 0,
          subjectText: hl?.text ?? note?.body_markdown ?? "",
          question: {
            cardId: card.id,
            subject,
            mode: foldedState.mode,
            front: card.front,
            back: card.back,
            title: card.document_title ?? doc?.title ?? note?.title ?? null,
            author: doc?.author ?? hl?.attributed_to ?? null,
            documentId: hl?.document_id ?? null,
          },
        });
      }

      const rediscoverCandidates: RediscoverCandidateWithMeta[] = [];
      const reflectCandidates: ReflectCandidateWithMeta[] = [];

      for (const hl of highlights) {
        const subject: LearningSubject = {
          kind: "highlight",
          highlightId: hl.id,
        };
        const subjectKey = mobileLearningSubjectKey(subject);
        if (
          targetProjectSubjects !== null &&
          !targetProjectSubjects.has(subjectKey)
        ) {
          continue;
        }
        const doc =
          hl.document_id !== null ? docsById.get(hl.document_id) : undefined;
        const pausedByProject =
          targetProjectId === null && pausedOnlySubjectKeys.has(subjectKey);
        const enrolled = activeEnrolmentKeys.has(subjectKey);
        const createdAt = now;

        if (!reviewedSubjects.has(subjectKey)) {
          rediscoverCandidates.push({
            subjectKey,
            enrolled,
            pausedByProject,
            documentReadingStatus: doc?.reading_status ?? null,
            documentBrainStatus: doc?.brain_status ?? null,
            lastSeenAt: lastSeenBySubject.get(subjectKey) ?? null,
            createdAt,
            subject,
            text: hl.text,
            note: hl.note,
            title: doc?.title ?? hl.attributed_work,
            author: doc?.author ?? hl.attributed_to,
          });
          reflectCandidates.push({
            subjectKey,
            enrolled,
            pausedByProject,
            documentReadingStatus: doc?.reading_status ?? null,
            documentBrainStatus: doc?.brain_status ?? null,
            lastReflectedAt: lastReflectedBySubject.get(subjectKey) ?? null,
            createdAt,
            subject,
            text: hl.text,
            note: hl.note,
            title: doc?.title ?? hl.attributed_work,
            author: doc?.author ?? hl.attributed_to,
          });
        }
      }

      for (const note of notes) {
        const subject: LearningSubject = { kind: "note", noteId: note.id };
        const subjectKey = mobileLearningSubjectKey(subject);
        if (
          targetProjectSubjects !== null &&
          !targetProjectSubjects.has(subjectKey)
        ) {
          continue;
        }
        const pausedByProject =
          targetProjectId === null && pausedOnlySubjectKeys.has(subjectKey);
        const enrolled = activeEnrolmentKeys.has(subjectKey);
        const createdAt = parseDateOr(note.updated_at, now);

        if (!reviewedSubjects.has(subjectKey)) {
          rediscoverCandidates.push({
            subjectKey,
            enrolled,
            pausedByProject,
            lastSeenAt: lastSeenBySubject.get(subjectKey) ?? null,
            createdAt,
            subject,
            text: note.body_markdown,
            note: null,
            title: note.title,
            author: null,
          });
          reflectCandidates.push({
            subjectKey,
            enrolled,
            pausedByProject,
            lastReflectedAt: lastReflectedBySubject.get(subjectKey) ?? null,
            createdAt,
            subject,
            text: note.body_markdown,
            note: null,
            title: note.title,
            author: null,
          });
        }
      }

      const requestedRecallLimit =
        params.limits?.recall ?? TODAY_REVIEW_LIMITS.recallLimit;
      const requestedRediscoverLimit =
        params.limits?.rediscover ?? TODAY_REVIEW_LIMITS.rediscoverLimit;
      const requestedReflectLimit =
        params.limits?.reflect ?? TODAY_REVIEW_LIMITS.reflectLimit;
      const plan = planDailyReview({
        recall: recallCandidates,
        rediscover: rediscoverCandidates,
        reflect: reflectCandidates,
        now,
        limits: {
          recall: recallCandidates.length,
          rediscover: requestedRediscoverLimit,
          reflect: requestedReflectLimit,
        },
        seed,
      });

      const rediscover: MobileRediscoverItem[] = plan.rediscover.map(
        (entry) => ({
          kind: "rediscover",
          key: `rediscover:${entry.subjectKey}`,
          subject: entry.subject,
          text: entry.text,
          note: entry.note,
          title: entry.title,
          author: entry.author,
          enrolled: entry.enrolled,
        }),
      );

      const recall: MobileRecallItem[] = plan.recall
        .slice(0, Math.max(0, requestedRecallLimit))
        .map((entry) => ({
          ...entry.question,
          kind: "recall",
          key: `recall:${entry.card.id}`,
          enrolled: entry.enrolled,
          foldedState: entry.card,
          rawCard: entry.rawCard,
        }));

      const reflect: MobileReflectItem[] = plan.reflect.map((entry) => ({
        kind: "reflect",
        key: `reflect:${entry.subjectKey}`,
        subject: entry.subject,
        text: entry.text,
        note: entry.note,
        title: entry.title,
        author: entry.author,
        enrolled: entry.enrolled,
      }));

      return {
        authorized: true,
        scope,
        spaceId,
        projectId: targetProjectId,
        projectPaused: false,
        projects,
        totalDueRecall: plan.totalDueRecall,
        dueRecallIds: plan.dueRecallIds,
        skippedKeys: new Set<string>(),
        completedKeys: new Set<string>(),
        rediscover,
        recall,
        reflect,
        items: [...recall, ...rediscover, ...reflect],
        activeEnrolmentKeys,
        enrolments,
        practice: eligibleRecall(recallCandidates).filter((entry) => {
          const enrolment = enrolments.get(entry.subjectKey);
          return enrolment !== undefined && hasServerRevision(enrolment.row);
        }),
        linkCandidates,
        pendingReviewEventCount: overlay.pendingReviewEventCount,
      };
    },
  );
}

export type RecordMobileReviewEventOutcome =
  | {
      readonly kind: "ok";
      readonly clientEventId: string;
      readonly deduplicated: boolean;
      readonly foldedCard: RecallCardState | null;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "invalid"; readonly message: string };

export function recordMobileReviewEvent(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly event: ReviewEventInput;
  readonly expectedRecall?: {
    readonly projectId: string | null;
    readonly enrolment: MobileReviewEnrolment;
    readonly item: MobileRecallItem;
  };
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): RecordMobileReviewEventOutcome {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= params.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return { kind: "unauthorized" };
  }

  const parsed = ReviewEventInputSchema.safeParse(params.event);
  if (!parsed.success) {
    return {
      kind: "invalid",
      message:
        parsed.error.issues[0]?.message ?? "Review event failed validation.",
    };
  }
  const event = parsed.data;
  const store = getStoreOnce();
  const existingOutbox = store.getOutboxItem(event.clientEventId);
  const deduplicated = existingOutbox !== null;

  if (!deduplicated) {
    if (event.mode === "recall") {
      const expected = params.expectedRecall;
      const latest = readVerifiedMobileReviewSession({
        ...params,
        getStore: getStoreOnce,
        projectId: expected?.projectId,
        nowIso: event.reviewedAt,
      });
      const scheduled = latest.practice.find(
        (entry) => entry.card.id === event.cardId,
      );
      if (
        !scheduled ||
        !latest.dueRecallIds.includes(event.cardId) ||
        (expected &&
          (!matchesReviewEnrolment(
            expected.enrolment,
            latest.enrolments.get(scheduled.subjectKey),
          ) ||
            expected.item.cardId !== scheduled.card.id ||
            expected.item.foldedState.dueAt.getTime() !==
              scheduled.card.dueAt.getTime() ||
            expected.item.foldedState.reps !== scheduled.card.reps ||
            expected.item.front !== scheduled.question.front ||
            expected.item.back !== scheduled.question.back))
      ) {
        return {
          kind: "invalid",
          message: "This card is no longer due. Refresh Review.",
        };
      }
    }
    store.enqueueSyncOp(
      {
        clientOpId: event.clientEventId,
        kind: "review.event.record",
        event,
      },
      { spaceId, createdAtIso: event.reviewedAt },
    );
    notifyMobileOutboxEnqueued();
  }

  let foldedCard: RecallCardState | null = null;
  if (event.mode === "recall") {
    const rawCard = store
      .listRecallCards()
      .find((card) => card.id === event.cardId);
    if (rawCard !== undefined) {
      const reviewedAt = parseDateOr(event.reviewedAt, new Date());
      const overlay = readPendingReviewOverlay(store, spaceId, reviewedAt);
      const queued = overlay.queuedRecallEventsByCard.get(rawCard.id) ?? [];
      foldedCard = foldStoredRecallCard(store, rawCard, queued, reviewedAt);
    }
  }

  return {
    kind: "ok",
    clientEventId: event.clientEventId,
    deduplicated,
    foldedCard,
  };
}

export type SaveMobileReflectNoteOutcome =
  | {
      readonly kind: "ok";
      readonly routeId: string;
      readonly draft: EnqueuedNoteDraft;
      readonly clientEventId: string;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "invalid"; readonly message: string };

export function ensureMobileReflectSourceCitation(
  bodyMarkdown: string,
  subject: LearningSubject,
): string {
  const sourceTarget: {
    readonly toType: "highlight" | "note";
    readonly toId: string;
  } = (() => {
    switch (subject.kind) {
      case "highlight":
        return {
          toType: "highlight",
          toId: subject.highlightId.toLowerCase(),
        };
      case "note":
        return {
          toType: "note",
          toId: subject.noteId.toLowerCase(),
        };
      default: {
        const unhandled: never = subject;
        return unhandled;
      }
    }
  })();
  const existingRefs = parseNoteReferences(bodyMarkdown);
  if (
    existingRefs.some(
      (ref) =>
        ref.toType === sourceTarget.toType && ref.toId === sourceTarget.toId,
    )
  ) {
    return bodyMarkdown;
  }
  const citation = serializeNoteReference({
    label: "Source",
    toType: sourceTarget.toType,
    toId: sourceTarget.toId,
    relation: "supports",
  });
  const trimmedEnd = bodyMarkdown.trimEnd();
  const appended =
    trimmedEnd.length > 0 ? `${trimmedEnd}\n\n${citation}` : citation;
  const appendedParsed = parseNoteReferences(appended).some(
    (ref) =>
      ref.toType === sourceTarget.toType && ref.toId === sourceTarget.toId,
  );
  return appendedParsed ? appended : `${citation}\n\n${bodyMarkdown}`;
}

export function saveMobileReflectNote(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly subject: LearningSubject;
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly durationMs?: number | undefined;
  readonly clientEventId?: string | undefined;
  readonly reviewedAtIso?: string | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): SaveMobileReflectNoteOutcome {
  if (params.bodyMarkdown.trim().length === 0) {
    return { kind: "invalid", message: "Write a reflection before saving." };
  }
  const reviewedAtIso = params.reviewedAtIso ?? new Date().toISOString();
  const linkedBodyMarkdown = ensureMobileReflectSourceCitation(
    params.bodyMarkdown,
    params.subject,
  );
  const draftOutcome = saveMobileNoteDraft({
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    title: params.title,
    bodyMarkdown: linkedBodyMarkdown,
    createdAtIso: reviewedAtIso,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (draftOutcome.kind !== "ok") {
    return draftOutcome;
  }

  const clientEventId = ClientEventIdSchema.parse(
    params.clientEventId ?? createReviewEventId(),
  );
  const eventOutcome = recordMobileReviewEvent({
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    event: {
      clientEventId,
      mode: "reflect",
      subject: params.subject,
      reviewedAt: reviewedAtIso,
      ...(params.durationMs !== undefined
        ? { durationMs: params.durationMs }
        : {}),
    },
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (eventOutcome.kind !== "ok") {
    return eventOutcome;
  }

  return {
    kind: "ok",
    routeId: draftOutcome.routeId,
    draft: draftOutcome.draft,
    clientEventId: eventOutcome.clientEventId,
  };
}

export type ToggleMobileLearningEnrolmentOutcome =
  | {
      readonly kind: "ok";
      readonly clientOpId: string;
      readonly status: LearningEnrolmentStatus;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "conflict" };

function matchesReviewEnrolment(
  expected: MobileReviewEnrolment,
  target: MobileReviewEnrolment | undefined,
) {
  return (
    target !== undefined &&
    expected.row.space_id === target.row.space_id &&
    expected.row.id === target.row.id &&
    expected.row.sync_seq === target.row.sync_seq &&
    expected.row.sync_xid === target.row.sync_xid &&
    expected.row.updated_at === target.row.updated_at &&
    expected.pendingOpId === target.pendingOpId &&
    expected.status === target.status
  );
}

export function toggleMobileLearningEnrolment(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly subject: LearningSubject;
  readonly status: LearningEnrolmentStatus;
  readonly expected?: MobileReviewEnrolment | null;
  readonly projectId?: string | null;
  readonly clientOpId?: string | undefined;
  readonly createdAtIso?: string | undefined;
  readonly dependsOnOpId?: string | undefined;
  readonly pendingHighlightId?: string | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): ToggleMobileLearningEnrolmentOutcome {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= params.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return { kind: "unauthorized" };
  }
  const store = getStoreOnce();
  const current = readVerifiedMobileReviewSession({
    ...params,
    getStore: getStoreOnce,
  });
  const key = mobileLearningSubjectKey(params.subject);
  const target = current.enrolments.get(key);
  const existing = target?.row;
  const expected = params.expected;
  if (
    current.spaceId !== spaceId ||
    current.projectPaused ||
    (target !== undefined &&
      (!target.canChange || target.status === params.status)) ||
    (expected === null
      ? target !== undefined ||
        params.status !== "active" ||
        current.activeEnrolmentKeys.has(key) ||
        params.subject.kind !== "note" ||
        !store.getNoteById(params.subject.noteId)
      : (!target && !current.activeEnrolmentKeys.has(key)) ||
        (expected !== undefined && !matchesReviewEnrolment(expected, target)))
  ) {
    return { kind: "conflict" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const op = {
    clientOpId,
    kind: "learning.enrolment.set" as const,
    subject: params.subject,
    status: params.status,
    ...(expected === null
      ? { enrolmentId: null }
      : existing !== undefined && hasServerRevision(existing)
        ? {
            enrolmentId: existing.id,
            baseSyncSeq: existing.sync_seq,
            baseUpdatedAt: existing.updated_at,
          }
        : {}),
  };
  const options = {
    spaceId,
    ...(params.createdAtIso !== undefined
      ? { createdAtIso: params.createdAtIso }
      : {}),
    ...(params.dependsOnOpId !== undefined
      ? { dependsOnOpId: params.dependsOnOpId }
      : {}),
    ...(params.pendingHighlightId !== undefined
      ? { pendingHighlightId: params.pendingHighlightId }
      : {}),
  };
  if (target?.pendingOpId) {
    store.replaceUnattemptedOutboxOp(op, {
      ...options,
      supersedeIds: [target.pendingOpId],
    });
  } else {
    store.enqueueSyncOp(op, options);
  }
  notifyMobileOutboxEnqueued();
  notifyMobileSpaceViewChange();
  return { kind: "ok", clientOpId, status: params.status };
}

export function resolveWidgetExposureSubject(params: {
  readonly store: LocalSpaceStore;
  readonly subjectKind?: string | undefined;
  readonly subjectId?: string | undefined;
}): LearningSubject | null {
  if (
    params.subjectId === undefined ||
    !UuidSchema.safeParse(params.subjectId).success
  ) {
    return null;
  }
  if (params.subjectKind === "highlight") {
    const exists = params.store
      .listHighlights()
      .some((hl) => hl.id === params.subjectId);
    return exists ? { kind: "highlight", highlightId: params.subjectId } : null;
  }
  if (params.subjectKind === "note") {
    const exists = params.store
      .listNotes()
      .some((note) => note.id === params.subjectId);
    return exists ? { kind: "note", noteId: params.subjectId } : null;
  }
  return null;
}

export type RecordMobileWidgetExposureOutcome =
  | {
      readonly kind: "recorded";
      readonly clientEventId: string;
      readonly subject: LearningSubject;
    }
  | { readonly kind: "skipped" }
  | { readonly kind: "unauthorized" };

export function recordMobileWidgetExposure(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly source?: string | undefined;
  readonly subjectKind?: string | undefined;
  readonly subjectId?: string | undefined;
  readonly clientEventId?: string | undefined;
  readonly reviewedAtIso?: string | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): RecordMobileWidgetExposureOutcome {
  if (params.source !== "widget") {
    return { kind: "skipped" };
  }
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= params.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return { kind: "unauthorized" };
  }
  const subject = resolveWidgetExposureSubject({
    store: getStoreOnce(),
    subjectKind: params.subjectKind,
    subjectId: params.subjectId,
  });
  if (subject === null) {
    return { kind: "skipped" };
  }
  const clientEventId = ClientEventIdSchema.parse(
    params.clientEventId ?? createReviewEventId(),
  );
  const outcome = recordMobileReviewEvent({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
    event: {
      clientEventId,
      mode: "exposure",
      subject,
      surface: "widget",
      reviewedAt: params.reviewedAtIso ?? new Date().toISOString(),
    },
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (outcome.kind !== "ok") {
    return { kind: "skipped" };
  }
  return {
    kind: "recorded",
    clientEventId: outcome.clientEventId,
    subject,
  };
}

export interface ParsedWidgetExposureLink {
  readonly source: "widget";
  readonly subjectKind: "highlight" | "note";
  readonly subjectId: string;
}

export interface WidgetExposureOpening extends ParsedWidgetExposureLink {
  readonly openingId: number;
}

export interface WidgetExposureTrackerState {
  readonly nextOpeningId: number;
  readonly pendingOpening: WidgetExposureOpening | null;
  readonly lastHandledOpeningId: number | null;
  readonly lastUrlEvent: {
    readonly fingerprint: string;
    readonly receivedAtMs: number;
  } | null;
  readonly paramsConsumed: boolean;
}

export const EMPTY_WIDGET_EXPOSURE_TRACKER_STATE: WidgetExposureTrackerState = {
  nextOpeningId: 0,
  pendingOpening: null,
  lastHandledOpeningId: null,
  lastUrlEvent: null,
  paramsConsumed: false,
};

const WIDGET_URL_PARAM_ECHO_WINDOW_MS = 1_500;

function widgetOpeningFingerprint(link: ParsedWidgetExposureLink): string {
  return `${link.source}:${link.subjectKind}:${link.subjectId}`;
}

export function parseWidgetExposureDeepLink(
  url: string | null | undefined,
): ParsedWidgetExposureLink | null {
  if (url === undefined || url === null || url.trim().length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const normalizedHost = parsed.hostname.toLowerCase();
  const normalizedPath = parsed.pathname.toLowerCase().replace(/\/+$/, "");
  const targetsReview =
    normalizedHost === "recall" ||
    normalizedHost === "review" ||
    normalizedPath === "/recall" ||
    normalizedPath === "/review" ||
    normalizedPath.endsWith("/recall") ||
    normalizedPath.endsWith("/review");
  if (!targetsReview) {
    return null;
  }
  const source = parsed.searchParams.get("source");
  const subjectKind = parsed.searchParams.get("subjectKind");
  const subjectId = parsed.searchParams.get("subjectId")?.trim() ?? "";
  if (
    source !== "widget" ||
    (subjectKind !== "highlight" && subjectKind !== "note") ||
    subjectId.length === 0
  ) {
    return null;
  }
  return {
    source: "widget",
    subjectKind,
    subjectId,
  };
}

export function receiveWidgetExposureUrl(
  state: WidgetExposureTrackerState,
  url: string | null | undefined,
  nowMs: number = Date.now(),
): WidgetExposureTrackerState {
  const parsed = parseWidgetExposureDeepLink(url);
  if (parsed === null) {
    return state;
  }
  const openingId = state.nextOpeningId + 1;
  return {
    ...state,
    nextOpeningId: openingId,
    pendingOpening: {
      openingId,
      ...parsed,
    },
    lastUrlEvent: {
      fingerprint: widgetOpeningFingerprint(parsed),
      receivedAtMs: nowMs,
    },
  };
}

export function receiveWidgetExposureRouteParams(
  state: WidgetExposureTrackerState,
  params: {
    readonly source?: string | undefined;
    readonly subjectKind?: string | undefined;
    readonly subjectId?: string | undefined;
  },
  nowMs: number = Date.now(),
): WidgetExposureTrackerState {
  if (params.source !== "widget") {
    return state.paramsConsumed ? { ...state, paramsConsumed: false } : state;
  }
  if (state.paramsConsumed) {
    return state;
  }
  const subjectKind = params.subjectKind;
  const subjectId = params.subjectId?.trim() ?? "";
  if (
    (subjectKind !== "highlight" && subjectKind !== "note") ||
    subjectId.length === 0
  ) {
    return {
      ...state,
      paramsConsumed: true,
    };
  }
  const parsed: ParsedWidgetExposureLink = {
    source: "widget",
    subjectKind,
    subjectId,
  };
  const fingerprint = widgetOpeningFingerprint(parsed);
  if (
    state.lastUrlEvent !== null &&
    state.lastUrlEvent.fingerprint === fingerprint &&
    Math.abs(nowMs - state.lastUrlEvent.receivedAtMs) <=
      WIDGET_URL_PARAM_ECHO_WINDOW_MS
  ) {
    return {
      ...state,
      paramsConsumed: true,
    };
  }
  const openingId = state.nextOpeningId + 1;
  return {
    ...state,
    nextOpeningId: openingId,
    pendingOpening: {
      openingId,
      ...parsed,
    },
    paramsConsumed: true,
  };
}

export function consumeWidgetExposureOpening(
  state: WidgetExposureTrackerState,
  openingId: number,
): WidgetExposureTrackerState {
  return {
    ...state,
    pendingOpening:
      state.pendingOpening?.openingId === openingId
        ? null
        : state.pendingOpening,
    lastHandledOpeningId: openingId,
  };
}

export interface MobileReflectDraftEntry {
  readonly title: string;
  readonly body: string;
}

export const EMPTY_MOBILE_REFLECT_DRAFT_ENTRY: MobileReflectDraftEntry = {
  title: "",
  body: "",
};

export interface MobileReflectDraftState {
  readonly ownerKey: string | null;
  readonly draftsByItemKey: Readonly<Record<string, MobileReflectDraftEntry>>;
}

export const EMPTY_MOBILE_REFLECT_DRAFT: MobileReflectDraftState = {
  ownerKey: null,
  draftsByItemKey: {},
};

export function mobileReviewOwnerKey(
  sessionUserId: string | null,
  spaceId: string | null,
): string | null {
  if (sessionUserId === null || spaceId === null) {
    return null;
  }
  return `${sessionUserId}:${spaceId}`;
}

export function reconcileMobileReflectDraft(
  current: MobileReflectDraftState,
  nextOwnerKey: string | null,
): MobileReflectDraftState {
  if (nextOwnerKey === null) {
    return EMPTY_MOBILE_REFLECT_DRAFT;
  }
  if (current.ownerKey !== nextOwnerKey) {
    return {
      ownerKey: nextOwnerKey,
      draftsByItemKey: {},
    };
  }
  return current;
}

export function readMobileReflectDraftForItem(
  current: MobileReflectDraftState,
  ownerKey: string | null,
  itemKey: string | null,
): MobileReflectDraftEntry {
  const scoped = reconcileMobileReflectDraft(current, ownerKey);
  if (scoped.ownerKey === null || itemKey === null) {
    return EMPTY_MOBILE_REFLECT_DRAFT_ENTRY;
  }
  return scoped.draftsByItemKey[itemKey] ?? EMPTY_MOBILE_REFLECT_DRAFT_ENTRY;
}

export function updateMobileReflectDraftForItem(
  current: MobileReflectDraftState,
  ownerKey: string | null,
  itemKey: string,
  patch: Partial<MobileReflectDraftEntry>,
): MobileReflectDraftState {
  const scoped = reconcileMobileReflectDraft(current, ownerKey);
  if (scoped.ownerKey === null) {
    return EMPTY_MOBILE_REFLECT_DRAFT;
  }
  const existing =
    scoped.draftsByItemKey[itemKey] ?? EMPTY_MOBILE_REFLECT_DRAFT_ENTRY;
  return {
    ownerKey: scoped.ownerKey,
    draftsByItemKey: {
      ...scoped.draftsByItemKey,
      [itemKey]: {
        title: patch.title ?? existing.title,
        body: patch.body ?? existing.body,
      },
    },
  };
}

export function clearMobileReflectDraftForItem(
  current: MobileReflectDraftState,
  ownerKey: string | null,
  itemKey: string,
): MobileReflectDraftState {
  const scoped = reconcileMobileReflectDraft(current, ownerKey);
  if (scoped.ownerKey === null || !(itemKey in scoped.draftsByItemKey)) {
    return scoped;
  }
  const nextDrafts = { ...scoped.draftsByItemKey };
  delete nextDrafts[itemKey];
  return {
    ownerKey: scoped.ownerKey,
    draftsByItemKey: nextDrafts,
  };
}

export function appendMobileReflectCitation(
  bodyMarkdown: string,
  candidate: MobileNoteLinkCandidate,
  relation: UserKnowledgeRelation = "supports",
): string {
  const token = serializeNoteReference({
    label: candidate.label,
    toType: candidate.entityType,
    toId: candidate.entityId,
    relation,
  });
  if (bodyMarkdown.trim().length === 0) {
    return token;
  }
  const spacer =
    bodyMarkdown.endsWith(" ") || bodyMarkdown.endsWith("\n") ? "" : " ";
  return `${bodyMarkdown}${spacer}${token}`;
}

export function formatMobileNextInterval(
  folded: RecallCardState,
  nowMs: number,
): string {
  const deltaMinutes = Math.max(
    1,
    Math.round((folded.dueAt.getTime() - nowMs) / 60_000),
  );
  if (deltaMinutes < 60) {
    return `${String(deltaMinutes)}m`;
  }
  const deltaHours = Math.round(deltaMinutes / 60);
  if (deltaHours < 24) {
    return `${String(deltaHours)}h`;
  }
  const deltaDays = Math.max(1, Math.round(deltaHours / 24));
  return `${String(deltaDays)}d`;
}
