import {
  HighlightCreateSyncOpSchema,
  type LearningEnrolmentStatus,
  type Result,
  StandaloneHighlightCreateSyncOpSchema,
} from "@almetia/schemas";
import {
  createClientOpId,
  type LocalSpaceStore,
  type LocalLearningEnrolmentRow,
  type OutboxItem,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  copyAttributedHighlight,
  type HighlightAttributionInput,
  type HighlightCardCaptureTarget,
  type HighlightShareGuard,
  type HighlightShareOutcome,
  type HighlightShareRuntime,
  shareAttributedHighlightText,
  shareHighlightCardPng,
} from "./highlight-share";
import {
  type MobileSpaceVerificationState,
  latestHighlightEnrolments,
  notifyMobileSpaceViewChange,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import { removalFromOutbox } from "./removal-outbox";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

export const HIGHLIGHT_COLORS = [
  "yellow",
  "green",
  "blue",
  "pink",
  "purple",
] as const;
export type HighlightColorOption = (typeof HIGHLIGHT_COLORS)[number];

export interface HighlightActionEnv {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState | undefined;
  readonly currentSyncEpoch?: number | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly shareRuntime?: HighlightShareRuntime | undefined;
  readonly shareGuard?: HighlightShareGuard | undefined;
  readonly cardViewRef?: HighlightCardCaptureTarget | undefined;
}

export interface HighlightUpdatePatch {
  readonly text?: string | undefined;
  readonly note?: string | null | undefined;
  readonly color?: string | null | undefined;
  readonly chapter?: string | null | undefined;
  readonly isFavorite?: boolean | undefined;
}

export type HighlightActionIntent =
  | {
      readonly kind: "update";
      readonly highlightId: string;
      readonly patch: HighlightUpdatePatch;
      readonly clientOpId?: string | undefined;
      readonly expectedBaseSyncSeq?: number | undefined;
      readonly expectedBaseUpdatedAt?: string | undefined;
    }
  | {
      readonly kind: "delete";
      readonly highlightId: string;
      readonly clientOpId?: string | undefined;
    }
  | {
      readonly kind: "undo_delete";
      readonly outboxOpId: string;
      readonly highlightId: string;
    }
  | {
      readonly kind: "assign_project";
      readonly highlightId: string;
      readonly projectId: string;
      readonly mode: "add" | "remove";
      readonly clientOpId?: string | undefined;
    }
  | {
      readonly kind: "set_enrolment";
      readonly expectedEnrolment?: LocalLearningEnrolmentRow | null | undefined;
      readonly highlightId: string;
      readonly status: LearningEnrolmentStatus;
      readonly clientOpId?: string | undefined;
    }
  | {
      readonly kind: "copy_attributed";
      readonly highlightId: string;
    }
  | {
      readonly kind: "share_text";
      readonly highlightId: string;
      readonly requestId?: string | undefined;
    }
  | {
      readonly kind: "share_card";
      readonly highlightId: string;
      readonly requestId?: string | undefined;
    }
  | {
      readonly kind: "open_context";
      readonly highlightId: string;
      readonly expectedDocumentId?: string | null | undefined;
    };

export type HighlightContextLinkResolution =
  | {
      readonly kind: "document_highlight";
      readonly documentId: string;
      readonly highlightId: string;
      readonly href: `/document/${string}`;
      readonly warning?: "snapshot_evicted" | undefined;
    }
  | {
      readonly kind: "standalone_highlight";
      readonly highlightId: string;
      readonly href: "/highlights";
      readonly convertedFromDocumentId: string | null;
    }
  | {
      readonly kind: "unavailable";
      readonly reason:
        | "deleted"
        | "document_deleted"
        | "document_missing"
        | "not_found"
        | "unauthorized";
      readonly message: string;
    };

export type HighlightActionResolveError =
  | { readonly kind: "unauthorized"; readonly message: string }
  | { readonly kind: "invalid_input"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

export type HighlightActionApplyError =
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "storage_error"; readonly message: string }
  | {
      readonly kind: "share_error";
      readonly message: string;
      readonly cleanedUp?: boolean | undefined;
      readonly cleanupError?: string | undefined;
    }
  | { readonly kind: "transport_error"; readonly message: string };

interface ResolvedHighlightTarget {
  readonly id: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly sourceTitle: string | null;
  readonly author: string | null;
  readonly url: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly syncSeq: number;
  readonly updatedAt: string | null;
  readonly isLocalDraft: boolean;
  readonly pendingCreateOpId: string | null;
  readonly pendingHighlightId: string | null;
  readonly resolvedViaDeduplicatedDraftAlias: boolean;
  readonly awaitingServerRevision: boolean;
}

export type HighlightActionPlan =
  | {
      readonly kind: "update_document_highlight";
      readonly spaceId: string;
      readonly clientOpId: string;
      readonly target: ResolvedHighlightTarget;
      readonly patch: HighlightUpdatePatch;
      readonly expectedBaseSyncSeq?: number | undefined;
      readonly expectedBaseUpdatedAt?: string | undefined;
    }
  | {
      readonly kind: "update_standalone_highlight";
      readonly spaceId: string;
      readonly clientOpId: string;
      readonly target: ResolvedHighlightTarget;
      readonly patch: HighlightUpdatePatch;
      readonly expectedBaseSyncSeq?: number | undefined;
      readonly expectedBaseUpdatedAt?: string | undefined;
    }
  | {
      readonly kind: "delete_highlight";
      readonly spaceId: string;
      readonly clientOpId: string;
      readonly target: ResolvedHighlightTarget;
    }
  | {
      readonly kind: "undo_delete_highlight";
      readonly spaceId: string;
      readonly outboxOpId: string;
      readonly highlightId: string;
    }
  | {
      readonly kind: "assign_project";
      readonly spaceId: string;
      readonly clientOpId: string;
      readonly target: ResolvedHighlightTarget;
      readonly projectId: string;
      readonly mode: "add" | "remove";
    }
  | {
      readonly kind: "set_enrolment";
      readonly spaceId: string;
      readonly clientOpId: string;
      readonly target: ResolvedHighlightTarget;
      readonly status: LearningEnrolmentStatus;
      readonly enrolmentId?: string | null | undefined;
      readonly baseSyncSeq?: number | undefined;
      readonly baseUpdatedAt?: string | undefined;
    }
  | {
      readonly kind: "copy_attributed";
      readonly spaceId: string;
      readonly highlightId: string;
      readonly attribution: HighlightAttributionInput;
    }
  | {
      readonly kind: "share_text";
      readonly spaceId: string;
      readonly highlightId: string;
      readonly requestId?: string | undefined;
      readonly attribution: HighlightAttributionInput;
    }
  | {
      readonly kind: "share_card";
      readonly spaceId: string;
      readonly highlightId: string;
      readonly requestId?: string | undefined;
      readonly attribution: HighlightAttributionInput;
    }
  | {
      readonly kind: "open_context";
      readonly spaceId: string;
      readonly highlightId: string;
      readonly resolution: HighlightContextLinkResolution;
    };

export type HighlightSessionChanged =
  | {
      readonly kind: "updated";
      readonly highlightId: string;
      readonly clientOpId: string;
      readonly dependsOnOpId: string | null;
    }
  | {
      readonly kind: "deleted";
      readonly highlightId: string;
      readonly clientOpId: string;
      readonly undoable: boolean;
    }
  | {
      readonly kind: "delete_undone";
      readonly highlightId: string;
      readonly outboxOpId: string;
    }
  | {
      readonly kind: "project_membership_updated";
      readonly highlightId: string;
      readonly projectId: string;
      readonly mode: "add" | "remove";
      readonly clientOpId: string;
      readonly dependsOnOpId: string | null;
    }
  | {
      readonly kind: "enrolment_updated";
      readonly highlightId: string;
      readonly status: LearningEnrolmentStatus;
      readonly clientOpId: string;
      readonly dependsOnOpId: string | null;
    }
  | {
      readonly kind: "shared";
      readonly highlightId: string;
      readonly outcome: HighlightShareOutcome;
    }
  | {
      readonly kind: "context_resolved";
      readonly highlightId: string;
      readonly resolution: HighlightContextLinkResolution;
    };

export interface MobileHighlightSession {
  readonly spaceId: string;
  readonly highlightId: string;
  readonly event: HighlightSessionChanged;
}

function hasAnyPatchField(patch: HighlightUpdatePatch): boolean {
  return (
    patch.text !== undefined ||
    patch.note !== undefined ||
    patch.color !== undefined ||
    patch.chapter !== undefined ||
    patch.isFavorite !== undefined
  );
}

const DraftHighlightUpdateOverlaySchema = z.object({
  id: z.string().min(1),
  text: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  chapter: z.string().nullable().optional(),
});

const DraftHighlightDeleteOverlaySchema = z.object({
  id: z.string().min(1),
});

const DraftProjectDeleteOverlaySchema = z.object({
  id: z.string().min(1),
});

function readQueuedDeletedProjectIds(
  store: LocalSpaceStore,
  spaceId: string,
): ReadonlySet<string> {
  const deleted = new Set<string>();
  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    if (item.kind !== "project.delete") {
      continue;
    }
    try {
      const parsed = DraftProjectDeleteOverlaySchema.safeParse(
        JSON.parse(item.payload_json),
      );
      if (parsed.success) {
        deleted.add(parsed.data.id);
      }
    } catch {}
  }
  return deleted;
}

export function listAssignableProjectsForHighlight(
  store: LocalSpaceStore,
  spaceId: string,
) {
  const deletedProjects = new Set(store.listDeletedProjectIds(spaceId));
  const queuedDeletedProjects = readQueuedDeletedProjectIds(store, spaceId);
  return store
    .listProjects()
    .filter(
      (project) =>
        project.status === "active" &&
        !deletedProjects.has(project.id) &&
        !queuedDeletedProjects.has(project.id),
    );
}

function readQueuedHighlightState(
  store: LocalSpaceStore,
  spaceId: string,
): {
  readonly queuedCreatesById: ReadonlyMap<
    string,
    {
      readonly item: OutboxItem;
      readonly documentId: string | null;
      readonly text: string;
      readonly note: string | null;
      readonly color: string | null;
      readonly locationStart: string | null;
      readonly attributedTo: string | null;
      readonly attributedWork: string | null;
      readonly attributedUrl: string | null;
      readonly attributedLocator: string | null;
    }
  >;
  readonly queuedUpdatesById: ReadonlyMap<
    string,
    {
      readonly text?: string | undefined;
      readonly note?: string | null | undefined;
      readonly color?: string | null | undefined;
      readonly chapter?: string | null | undefined;
    }
  >;
  readonly queuedDeletedIds: ReadonlySet<string>;
  readonly queuedDeletedDocIds: ReadonlySet<string>;
} {
  const queuedCreatesById = new Map<
    string,
    {
      readonly item: OutboxItem;
      readonly documentId: string | null;
      readonly text: string;
      readonly note: string | null;
      readonly color: string | null;
      readonly locationStart: string | null;
      readonly attributedTo: string | null;
      readonly attributedWork: string | null;
      readonly attributedUrl: string | null;
      readonly attributedLocator: string | null;
    }
  >();
  const queuedUpdatesById = new Map<
    string,
    {
      readonly text?: string | undefined;
      readonly note?: string | null | undefined;
      readonly color?: string | null | undefined;
      readonly chapter?: string | null | undefined;
    }
  >();
  const queuedDeletedIds = new Set<string>();
  const queuedDeletedDocIds = new Set<string>();

  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    let raw: unknown;
    try {
      raw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }
    if (item.kind === "highlight.create") {
      const parsed = HighlightCreateSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      const draftId = item.pending_highlight_id ?? item.id;
      const entry = {
        item,
        documentId: parsed.data.documentId,
        text: parsed.data.text,
        note: parsed.data.note ?? null,
        color: parsed.data.color ?? "yellow",
        locationStart: parsed.data.locationStart ?? null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      };
      queuedCreatesById.set(draftId, entry);
      if (draftId !== item.id) {
        queuedCreatesById.set(item.id, entry);
      }
      continue;
    }
    if (item.kind === "highlight.standalone.create") {
      const parsed = StandaloneHighlightCreateSyncOpSchema.safeParse(raw);
      if (!parsed.success) continue;
      const draftId = item.pending_highlight_id ?? item.id;
      const entry = {
        item,
        documentId: null,
        text: parsed.data.text,
        note: parsed.data.note ?? null,
        color: parsed.data.color ?? "yellow",
        locationStart: null,
        attributedTo: parsed.data.attributedTo ?? null,
        attributedWork: parsed.data.attributedWork ?? null,
        attributedUrl: parsed.data.attributedUrl ?? null,
        attributedLocator: parsed.data.attributedLocator ?? null,
      };
      queuedCreatesById.set(draftId, entry);
      if (draftId !== item.id) {
        queuedCreatesById.set(item.id, entry);
      }
      continue;
    }
    if (item.kind === "highlight.update") {
      const parsed = DraftHighlightUpdateOverlaySchema.safeParse(raw);
      if (!parsed.success) continue;
      const targetId = item.pending_highlight_id ?? parsed.data.id;
      const prev =
        queuedUpdatesById.get(parsed.data.id) ??
        queuedUpdatesById.get(targetId) ??
        {};
      const next = {
        ...prev,
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
        ...(parsed.data.color !== undefined
          ? { color: parsed.data.color }
          : {}),
        ...(parsed.data.chapter !== undefined
          ? { chapter: parsed.data.chapter }
          : {}),
      };
      queuedUpdatesById.set(parsed.data.id, next);
      if (targetId !== parsed.data.id) {
        queuedUpdatesById.set(targetId, next);
      }
      continue;
    }
    if (item.kind === "highlight.standalone.update") {
      const parsed = DraftHighlightUpdateOverlaySchema.safeParse(raw);
      if (!parsed.success) continue;
      const targetId = item.pending_highlight_id ?? parsed.data.id;
      const prev =
        queuedUpdatesById.get(parsed.data.id) ??
        queuedUpdatesById.get(targetId) ??
        {};
      const next = {
        ...prev,
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
        ...(parsed.data.color !== undefined
          ? { color: parsed.data.color }
          : {}),
      };
      queuedUpdatesById.set(parsed.data.id, next);
      if (targetId !== parsed.data.id) {
        queuedUpdatesById.set(targetId, next);
      }
      continue;
    }
    if (item.kind === "highlight.delete") {
      const parsed = DraftHighlightDeleteOverlaySchema.safeParse(raw);
      if (parsed.success) {
        queuedDeletedIds.add(parsed.data.id);
      }
      if (item.pending_highlight_id !== null) {
        queuedDeletedIds.add(item.pending_highlight_id);
      }
      continue;
    }
    if (item.kind === "document.delete") {
      if (
        typeof raw === "object" &&
        raw !== null &&
        "documentId" in raw &&
        typeof raw.documentId === "string"
      ) {
        queuedDeletedDocIds.add(raw.documentId);
      }
    }
  }

  return {
    queuedCreatesById,
    queuedUpdatesById,
    queuedDeletedIds,
    queuedDeletedDocIds,
  };
}

function resolveHighlightTargetInStore(
  store: LocalSpaceStore,
  spaceId: string,
  rawHighlightId: string,
): ResolvedHighlightTarget | "deleted" | "not_found" {
  const trimmedId = rawHighlightId.trim();
  if (trimmedId.length === 0) return "not_found";
  const aliasedId = store.resolveCreatedHighlightId(spaceId, trimmedId);
  const resolvedId = aliasedId ?? trimmedId;
  const resolvedViaDeduplicatedDraftAlias =
    aliasedId !== null &&
    aliasedId !== trimmedId &&
    store.isCreatedHighlightDeduplicated(spaceId, trimmedId);
  const queued = readQueuedHighlightState(store, spaceId);
  if (
    queued.queuedDeletedIds.has(trimmedId) ||
    queued.queuedDeletedIds.has(resolvedId)
  ) {
    return "deleted";
  }

  const synced = store.getHighlightById(resolvedId, spaceId);
  if (synced !== null) {
    const patch = queued.queuedUpdatesById.get(synced.id);
    const doc =
      synced.document_id !== null
        ? store.getDocumentById(synced.document_id)
        : null;
    return {
      id: synced.id,
      documentId: synced.document_id,
      text: patch?.text ?? synced.text,
      note: patch?.note !== undefined ? patch.note : synced.note,
      color: patch?.color !== undefined ? patch.color : synced.color,
      locationStart:
        patch?.chapter !== undefined
          ? patch.chapter
          : (synced.location_start ?? synced.attributed_locator),
      sourceTitle: doc?.title ?? synced.attributed_work ?? null,
      author: doc?.author ?? synced.attributed_to ?? null,
      url: doc?.canonical_url ?? synced.attributed_url ?? null,
      convertedFromDocumentId: synced.converted_from_document_id,
      syncSeq: synced.sync_seq,
      updatedAt: synced.updated_at.length > 0 ? synced.updated_at : null,
      isLocalDraft: false,
      pendingCreateOpId: null,
      pendingHighlightId: null,
      resolvedViaDeduplicatedDraftAlias,
      awaitingServerRevision: synced.sync_seq === 0 && synced.sync_xid === 0,
    };
  }

  const draft =
    queued.queuedCreatesById.get(trimmedId) ??
    queued.queuedCreatesById.get(resolvedId);
  if (draft !== undefined) {
    const draftId = draft.item.pending_highlight_id ?? draft.item.id;
    const patch =
      queued.queuedUpdatesById.get(draftId) ??
      queued.queuedUpdatesById.get(draft.item.id);
    const doc =
      draft.documentId !== null
        ? store.getDocumentById(draft.documentId)
        : null;
    return {
      id: draftId,
      documentId: draft.documentId,
      text: patch?.text ?? draft.text,
      note: patch?.note !== undefined ? patch.note : draft.note,
      color: patch?.color !== undefined ? patch.color : draft.color,
      locationStart:
        patch?.chapter !== undefined
          ? patch.chapter
          : (draft.locationStart ?? draft.attributedLocator),
      sourceTitle: doc?.title ?? draft.attributedWork ?? null,
      author: doc?.author ?? draft.attributedTo ?? null,
      url: doc?.canonical_url ?? draft.attributedUrl ?? null,
      convertedFromDocumentId: null,
      syncSeq: 0,
      updatedAt: null,
      isLocalDraft: true,
      pendingCreateOpId: draft.item.id,
      pendingHighlightId: draftId,
      resolvedViaDeduplicatedDraftAlias: false,
      awaitingServerRevision: false,
    };
  }

  const presence = store.getHighlightDocumentPresence(
    resolvedId,
    "__check__",
    spaceId,
  );
  if (presence === "deleted") {
    return "deleted";
  }
  return "not_found";
}

function buildAttribution(
  target: ResolvedHighlightTarget,
): HighlightAttributionInput {
  return {
    text: target.text,
    note: target.note,
    sourceTitle: target.sourceTitle,
    author: target.author,
    locator: target.locationStart,
    url: target.url,
  };
}

export function verifyHighlightContextLink(
  env: HighlightActionEnv,
  params: {
    readonly highlightId: string;
    readonly expectedDocumentId?: string | null | undefined;
  },
): HighlightContextLinkResolution {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= env.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: env.sessionUserId,
    getStore: getStoreOnce,
    ...(env.verification !== undefined
      ? { verification: env.verification }
      : {}),
    ...(env.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: env.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return {
      kind: "unavailable",
      reason: "unauthorized",
      message: "Sign in to open this Highlight.",
    };
  }
  const store = getStoreOnce();
  return store.readSnapshot(() => {
    const resolved = resolveHighlightTargetInStore(
      store,
      spaceId,
      params.highlightId,
    );
    if (resolved === "deleted") {
      return {
        kind: "unavailable",
        reason: "deleted",
        message: "This Highlight was deleted.",
      };
    }
    if (resolved === "not_found") {
      return {
        kind: "unavailable",
        reason: "not_found",
        message: "This Highlight is no longer available in this Space.",
      };
    }
    if (resolved.documentId === null) {
      return {
        kind: "standalone_highlight",
        highlightId: resolved.id,
        href: "/highlights",
        convertedFromDocumentId: resolved.convertedFromDocumentId,
      };
    }
    const expectedDocId = params.expectedDocumentId ?? null;
    if (expectedDocId !== null && expectedDocId !== resolved.documentId) {
      return {
        kind: "unavailable",
        reason: "not_found",
        message: "This Highlight no longer belongs to that Document.",
      };
    }
    const queued = readQueuedHighlightState(store, spaceId);
    if (queued.queuedDeletedDocIds.has(resolved.documentId)) {
      return {
        kind: "unavailable",
        reason: "document_deleted",
        message: "The source Document was deleted.",
      };
    }
    const doc = store.getDocumentById(resolved.documentId);
    if (doc === null) {
      return {
        kind: "unavailable",
        reason: "document_missing",
        message: "The source Document is no longer available.",
      };
    }
    const downloadState =
      doc.download_state ?? store.getDocumentDownloadState(doc.id);
    return {
      kind: "document_highlight",
      documentId: doc.id,
      highlightId: resolved.id,
      href: `/document/${doc.id}`,
      ...(downloadState === "evicted" || downloadState === "not_downloaded"
        ? { warning: "snapshot_evicted" as const }
        : {}),
    };
  });
}

function matchesPendingDelete(
  row: OutboxItem,
  spaceId: string,
  highlightId: string,
) {
  if (row.space_id !== spaceId) return false;
  const action = removalFromOutbox(row);
  if (action?.kind === "delete_highlight")
    return action.highlightId === highlightId;
  if (row.kind !== "highlight.delete") return false;
  try {
    const parsed = DraftHighlightDeleteOverlaySchema.safeParse(
      JSON.parse(row.payload_json),
    );
    return (
      parsed.success &&
      (parsed.data.id === highlightId ||
        row.pending_highlight_id === highlightId)
    );
  } catch {
    return false;
  }
}

export function resolveHighlightAction(
  env: HighlightActionEnv,
  intent: HighlightActionIntent,
): Result<HighlightActionPlan, HighlightActionResolveError> {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= env.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: env.sessionUserId,
    getStore: getStoreOnce,
    ...(env.verification !== undefined
      ? { verification: env.verification }
      : {}),
    ...(env.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: env.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return {
      ok: false,
      error: {
        kind: "unauthorized",
        message: "Sign in to manage Highlights in this Space.",
      },
    };
  }
  const store = getStoreOnce();

  if (intent.kind === "open_context") {
    const resolution = verifyHighlightContextLink(env, {
      highlightId: intent.highlightId,
      expectedDocumentId: intent.expectedDocumentId,
    });
    return {
      ok: true,
      value: {
        kind: "open_context",
        spaceId,
        highlightId: intent.highlightId,
        resolution,
      },
    };
  }

  if (intent.kind === "undo_delete") {
    if (intent.outboxOpId.trim().length === 0) {
      return {
        ok: false,
        error: {
          kind: "invalid_input",
          message: "Missing delete operation ID to undo.",
        },
      };
    }
    const existing = store.getOutboxItem(intent.outboxOpId);
    if (
      existing === null ||
      !matchesPendingDelete(existing, spaceId, intent.highlightId)
    ) {
      return {
        ok: false,
        error: {
          kind: "not_found",
          message: "Delete operation is no longer pending.",
        },
      };
    }
    return {
      ok: true,
      value: {
        kind: "undo_delete_highlight",
        spaceId,
        outboxOpId: intent.outboxOpId,
        highlightId: intent.highlightId,
      },
    };
  }

  return store.readSnapshot(() => {
    const target = resolveHighlightTargetInStore(
      store,
      spaceId,
      intent.highlightId,
    );
    if (target === "deleted" || target === "not_found") {
      return {
        ok: false,
        error: {
          kind: "not_found",
          message:
            target === "deleted"
              ? "This Highlight was deleted."
              : "Highlight not found in this Space.",
        },
      };
    }

    switch (intent.kind) {
      case "update": {
        if (!hasAnyPatchField(intent.patch)) {
          return {
            ok: false,
            error: {
              kind: "invalid_input",
              message: "At least one Highlight field must be changed.",
            },
          };
        }
        if (
          intent.patch.text !== undefined &&
          intent.patch.text.trim().length === 0
        ) {
          return {
            ok: false,
            error: {
              kind: "invalid_input",
              message: "Highlight text cannot be empty.",
            },
          };
        }
        const clientOpId = intent.clientOpId ?? createClientOpId();
        const baseOverride = {
          ...(intent.expectedBaseSyncSeq !== undefined
            ? { expectedBaseSyncSeq: intent.expectedBaseSyncSeq }
            : {}),
          ...(intent.expectedBaseUpdatedAt !== undefined
            ? { expectedBaseUpdatedAt: intent.expectedBaseUpdatedAt }
            : {}),
        };
        if (target.documentId === null) {
          return {
            ok: true,
            value: {
              kind: "update_standalone_highlight",
              spaceId,
              clientOpId,
              target,
              patch: intent.patch,
              ...baseOverride,
            },
          };
        }
        return {
          ok: true,
          value: {
            kind: "update_document_highlight",
            spaceId,
            clientOpId,
            target,
            patch: intent.patch,
            ...baseOverride,
          },
        };
      }
      case "delete": {
        if (target.resolvedViaDeduplicatedDraftAlias) {
          return {
            ok: false,
            error: {
              kind: "conflict",
              message:
                "This capture matched an existing Highlight. Open the synced Highlight to delete it.",
            },
          };
        }
        return {
          ok: true,
          value: {
            kind: "delete_highlight",
            spaceId,
            clientOpId: intent.clientOpId ?? createClientOpId(),
            target,
          },
        };
      }
      case "assign_project": {
        if (
          intent.mode === "remove" &&
          target.resolvedViaDeduplicatedDraftAlias
        ) {
          return {
            ok: false,
            error: {
              kind: "conflict",
              message:
                "This capture matched an existing Highlight. Open the synced Highlight to remove it from a Project.",
            },
          };
        }
        if (intent.projectId.trim().length === 0) {
          return {
            ok: false,
            error: {
              kind: "invalid_input",
              message: "Select a valid Project.",
            },
          };
        }
        const deletedProjects = new Set(store.listDeletedProjectIds(spaceId));
        const queuedDeletedProjects = readQueuedDeletedProjectIds(
          store,
          spaceId,
        );
        if (
          deletedProjects.has(intent.projectId) ||
          queuedDeletedProjects.has(intent.projectId)
        ) {
          return {
            ok: false,
            error: {
              kind: "not_found",
              message: "That Project was deleted.",
            },
          };
        }
        return {
          ok: true,
          value: {
            kind: "assign_project",
            spaceId,
            clientOpId: intent.clientOpId ?? createClientOpId(),
            target,
            projectId: intent.projectId,
            mode: intent.mode,
          },
        };
      }
      case "set_enrolment": {
        if (
          intent.status === "paused" &&
          target.resolvedViaDeduplicatedDraftAlias
        ) {
          return {
            ok: false,
            error: {
              kind: "conflict",
              message:
                "This capture matched an existing Highlight. Open the synced Highlight to pause Daily Review.",
            },
          };
        }
        const existing = latestHighlightEnrolments(store, spaceId).get(
          target.id,
        );
        const expected = intent.expectedEnrolment;
        if (
          expected !== undefined &&
          (expected === null
            ? existing !== undefined
            : !existing ||
              expected.id !== existing.id ||
              expected.space_id !== existing.space_id ||
              expected.sync_seq !== existing.sync_seq ||
              expected.sync_xid !== existing.sync_xid ||
              expected.updated_at !== existing.updated_at ||
              expected.sync_seq <= 0)
        ) {
          return {
            ok: false,
            error: {
              kind: "conflict",
              message: "Practice changed. Open the current Highlight again.",
            },
          };
        }
        return {
          ok: true,
          value: {
            kind: "set_enrolment",
            spaceId,
            clientOpId: intent.clientOpId ?? createClientOpId(),
            target,
            status: intent.status,
            ...(expected === null &&
            intent.status === "active" &&
            !target.isLocalDraft &&
            !target.awaitingServerRevision
              ? { enrolmentId: null }
              : existing !== undefined &&
                  (existing.sync_seq > 0 || existing.sync_xid > 0)
                ? {
                    ...(existing.sync_seq > 0
                      ? { enrolmentId: existing.id }
                      : {}),
                    baseSyncSeq: existing.sync_seq,
                    baseUpdatedAt: existing.updated_at,
                  }
                : {}),
          },
        };
      }
      case "copy_attributed":
        return {
          ok: true,
          value: {
            kind: "copy_attributed",
            spaceId,
            highlightId: target.id,
            attribution: buildAttribution(target),
          },
        };
      case "share_text":
        return {
          ok: true,
          value: {
            kind: "share_text",
            spaceId,
            highlightId: target.id,
            requestId: intent.requestId,
            attribution: buildAttribution(target),
          },
        };
      case "share_card":
        return {
          ok: true,
          value: {
            kind: "share_card",
            spaceId,
            highlightId: target.id,
            requestId: intent.requestId,
            attribution: buildAttribution(target),
          },
        };
      default: {
        const exhaustive: never = intent;
        return exhaustive;
      }
    }
  });
}

export async function applyHighlightAction(
  env: HighlightActionEnv,
  plan: HighlightActionPlan,
): Promise<Result<MobileHighlightSession, HighlightActionApplyError>> {
  const store = env.getStore();
  const createdAtIso = env.nowIso ? env.nowIso() : new Date().toISOString();
  if (
    resolveAuthorizedMobileSpaceId({
      sessionUserId: env.sessionUserId,
      getStore: () => store,
      ...(env.verification ? { verification: env.verification } : {}),
      ...(env.currentSyncEpoch !== undefined
        ? { currentSyncEpoch: env.currentSyncEpoch }
        : {}),
    }) !== plan.spaceId
  )
    return {
      ok: false,
      error: {
        kind: "conflict",
        message: "Open the original Space to continue.",
      },
    };

  switch (plan.kind) {
    case "update_document_highlight": {
      try {
        const dependsOnOpId = plan.target.pendingCreateOpId;
        const awaitingRevision =
          dependsOnOpId === null && plan.target.awaitingServerRevision;
        const pendingHighlightId = awaitingRevision
          ? plan.target.id
          : plan.target.pendingHighlightId;
        const useExpectedBase =
          !awaitingRevision &&
          dependsOnOpId === null &&
          plan.expectedBaseSyncSeq !== undefined &&
          plan.expectedBaseSyncSeq > 0;
        const baseSyncSeq = useExpectedBase
          ? plan.expectedBaseSyncSeq
          : plan.target.syncSeq;
        const baseUpdatedAt = useExpectedBase
          ? (plan.expectedBaseUpdatedAt ?? null)
          : plan.target.updatedAt;
        store.enqueueSyncOp(
          {
            clientOpId: plan.clientOpId,
            kind: "highlight.update",
            id: plan.target.id,
            baseSyncSeq,
            ...(!awaitingRevision && baseUpdatedAt !== null
              ? { baseUpdatedAt }
              : {}),
            ...(plan.patch.text !== undefined ? { text: plan.patch.text } : {}),
            ...(plan.patch.note !== undefined ? { note: plan.patch.note } : {}),
            ...(plan.patch.color !== undefined
              ? { color: plan.patch.color }
              : {}),
            ...(plan.patch.chapter !== undefined
              ? { chapter: plan.patch.chapter }
              : {}),
            ...(plan.patch.isFavorite !== undefined
              ? { isFavorite: plan.patch.isFavorite }
              : {}),
          },
          {
            spaceId: plan.spaceId,
            createdAtIso,
            ...(dependsOnOpId !== null ? { dependsOnOpId } : {}),
            ...(pendingHighlightId !== null ? { pendingHighlightId } : {}),
            ...(awaitingRevision ? { awaitingRevision: true } : {}),
          },
        );
        notifyMobileOutboxEnqueued();
        notifyMobileSpaceViewChange();
        return {
          ok: true,
          value: {
            spaceId: plan.spaceId,
            highlightId: plan.target.id,
            event: {
              kind: "updated",
              highlightId: plan.target.id,
              clientOpId: plan.clientOpId,
              dependsOnOpId,
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "storage_error",
            message:
              error instanceof Error
                ? error.message
                : "Could not queue Highlight edit.",
          },
        };
      }
    }

    case "update_standalone_highlight": {
      try {
        const dependsOnOpId = plan.target.pendingCreateOpId;
        const awaitingRevision =
          dependsOnOpId === null && plan.target.awaitingServerRevision;
        const pendingHighlightId = awaitingRevision
          ? plan.target.id
          : plan.target.pendingHighlightId;
        const useExpectedBase =
          !awaitingRevision &&
          dependsOnOpId === null &&
          plan.expectedBaseSyncSeq !== undefined &&
          plan.expectedBaseSyncSeq > 0;
        const baseSyncSeq = useExpectedBase
          ? plan.expectedBaseSyncSeq
          : plan.target.syncSeq;
        const baseUpdatedAt = useExpectedBase
          ? (plan.expectedBaseUpdatedAt ?? null)
          : plan.target.updatedAt;
        store.enqueueSyncOp(
          {
            clientOpId: plan.clientOpId,
            kind: "highlight.standalone.update",
            id: plan.target.id,
            baseSyncSeq,
            ...(!awaitingRevision && baseUpdatedAt !== null
              ? { baseUpdatedAt }
              : {}),
            ...(plan.patch.text !== undefined ? { text: plan.patch.text } : {}),
            ...(plan.patch.note !== undefined ? { note: plan.patch.note } : {}),
            ...(plan.patch.color !== undefined
              ? { color: plan.patch.color }
              : {}),
          },
          {
            spaceId: plan.spaceId,
            createdAtIso,
            ...(dependsOnOpId !== null ? { dependsOnOpId } : {}),
            ...(pendingHighlightId !== null ? { pendingHighlightId } : {}),
            ...(awaitingRevision ? { awaitingRevision: true } : {}),
          },
        );
        notifyMobileOutboxEnqueued();
        notifyMobileSpaceViewChange();
        return {
          ok: true,
          value: {
            spaceId: plan.spaceId,
            highlightId: plan.target.id,
            event: {
              kind: "updated",
              highlightId: plan.target.id,
              clientOpId: plan.clientOpId,
              dependsOnOpId,
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "storage_error",
            message:
              error instanceof Error
                ? error.message
                : "Could not queue Standalone Highlight edit.",
          },
        };
      }
    }

    case "delete_highlight": {
      try {
        const dependsOnOpId = plan.target.pendingCreateOpId;
        store.enqueueSyncOp(
          {
            clientOpId: plan.clientOpId,
            kind: "highlight.delete",
            id: plan.target.id,
            ...(plan.target.syncSeq > 0
              ? {
                  origin: {
                    documentId: plan.target.documentId,
                    convertedFromDocumentId:
                      plan.target.convertedFromDocumentId,
                  },
                  baseSyncSeq: plan.target.syncSeq,
                }
              : {}),
          },
          {
            spaceId: plan.spaceId,
            createdAtIso,
            ...(dependsOnOpId !== null ? { dependsOnOpId } : {}),
            ...(plan.target.pendingHighlightId !== null
              ? { pendingHighlightId: plan.target.pendingHighlightId }
              : {}),
          },
        );
        notifyMobileOutboxEnqueued();
        notifyMobileSpaceViewChange();
        return {
          ok: true,
          value: {
            spaceId: plan.spaceId,
            highlightId: plan.target.id,
            event: {
              kind: "deleted",
              highlightId: plan.target.id,
              clientOpId: plan.clientOpId,
              undoable: true,
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "storage_error",
            message:
              error instanceof Error
                ? error.message
                : "Could not queue Highlight delete.",
          },
        };
      }
    }

    case "undo_delete_highlight": {
      const existing = store.getOutboxItem(plan.outboxOpId);
      if (
        existing === null ||
        !matchesPendingDelete(existing, plan.spaceId, plan.highlightId) ||
        existing.status !== "queued" ||
        existing.dispatched !== 0 ||
        existing.attempt_count !== 0 ||
        store.isOutboxInFlight(existing.id)
      ) {
        return {
          ok: false,
          error: {
            kind: "conflict",
            message: "Delete has already synced and cannot be undone.",
          },
        };
      }
      store.discard(plan.outboxOpId);
      notifyMobileSpaceViewChange();
      return {
        ok: true,
        value: {
          spaceId: plan.spaceId,
          highlightId: plan.highlightId,
          event: {
            kind: "delete_undone",
            highlightId: plan.highlightId,
            outboxOpId: plan.outboxOpId,
          },
        },
      };
    }

    case "assign_project": {
      try {
        const dependsOnOpId = plan.target.pendingCreateOpId;
        store.enqueueSyncOp(
          {
            clientOpId: plan.clientOpId,
            kind:
              plan.mode === "add"
                ? "project.items.add"
                : "project.items.remove",
            projectId: plan.projectId,
            items: [{ kind: "highlight", highlightId: plan.target.id }],
          },
          {
            spaceId: plan.spaceId,
            createdAtIso,
            ...(dependsOnOpId !== null ? { dependsOnOpId } : {}),
            ...(plan.target.pendingHighlightId !== null
              ? { pendingHighlightId: plan.target.pendingHighlightId }
              : {}),
          },
        );
        notifyMobileOutboxEnqueued();
        notifyMobileSpaceViewChange();
        return {
          ok: true,
          value: {
            spaceId: plan.spaceId,
            highlightId: plan.target.id,
            event: {
              kind: "project_membership_updated",
              highlightId: plan.target.id,
              projectId: plan.projectId,
              mode: plan.mode,
              clientOpId: plan.clientOpId,
              dependsOnOpId,
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "storage_error",
            message:
              error instanceof Error
                ? error.message
                : "Could not update Project membership.",
          },
        };
      }
    }

    case "set_enrolment": {
      try {
        const dependsOnOpId = plan.target.pendingCreateOpId;
        store.enqueueSyncOp(
          {
            clientOpId: plan.clientOpId,
            kind: "learning.enrolment.set",
            subject: { kind: "highlight", highlightId: plan.target.id },
            status: plan.status,
            ...(plan.enrolmentId !== undefined
              ? { enrolmentId: plan.enrolmentId }
              : {}),
            ...(plan.baseSyncSeq !== undefined
              ? { baseSyncSeq: plan.baseSyncSeq }
              : {}),
            ...(plan.baseUpdatedAt !== undefined
              ? { baseUpdatedAt: plan.baseUpdatedAt }
              : {}),
          },
          {
            spaceId: plan.spaceId,
            createdAtIso,
            ...(dependsOnOpId !== null ? { dependsOnOpId } : {}),
            ...(plan.target.pendingHighlightId !== null
              ? { pendingHighlightId: plan.target.pendingHighlightId }
              : {}),
          },
        );
        notifyMobileOutboxEnqueued();
        notifyMobileSpaceViewChange();
        return {
          ok: true,
          value: {
            spaceId: plan.spaceId,
            highlightId: plan.target.id,
            event: {
              kind: "enrolment_updated",
              highlightId: plan.target.id,
              status: plan.status,
              clientOpId: plan.clientOpId,
              dependsOnOpId,
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "storage_error",
            message:
              error instanceof Error
                ? error.message
                : "Could not update Daily Review enrolment.",
          },
        };
      }
    }

    case "copy_attributed": {
      const outcome = await copyAttributedHighlight(
        plan.attribution,
        env.shareRuntime,
      );
      if (outcome.kind === "error") {
        return {
          ok: false,
          error: {
            kind: "share_error",
            message: outcome.message,
            cleanedUp: outcome.cleanedUp,
            ...(outcome.cleanupError !== undefined
              ? { cleanupError: outcome.cleanupError }
              : {}),
          },
        };
      }
      return {
        ok: true,
        value: {
          spaceId: plan.spaceId,
          highlightId: plan.highlightId,
          event: { kind: "shared", highlightId: plan.highlightId, outcome },
        },
      };
    }

    case "share_text": {
      const outcome = await shareAttributedHighlightText(plan.attribution, {
        requestId: plan.requestId,
        guard: env.shareGuard,
        runtime: env.shareRuntime,
      });
      if (outcome.kind === "error") {
        return {
          ok: false,
          error: {
            kind: "share_error",
            message: outcome.message,
            cleanedUp: outcome.cleanedUp,
            ...(outcome.cleanupError !== undefined
              ? { cleanupError: outcome.cleanupError }
              : {}),
          },
        };
      }
      return {
        ok: true,
        value: {
          spaceId: plan.spaceId,
          highlightId: plan.highlightId,
          event: { kind: "shared", highlightId: plan.highlightId, outcome },
        },
      };
    }

    case "share_card": {
      const outcome = await shareHighlightCardPng(plan.attribution, {
        viewRef: env.cardViewRef ?? null,
        requestId: plan.requestId,
        guard: env.shareGuard,
        runtime: env.shareRuntime,
      });
      if (outcome.kind === "error") {
        return {
          ok: false,
          error: {
            kind: "share_error",
            message: outcome.message,
            cleanedUp: outcome.cleanedUp,
            ...(outcome.cleanupError !== undefined
              ? { cleanupError: outcome.cleanupError }
              : {}),
          },
        };
      }
      return {
        ok: true,
        value: {
          spaceId: plan.spaceId,
          highlightId: plan.highlightId,
          event: { kind: "shared", highlightId: plan.highlightId, outcome },
        },
      };
    }

    case "open_context":
      return {
        ok: true,
        value: {
          spaceId: plan.spaceId,
          highlightId: plan.highlightId,
          event: {
            kind: "context_resolved",
            highlightId: plan.highlightId,
            resolution: plan.resolution,
          },
        },
      };

    default: {
      const exhaustive: never = plan;
      return exhaustive;
    }
  }
}

export interface HighlightEditRevisionAnchor {
  readonly syncSeq: number;
  readonly updatedAt?: string | undefined;
}

export interface HighlightEditSessionBase {
  readonly openedHighlightId: string;
  readonly openedAsDraft: boolean;
  readonly openedAwaitingRevision: boolean;
  readonly openedPendingUpdateOpId: string | null;
  readonly initialNote: string;
  readonly initialBase: HighlightEditRevisionAnchor | null;
}

export type HighlightEditSaveBaseResolution =
  | {
      readonly kind: "ok";
      readonly expectedBase: HighlightEditRevisionAnchor | null;
    }
  | {
      readonly kind: "conflict";
      readonly message: string;
    };

const OutboxHighlightUpdatePayloadSchema = z.object({
  id: z.string().min(1),
  note: z.string().nullable().optional(),
  baseSyncSeq: z.number().int().nonnegative().optional(),
  baseUpdatedAt: z.string().optional(),
});

export const HIGHLIGHT_REMOTE_CONFLICT_NOTICE =
  "Highlight changed on another device. Reopen Edit to review the latest note.";

export function normalizeComparableHighlightNote(
  note: string | null | undefined,
): string {
  return note !== null && note !== undefined && note.trim().length > 0
    ? note
    : "";
}

export function captureHighlightEditSessionBase(
  store: LocalSpaceStore,
  highlightId: string,
  initialNoteRaw: string | null | undefined,
): HighlightEditSessionBase {
  const initialNote = normalizeComparableHighlightNote(initialNoteRaw);
  const spaceId = store.getActiveSpaceId();
  const resolvedId =
    spaceId !== null
      ? (store.resolveCreatedHighlightId(spaceId, highlightId) ?? highlightId)
      : highlightId;
  const current =
    spaceId !== null
      ? store.getHighlightById(resolvedId, spaceId)
      : store.getHighlightById(resolvedId);

  let openedPendingUpdateOpId: string | null = null;
  let earliestPendingNoteBase: HighlightEditRevisionAnchor | null = null;
  if (spaceId !== null) {
    for (const row of store.listOutbox({ spaceId, status: "queued" })) {
      if (
        row.kind !== "highlight.update" &&
        row.kind !== "highlight.standalone.update"
      ) {
        continue;
      }
      let parsedPayload: z.infer<
        typeof OutboxHighlightUpdatePayloadSchema
      > | null = null;
      try {
        const parsed = OutboxHighlightUpdatePayloadSchema.safeParse(
          JSON.parse(row.payload_json),
        );
        if (parsed.success) {
          parsedPayload = parsed.data;
        }
      } catch {}
      const matches =
        row.pending_highlight_id === highlightId ||
        row.pending_highlight_id === resolvedId ||
        row.depends_on_op_id === highlightId ||
        (parsedPayload !== null &&
          (parsedPayload.id === highlightId ||
            parsedPayload.id === resolvedId));
      if (!matches) {
        continue;
      }
      openedPendingUpdateOpId = row.id;
      if (
        parsedPayload !== null &&
        parsedPayload.note !== undefined &&
        parsedPayload.baseSyncSeq !== undefined &&
        parsedPayload.baseSyncSeq > 0 &&
        (earliestPendingNoteBase === null ||
          parsedPayload.baseSyncSeq < earliestPendingNoteBase.syncSeq)
      ) {
        earliestPendingNoteBase = {
          syncSeq: parsedPayload.baseSyncSeq,
          ...(parsedPayload.baseUpdatedAt !== undefined &&
          parsedPayload.baseUpdatedAt.length > 0
            ? { updatedAt: parsedPayload.baseUpdatedAt }
            : {}),
        };
      }
    }
  }

  let initialBase: HighlightEditRevisionAnchor | null = null;
  let openedAsDraft = false;
  let openedAwaitingRevision = false;
  if (current === null) {
    openedAsDraft = true;
  } else if (current.sync_seq > 0) {
    initialBase = {
      syncSeq: current.sync_seq,
      ...(current.updated_at.length > 0
        ? { updatedAt: current.updated_at }
        : {}),
    };
  } else if (current.sync_xid === 0) {
    openedAwaitingRevision = true;
  }

  if (
    earliestPendingNoteBase !== null &&
    (initialBase === null ||
      earliestPendingNoteBase.syncSeq < initialBase.syncSeq)
  ) {
    initialBase = earliestPendingNoteBase;
  }

  return {
    openedHighlightId: highlightId,
    openedAsDraft,
    openedAwaitingRevision,
    openedPendingUpdateOpId,
    initialNote,
    initialBase,
  };
}

export function resolveHighlightEditSaveBase(
  store: LocalSpaceStore,
  currentHighlightId: string,
  session: HighlightEditSessionBase,
): HighlightEditSaveBaseResolution {
  const spaceId = store.getActiveSpaceId();
  if (spaceId === null) {
    return { kind: "ok", expectedBase: session.initialBase };
  }
  const resolvedId =
    store.resolveCreatedHighlightId(spaceId, currentHighlightId) ??
    store.resolveCreatedHighlightId(spaceId, session.openedHighlightId) ??
    currentHighlightId;
  const current = store.getHighlightById(resolvedId, spaceId);

  if (session.openedPendingUpdateOpId !== null) {
    const ackOp = store.resolveAcknowledgedHighlightOpRevision(
      spaceId,
      session.openedPendingUpdateOpId,
    );
    if (ackOp !== null && ackOp.syncSeq > 0) {
      if (
        ackOp.note !== undefined &&
        normalizeComparableHighlightNote(ackOp.note) !== session.initialNote
      ) {
        return {
          kind: "conflict",
          message: HIGHLIGHT_REMOTE_CONFLICT_NOTICE,
        };
      }
      return {
        kind: "ok",
        expectedBase: {
          syncSeq: ackOp.syncSeq,
          ...(ackOp.updatedAt !== null && ackOp.updatedAt.length > 0
            ? { updatedAt: ackOp.updatedAt }
            : {}),
        },
      };
    }
    const stillQueued = store.getOutboxItem(session.openedPendingUpdateOpId);
    if (stillQueued !== null && stillQueued.status === "queued") {
      if (session.initialBase !== null) {
        return { kind: "ok", expectedBase: session.initialBase };
      }
      if (session.openedAsDraft) {
        const createdRev = store.resolveCreatedHighlightRevision(
          spaceId,
          session.openedHighlightId,
        );
        if (
          createdRev !== null &&
          createdRev.hasAuthoritativeRevision &&
          createdRev.syncSeq > 0
        ) {
          if (
            normalizeComparableHighlightNote(createdRev.note) !==
            session.initialNote
          ) {
            return {
              kind: "conflict",
              message: HIGHLIGHT_REMOTE_CONFLICT_NOTICE,
            };
          }
          return {
            kind: "ok",
            expectedBase: {
              syncSeq: createdRev.syncSeq,
              ...(createdRev.updatedAt !== null &&
              createdRev.updatedAt.length > 0
                ? { updatedAt: createdRev.updatedAt }
                : {}),
            },
          };
        }
      }
      return { kind: "ok", expectedBase: null };
    }
  }

  if (session.initialBase !== null) {
    return { kind: "ok", expectedBase: session.initialBase };
  }

  if (session.openedAsDraft) {
    const createdRev = store.resolveCreatedHighlightRevision(
      spaceId,
      session.openedHighlightId,
    );
    if (createdRev === null) {
      return { kind: "ok", expectedBase: null };
    }
    if (createdRev.hasAuthoritativeRevision && createdRev.syncSeq > 0) {
      if (
        normalizeComparableHighlightNote(createdRev.note) !==
        session.initialNote
      ) {
        return {
          kind: "conflict",
          message: HIGHLIGHT_REMOTE_CONFLICT_NOTICE,
        };
      }
      return {
        kind: "ok",
        expectedBase: {
          syncSeq: createdRev.syncSeq,
          ...(createdRev.updatedAt !== null && createdRev.updatedAt.length > 0
            ? { updatedAt: createdRev.updatedAt }
            : {}),
        },
      };
    }
    if (
      current !== null &&
      (current.sync_seq > 0 || current.sync_xid > 0) &&
      normalizeComparableHighlightNote(current.note) !== session.initialNote
    ) {
      return {
        kind: "conflict",
        message: HIGHLIGHT_REMOTE_CONFLICT_NOTICE,
      };
    }
    return { kind: "ok", expectedBase: null };
  }

  if (session.openedAwaitingRevision) {
    if (
      current !== null &&
      (current.sync_seq > 0 || current.sync_xid > 0) &&
      normalizeComparableHighlightNote(current.note) !== session.initialNote
    ) {
      return {
        kind: "conflict",
        message: HIGHLIGHT_REMOTE_CONFLICT_NOTICE,
      };
    }
    return { kind: "ok", expectedBase: null };
  }

  return { kind: "ok", expectedBase: null };
}

export async function highlightFlow(
  env: HighlightActionEnv,
  intent: HighlightActionIntent,
): Promise<
  Result<
    MobileHighlightSession,
    HighlightActionResolveError | HighlightActionApplyError
  >
> {
  const resolved = resolveHighlightAction(env, intent);
  if (!resolved.ok) {
    return resolved;
  }
  return applyHighlightAction(env, resolved.value);
}

export interface HighlightPromotionMapping {
  readonly draftId: string;
  readonly serverId: string;
  readonly deduplicated?: boolean | undefined;
}

export interface PromotedHighlightRowKeyResult {
  readonly rowKeys: Readonly<Record<string, string>>;
  readonly activeTransfers: readonly HighlightPromotionMapping[];
}

export function mergePromotedHighlightRowKeys(params: {
  readonly current: Readonly<Record<string, string>>;
  readonly previousIds: readonly string[];
  readonly nextIds: readonly string[];
  readonly promotions: readonly HighlightPromotionMapping[];
  readonly activeIds?: ReadonlySet<string> | undefined;
}): PromotedHighlightRowKeyResult {
  if (params.promotions.length === 0) {
    return { rowKeys: params.current, activeTransfers: [] };
  }
  const prevIdSet = new Set(params.previousIds);
  const nextIdSet = new Set(params.nextIds);
  const activeSet = params.activeIds;
  let next: Record<string, string> | null = null;
  const claimedByActive = new Set<string>();
  const activeTransfers: HighlightPromotionMapping[] = [];

  for (const promotion of params.promotions) {
    const { draftId, serverId } = promotion;
    if (draftId === serverId) continue;
    if (!prevIdSet.has(draftId)) continue;
    if (nextIdSet.has(draftId)) continue;

    const serverAlreadyMounted = prevIdSet.has(serverId);
    const serverIsActive = activeSet?.has(serverId) === true;
    const draftIsActive = activeSet?.has(draftId) === true;

    if (promotion.deduplicated === true && !draftIsActive) {
      continue;
    }
    if (serverAlreadyMounted && (serverIsActive || !draftIsActive)) {
      continue;
    }
    if (!draftIsActive && claimedByActive.has(serverId)) {
      continue;
    }

    const stableKey = params.current[draftId] ?? draftId;
    let keyInUseByOther = false;
    for (const nextId of nextIdSet) {
      if (nextId === serverId) continue;
      const otherKey = (next ?? params.current)[nextId] ?? nextId;
      if (otherKey === stableKey) {
        keyInUseByOther = true;
        break;
      }
    }
    if (keyInUseByOther) {
      continue;
    }

    const existingServerKey = (next ?? params.current)[serverId];
    if (existingServerKey !== stableKey) {
      next ??= { ...params.current };
      next[serverId] = stableKey;
    }
    if (draftIsActive) {
      claimedByActive.add(serverId);
      activeTransfers.push({ draftId, serverId });
    }
  }

  return {
    rowKeys: next ?? params.current,
    activeTransfers,
  };
}
