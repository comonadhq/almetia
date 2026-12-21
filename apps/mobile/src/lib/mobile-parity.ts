import {
  type BrainState,
  DocumentDeleteSyncOpSchema,
  DocumentTriageSyncOpSchema,
  DocumentUpdateProgressSyncOpSchema,
  HighlightCreateSyncOpSchema,
  type ItemSubject,
  ProjectCreateSyncOpSchema,
  ProjectDeleteSyncOpSchema,
  ProjectItemsAddSyncOpSchema,
  ProjectItemsRemoveSyncOpSchema,
  ProjectLearningPauseSetSyncOpSchema,
  type ProjectStatus,
  ProjectUpdateSyncOpSchema,
  StandaloneHighlightCreateSyncOpSchema,
  StandaloneHighlightUpdateSyncOpSchema,
  type TriageState,
} from "@almetia/schemas";
import {
  createClientOpId,
  type LocalDocumentRow,
  type LocalHighlightRow,
  type LocalNoteRow,
  type LocalProjectRow,
  type LocalSpaceStore,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  type FailedOutboxEntry,
  listFailedOutboxEntries,
} from "./failed-outbox";
import {
  emptyMobileReviewSession,
  readVerifiedMobileReviewSession,
  type VerifiedMobileReviewSession,
} from "./mobile-review";
import {
  type MobileSpaceVerificationState,
  notifyMobileSpaceViewChange,
  matchesDocumentTriage,
  resolveAuthorizedMobileSpaceId,
  withAuthorizedMobileSpaceSnapshot,
} from "./mobile-space-view";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

export type LibraryReadingFilter =
  "all" | "inbox" | "later" | "archived" | "discarded";

export type LibraryBrainFilter = "all" | "unsorted" | "reference" | "evergreen";

export interface MobileAuthScopeParams {
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}

export interface MobileReviewCounts {
  readonly recall: number;
  readonly rediscover: number;
  readonly reflect: number;
  readonly dueTotal: number;
  readonly totalDueRecall: number;
}

export interface MobileHighlightItem {
  readonly id: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart?: string | null | undefined;
  readonly provenance: string | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId?: string | null | undefined;
  readonly anchorJson?: string | null | undefined;
  readonly sourceTitle: string;
  readonly sourceAuthor: string | null;
  readonly isStandalone: boolean;
  readonly isLocalDraft: boolean;
  readonly pendingSync: boolean;
  readonly enrolled?: boolean | undefined;
  readonly paused?: boolean | undefined;
  readonly projectIds?: readonly string[] | undefined;
  readonly syncSeq: number;
  readonly updatedAt?: string | undefined;
}

export interface MobileProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly descriptionMarkdown: string;
  readonly status: string;
  readonly learningPaused: boolean;
  readonly documentCount: number;
  readonly highlightCount: number;
  readonly noteCount: number;
  readonly isLocalDraft: boolean;
  readonly pendingSync: boolean;
  readonly syncSeq: number;
  readonly updatedAt: string;
}

export interface MobileTodayView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly reviewCounts: MobileReviewCounts;
  readonly reviewSession: VerifiedMobileReviewSession;
  readonly inboxCount: number;
  readonly inboxItems: readonly LocalDocumentRow[];
  readonly continueReading: readonly LocalDocumentRow[];
  readonly recentHighlights: readonly MobileHighlightItem[];
  readonly activeProjects: readonly MobileProjectSummary[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface MobileInboxView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly items: readonly LocalDocumentRow[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface MobileLibraryView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly items: readonly LocalDocumentRow[];
  readonly totalCount: number;
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface MobileHighlightsView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly items: readonly MobileHighlightItem[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface MobileProjectsView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly projects: readonly MobileProjectSummary[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface MobileProjectDetailView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly project: MobileProjectSummary | null;
  readonly documents: readonly LocalDocumentRow[];
  readonly highlights: readonly MobileHighlightItem[];
  readonly notes: readonly LocalNoteRow[];
  readonly availableDocuments: readonly LocalDocumentRow[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export type MobileQueueOutcome =
  | { readonly kind: "ok"; readonly clientOpId: string }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "not_found" }
  | { readonly kind: "invalid"; readonly message: string };

export function formatReadingStatusLabel(status: string): string {
  switch (status) {
    case "inbox":
      return "Inbox";
    case "later":
      return "Later";
    case "archived":
      return "Archived";
    case "discarded":
      return "Discarded";
    default:
      return status;
  }
}

export function formatBrainStatusLabel(status: string): string | null {
  switch (status) {
    case "none":
      return null;
    case "reference":
      return "Reference";
    case "evergreen":
      return "Evergreen";
    default:
      return null;
  }
}

export function formatDocumentKindLabel(kind: string): string {
  switch (kind) {
    case "web":
      return "Article";
    case "newsletter":
      return "Newsletter";
    case "feed":
      return "Feed";
    case "epub":
      return "EPUB";
    case "pdf":
      return "PDF";
    case "youtube":
      return "YouTube";
    case "image":
      return "Image";
    case "book":
      return "Book";
    default:
      return "Document";
  }
}

function resolveScopeStore(params: MobileAuthScopeParams): {
  readonly spaceId: string | null;
  readonly store: LocalSpaceStore | null;
} {
  let cached: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cached ??= params.getStore();
    return cached;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    ...(params.previousUserId !== undefined
      ? { previousUserId: params.previousUserId }
      : {}),
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return { spaceId: null, store: null };
  }
  return { spaceId, store: getStoreOnce() };
}

function listOverlayDocuments(
  store: LocalSpaceStore,
  spaceId: string,
): LocalDocumentRow[] {
  return store.readSnapshot(() => {
    const byId = new Map<string, LocalDocumentRow>();
    for (const doc of store.listDocuments()) {
      byId.set(doc.id, doc);
    }
    const deletedIds = new Set<string>();
    const queued = store.listOutbox({ spaceId, status: "queued" });
    for (const item of queued) {
      try {
        const raw: unknown = JSON.parse(item.payload_json);
        if (item.kind === "document.update_progress") {
          const parsed = DocumentUpdateProgressSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const current = byId.get(parsed.data.documentId);
          if (current !== undefined) {
            byId.set(current.id, {
              ...current,
              reading_progress: parsed.data.readingProgress,
              reading_progress_unit:
                parsed.data.readingProgressUnit ?? "scroll",
            });
          }
        } else if (item.kind === "document.triage") {
          const parsed = DocumentTriageSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const current = byId.get(parsed.data.documentId);
          if (current && matchesDocumentTriage(current, parsed.data)) {
            byId.set(current.id, {
              ...current,
              ...(parsed.data.readingStatus !== undefined
                ? { reading_status: parsed.data.readingStatus }
                : {}),
              ...(parsed.data.brainStatus !== undefined
                ? { brain_status: parsed.data.brainStatus }
                : {}),
            });
          }
        } else if (item.kind === "document.delete") {
          const parsed = DocumentDeleteSyncOpSchema.safeParse(raw);
          if (parsed.success) {
            deletedIds.add(parsed.data.documentId);
          }
        }
      } catch {}
    }
    return [...byId.values()].filter((doc) => !deletedIds.has(doc.id));
  });
}

function resolveHighlightSourceTitle(
  row: Pick<
    LocalHighlightRow,
    "document_id" | "attributed_work" | "attributed_to"
  >,
  docsById: ReadonlyMap<string, LocalDocumentRow>,
): string {
  if (row.document_id !== null) {
    const doc = docsById.get(row.document_id);
    if (doc !== undefined && doc.title.trim().length > 0) {
      return doc.title;
    }
  }
  if (row.attributed_work !== null && row.attributed_work.trim().length > 0) {
    return row.attributed_work.trim();
  }
  if (row.attributed_to !== null && row.attributed_to.trim().length > 0) {
    return row.attributed_to.trim();
  }
  return "Standalone Highlight";
}

const DraftHighlightUpdateOverlaySchema = z.object({
  id: z.string().min(1),
  text: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  attributedWork: z.string().nullable().optional(),
  attributedTo: z.string().nullable().optional(),
});

const DraftHighlightDeleteOverlaySchema = z.object({
  id: z.string().min(1),
});

const DraftHighlightEnrolmentOverlaySchema = z.object({
  subject: z.object({
    kind: z.literal("highlight"),
    highlightId: z.string().min(1),
  }),
  status: z.enum(["active", "paused"]),
});

const DraftProjectItemsOverlaySchema = z.object({
  projectId: z.string().min(1),
  items: z.array(
    z.object({
      kind: z.string(),
      documentId: z.string().min(1).optional(),
      highlightId: z.string().min(1).optional(),
      noteId: z.string().min(1).optional(),
    }),
  ),
});

function listOverlayHighlights(
  store: LocalSpaceStore,
  spaceId: string,
  docsById: ReadonlyMap<string, LocalDocumentRow>,
): MobileHighlightItem[] {
  return store.readSnapshot(() => {
    const activeEnrolledIds = new Set<string>();
    const pausedIds = new Set<string>();
    for (const enrolment of store.listLearningEnrolments()) {
      if (enrolment.highlight_id !== null) {
        (enrolment.status === "active" ? activeEnrolledIds : pausedIds).add(
          enrolment.highlight_id,
        );
      }
    }
    const projectIdsByHighlight = new Map<string, Set<string>>();
    const addHighlightProject = (highlightId: string, projectId: string) => {
      const set = projectIdsByHighlight.get(highlightId) ?? new Set<string>();
      set.add(projectId);
      projectIdsByHighlight.set(highlightId, set);
    };
    const removeHighlightProject = (highlightId: string, projectId: string) => {
      projectIdsByHighlight.get(highlightId)?.delete(projectId);
    };
    for (const pi of store.listProjectItems()) {
      if (pi.highlight_id !== null) {
        addHighlightProject(pi.highlight_id, pi.project_id);
      }
    }

    const byId = new Map<string, MobileHighlightItem>();
    for (const row of store.listHighlights()) {
      const doc =
        row.document_id !== null ? docsById.get(row.document_id) : undefined;
      byId.set(row.id, {
        id: row.id,
        documentId: row.document_id,
        text: row.text,
        note: row.note,
        color: row.color,
        locationStart: row.location_start,
        provenance: row.provenance,
        attributedTo: row.attributed_to,
        attributedWork: row.attributed_work,
        attributedUrl: row.attributed_url,
        attributedLocator: row.attributed_locator,
        convertedFromDocumentId: row.converted_from_document_id,
        anchorJson: row.anchor_json,
        sourceTitle: resolveHighlightSourceTitle(row, docsById),
        sourceAuthor: doc?.author ?? row.attributed_to ?? null,
        isStandalone: row.document_id === null,
        isLocalDraft: false,
        pendingSync: false,
        enrolled: activeEnrolledIds.has(row.id),
        projectIds: [...(projectIdsByHighlight.get(row.id) ?? [])],
        syncSeq: row.sync_seq,
        updatedAt: row.updated_at,
      });
    }

    const pendingOrder: string[] = [];
    const deletedIds = new Set<string>();
    for (const item of store.listOutbox({ spaceId, status: "queued" })) {
      try {
        const raw: unknown = JSON.parse(item.payload_json);
        if (item.kind === "highlight.create") {
          const parsed = HighlightCreateSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const draftId = item.pending_highlight_id ?? item.id;
          const doc = docsById.get(parsed.data.documentId);
          pendingOrder.unshift(draftId);
          byId.set(draftId, {
            id: draftId,
            documentId: parsed.data.documentId,
            text: parsed.data.text,
            note: parsed.data.note ?? null,
            color: parsed.data.color ?? "amber",
            locationStart: parsed.data.locationStart ?? null,
            provenance: "document",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchorJson:
              parsed.data.anchor !== undefined && parsed.data.anchor !== null
                ? JSON.stringify(parsed.data.anchor)
                : null,
            sourceTitle: doc?.title ?? "Document",
            sourceAuthor: doc?.author ?? null,
            isStandalone: false,
            isLocalDraft: true,
            pendingSync: true,
            enrolled: activeEnrolledIds.has(draftId),
            projectIds: [...(projectIdsByHighlight.get(draftId) ?? [])],
            syncSeq: 0,
            updatedAt: item.created_at,
          });
        } else if (item.kind === "highlight.standalone.create") {
          const parsed = StandaloneHighlightCreateSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const draftId = item.pending_highlight_id ?? item.id;
          const sourceTitle =
            parsed.data.attributedWork?.trim() ||
            parsed.data.attributedTo?.trim() ||
            "Standalone Highlight";
          if (parsed.data.projectId !== undefined) {
            addHighlightProject(draftId, parsed.data.projectId);
          }
          pendingOrder.unshift(draftId);
          byId.set(draftId, {
            id: draftId,
            documentId: null,
            text: parsed.data.text,
            note: parsed.data.note ?? null,
            color: parsed.data.color ?? "amber",
            locationStart: null,
            provenance: parsed.data.provenance ?? "unverified",
            attributedTo: parsed.data.attributedTo ?? null,
            attributedWork: parsed.data.attributedWork ?? null,
            attributedUrl: parsed.data.attributedUrl ?? null,
            attributedLocator: parsed.data.attributedLocator ?? null,
            convertedFromDocumentId: null,
            anchorJson: null,
            sourceTitle,
            sourceAuthor: parsed.data.attributedTo ?? null,
            isStandalone: true,
            isLocalDraft: true,
            pendingSync: true,
            enrolled: activeEnrolledIds.has(draftId),
            projectIds: [...(projectIdsByHighlight.get(draftId) ?? [])],
            syncSeq: 0,
            updatedAt: item.created_at,
          });
        } else if (item.kind === "highlight.update") {
          const parsed = DraftHighlightUpdateOverlaySchema.safeParse(raw);
          if (!parsed.success) continue;
          const lookupId = item.pending_highlight_id ?? parsed.data.id;
          const current = byId.get(parsed.data.id) ?? byId.get(lookupId);
          if (current !== undefined) {
            byId.set(current.id, {
              ...current,
              ...(parsed.data.text !== undefined
                ? { text: parsed.data.text }
                : {}),
              ...(parsed.data.note !== undefined
                ? { note: parsed.data.note }
                : {}),
              ...(parsed.data.color !== undefined
                ? { color: parsed.data.color }
                : {}),
              pendingSync: true,
            });
          }
        } else if (item.kind === "highlight.standalone.update") {
          const parsed = DraftHighlightUpdateOverlaySchema.safeParse(raw);
          if (!parsed.success) continue;
          const lookupId = item.pending_highlight_id ?? parsed.data.id;
          const current = byId.get(parsed.data.id) ?? byId.get(lookupId);
          if (current !== undefined) {
            const nextWork =
              parsed.data.attributedWork !== undefined
                ? parsed.data.attributedWork
                : current.attributedWork;
            const nextTo =
              parsed.data.attributedTo !== undefined
                ? parsed.data.attributedTo
                : current.attributedTo;
            byId.set(current.id, {
              ...current,
              ...(parsed.data.text !== undefined
                ? { text: parsed.data.text }
                : {}),
              ...(parsed.data.note !== undefined
                ? { note: parsed.data.note }
                : {}),
              ...(parsed.data.color !== undefined
                ? { color: parsed.data.color }
                : {}),
              attributedWork: nextWork,
              attributedTo: nextTo,
              sourceTitle:
                nextWork?.trim() || nextTo?.trim() || "Standalone Highlight",
              sourceAuthor:
                current.documentId !== null ? current.sourceAuthor : nextTo,
              pendingSync: true,
            });
          }
        } else if (item.kind === "highlight.delete") {
          const parsed = DraftHighlightDeleteOverlaySchema.safeParse(raw);
          if (parsed.success) {
            deletedIds.add(parsed.data.id);
          }
          if (item.pending_highlight_id !== null) {
            deletedIds.add(item.pending_highlight_id);
          }
        } else if (item.kind === "learning.enrolment.set") {
          const parsed = DraftHighlightEnrolmentOverlaySchema.safeParse(raw);
          if (parsed.success) {
            const targetId =
              item.pending_highlight_id ?? parsed.data.subject.highlightId;
            if (parsed.data.status === "active") {
              activeEnrolledIds.add(parsed.data.subject.highlightId);
              activeEnrolledIds.add(targetId);
              pausedIds.delete(targetId);
              pausedIds.delete(parsed.data.subject.highlightId);
            } else {
              activeEnrolledIds.delete(parsed.data.subject.highlightId);
              activeEnrolledIds.delete(targetId);
              pausedIds.add(targetId);
              pausedIds.add(parsed.data.subject.highlightId);
            }
          }
        } else if (item.kind === "project.items.add") {
          const parsed = DraftProjectItemsOverlaySchema.safeParse(raw);
          if (parsed.success) {
            for (const subject of parsed.data.items) {
              if (
                subject.kind === "highlight" &&
                subject.highlightId !== undefined
              ) {
                addHighlightProject(subject.highlightId, parsed.data.projectId);
                if (item.pending_highlight_id !== null) {
                  addHighlightProject(
                    item.pending_highlight_id,
                    parsed.data.projectId,
                  );
                }
              }
            }
          }
        } else if (item.kind === "project.items.remove") {
          const parsed = DraftProjectItemsOverlaySchema.safeParse(raw);
          if (parsed.success) {
            for (const subject of parsed.data.items) {
              if (
                subject.kind === "highlight" &&
                subject.highlightId !== undefined
              ) {
                removeHighlightProject(
                  subject.highlightId,
                  parsed.data.projectId,
                );
                if (item.pending_highlight_id !== null) {
                  removeHighlightProject(
                    item.pending_highlight_id,
                    parsed.data.projectId,
                  );
                }
              }
            }
          }
        }
      } catch {}
    }

    const result: MobileHighlightItem[] = [];
    const seen = new Set<string>();
    const pushWithMeta = (entry: MobileHighlightItem) => {
      if (deletedIds.has(entry.id) || seen.has(entry.id)) return;
      seen.add(entry.id);
      result.push({
        ...entry,
        enrolled: activeEnrolledIds.has(entry.id),
        paused: pausedIds.has(entry.id),
        projectIds: [...(projectIdsByHighlight.get(entry.id) ?? [])],
      });
    };
    for (const draftId of pendingOrder) {
      const entry = byId.get(draftId);
      if (entry !== undefined) pushWithMeta(entry);
    }
    for (const entry of byId.values()) {
      pushWithMeta(entry);
    }
    return result;
  });
}

interface OverlayProjectMembership {
  readonly projectId: string;
  readonly documentIds: Set<string>;
  readonly highlightIds: Set<string>;
  readonly noteIds: Set<string>;
}

function listOverlayProjectsWithMemberships(
  store: LocalSpaceStore,
  spaceId: string,
): {
  readonly projects: MobileProjectSummary[];
  readonly memberships: Map<string, OverlayProjectMembership>;
} {
  return store.readSnapshot(() => {
    const byId = new Map<
      string,
      {
        readonly row: LocalProjectRow;
        readonly isLocalDraft: boolean;
        readonly pendingSync: boolean;
      }
    >();
    for (const row of store.listProjects()) {
      byId.set(row.id, { row, isLocalDraft: false, pendingSync: false });
    }

    const memberships = new Map<string, OverlayProjectMembership>();
    const ensureMembership = (projectId: string): OverlayProjectMembership => {
      const existing = memberships.get(projectId);
      if (existing !== undefined) return existing;
      const created: OverlayProjectMembership = {
        projectId,
        documentIds: new Set<string>(),
        highlightIds: new Set<string>(),
        noteIds: new Set<string>(),
      };
      memberships.set(projectId, created);
      return created;
    };

    for (const item of store.listProjectItems()) {
      const entry = ensureMembership(item.project_id);
      if (item.document_id !== null) entry.documentIds.add(item.document_id);
      if (item.highlight_id !== null) entry.highlightIds.add(item.highlight_id);
      if (item.note_id !== null) entry.noteIds.add(item.note_id);
    }

    const deletedProjectIds = new Set<string>();
    const createdProjects: {
      readonly row: LocalProjectRow;
      readonly isLocalDraft: boolean;
      readonly pendingSync: boolean;
    }[] = [];

    for (const item of store.listOutbox({ spaceId, status: "queued" })) {
      try {
        const raw: unknown = JSON.parse(item.payload_json);
        if (item.kind === "project.create") {
          const parsed = ProjectCreateSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          createdProjects.unshift({
            row: {
              id: item.id,
              name: parsed.data.name,
              description_markdown: parsed.data.descriptionMarkdown,
              status: "active",
              learning_paused: 0,
              sync_seq: 0,
              updated_at: item.created_at,
            },
            isLocalDraft: true,
            pendingSync: true,
          });
        } else if (item.kind === "project.update") {
          const parsed = ProjectUpdateSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const current = byId.get(parsed.data.id);
          if (current !== undefined) {
            byId.set(parsed.data.id, {
              row: {
                ...current.row,
                ...(parsed.data.name !== undefined
                  ? { name: parsed.data.name }
                  : {}),
                ...(parsed.data.descriptionMarkdown !== undefined
                  ? { description_markdown: parsed.data.descriptionMarkdown }
                  : {}),
                ...(parsed.data.status !== undefined
                  ? { status: parsed.data.status }
                  : {}),
              },
              isLocalDraft: current.isLocalDraft,
              pendingSync: true,
            });
          }
        } else if (item.kind === "project.delete") {
          const parsed = ProjectDeleteSyncOpSchema.safeParse(raw);
          if (parsed.success) {
            deletedProjectIds.add(parsed.data.id);
          }
        } else if (item.kind === "project.learning_pause.set") {
          const parsed = ProjectLearningPauseSetSyncOpSchema.safeParse(raw);
          if (!parsed.success) continue;
          const current = byId.get(parsed.data.projectId);
          if (current !== undefined) {
            byId.set(parsed.data.projectId, {
              row: {
                ...current.row,
                learning_paused: parsed.data.learningPaused ? 1 : 0,
              },
              isLocalDraft: current.isLocalDraft,
              pendingSync: true,
            });
          }
        } else if (item.kind === "project.items.add") {
          const parsed = DraftProjectItemsOverlaySchema.safeParse(raw);
          if (!parsed.success) continue;
          const entry = ensureMembership(parsed.data.projectId);
          for (const subject of parsed.data.items) {
            if (subject.kind === "document" && subject.documentId !== undefined)
              entry.documentIds.add(subject.documentId);
            else if (
              subject.kind === "highlight" &&
              subject.highlightId !== undefined
            )
              entry.highlightIds.add(subject.highlightId);
            else if (subject.kind === "note" && subject.noteId !== undefined)
              entry.noteIds.add(subject.noteId);
          }
        } else if (item.kind === "project.items.remove") {
          const parsed = DraftProjectItemsOverlaySchema.safeParse(raw);
          if (!parsed.success) continue;
          const entry = ensureMembership(parsed.data.projectId);
          for (const subject of parsed.data.items) {
            if (subject.kind === "document" && subject.documentId !== undefined)
              entry.documentIds.delete(subject.documentId);
            else if (
              subject.kind === "highlight" &&
              subject.highlightId !== undefined
            )
              entry.highlightIds.delete(subject.highlightId);
            else if (subject.kind === "note" && subject.noteId !== undefined)
              entry.noteIds.delete(subject.noteId);
          }
        } else if (item.kind === "highlight.delete") {
          const parsed = DraftHighlightDeleteOverlaySchema.safeParse(raw);
          const targetIds = new Set<string>();
          if (parsed.success) targetIds.add(parsed.data.id);
          if (item.pending_highlight_id !== null) {
            targetIds.add(item.pending_highlight_id);
          }
          for (const entry of memberships.values()) {
            for (const targetId of targetIds) {
              entry.highlightIds.delete(targetId);
            }
          }
        }
      } catch {}
    }

    const allEntries = [
      ...createdProjects,
      ...[...byId.values()].filter((e) => !deletedProjectIds.has(e.row.id)),
    ];
    const projects: MobileProjectSummary[] = allEntries.map(
      ({ row, isLocalDraft, pendingSync }) => {
        const m = memberships.get(row.id);
        return {
          id: row.id,
          name: row.name,
          descriptionMarkdown: row.description_markdown,
          status: row.status,
          learningPaused: row.learning_paused === 1,
          documentCount: m?.documentIds.size ?? 0,
          highlightCount: m?.highlightIds.size ?? 0,
          noteCount: m?.noteIds.size ?? 0,
          isLocalDraft,
          pendingSync,
          syncSeq: row.sync_seq,
          updatedAt: row.updated_at,
        };
      },
    );
    return { projects, memberships };
  });
}

export function readVerifiedMobileTodayView(
  params: MobileAuthScopeParams & {
    readonly nowIso?: string | undefined;
    readonly seed?: number | undefined;
    readonly pinnedHighlightIds?: readonly string[] | undefined;
  },
): MobileTodayView {
  const emptyTodayView = (
    reviewSession: VerifiedMobileReviewSession = emptyMobileReviewSession(),
  ): MobileTodayView => ({
    authorized: false,
    spaceId: null,
    reviewCounts: {
      recall: 0,
      rediscover: 0,
      reflect: 0,
      dueTotal: 0,
      totalDueRecall: 0,
    },
    reviewSession,
    inboxCount: 0,
    inboxItems: [],
    continueReading: [],
    recentHighlights: [],
    activeProjects: [],
    failedItems: [],
  });
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => emptyTodayView(),
    (store, spaceId) => {
      const reviewSession = readVerifiedMobileReviewSession({
        sessionUserId: params.sessionUserId,
        getStore: () => store,
        ...(params.nowIso !== undefined ? { nowIso: params.nowIso } : {}),
        ...(params.seed !== undefined ? { seed: params.seed } : {}),
        ...(params.verification !== undefined
          ? { verification: params.verification }
          : {}),
        ...(params.currentSyncEpoch !== undefined
          ? { currentSyncEpoch: params.currentSyncEpoch }
          : {}),
      });
      if (!reviewSession.authorized) {
        return emptyTodayView(reviewSession);
      }
      const docs = listOverlayDocuments(store, spaceId);
      const docsById = new Map(docs.map((doc) => [doc.id, doc]));
      const inboxAll = docs.filter((doc) => doc.reading_status === "inbox");
      const continueReading = docs
        .filter(
          (doc) =>
            doc.reading_status !== "discarded" &&
            ((doc.reading_progress > 0 && doc.reading_progress < 0.9) ||
              doc.reading_status === "later"),
        )
        .slice(0, 5);
      const allHighlights = listOverlayHighlights(store, spaceId, docsById);
      const recentHighlights = allHighlights.slice(0, 5);
      if (
        params.pinnedHighlightIds !== undefined &&
        params.pinnedHighlightIds.length > 0
      ) {
        const includedIds = new Set(recentHighlights.map((hl) => hl.id));
        const pinnedTargets = new Set<string>();
        for (const rawId of params.pinnedHighlightIds) {
          pinnedTargets.add(rawId);
          try {
            const resolved = store.resolveCreatedHighlightId(spaceId, rawId);
            if (resolved !== null) {
              pinnedTargets.add(resolved);
            }
          } catch {}
        }
        for (const hl of allHighlights.slice(5)) {
          if (pinnedTargets.has(hl.id) && !includedIds.has(hl.id)) {
            recentHighlights.push(hl);
            includedIds.add(hl.id);
          }
        }
      }
      const { projects } = listOverlayProjectsWithMemberships(store, spaceId);
      const activeProjects = projects
        .filter((project) => project.status === "active")
        .slice(0, 6);

      return {
        authorized: true,
        spaceId,
        reviewCounts: {
          recall: reviewSession.recall.length,
          rediscover: reviewSession.rediscover.length,
          reflect: reviewSession.reflect.length,
          dueTotal:
            reviewSession.totalDueRecall +
            reviewSession.rediscover.length +
            reviewSession.reflect.length,
          totalDueRecall: reviewSession.totalDueRecall,
        },
        reviewSession,
        inboxCount: inboxAll.length,
        inboxItems: inboxAll.slice(0, 5),
        continueReading,
        recentHighlights,
        activeProjects,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function readVerifiedMobileInboxView(
  params: MobileAuthScopeParams,
): MobileInboxView {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({ authorized: false, spaceId: null, items: [], failedItems: [] }),
    (store, spaceId) => {
      const docs = listOverlayDocuments(store, spaceId).filter(
        (doc) => doc.reading_status === "inbox",
      );
      return {
        authorized: true,
        spaceId,
        items: docs,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function readVerifiedMobileLibraryView(
  params: MobileAuthScopeParams & {
    readonly readingFilter?: LibraryReadingFilter | undefined;
    readonly brainFilter?: LibraryBrainFilter | undefined;
    readonly query?: string | undefined;
  },
): MobileLibraryView {
  const readingFilter = params.readingFilter ?? "all";
  const brainFilter = params.brainFilter ?? "all";
  const normalizedQuery = (params.query ?? "").trim().toLowerCase();
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({
      authorized: false,
      spaceId: null,
      items: [],
      totalCount: 0,
      failedItems: [],
    }),
    (store, spaceId) => {
      const docs = listOverlayDocuments(store, spaceId);
      const nonDiscardedCount = docs.filter(
        (doc) => doc.reading_status !== "discarded",
      ).length;
      const filtered = docs.filter((doc) => {
        if (readingFilter === "all") {
          if (doc.reading_status === "discarded") return false;
        } else if (doc.reading_status !== readingFilter) {
          return false;
        }
        if (brainFilter === "unsorted") {
          if (doc.brain_status !== "none") return false;
        } else if (brainFilter !== "all" && doc.brain_status !== brainFilter) {
          return false;
        }
        if (normalizedQuery.length > 0) {
          const hay =
            `${doc.title} ${doc.author ?? ""} ${doc.canonical_url ?? ""}`.toLowerCase();
          if (!hay.includes(normalizedQuery)) return false;
        }
        return true;
      });
      return {
        authorized: true,
        spaceId,
        items: filtered,
        totalCount: nonDiscardedCount,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function readVerifiedMobileHighlightsView(
  params: MobileAuthScopeParams & {
    readonly filter?: "all" | "standalone" | "document" | undefined;
    readonly query?: string | undefined;
  },
): MobileHighlightsView {
  const filter = params.filter ?? "all";
  const normalizedQuery = (params.query ?? "").trim().toLowerCase();
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({ authorized: false, spaceId: null, items: [], failedItems: [] }),
    (store, spaceId) => {
      const docs = listOverlayDocuments(store, spaceId);
      const docsById = new Map(docs.map((doc) => [doc.id, doc]));
      const items = listOverlayHighlights(store, spaceId, docsById).filter(
        (item) => {
          if (filter === "standalone" && !item.isStandalone) return false;
          if (filter === "document" && item.isStandalone) return false;
          if (normalizedQuery.length > 0) {
            const hay =
              `${item.text} ${item.note ?? ""} ${item.sourceTitle}`.toLowerCase();
            if (!hay.includes(normalizedQuery)) return false;
          }
          return true;
        },
      );
      return {
        authorized: true,
        spaceId,
        items,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function orderMobileHighlightsForTarget(
  items: readonly MobileHighlightItem[],
  targetHighlightId: string | null | undefined,
): readonly MobileHighlightItem[] {
  const normalizedTarget = targetHighlightId?.trim() ?? "";
  if (normalizedTarget.length === 0) {
    return items;
  }
  const index = items.findIndex((item) => item.id === normalizedTarget);
  if (index <= 0) {
    return items;
  }
  const target = items[index];
  if (target === undefined) {
    return items;
  }
  return [target, ...items.slice(0, index), ...items.slice(index + 1)];
}

export interface HydrateMissingMobileHighlightOptions {
  readonly highlightId: string | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly syncSpace: (expectedUserId: string) => Promise<unknown>;
  readonly isCurrentNavigation?: () => boolean;
}

export type HydrateMissingMobileHighlightResult =
  | {
      readonly kind: "loaded";
      readonly view: MobileHighlightsView;
      readonly highlight: MobileHighlightItem;
      readonly synced: boolean;
    }
  | { readonly kind: "not_found"; readonly view: MobileHighlightsView }
  | { readonly kind: "unauthorized"; readonly view: MobileHighlightsView }
  | { readonly kind: "cancelled" };

export async function hydrateMissingMobileHighlight(
  options: HydrateMissingMobileHighlightOptions,
): Promise<HydrateMissingMobileHighlightResult> {
  const targetId = options.highlightId?.trim() ?? "";
  const initial = readVerifiedMobileHighlightsView({
    sessionUserId: options.sessionUserId,
    getStore: options.getStore,
    filter: "all",
    query: "",
  });
  if (!initial.authorized) {
    return { kind: "unauthorized", view: initial };
  }
  const existing =
    targetId.length > 0
      ? initial.items.find((item) => item.id === targetId)
      : undefined;
  if (existing !== undefined) {
    return {
      kind: "loaded",
      view: initial,
      highlight: existing,
      synced: false,
    };
  }
  if (
    targetId.length === 0 ||
    options.sessionUserId === null ||
    options.sessionUserId.length === 0
  ) {
    return { kind: "not_found", view: initial };
  }

  try {
    await options.syncSpace(options.sessionUserId);
  } catch {
    if (options.isCurrentNavigation?.() === false) {
      return { kind: "cancelled" };
    }
    const fallback = readVerifiedMobileHighlightsView({
      sessionUserId: options.sessionUserId,
      getStore: options.getStore,
      filter: "all",
      query: "",
    });
    if (!fallback.authorized) {
      return { kind: "unauthorized", view: fallback };
    }
    const found = fallback.items.find((item) => item.id === targetId);
    if (found !== undefined) {
      return { kind: "loaded", view: fallback, highlight: found, synced: true };
    }
    return { kind: "not_found", view: fallback };
  }

  if (options.isCurrentNavigation?.() === false) {
    return { kind: "cancelled" };
  }
  const after = readVerifiedMobileHighlightsView({
    sessionUserId: options.sessionUserId,
    getStore: options.getStore,
    filter: "all",
    query: "",
  });
  if (!after.authorized) {
    return { kind: "unauthorized", view: after };
  }
  const found = after.items.find((item) => item.id === targetId);
  if (found !== undefined) {
    return { kind: "loaded", view: after, highlight: found, synced: true };
  }
  return { kind: "not_found", view: after };
}

export function readVerifiedMobileProjectsView(
  params: MobileAuthScopeParams,
): MobileProjectsView {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({ authorized: false, spaceId: null, projects: [], failedItems: [] }),
    (store, spaceId) => {
      const { projects } = listOverlayProjectsWithMemberships(store, spaceId);
      return {
        authorized: true,
        spaceId,
        projects,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function readVerifiedMobileProjectDetailView(
  params: MobileAuthScopeParams & { readonly projectId: string },
): MobileProjectDetailView {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({
      authorized: false,
      spaceId: null,
      project: null,
      documents: [],
      highlights: [],
      notes: [],
      availableDocuments: [],
      failedItems: [],
    }),
    (store, spaceId) => {
      const { projects, memberships } = listOverlayProjectsWithMemberships(
        store,
        spaceId,
      );
      const project =
        projects.find((entry) => entry.id === params.projectId) ?? null;
      if (project === null) {
        return {
          authorized: true,
          spaceId,
          project: null,
          documents: [],
          highlights: [],
          notes: [],
          availableDocuments: [],
          failedItems: listFailedOutboxEntries(store, spaceId),
        };
      }
      const membership = memberships.get(project.id);
      const allDocs = listOverlayDocuments(store, spaceId);
      const docsById = new Map(allDocs.map((doc) => [doc.id, doc]));
      const documents = allDocs.filter((doc) =>
        membership?.documentIds.has(doc.id),
      );
      const availableDocuments = allDocs.filter(
        (doc) =>
          doc.reading_status !== "discarded" &&
          !membership?.documentIds.has(doc.id),
      );
      const allHighlights = listOverlayHighlights(store, spaceId, docsById);
      const highlights = allHighlights.filter(
        (hl) =>
          membership?.highlightIds.has(hl.id) ||
          (hl.documentId !== null &&
            membership?.documentIds.has(hl.documentId)),
      );
      const notes = store
        .listNotes()
        .filter((note) => membership?.noteIds.has(note.id));
      return {
        authorized: true,
        spaceId,
        project,
        documents,
        highlights,
        notes,
        availableDocuments,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export function reloadVerifiedMobileProjectDetailView(
  params: MobileAuthScopeParams & {
    readonly projectId: string;
    readonly trackedDraftName?: string | null | undefined;
    readonly onReplaceRoute?: ((nextProjectId: string) => void) | undefined;
  },
): {
  readonly projectId: string;
  readonly replacedRoute: boolean;
  readonly detail: MobileProjectDetailView;
} {
  const emptyDetail = (): MobileProjectDetailView => ({
    authorized: false,
    spaceId: null,
    project: null,
    documents: [],
    highlights: [],
    notes: [],
    availableDocuments: [],
    failedItems: [],
  });
  const resolved = withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({
      projectId: params.projectId,
      replacedRoute: false,
      detail: emptyDetail(),
    }),
    (store, spaceId) => {
      const scopeParams: MobileAuthScopeParams = {
        sessionUserId: params.sessionUserId,
        ...(params.previousUserId !== undefined
          ? { previousUserId: params.previousUserId }
          : {}),
        getStore: () => store,
        ...(params.verification !== undefined
          ? { verification: params.verification }
          : {}),
        ...(params.currentSyncEpoch !== undefined
          ? { currentSyncEpoch: params.currentSyncEpoch }
          : {}),
      };
      const current = readVerifiedMobileProjectDetailView({
        ...scopeParams,
        projectId: params.projectId,
      });
      if (
        !current.authorized ||
        current.spaceId === null ||
        current.project !== null
      ) {
        return {
          projectId: params.projectId,
          replacedRoute: false,
          detail: current,
        };
      }

      const mappedId = store.resolveCreatedProjectId(spaceId, params.projectId);
      const candidateIds: string[] = [];
      if (mappedId !== null && mappedId !== params.projectId) {
        candidateIds.push(mappedId);
      }
      if (
        candidateIds.length === 0 &&
        params.trackedDraftName !== undefined &&
        params.trackedDraftName !== null &&
        params.trackedDraftName.trim().length > 0 &&
        store.getOutboxItem(params.projectId) === null
      ) {
        const normalizedName = params.trackedDraftName.trim().toLowerCase();
        const matched = store
          .listProjects()
          .find((entry) => entry.name.trim().toLowerCase() === normalizedName);
        if (matched !== undefined && matched.id !== params.projectId) {
          candidateIds.push(matched.id);
        }
      }

      for (const nextProjectId of candidateIds) {
        const remapped = readVerifiedMobileProjectDetailView({
          ...scopeParams,
          projectId: nextProjectId,
        });
        if (remapped.project !== null) {
          return {
            projectId: nextProjectId,
            replacedRoute: true,
            detail: remapped,
          };
        }
      }

      return {
        projectId: params.projectId,
        replacedRoute: false,
        detail: current,
      };
    },
  );
  if (resolved.replacedRoute) {
    params.onReplaceRoute?.(resolved.projectId);
  }
  return resolved;
}

function matchesSearchNeedle(
  needle: string,
  fields: readonly (string | null | undefined)[],
): boolean {
  for (const field of fields) {
    if (field !== null && field !== undefined) {
      if (field.toLowerCase().includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

export function filterAvailableProjectDocuments(
  documents: readonly LocalDocumentRow[],
  query: string,
): readonly LocalDocumentRow[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return documents;
  }
  return documents.filter((doc) =>
    matchesSearchNeedle(needle, [doc.title, doc.author, doc.canonical_url]),
  );
}

export function readVerifiedMobileProjectSearch(
  params: MobileAuthScopeParams & {
    readonly query: string;
    readonly projectIds?: ReadonlySet<string> | undefined;
  },
) {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => null,
    (store, spaceId) => {
      const { projects, memberships } = listOverlayProjectsWithMemberships(
        store,
        spaceId,
      );
      const needle = params.query.trim().toLowerCase();
      const selected = projects.filter(
        (project) => params.projectIds?.has(project.id) ?? true,
      );
      return {
        projects: selected.filter(
          (project) =>
            /[\p{L}\p{N}]/u.test(needle) &&
            matchesSearchNeedle(needle, [
              project.name,
              project.descriptionMarkdown,
            ]),
        ),
        memberships: selected.flatMap(
          (project) => memberships.get(project.id) ?? [],
        ),
      };
    },
  );
}

export function queueMobileDocumentTriage(
  params: MobileAuthScopeParams & {
    readonly documentId: string;
    readonly readingStatus?: TriageState | undefined;
    readonly brainStatus?: BrainState | undefined;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  if (params.readingStatus === undefined && params.brainStatus === undefined) {
    return {
      kind: "invalid",
      message: "Choose a reading or brain status first.",
    };
  }
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const doc = store.getDocumentById(params.documentId);
  if (doc === null) {
    return { kind: "not_found" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = DocumentTriageSyncOpSchema.safeParse({
    clientOpId,
    kind: "document.triage",
    documentId: doc.id,
    ...(params.readingStatus !== undefined
      ? { readingStatus: params.readingStatus }
      : {}),
    ...(params.brainStatus !== undefined
      ? { brainStatus: params.brainStatus }
      : {}),
    baseUpdatedAt: doc.updated_at,
    baseSyncSeq: doc.sync_seq,
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Document triage request." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileStandaloneHighlight(
  params: MobileAuthScopeParams & {
    readonly text: string;
    readonly note?: string | null | undefined;
    readonly color?: string | null | undefined;
    readonly attributedTo?: string | null | undefined;
    readonly attributedWork?: string | null | undefined;
    readonly projectId?: string | undefined;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  const text = params.text.trim();
  if (text.length === 0) {
    return { kind: "invalid", message: "Enter highlight text first." };
  }
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = StandaloneHighlightCreateSyncOpSchema.safeParse({
    clientOpId,
    kind: "highlight.standalone.create",
    text,
    provenance: "unverified",
    ...(params.note !== undefined ? { note: params.note } : {}),
    ...(params.color !== undefined ? { color: params.color } : {}),
    ...(params.attributedTo !== undefined &&
    params.attributedTo !== null &&
    params.attributedTo.trim().length > 0
      ? { attributedTo: params.attributedTo.trim() }
      : {}),
    ...(params.attributedWork !== undefined &&
    params.attributedWork !== null &&
    params.attributedWork.trim().length > 0
      ? { attributedWork: params.attributedWork.trim() }
      : {}),
    ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Highlight fields." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    pendingHighlightId: clientOpId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileStandaloneHighlightUpdate(
  params: MobileAuthScopeParams & {
    readonly highlightId: string;
    readonly note: string | null;
    readonly expectedBaseSyncSeq?: number | undefined;
    readonly expectedBaseUpdatedAt?: string | null | undefined;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const aliasedId = store.resolveCreatedHighlightId(
    spaceId,
    params.highlightId,
  );
  const resolvedId = aliasedId ?? params.highlightId;
  const target = store.getHighlightById(resolvedId, spaceId);
  if (target === null || target.document_id !== null) {
    return { kind: "not_found" };
  }
  const awaitingRevision = target.sync_seq === 0 && target.sync_xid === 0;
  const useExpectedBase =
    !awaitingRevision &&
    params.expectedBaseSyncSeq !== undefined &&
    params.expectedBaseSyncSeq > 0;
  const baseSyncSeq = useExpectedBase
    ? params.expectedBaseSyncSeq
    : target.sync_seq;
  const baseUpdatedAt = useExpectedBase
    ? (params.expectedBaseUpdatedAt ?? null)
    : target.updated_at.length > 0
      ? target.updated_at
      : null;
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = StandaloneHighlightUpdateSyncOpSchema.safeParse({
    clientOpId,
    kind: "highlight.standalone.update",
    id: target.id,
    note: params.note,
    ...(!awaitingRevision && baseSyncSeq > 0
      ? {
          baseSyncSeq,
          ...(baseUpdatedAt !== null && baseUpdatedAt.length > 0
            ? { baseUpdatedAt }
            : {}),
        }
      : {}),
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Highlight note." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(awaitingRevision
      ? { awaitingRevision: true, pendingHighlightId: target.id }
      : {}),
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileProjectCreate(
  params: MobileAuthScopeParams & {
    readonly name: string;
    readonly descriptionMarkdown?: string | undefined;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  const name = params.name.trim();
  if (name.length === 0) {
    return { kind: "invalid", message: "Enter a Project name." };
  }
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = ProjectCreateSyncOpSchema.safeParse({
    clientOpId,
    kind: "project.create",
    name,
    descriptionMarkdown: params.descriptionMarkdown ?? "",
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Project fields." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileProjectUpdate(
  params: MobileAuthScopeParams & {
    readonly projectId: string;
    readonly name?: string | undefined;
    readonly descriptionMarkdown?: string | undefined;
    readonly status?: ProjectStatus | undefined;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const current = store
    .listProjects()
    .find((project) => project.id === params.projectId);
  if (current === undefined) {
    return { kind: "not_found" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = ProjectUpdateSyncOpSchema.safeParse({
    clientOpId,
    kind: "project.update",
    id: current.id,
    ...(params.name !== undefined ? { name: params.name.trim() } : {}),
    ...(params.descriptionMarkdown !== undefined
      ? { descriptionMarkdown: params.descriptionMarkdown }
      : {}),
    ...(params.status !== undefined ? { status: params.status } : {}),
    baseUpdatedAt: current.updated_at,
    baseSyncSeq: current.sync_seq,
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Project update." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileProjectLearningPause(
  params: MobileAuthScopeParams & {
    readonly projectId: string;
    readonly learningPaused: boolean;
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const current = store
    .listProjects()
    .find((project) => project.id === params.projectId);
  if (current === undefined) {
    return { kind: "not_found" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const parsed = ProjectLearningPauseSetSyncOpSchema.safeParse({
    clientOpId,
    kind: "project.learning_pause.set",
    projectId: current.id,
    learningPaused: params.learningPaused,
    baseUpdatedAt: current.updated_at,
    baseSyncSeq: current.sync_seq,
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Project pause update." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}

export function queueMobileProjectItemsChange(
  params: MobileAuthScopeParams & {
    readonly projectId: string;
    readonly action: "add" | "remove";
    readonly items: readonly ItemSubject[];
    readonly clientOpId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): MobileQueueOutcome {
  if (params.items.length === 0) {
    return { kind: "invalid", message: "Select at least one item." };
  }
  const { spaceId, store } = resolveScopeStore(params);
  if (spaceId === null || store === null) {
    return { kind: "unauthorized" };
  }
  const clientOpId = params.clientOpId ?? createClientOpId();
  const schema =
    params.action === "add"
      ? ProjectItemsAddSyncOpSchema
      : ProjectItemsRemoveSyncOpSchema;
  const parsed = schema.safeParse({
    clientOpId,
    kind:
      params.action === "add" ? "project.items.add" : "project.items.remove",
    projectId: params.projectId,
    items: params.items,
  });
  if (!parsed.success) {
    return { kind: "invalid", message: "Invalid Project membership change." };
  }
  store.enqueueSyncOp(parsed.data, {
    spaceId,
    ...(params.nowIso !== undefined ? { createdAtIso: params.nowIso } : {}),
  });
  notifyMobileSpaceViewChange();
  notifyMobileOutboxEnqueued();
  return { kind: "ok", clientOpId };
}
