import {
  allocateAvailableNoteSlug,
  extractBacklinkExcerpt,
  type KnowledgeEntityType,
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  NoteSlugSchema,
  NoteUpsertSyncOpSchema,
  parseNoteReferences,
  serializeNoteReference,
  slugifyNoteTitle,
  type UserKnowledgeRelation,
} from "@almetia/schemas";
import type {
  EnqueuedNoteDraft,
  LocalKnowledgeLinkRow,
  LocalNoteRow,
  LocalSpaceStore,
} from "@almetia/sqlite-sync";
import {
  type FailedOutboxEntry,
  listFailedOutboxEntries,
} from "./failed-outbox";
import {
  type MobileSpaceVerificationState,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

const DRAFT_ROUTE_PREFIX = "draft:";

export interface MobileNoteListItem {
  readonly id: string;
  readonly noteId: string | null;
  readonly pendingClientOpId: string | null;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly updatedAt: string;
  readonly syncSeq: number;
  readonly baseSyncSeq: number | null;
  readonly baseUpdatedAt: string | null;
  readonly pendingSync: boolean;
  readonly syncFailed: boolean;
  readonly syncError: string | null;
  readonly outgoingLinkCount: number;
  readonly backlinkCount: number;
}

export interface MobileNoteBacklinkItem {
  readonly linkId: string;
  readonly relation: string;
  readonly sourceNoteId: string;
  readonly sourceTitle: string;
  readonly sourceSlug: string;
  readonly excerpt: string;
}

export interface MobileNoteLinkCandidate {
  readonly entityType: KnowledgeEntityType;
  readonly entityId: string;
  readonly label: string;
  readonly subtitle: string;
}

export interface VerifiedNotesListView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly notes: readonly MobileNoteListItem[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface VerifiedNoteDetailView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly note: MobileNoteListItem | null;
  readonly outgoingLinks: readonly LocalKnowledgeLinkRow[];
  readonly backlinks: readonly MobileNoteBacklinkItem[];
  readonly linkCandidates: readonly MobileNoteLinkCandidate[];
}

export type SaveMobileNoteDraftOutcome =
  | {
      readonly kind: "ok";
      readonly routeId: string;
      readonly draft: EnqueuedNoteDraft;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "invalid"; readonly message: string };

interface PendingNoteOp {
  readonly outboxId: string;
  readonly noteId?: string | undefined;
  readonly createOnly?: boolean | undefined;
  readonly slug: string;
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly syncFailed: boolean;
  readonly syncError: string | null;
  readonly createdAt: string;
}

function readPendingNoteOps(
  store: LocalSpaceStore,
  spaceId: string,
): readonly PendingNoteOp[] {
  const failedOps: PendingNoteOp[] = [];
  const queuedOps: PendingNoteOp[] = [];
  for (const outboxItem of store.listOutbox({ spaceId })) {
    if (outboxItem.kind !== "note.upsert") continue;
    if (outboxItem.status !== "queued" && outboxItem.status !== "failed") {
      continue;
    }
    try {
      const parsed = NoteUpsertSyncOpSchema.safeParse(
        JSON.parse(outboxItem.payload_json),
      );
      if (!parsed.success) continue;
      const entry: PendingNoteOp = {
        outboxId: outboxItem.id,
        ...(parsed.data.noteId !== undefined
          ? { noteId: parsed.data.noteId }
          : {}),
        ...(parsed.data.createOnly === true ? { createOnly: true } : {}),
        slug: parsed.data.slug,
        title: parsed.data.title,
        bodyMarkdown: parsed.data.bodyMarkdown,
        ...(parsed.data.baseSyncSeq !== undefined
          ? { baseSyncSeq: parsed.data.baseSyncSeq }
          : {}),
        ...(parsed.data.baseUpdatedAt !== undefined
          ? { baseUpdatedAt: parsed.data.baseUpdatedAt }
          : {}),
        syncFailed: outboxItem.status === "failed",
        syncError:
          outboxItem.status === "failed" ? outboxItem.error_reason : null,
        createdAt: outboxItem.created_at,
      };
      if (outboxItem.status === "failed") {
        failedOps.push(entry);
      } else {
        queuedOps.push(entry);
      }
    } catch {}
  }
  return [...failedOps, ...queuedOps];
}

function buildMergedMobileNotes(
  store: LocalSpaceStore,
  spaceId: string,
): readonly MobileNoteListItem[] {
  const syncedNotes = store.listNotes();
  const pendingOps = readPendingNoteOps(store, spaceId);
  const allLinks = store.listKnowledgeLinks();

  const outgoingByNoteId = new Map<string, number>();
  const backlinksByNoteId = new Map<string, number>();
  for (const link of allLinks) {
    if (link.from_type === "note") {
      outgoingByNoteId.set(
        link.from_id,
        (outgoingByNoteId.get(link.from_id) ?? 0) + 1,
      );
    }
    if (link.to_type === "note") {
      backlinksByNoteId.set(
        link.to_id,
        (backlinksByNoteId.get(link.to_id) ?? 0) + 1,
      );
    }
  }

  const byId = new Map<string, MobileNoteListItem>();
  const idBySlug = new Map<string, string>();
  for (const note of syncedNotes) {
    byId.set(note.id, {
      id: note.id,
      noteId: note.id,
      pendingClientOpId: null,
      title: note.title,
      slug: note.slug,
      bodyMarkdown: note.body_markdown,
      updatedAt: note.updated_at,
      syncSeq: note.sync_seq,
      baseSyncSeq: note.sync_seq,
      baseUpdatedAt: note.updated_at,
      pendingSync: false,
      syncFailed: false,
      syncError: null,
      outgoingLinkCount: outgoingByNoteId.get(note.id) ?? 0,
      backlinkCount: backlinksByNoteId.get(note.id) ?? 0,
    });
    idBySlug.set(note.slug, note.id);
  }

  for (const op of pendingOps) {
    const matchedId =
      op.noteId !== undefined && byId.has(op.noteId)
        ? op.noteId
        : op.createOnly === true
          ? undefined
          : idBySlug.get(op.slug);
    const parsedLinkCount = parseNoteReferences(op.bodyMarkdown).length;
    if (matchedId !== undefined) {
      const existing = byId.get(matchedId);
      if (existing !== undefined) {
        byId.set(matchedId, {
          ...existing,
          pendingClientOpId: op.outboxId,
          title: op.title,
          slug: op.slug,
          bodyMarkdown: op.bodyMarkdown,
          updatedAt: op.createdAt,
          baseSyncSeq: op.baseSyncSeq ?? existing.baseSyncSeq,
          baseUpdatedAt: op.baseUpdatedAt ?? existing.baseUpdatedAt,
          pendingSync: true,
          syncFailed: op.syncFailed,
          syncError: op.syncError,
          outgoingLinkCount: Math.max(
            existing.outgoingLinkCount,
            parsedLinkCount,
          ),
        });
        idBySlug.set(op.slug, matchedId);
        continue;
      }
    }
    const draftRouteId = `${DRAFT_ROUTE_PREFIX}${op.outboxId}`;
    byId.set(draftRouteId, {
      id: draftRouteId,
      noteId: op.noteId ?? null,
      pendingClientOpId: op.outboxId,
      title: op.title,
      slug: op.slug,
      bodyMarkdown: op.bodyMarkdown,
      updatedAt: op.createdAt,
      syncSeq: 0,
      baseSyncSeq: op.baseSyncSeq ?? null,
      baseUpdatedAt: op.baseUpdatedAt ?? null,
      pendingSync: true,
      syncFailed: op.syncFailed,
      syncError: op.syncError,
      outgoingLinkCount: parsedLinkCount,
      backlinkCount: 0,
    });
    idBySlug.set(op.slug, draftRouteId);
  }

  return Array.from(byId.values()).sort((left, right) => {
    const updatedCmp = right.updatedAt.localeCompare(left.updatedAt);
    if (updatedCmp !== 0) return updatedCmp;
    return right.id.localeCompare(left.id);
  });
}

export function readVerifiedNotesView(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): VerifiedNotesListView {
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
    return {
      authorized: false,
      spaceId: null,
      notes: [],
      failedItems: [],
    };
  }
  const store = getStoreOnce();
  return store.readSnapshot(() => ({
    authorized: true,
    spaceId,
    notes: buildMergedMobileNotes(store, spaceId),
    failedItems: listFailedOutboxEntries(store, spaceId),
  }));
}

function readOutboxDraftDetailItem(
  store: LocalSpaceStore,
  spaceId: string,
  routeId: string,
): MobileNoteListItem | null {
  if (!routeId.startsWith(DRAFT_ROUTE_PREFIX)) {
    return null;
  }
  const outboxId = routeId.slice(DRAFT_ROUTE_PREFIX.length);
  if (outboxId.length === 0) {
    return null;
  }
  const outboxItem = store.getOutboxItem(outboxId);
  if (
    outboxItem === null ||
    outboxItem.kind !== "note.upsert" ||
    (outboxItem.space_id.length > 0 && outboxItem.space_id !== spaceId)
  ) {
    return null;
  }
  try {
    const parsed = NoteUpsertSyncOpSchema.safeParse(
      JSON.parse(outboxItem.payload_json),
    );
    if (!parsed.success) {
      return null;
    }
    return {
      id: routeId,
      noteId: parsed.data.noteId ?? null,
      pendingClientOpId: outboxItem.id,
      title: parsed.data.title,
      slug: parsed.data.slug,
      bodyMarkdown: parsed.data.bodyMarkdown,
      updatedAt: outboxItem.created_at,
      syncSeq: 0,
      baseSyncSeq: parsed.data.baseSyncSeq ?? null,
      baseUpdatedAt: parsed.data.baseUpdatedAt ?? null,
      pendingSync: true,
      syncFailed: outboxItem.status === "failed",
      syncError:
        outboxItem.status === "failed" ? outboxItem.error_reason : null,
      outgoingLinkCount: parseNoteReferences(parsed.data.bodyMarkdown).length,
      backlinkCount: 0,
    };
  } catch {
    return null;
  }
}

export function readVerifiedNoteDetail(params: {
  readonly routeId: string | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): VerifiedNoteDetailView {
  if (params.routeId === null || params.routeId.length === 0) {
    return {
      authorized: false,
      spaceId: null,
      note: null,
      outgoingLinks: [],
      backlinks: [],
      linkCandidates: [],
    };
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
    return {
      authorized: false,
      spaceId: null,
      note: null,
      outgoingLinks: [],
      backlinks: [],
      linkCandidates: [],
    };
  }
  const routeId = params.routeId;
  const store = getStoreOnce();
  return store.readSnapshot(() => {
    const mergedNotes = buildMergedMobileNotes(store, spaceId);
    const note =
      mergedNotes.find(
        (entry) =>
          entry.id === routeId ||
          (entry.noteId !== null && entry.noteId === routeId),
      ) ?? readOutboxDraftDetailItem(store, spaceId, routeId);

    const syncedById = new Map<string, LocalNoteRow>();
    for (const row of store.listNotes()) {
      syncedById.set(row.id, row);
    }

    const outgoingLinks =
      note?.noteId !== null && note?.noteId !== undefined
        ? store.listKnowledgeLinks({ fromType: "note", fromId: note.noteId })
        : [];

    const backlinks: MobileNoteBacklinkItem[] = [];
    if (note?.noteId !== null && note?.noteId !== undefined) {
      const incoming = store.listKnowledgeLinks({
        toType: "note",
        toId: note.noteId,
      });
      for (const link of incoming) {
        if (link.from_type !== "note") continue;
        const source = syncedById.get(link.from_id);
        if (source === undefined) continue;
        backlinks.push({
          linkId: link.id,
          relation: link.relation,
          sourceNoteId: source.id,
          sourceTitle: source.title,
          sourceSlug: source.slug,
          excerpt: extractBacklinkExcerpt(
            source.body_markdown,
            "note",
            note.noteId,
          ),
        });
      }
    }

    const linkCandidates: MobileNoteLinkCandidate[] = [];
    for (const doc of store.listDocuments()) {
      linkCandidates.push({
        entityType: "document",
        entityId: doc.id,
        label: doc.title,
        subtitle: doc.author ?? doc.reading_status,
      });
    }
    for (const hl of store.listHighlights()) {
      const preview =
        hl.text.length > 60 ? `${hl.text.slice(0, 57)}...` : hl.text;
      linkCandidates.push({
        entityType: "highlight",
        entityId: hl.id,
        label: preview,
        subtitle: hl.attributed_work ?? "Highlight",
      });
    }
    for (const candidateNote of store.listNotes()) {
      if (candidateNote.id === note?.noteId) continue;
      linkCandidates.push({
        entityType: "note",
        entityId: candidateNote.id,
        label: candidateNote.title,
        subtitle: `/${candidateNote.slug}`,
      });
    }

    return {
      authorized: true,
      spaceId,
      note,
      outgoingLinks,
      backlinks,
      linkCandidates,
    };
  });
}

function collectOccupiedMobileNoteSlugs(
  store: LocalSpaceStore,
  spaceId: string,
  exclude: {
    readonly noteId?: string | undefined;
    readonly outboxId?: string | undefined;
  },
): ReadonlySet<string> {
  const excludedOutboxIds = new Set<string>();
  let cursorOutboxId = exclude.outboxId;
  while (
    cursorOutboxId !== undefined &&
    cursorOutboxId.length > 0 &&
    !excludedOutboxIds.has(cursorOutboxId)
  ) {
    excludedOutboxIds.add(cursorOutboxId);
    const parentId = store.getOutboxItem(cursorOutboxId)?.supersedes_op_id;
    cursorOutboxId = parentId ?? undefined;
  }
  const occupied = new Set<string>();
  for (const note of store.listNotes()) {
    if (exclude.noteId !== undefined && note.id === exclude.noteId) {
      continue;
    }
    occupied.add(note.slug);
  }
  for (const outboxItem of store.listOutbox({ spaceId })) {
    if (outboxItem.kind !== "note.upsert") continue;
    if (excludedOutboxIds.has(outboxItem.id)) {
      continue;
    }
    try {
      const parsed = NoteUpsertSyncOpSchema.safeParse(
        JSON.parse(outboxItem.payload_json),
      );
      if (!parsed.success) continue;
      if (
        exclude.noteId !== undefined &&
        parsed.data.noteId === exclude.noteId
      ) {
        continue;
      }
      occupied.add(parsed.data.slug);
    } catch {}
  }
  return occupied;
}

export function saveMobileNoteDraft(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly noteId?: string | null | undefined;
  readonly currentRouteId?: string | null | undefined;
  readonly title: string;
  readonly slug?: string | undefined;
  readonly bodyMarkdown: string;
  readonly baseSyncSeq?: number | null | undefined;
  readonly baseUpdatedAt?: string | null | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
  readonly createdAtIso?: string | undefined;
}): SaveMobileNoteDraftOutcome {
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
  const title = params.title.trim();
  if (title.length === 0) {
    return { kind: "invalid", message: "Note title is required." };
  }
  if (title.length > NOTE_TITLE_MAX_LENGTH) {
    return {
      kind: "invalid",
      message: `Note title must be ${String(NOTE_TITLE_MAX_LENGTH)} characters or fewer.`,
    };
  }
  if (params.bodyMarkdown.length > NOTE_BODY_MAX_LENGTH) {
    return {
      kind: "invalid",
      message: `Note Markdown body must be ${NOTE_BODY_MAX_LENGTH.toLocaleString("en-US")} characters or fewer.`,
    };
  }
  const store = getStoreOnce();
  const normalizedNoteId =
    params.noteId !== undefined &&
    params.noteId !== null &&
    !params.noteId.startsWith(DRAFT_ROUTE_PREFIX) &&
    params.noteId.length > 0
      ? params.noteId
      : undefined;
  const supersedeOpId =
    normalizedNoteId === undefined &&
    params.currentRouteId !== undefined &&
    params.currentRouteId !== null &&
    params.currentRouteId.startsWith(DRAFT_ROUTE_PREFIX)
      ? params.currentRouteId.slice(DRAFT_ROUTE_PREFIX.length)
      : undefined;

  const hasExplicitSlug =
    params.slug !== undefined && params.slug.trim().length > 0;
  const rawSlug = hasExplicitSlug
    ? (params.slug?.trim() ?? "")
    : slugifyNoteTitle(title);
  const parsedBaseSlug = NoteSlugSchema.safeParse(rawSlug);
  if (!parsedBaseSlug.success) {
    return {
      kind: "invalid",
      message: "Slug must use lowercase letters, numbers, and hyphens.",
    };
  }
  const occupiedSlugs = collectOccupiedMobileNoteSlugs(store, spaceId, {
    noteId: normalizedNoteId,
    outboxId: supersedeOpId,
  });
  let finalSlug = parsedBaseSlug.data;
  if (occupiedSlugs.has(finalSlug)) {
    if (hasExplicitSlug) {
      return {
        kind: "invalid",
        message: "A Note or offline draft with this slug already exists.",
      };
    }
    const allocated = allocateAvailableNoteSlug(finalSlug, occupiedSlugs);
    const parsedAllocated = NoteSlugSchema.safeParse(allocated);
    if (!parsedAllocated.success) {
      return {
        kind: "invalid",
        message: "A Note or offline draft with this slug already exists.",
      };
    }
    finalSlug = parsedAllocated.data;
  }

  const candidateOp = NoteUpsertSyncOpSchema.safeParse({
    clientOpId: "00000000-0000-4000-8000-000000000000",
    kind: "note.upsert",
    ...(normalizedNoteId !== undefined
      ? { noteId: normalizedNoteId }
      : { createOnly: true }),
    title,
    slug: finalSlug,
    bodyMarkdown: params.bodyMarkdown,
    ...(params.baseSyncSeq !== undefined && params.baseSyncSeq !== null
      ? { baseSyncSeq: params.baseSyncSeq }
      : {}),
    ...(params.baseUpdatedAt !== undefined && params.baseUpdatedAt !== null
      ? { baseUpdatedAt: params.baseUpdatedAt }
      : {}),
  });
  if (!candidateOp.success) {
    return {
      kind: "invalid",
      message:
        candidateOp.error.issues[0]?.message ?? "Note draft failed validation.",
    };
  }

  const draft = store.enqueueNoteDraft({
    ...(normalizedNoteId !== undefined ? { noteId: normalizedNoteId } : {}),
    ...(supersedeOpId !== undefined && supersedeOpId.length > 0
      ? { supersedeOpId }
      : {}),
    title,
    slug: finalSlug,
    bodyMarkdown: params.bodyMarkdown,
    spaceId,
    ...(params.baseSyncSeq !== undefined && params.baseSyncSeq !== null
      ? { baseSyncSeq: params.baseSyncSeq }
      : {}),
    ...(params.baseUpdatedAt !== undefined && params.baseUpdatedAt !== null
      ? { baseUpdatedAt: params.baseUpdatedAt }
      : {}),
    ...(params.createdAtIso !== undefined
      ? { createdAtIso: params.createdAtIso }
      : {}),
  });
  notifyMobileOutboxEnqueued();
  return {
    kind: "ok",
    routeId: draft.noteId ?? `${DRAFT_ROUTE_PREFIX}${draft.clientOpId}`,
    draft,
  };
}

export type CommitMobileNoteDraftEditOutcome =
  | {
      readonly kind: "ok";
      readonly routeId: string;
      readonly replacedRoute: boolean;
      readonly draft: EnqueuedNoteDraft;
      readonly detail: VerifiedNoteDetailView;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "invalid"; readonly message: string };

export function commitMobileNoteDraftEdit(params: {
  readonly currentRouteId: string | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly noteId?: string | null | undefined;
  readonly title: string;
  readonly slug?: string | undefined;
  readonly bodyMarkdown: string;
  readonly baseSyncSeq?: number | null | undefined;
  readonly baseUpdatedAt?: string | null | undefined;
  readonly onReplaceRoute?: ((nextRouteId: string) => void) | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
  readonly createdAtIso?: string | undefined;
}): CommitMobileNoteDraftEditOutcome {
  const outcome = saveMobileNoteDraft({
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    noteId: params.noteId,
    currentRouteId: params.currentRouteId,
    title: params.title,
    slug: params.slug,
    bodyMarkdown: params.bodyMarkdown,
    ...(params.baseSyncSeq !== undefined
      ? { baseSyncSeq: params.baseSyncSeq }
      : {}),
    ...(params.baseUpdatedAt !== undefined
      ? { baseUpdatedAt: params.baseUpdatedAt }
      : {}),
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
    ...(params.createdAtIso !== undefined
      ? { createdAtIso: params.createdAtIso }
      : {}),
  });
  if (outcome.kind !== "ok") {
    return outcome;
  }
  const replacedRoute = outcome.routeId !== params.currentRouteId;
  if (replacedRoute) {
    params.onReplaceRoute?.(outcome.routeId);
  }
  const detail = readVerifiedNoteDetail({
    routeId: outcome.routeId,
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  return {
    kind: "ok",
    routeId: outcome.routeId,
    replacedRoute,
    draft: outcome.draft,
    detail,
  };
}

export function resolveMobileNoteRouteAfterSync(params: {
  readonly routeId: string | null;
  readonly slug: string;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly onReplaceRoute?: ((nextRouteId: string) => void) | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): {
  readonly routeId: string | null;
  readonly replacedRoute: boolean;
  readonly detail: VerifiedNoteDetailView;
} {
  const currentDetail = readVerifiedNoteDetail({
    routeId: params.routeId,
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (
    !currentDetail.authorized ||
    params.routeId === null ||
    !params.routeId.startsWith(DRAFT_ROUTE_PREFIX)
  ) {
    return {
      routeId: params.routeId,
      replacedRoute: false,
      detail: currentDetail,
    };
  }
  if (currentDetail.note !== null) {
    if (currentDetail.note.noteId !== null) {
      const nextRouteId = currentDetail.note.noteId;
      params.onReplaceRoute?.(nextRouteId);
      const nextDetail = readVerifiedNoteDetail({
        routeId: nextRouteId,
        sessionUserId: params.sessionUserId,
        getStore: params.getStore,
        ...(params.verification !== undefined
          ? { verification: params.verification }
          : {}),
        ...(params.currentSyncEpoch !== undefined
          ? { currentSyncEpoch: params.currentSyncEpoch }
          : {}),
      });
      return {
        routeId: nextRouteId,
        replacedRoute: true,
        detail: nextDetail,
      };
    }
    return {
      routeId: params.routeId,
      replacedRoute: false,
      detail: currentDetail,
    };
  }
  const store = params.getStore();
  const draftOpId = params.routeId.slice(DRAFT_ROUTE_PREFIX.length);
  const remainingDraftOp =
    draftOpId.length > 0 ? store.getOutboxItem(draftOpId) : null;
  if (remainingDraftOp !== null) {
    let attachedNoteId: string | undefined;
    try {
      const parsed = NoteUpsertSyncOpSchema.safeParse(
        JSON.parse(remainingDraftOp.payload_json),
      );
      if (parsed.success) {
        attachedNoteId = parsed.data.noteId;
      }
    } catch {
      attachedNoteId = undefined;
    }
    if (attachedNoteId !== undefined && attachedNoteId.length > 0) {
      params.onReplaceRoute?.(attachedNoteId);
      const nextDetail = readVerifiedNoteDetail({
        routeId: attachedNoteId,
        sessionUserId: params.sessionUserId,
        getStore: params.getStore,
        ...(params.verification !== undefined
          ? { verification: params.verification }
          : {}),
        ...(params.currentSyncEpoch !== undefined
          ? { currentSyncEpoch: params.currentSyncEpoch }
          : {}),
      });
      return {
        routeId: attachedNoteId,
        replacedRoute: true,
        detail: nextDetail,
      };
    }
    return {
      routeId: params.routeId,
      replacedRoute: false,
      detail: currentDetail,
    };
  }
  const syncedBySlug =
    store.listNotes().find((note) => note.slug === params.slug) ?? null;
  if (syncedBySlug === null) {
    return {
      routeId: params.routeId,
      replacedRoute: false,
      detail: currentDetail,
    };
  }
  params.onReplaceRoute?.(syncedBySlug.id);
  const nextDetail = readVerifiedNoteDetail({
    routeId: syncedBySlug.id,
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  return {
    routeId: syncedBySlug.id,
    replacedRoute: true,
    detail: nextDetail,
  };
}

export function reloadVerifiedNoteDetail(params: {
  readonly routeId: string | null;
  readonly trackedDraftSlug: string | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly onReplaceRoute?: ((nextRouteId: string) => void) | undefined;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): {
  readonly routeId: string | null;
  readonly replacedRoute: boolean;
  readonly detail: VerifiedNoteDetailView;
} {
  if (
    params.routeId !== null &&
    params.routeId.startsWith(DRAFT_ROUTE_PREFIX) &&
    params.trackedDraftSlug !== null &&
    params.trackedDraftSlug.length > 0
  ) {
    return resolveMobileNoteRouteAfterSync({
      routeId: params.routeId,
      slug: params.trackedDraftSlug,
      sessionUserId: params.sessionUserId,
      getStore: params.getStore,
      onReplaceRoute: params.onReplaceRoute,
      ...(params.verification !== undefined
        ? { verification: params.verification }
        : {}),
      ...(params.currentSyncEpoch !== undefined
        ? { currentSyncEpoch: params.currentSyncEpoch }
        : {}),
    });
  }
  const detail = readVerifiedNoteDetail({
    routeId: params.routeId,
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  return {
    routeId: params.routeId,
    replacedRoute: false,
    detail,
  };
}

export interface MobileNoteEditorFields {
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
}

export interface MobileNoteSyncReconciliation {
  readonly outcome:
    "synced" | "synced_with_intervening_edits" | "pending" | "failed";
  readonly fields: MobileNoteEditorFields;
  readonly updateHydratedBase: boolean;
  readonly statusMessage: string;
}

export function reconcileMobileNoteEditorAfterSync(params: {
  readonly store: LocalSpaceStore;
  readonly clientOpId: string;
  readonly submitted: MobileNoteEditorFields;
  readonly current: MobileNoteEditorFields;
  readonly syncedNote: MobileNoteListItem | null;
}): MobileNoteSyncReconciliation {
  const remainingOp = params.store.getOutboxItem(params.clientOpId);
  if (remainingOp !== null) {
    if (remainingOp.status === "failed") {
      return {
        outcome: "failed",
        fields: params.current,
        updateHydratedBase: false,
        statusMessage:
          remainingOp.error_reason ?? "Could not sync Note. Local edits kept.",
      };
    }
    return {
      outcome: "pending",
      fields: params.current,
      updateHydratedBase: false,
      statusMessage: "Saved offline; sync pending.",
    };
  }
  if (params.syncedNote === null) {
    return {
      outcome: "synced",
      fields: params.current,
      updateHydratedBase: false,
      statusMessage: "Synced with Space.",
    };
  }
  const titleChanged = params.current.title !== params.submitted.title;
  const slugChanged = params.current.slug !== params.submitted.slug;
  const bodyChanged =
    params.current.bodyMarkdown !== params.submitted.bodyMarkdown;
  const hasInterveningEdits = titleChanged || slugChanged || bodyChanged;
  return {
    outcome: hasInterveningEdits ? "synced_with_intervening_edits" : "synced",
    fields: {
      title: titleChanged ? params.current.title : params.syncedNote.title,
      slug: slugChanged ? params.current.slug : params.syncedNote.slug,
      bodyMarkdown: bodyChanged
        ? params.current.bodyMarkdown
        : params.syncedNote.bodyMarkdown,
    },
    updateHydratedBase: !params.syncedNote.pendingSync,
    statusMessage: hasInterveningEdits
      ? "Previous edits synced. Newer changes are not saved yet."
      : "Synced with Space.",
  };
}

export interface HydrateMissingMobileNoteDetailOptions {
  readonly routeId: string | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly syncSpace: (expectedUserId: string) => Promise<unknown>;
  readonly isCurrentNavigation?: () => boolean;
  readonly onReplaceRoute?: (nextRouteId: string) => void;
}

export type HydrateMissingMobileNoteDetailResult =
  | {
      readonly kind: "loaded";
      readonly detail: VerifiedNoteDetailView;
      readonly synced: boolean;
    }
  | { readonly kind: "not_found"; readonly detail: VerifiedNoteDetailView }
  | { readonly kind: "unauthorized"; readonly detail: VerifiedNoteDetailView }
  | { readonly kind: "cancelled" };

export async function hydrateMissingMobileNoteDetail(
  options: HydrateMissingMobileNoteDetailOptions,
): Promise<HydrateMissingMobileNoteDetailResult> {
  const initial = reloadVerifiedNoteDetail({
    routeId: options.routeId,
    trackedDraftSlug: null,
    sessionUserId: options.sessionUserId,
    getStore: options.getStore,
    ...(options.onReplaceRoute !== undefined
      ? { onReplaceRoute: options.onReplaceRoute }
      : {}),
  });
  if (!initial.detail.authorized) {
    return { kind: "unauthorized", detail: initial.detail };
  }
  if (initial.detail.note !== null) {
    return { kind: "loaded", detail: initial.detail, synced: false };
  }
  if (
    options.routeId === null ||
    options.routeId.length === 0 ||
    options.routeId.startsWith(DRAFT_ROUTE_PREFIX) ||
    options.sessionUserId === null ||
    options.sessionUserId.length === 0
  ) {
    return { kind: "not_found", detail: initial.detail };
  }

  try {
    await options.syncSpace(options.sessionUserId);
  } catch {
    if (options.isCurrentNavigation?.() === false) {
      return { kind: "cancelled" };
    }
    const fallback = reloadVerifiedNoteDetail({
      routeId: options.routeId,
      trackedDraftSlug: null,
      sessionUserId: options.sessionUserId,
      getStore: options.getStore,
      ...(options.onReplaceRoute !== undefined
        ? { onReplaceRoute: options.onReplaceRoute }
        : {}),
    });
    if (!fallback.detail.authorized) {
      return { kind: "unauthorized", detail: fallback.detail };
    }
    if (fallback.detail.note !== null) {
      return { kind: "loaded", detail: fallback.detail, synced: true };
    }
    return { kind: "not_found", detail: fallback.detail };
  }

  if (options.isCurrentNavigation?.() === false) {
    return { kind: "cancelled" };
  }
  const after = reloadVerifiedNoteDetail({
    routeId: options.routeId,
    trackedDraftSlug: null,
    sessionUserId: options.sessionUserId,
    getStore: options.getStore,
    ...(options.onReplaceRoute !== undefined
      ? { onReplaceRoute: options.onReplaceRoute }
      : {}),
  });
  if (!after.detail.authorized) {
    return { kind: "unauthorized", detail: after.detail };
  }
  if (after.detail.note !== null) {
    return { kind: "loaded", detail: after.detail, synced: true };
  }
  return { kind: "not_found", detail: after.detail };
}

export function appendCanonicalLinkToMarkdown(
  bodyMarkdown: string,
  candidate: MobileNoteLinkCandidate,
  relation: UserKnowledgeRelation = "backlink",
): string {
  const linkMarkdown = serializeNoteReference({
    label: candidate.label,
    toType: candidate.entityType,
    toId: candidate.entityId,
    relation,
  });
  if (bodyMarkdown.length === 0) {
    return linkMarkdown;
  }
  const separator = /\s$/.test(bodyMarkdown) ? "" : " ";
  return `${bodyMarkdown}${separator}${linkMarkdown}`;
}
