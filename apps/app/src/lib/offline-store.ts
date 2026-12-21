"use client";

import {
  allocateAvailableNoteSlug,
  type ItemSubject,
  isSameLearningSubject,
  remainingReview,
  type NoteLinkInput,
  NoteLinkInputSchema,
  parseNoteReferences,
  type ReviewEventInput,
  ReviewEventInputSchema,
  SYNC_PUSH_MAX_BATCH_SIZE,
  type SyncPushOpInput,
} from "@almetia/schemas";
import { z } from "zod";
import { type DailyReviewPlan, DailyReviewPlanSchema } from "./api";
import { createBrowserSupabaseClient } from "./supabase/browser";
import { readSupabasePublicEnv } from "./supabase/env";

const OFFLINE_DB_NAME = "almetia-offline-v1";
const OFFLINE_DB_VERSION = 2;
const META_STORE = "meta";
const DRAFTS_STORE = "note_drafts";
const REVIEW_EVENTS_STORE = "review_events";
const REVIEW_CACHE_STORE = "review_cache";
const ACTIVE_SPACE_KEY = "active_space_id";
const ACTIVE_OWNER_KEY = "active_owner_id";
const FALLBACK_STORAGE_KEY = "almetia:offline-store:v1";

export const OfflineNoteDraftStatusSchema = z.enum([
  "queued",
  "conflict",
  "error",
]);
export type OfflineNoteDraftStatus = z.infer<
  typeof OfflineNoteDraftStatusSchema
>;

const OfflineNoteLinksSchema = z.array(NoteLinkInputSchema).max(50);

export const OfflineNoteDraftRecoveryStageSchema = z.enum([
  "stripped_source",
  "stripped_source_deleted",
  "stripped_non_source",
  "stripped_all",
]);
export type OfflineNoteDraftRecoveryStage = z.infer<
  typeof OfflineNoteDraftRecoveryStageSchema
>;
export type ReflectRecoveryAttemptStage =
  "initial" | OfflineNoteDraftRecoveryStage;

export const OfflineNoteDraftRecoverySchema = z.object({
  stage: OfflineNoteDraftRecoveryStageSchema,
  clientOpId: z.string().min(1),
  bodyMarkdown: z.string(),
  includeLinks: z.boolean(),
});
export type OfflineNoteDraftRecovery = z.infer<
  typeof OfflineNoteDraftRecoverySchema
>;

export const OfflineNoteDraftSchema = z.object({
  draftKey: z.string().min(1),
  spaceId: z.string().min(1),
  clientOpId: z.string().min(1),
  noteId: z.string().min(1).nullable(),
  title: z.string(),
  slug: z.string().min(1),
  bodyMarkdown: z.string(),
  links: OfflineNoteLinksSchema.optional(),
  recovery: OfflineNoteDraftRecoverySchema.optional(),
  baseSyncSeq: z.number().int().nonnegative().optional(),
  baseUpdatedAt: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
  status: OfflineNoteDraftStatusSchema,
  errorMessage: z.string().optional(),
});
export type OfflineNoteDraft = z.infer<typeof OfflineNoteDraftSchema>;

export const OfflineReviewEventSchema = z.object({
  clientEventId: z.uuid(),
  spaceId: z.string().min(1),
  event: ReviewEventInputSchema,
  createdAt: z.string().min(1),
  status: OfflineNoteDraftStatusSchema,
  errorMessage: z.string().optional(),
});
export type OfflineReviewEvent = z.infer<typeof OfflineReviewEventSchema>;

export const CachedDailyReviewSchema = z.object({
  cacheKey: z.string().min(1),
  spaceId: z.string().min(1),
  projectId: z.string().nullable(),
  plan: DailyReviewPlanSchema,
  cachedAt: z.string().min(1),
});
export type CachedDailyReview = z.infer<typeof CachedDailyReviewSchema>;

const MetaRecordSchema = z.object({
  key: z.string(),
  value: z.string(),
});

const FallbackStateSchema = z.object({
  activeSpaceId: z.string().nullable(),
  activeOwnerId: z.string().nullable().optional().default(null),
  drafts: z.array(OfflineNoteDraftSchema),
  reviewEvents: z.array(OfflineReviewEventSchema).optional().default([]),
  reviewCaches: z.array(CachedDailyReviewSchema).optional().default([]),
});

export class OfflineStoreStaleGenerationError extends Error {
  constructor(
    message = "Offline storage was cleared before the write completed.",
  ) {
    super(message);
    this.name = "OfflineStoreStaleGenerationError";
  }
}

export interface SaveOfflineNoteDraftInput {
  readonly spaceId: string;
  readonly draftKey?: string | undefined;
  readonly noteId?: string | null | undefined;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly links?: readonly NoteLinkInput[] | undefined;
  readonly initialRecovery?:
    Omit<OfflineNoteDraftRecovery, "clientOpId"> | undefined;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly clientOpId?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly autoAllocateSlug?: boolean | undefined;
  readonly extraOccupiedSlugs?: ReadonlySet<string> | undefined;
  readonly expectedGeneration?: number | undefined;
}

export interface EnsureOfflineSpaceOptions {
  readonly expectedGeneration?: number | undefined;
}

export interface EnsureOfflineSpaceResult {
  readonly spaceId: string;
  readonly wiped: boolean;
  readonly previousSpaceId: string | null;
  readonly aborted?: boolean | undefined;
}

export interface SyncPushNoteOpResult {
  readonly clientOpId: string;
  readonly status: "applied" | "conflict" | "rejected";
  readonly entityId?: string | null | undefined;
  readonly reason?: string | undefined;
  readonly message?: string | undefined;
  readonly serverRecord?: Record<string, unknown> | undefined;
}

export interface AppliedOfflineNote {
  readonly draftKey: string;
  readonly noteId: string;
  readonly slug: string;
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly syncSeq?: number | undefined;
  readonly updatedAt?: string | undefined;
}

export interface FlushOfflineNoteDraftsResult {
  readonly flushedCount: number;
  readonly conflictCount: number;
  readonly errorCount: number;
  readonly appliedNotes: readonly AppliedOfflineNote[];
}

export interface FlushOfflineReviewQueueResult {
  readonly flushedCount: number;
  readonly conflictCount: number;
  readonly errorCount: number;
  readonly appliedEventIds: readonly string[];
}

export interface FlushAllOfflineQueuesResult {
  readonly notes: FlushOfflineNoteDraftsResult;
  readonly reviews: FlushOfflineReviewQueueResult;
}

export interface EnqueueOfflineReviewEventInput {
  readonly spaceId: string;
  readonly event: ReviewEventInput;
  readonly createdAt?: string | undefined;
  readonly expectedGeneration?: number | undefined;
}

export type BrowserSessionIdentity =
  | { readonly kind: "not_configured" }
  | { readonly kind: "signed_out" }
  | { readonly kind: "authenticated"; readonly userId: string };

export interface OfflineStore {
  readonly getGeneration: () => number;
  readonly subscribeClear: (listener: () => void) => () => void;
  readonly readActiveSpaceId: () => Promise<string | null>;
  readonly readActiveOwnerId: () => Promise<string | null>;
  readonly ensureSpace: (
    spaceId: string,
    ownerId?: string | null,
    options?: EnsureOfflineSpaceOptions,
  ) => Promise<EnsureOfflineSpaceResult>;
  readonly saveDraft: (
    input: SaveOfflineNoteDraftInput,
  ) => Promise<OfflineNoteDraft>;
  readonly listDrafts: (
    spaceId: string,
  ) => Promise<readonly OfflineNoteDraft[]>;
  readonly getDraft: (
    spaceId: string,
    draftKeyOrNoteId: string,
  ) => Promise<OfflineNoteDraft | null>;
  readonly deleteDraft: (draftKey: string) => Promise<void>;
  readonly enqueueReviewEvent: (
    input: EnqueueOfflineReviewEventInput,
  ) => Promise<OfflineReviewEvent>;
  readonly listReviewEvents: (
    spaceId: string,
  ) => Promise<readonly OfflineReviewEvent[]>;
  readonly deleteReviewEvent: (clientEventId: string) => Promise<void>;
  readonly cacheDailyReview: (params: {
    readonly spaceId: string;
    readonly ownerId?: string | null | undefined;
    readonly projectId?: string | null | undefined;
    readonly plan: DailyReviewPlan;
    readonly cachedAt?: string | undefined;
    readonly expectedGeneration?: number | undefined;
  }) => Promise<CachedDailyReview>;
  readonly readCachedDailyReview: (params: {
    readonly spaceId: string;
    readonly projectId?: string | null | undefined;
  }) => Promise<CachedDailyReview | null>;
  readonly pruneCachedDailyReviews: (params: {
    readonly spaceId: string;
    readonly events: readonly ReviewEventInput[];
    readonly expectedGeneration?: number | undefined;
  }) => Promise<void>;
  readonly invalidateReviewPlans: (target: ItemSubject) => Promise<void>;
  readonly clear: () => Promise<void>;
  readonly flushDrafts: (params: {
    readonly spaceId: string;
    readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
      readonly results: readonly SyncPushNoteOpResult[];
    }>;
  }) => Promise<FlushOfflineNoteDraftsResult>;
  readonly flushReviewEvents: (params: {
    readonly spaceId: string;
    readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
      readonly results: readonly SyncPushNoteOpResult[];
    }>;
  }) => Promise<FlushOfflineReviewQueueResult>;
}

interface OfflineStoreBackend {
  readonly getMeta: (key: string) => Promise<string | null>;
  readonly setMeta: (key: string, value: string) => Promise<void>;
  readonly getAllDrafts: () => Promise<readonly OfflineNoteDraft[]>;
  readonly putDraft: (draft: OfflineNoteDraft) => Promise<void>;
  readonly deleteDraft: (draftKey: string) => Promise<void>;
  readonly getAllReviewEvents: () => Promise<readonly OfflineReviewEvent[]>;
  readonly putReviewEvent: (entry: OfflineReviewEvent) => Promise<void>;
  readonly deleteReviewEvent: (clientEventId: string) => Promise<void>;
  readonly getAllReviewCaches: () => Promise<readonly CachedDailyReview[]>;
  readonly putReviewCache: (entry: CachedDailyReview) => Promise<void>;
  readonly deleteReviewCaches: (keys: readonly string[]) => Promise<void>;
  readonly clearAll: () => Promise<void>;
}

export function buildReviewCacheKey(
  spaceId: string,
  projectId?: string | null | undefined,
): string {
  return `${spaceId}:${projectId !== undefined && projectId !== null && projectId.length > 0 ? projectId : "all"}`;
}

export function isMissingLinkTargetError(
  error: {
    readonly reason?: string | undefined;
    readonly message?: string | undefined;
  },
  options: {
    readonly hasLinks: boolean;
    readonly isNewNote: boolean;
  },
): boolean {
  if (!options.isNewNote || !options.hasLinks) {
    return false;
  }
  const normalizedMessage = (error.message ?? "").toLowerCase();
  if (normalizedMessage.includes("linked target")) {
    return true;
  }
  return (
    error.reason === "not_found" &&
    !normalizedMessage.includes("note not found")
  );
}

export interface StripNoteReferencesOptions {
  readonly targetKeys?: ReadonlySet<string> | undefined;
  readonly excludeTargetKeys?: ReadonlySet<string> | undefined;
  readonly removeTrailingAutoSourceKey?: string | undefined;
}

export function stripNoteReferences(
  markdown: string,
  options?: StripNoteReferencesOptions | undefined,
): string {
  const targetKeys = options?.targetKeys;
  const excludeTargetKeys = options?.excludeTargetKeys;
  const removeTrailingAutoSourceKey = options?.removeTrailingAutoSourceKey;
  const refs = parseNoteReferences(markdown).filter((ref) => {
    const key = `${ref.toType}:${ref.toId}`;
    if (targetKeys !== undefined && !targetKeys.has(key)) {
      return false;
    }
    if (excludeTargetKeys !== undefined && excludeTargetKeys.has(key)) {
      return false;
    }
    return true;
  });
  if (refs.length === 0) {
    return markdown;
  }

  let output = "";
  let cursor = 0;
  for (const ref of refs) {
    const key = `${ref.toType}:${ref.toId}`;
    const lineStart = markdown.lastIndexOf("\n", ref.startOffset - 1) + 1;
    const beforeOnLine = markdown.slice(lineStart, ref.startOffset);
    const afterRef = markdown.slice(ref.endOffset);
    const isAutoSourceRef =
      removeTrailingAutoSourceKey !== undefined &&
      key === removeTrailingAutoSourceKey &&
      ref.label === "Source" &&
      ref.relation === "supports";
    const isTrailingAutoSource =
      isAutoSourceRef &&
      beforeOnLine.length === 0 &&
      afterRef.trim().length === 0;
    const isLeadingAutoSource =
      isAutoSourceRef &&
      ref.startOffset === 0 &&
      (afterRef.startsWith("\n\n") || afterRef.startsWith("\n"));

    if (isTrailingAutoSource) {
      let cutStart = lineStart;
      if (cutStart >= 2 && markdown.slice(cutStart - 2, cutStart) === "\n\n") {
        cutStart -= 2;
      } else if (cutStart >= 1 && markdown[cutStart - 1] === "\n") {
        cutStart -= 1;
      }
      output += markdown.slice(cursor, Math.max(cursor, cutStart));
      cursor = markdown.length;
    } else if (isLeadingAutoSource) {
      cursor = afterRef.startsWith("\n\n")
        ? ref.endOffset + 2
        : ref.endOffset + 1;
    } else {
      output += markdown.slice(cursor, ref.startOffset) + ref.label;
      cursor = ref.endOffset;
    }
  }
  output += markdown.slice(cursor);
  return output;
}

export interface ReflectRecoveryCandidate {
  readonly stage: OfflineNoteDraftRecoveryStage;
  readonly bodyMarkdown: string;
  readonly includeLinks: boolean;
}

export function computeNextReflectRecoveryStep(params: {
  readonly originalBodyMarkdown: string;
  readonly sourceLinks: readonly NoteLinkInput[];
  readonly currentStage: ReflectRecoveryAttemptStage;
}): ReflectRecoveryCandidate | null {
  if (params.sourceLinks.length === 0) {
    return null;
  }
  const sourceKeys = new Set(
    params.sourceLinks.map(
      (link) => `${link.toType}:${link.toId.toLowerCase()}`,
    ),
  );
  const firstSource = params.sourceLinks[0];
  const autoSourceKey =
    params.sourceLinks.length === 1 && firstSource !== undefined
      ? `${firstSource.toType}:${firstSource.toId.toLowerCase()}`
      : undefined;
  const allRefs = parseNoteReferences(params.originalBodyMarkdown);
  const hasNonSourceRefs = allRefs.some(
    (ref) => !sourceKeys.has(`${ref.toType}:${ref.toId}`),
  );

  switch (params.currentStage) {
    case "initial": {
      const strippedSource = stripNoteReferences(params.originalBodyMarkdown, {
        targetKeys: sourceKeys,
        removeTrailingAutoSourceKey: autoSourceKey,
      });
      if (!hasNonSourceRefs) {
        return {
          stage: "stripped_all",
          bodyMarkdown: strippedSource,
          includeLinks: false,
        };
      }
      return {
        stage: "stripped_source",
        bodyMarkdown: strippedSource,
        includeLinks: false,
      };
    }
    case "stripped_source": {
      const strippedNonSource = stripNoteReferences(
        params.originalBodyMarkdown,
        {
          excludeTargetKeys: sourceKeys,
        },
      );
      if (strippedNonSource === params.originalBodyMarkdown) {
        const strippedAll = stripNoteReferences(params.originalBodyMarkdown, {
          removeTrailingAutoSourceKey: autoSourceKey,
        });
        return {
          stage: "stripped_all",
          bodyMarkdown: strippedAll,
          includeLinks: false,
        };
      }
      return {
        stage: "stripped_non_source",
        bodyMarkdown: strippedNonSource,
        includeLinks: true,
      };
    }
    case "stripped_source_deleted":
    case "stripped_non_source": {
      const strippedAll = stripNoteReferences(params.originalBodyMarkdown, {
        removeTrailingAutoSourceKey: autoSourceKey,
      });
      return {
        stage: "stripped_all",
        bodyMarkdown: strippedAll,
        includeLinks: false,
      };
    }
    case "stripped_all":
      return null;
    default: {
      const unhandled: never = params.currentStage;
      return unhandled;
    }
  }
}

export function pruneDailyReviewPlan(
  plan: DailyReviewPlan,
  events: readonly ReviewEventInput[],
): DailyReviewPlan {
  if (events.length === 0) {
    return plan;
  }
  const remaining = remainingReview(plan, events);
  if (
    remaining.totalDueRecall === plan.totalDueRecall &&
    remaining.recall.length === plan.recall.length &&
    remaining.rediscover.length === plan.rediscover.length &&
    remaining.reflect.length === plan.reflect.length
  )
    return plan;
  return { ...plan, ...remaining };
}

function createDraftOpId(): string {
  return globalThis.crypto.randomUUID();
}

export function buildOfflineDraftKey(params: {
  readonly draftKey?: string | undefined;
  readonly noteId?: string | null | undefined;
  readonly slug: string;
  readonly clientOpId?: string | undefined;
}): string {
  if (params.draftKey !== undefined && params.draftKey.length > 0) {
    return params.draftKey;
  }
  if (
    params.noteId !== undefined &&
    params.noteId !== null &&
    params.noteId.length > 0
  ) {
    return `note:${params.noteId}`;
  }
  if (params.clientOpId !== undefined && params.clientOpId.length > 0) {
    return `draft:${params.clientOpId}`;
  }
  return `slug:${params.slug}`;
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function createIndexedDbBackend(factory: IDBFactory): OfflineStoreBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  function openDb(): Promise<IDBDatabase> {
    if (dbPromise !== null) {
      return dbPromise;
    }
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(DRAFTS_STORE)) {
          db.createObjectStore(DRAFTS_STORE, { keyPath: "draftKey" });
        }
        if (!db.objectStoreNames.contains(REVIEW_EVENTS_STORE)) {
          db.createObjectStore(REVIEW_EVENTS_STORE, {
            keyPath: "clientEventId",
          });
        }
        if (!db.objectStoreNames.contains(REVIEW_CACHE_STORE)) {
          db.createObjectStore(REVIEW_CACHE_STORE, { keyPath: "cacheKey" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error("Failed to open IndexedDB"));
      };
    });
    return dbPromise;
  }

  return {
    async getMeta(key) {
      const db = await openDb();
      const tx = db.transaction(META_STORE, "readonly");
      const raw: unknown = await idbRequestToPromise(
        tx.objectStore(META_STORE).get(key),
      );
      await idbTransactionComplete(tx);
      const parsed = MetaRecordSchema.safeParse(raw);
      return parsed.success ? parsed.data.value : null;
    },
    async setMeta(key, value) {
      const db = await openDb();
      const tx = db.transaction(META_STORE, "readwrite");
      tx.objectStore(META_STORE).put({ key, value });
      await idbTransactionComplete(tx);
    },
    async getAllDrafts() {
      const db = await openDb();
      const tx = db.transaction(DRAFTS_STORE, "readonly");
      const rows: unknown = await idbRequestToPromise(
        tx.objectStore(DRAFTS_STORE).getAll(),
      );
      await idbTransactionComplete(tx);
      if (!Array.isArray(rows)) return [];
      const parsed: OfflineNoteDraft[] = [];
      for (const row of rows) {
        const result = OfflineNoteDraftSchema.safeParse(row);
        if (result.success) {
          parsed.push(result.data);
        }
      }
      return parsed;
    },
    async putDraft(draft) {
      const db = await openDb();
      const tx = db.transaction(DRAFTS_STORE, "readwrite");
      tx.objectStore(DRAFTS_STORE).put(draft);
      await idbTransactionComplete(tx);
    },
    async deleteDraft(draftKey) {
      const db = await openDb();
      const tx = db.transaction(DRAFTS_STORE, "readwrite");
      tx.objectStore(DRAFTS_STORE).delete(draftKey);
      await idbTransactionComplete(tx);
    },
    async getAllReviewEvents() {
      const db = await openDb();
      const tx = db.transaction(REVIEW_EVENTS_STORE, "readonly");
      const rows: unknown = await idbRequestToPromise(
        tx.objectStore(REVIEW_EVENTS_STORE).getAll(),
      );
      await idbTransactionComplete(tx);
      if (!Array.isArray(rows)) return [];
      const parsed: OfflineReviewEvent[] = [];
      for (const row of rows) {
        const result = OfflineReviewEventSchema.safeParse(row);
        if (result.success) {
          parsed.push(result.data);
        }
      }
      return parsed;
    },
    async putReviewEvent(entry) {
      const db = await openDb();
      const tx = db.transaction(REVIEW_EVENTS_STORE, "readwrite");
      tx.objectStore(REVIEW_EVENTS_STORE).put(entry);
      await idbTransactionComplete(tx);
    },
    async deleteReviewEvent(clientEventId) {
      const db = await openDb();
      const tx = db.transaction(REVIEW_EVENTS_STORE, "readwrite");
      tx.objectStore(REVIEW_EVENTS_STORE).delete(clientEventId);
      await idbTransactionComplete(tx);
    },
    async getAllReviewCaches() {
      const db = await openDb();
      const tx = db.transaction(REVIEW_CACHE_STORE, "readonly");
      const rows: unknown = await idbRequestToPromise(
        tx.objectStore(REVIEW_CACHE_STORE).getAll(),
      );
      await idbTransactionComplete(tx);
      if (!Array.isArray(rows)) return [];
      const parsed: CachedDailyReview[] = [];
      for (const row of rows) {
        const result = CachedDailyReviewSchema.safeParse(row);
        if (result.success) {
          parsed.push(result.data);
        }
      }
      return parsed;
    },
    async putReviewCache(entry) {
      const db = await openDb();
      const tx = db.transaction(REVIEW_CACHE_STORE, "readwrite");
      tx.objectStore(REVIEW_CACHE_STORE).put(entry);
      await idbTransactionComplete(tx);
    },
    async deleteReviewCaches(keys) {
      const db = await openDb();
      const tx = db.transaction(REVIEW_CACHE_STORE, "readwrite");
      const store = tx.objectStore(REVIEW_CACHE_STORE);
      for (const key of keys) store.delete(key);
      await idbTransactionComplete(tx);
    },
    async clearAll() {
      const db = await openDb();
      const tx = db.transaction(
        [META_STORE, DRAFTS_STORE, REVIEW_EVENTS_STORE, REVIEW_CACHE_STORE],
        "readwrite",
      );
      tx.objectStore(META_STORE).clear();
      tx.objectStore(DRAFTS_STORE).clear();
      tx.objectStore(REVIEW_EVENTS_STORE).clear();
      tx.objectStore(REVIEW_CACHE_STORE).clear();
      await idbTransactionComplete(tx);
    },
  };
}

interface FallbackStoreState {
  activeSpaceId: string | null;
  activeOwnerId: string | null;
  drafts: Map<string, OfflineNoteDraft>;
  reviewEvents: Map<string, OfflineReviewEvent>;
  reviewCaches: Map<string, CachedDailyReview>;
}

function emptyFallbackState(): FallbackStoreState {
  return {
    activeSpaceId: null,
    activeOwnerId: null,
    drafts: new Map<string, OfflineNoteDraft>(),
    reviewEvents: new Map<string, OfflineReviewEvent>(),
    reviewCaches: new Map<string, CachedDailyReview>(),
  };
}

function readLocalStorageFallback(): FallbackStoreState {
  const empty = emptyFallbackState();
  if (typeof globalThis.localStorage === "undefined") {
    return empty;
  }
  try {
    const raw = globalThis.localStorage.getItem(FALLBACK_STORAGE_KEY);
    if (raw === null) return empty;
    const parsed = FallbackStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return empty;
    return {
      activeSpaceId: parsed.data.activeSpaceId,
      activeOwnerId: parsed.data.activeOwnerId,
      drafts: new Map(
        parsed.data.drafts.map((draft) => [draft.draftKey, draft]),
      ),
      reviewEvents: new Map(
        parsed.data.reviewEvents.map((entry) => [entry.clientEventId, entry]),
      ),
      reviewCaches: new Map(
        parsed.data.reviewCaches.map((entry) => [entry.cacheKey, entry]),
      ),
    };
  } catch {
    return empty;
  }
}

function writeLocalStorageFallback(state: FallbackStoreState): void {
  if (typeof globalThis.localStorage === "undefined") {
    return;
  }
  try {
    globalThis.localStorage.setItem(
      FALLBACK_STORAGE_KEY,
      JSON.stringify({
        activeSpaceId: state.activeSpaceId,
        activeOwnerId: state.activeOwnerId,
        drafts: Array.from(state.drafts.values()),
        reviewEvents: Array.from(state.reviewEvents.values()),
        reviewCaches: Array.from(state.reviewCaches.values()),
      }),
    );
  } catch (err) {
    const detail =
      err instanceof Error && err.message.trim().length > 0
        ? ` (${err.message})`
        : "";
    throw new Error(
      `Could not save offline data to browser storage${detail}.`,
      { cause: err },
    );
  }
}

function createStorageFallbackBackend(): OfflineStoreBackend {
  let memoryFallback: FallbackStoreState | null = null;

  function loadState(): FallbackStoreState {
    if (typeof globalThis.localStorage !== "undefined") {
      return readLocalStorageFallback();
    }
    memoryFallback ??= emptyFallbackState();
    return memoryFallback;
  }

  function persistState(state: FallbackStoreState) {
    if (typeof globalThis.localStorage !== "undefined") {
      writeLocalStorageFallback(state);
    } else {
      memoryFallback = state;
    }
  }

  return {
    async getMeta(key) {
      const state = loadState();
      if (key === ACTIVE_SPACE_KEY) return state.activeSpaceId;
      if (key === ACTIVE_OWNER_KEY) return state.activeOwnerId;
      return null;
    },
    async setMeta(key, value) {
      const state = loadState();
      if (key === ACTIVE_SPACE_KEY) {
        state.activeSpaceId = value;
        persistState(state);
      } else if (key === ACTIVE_OWNER_KEY) {
        state.activeOwnerId = value;
        persistState(state);
      }
    },
    async getAllDrafts() {
      return Array.from(loadState().drafts.values());
    },
    async putDraft(draft) {
      const state = loadState();
      state.drafts.set(draft.draftKey, draft);
      persistState(state);
    },
    async deleteDraft(draftKey) {
      const state = loadState();
      state.drafts.delete(draftKey);
      persistState(state);
    },
    async getAllReviewEvents() {
      return Array.from(loadState().reviewEvents.values());
    },
    async putReviewEvent(entry) {
      const state = loadState();
      state.reviewEvents.set(entry.clientEventId, entry);
      persistState(state);
    },
    async deleteReviewEvent(clientEventId) {
      const state = loadState();
      state.reviewEvents.delete(clientEventId);
      persistState(state);
    },
    async getAllReviewCaches() {
      return Array.from(loadState().reviewCaches.values());
    },
    async putReviewCache(entry) {
      const state = loadState();
      state.reviewCaches.set(entry.cacheKey, entry);
      persistState(state);
    },
    async deleteReviewCaches(keys) {
      const state = loadState();
      for (const key of keys) state.reviewCaches.delete(key);
      persistState(state);
    },
    async clearAll() {
      const cleared = emptyFallbackState();
      if (typeof globalThis.localStorage !== "undefined") {
        try {
          globalThis.localStorage.removeItem(FALLBACK_STORAGE_KEY);
        } catch {
          try {
            writeLocalStorageFallback(cleared);
          } catch {
            memoryFallback = cleared;
            return;
          }
        }
      }
      memoryFallback = cleared;
    },
  };
}

const ServerNotePatchSchema = z.object({
  id: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  title: z.string().optional(),
  bodyMarkdown: z.string().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  updatedAt: z.string().min(1).optional(),
});

function sortDraftsByUpdatedDesc(
  drafts: readonly OfflineNoteDraft[],
): readonly OfflineNoteDraft[] {
  return [...drafts].sort((left, right) => {
    const cmp = right.updatedAt.localeCompare(left.updatedAt);
    if (cmp !== 0) return cmp;
    return right.draftKey.localeCompare(left.draftKey);
  });
}

export function createOfflineStore(options?: {
  readonly indexedDB?: IDBFactory | null | undefined;
}): OfflineStore {
  const idbFactory =
    options?.indexedDB !== undefined
      ? options.indexedDB
      : typeof globalThis.indexedDB !== "undefined"
        ? globalThis.indexedDB
        : null;
  const backend =
    idbFactory !== null
      ? createIndexedDbBackend(idbFactory)
      : createStorageFallbackBackend();
  const inFlightFlushes = new Map<
    string,
    Promise<FlushOfflineNoteDraftsResult>
  >();
  const inFlightReviewFlushes = new Map<
    string,
    Promise<FlushOfflineReviewQueueResult>
  >();
  let generation = 0;
  const clearListeners = new Set<() => void>();
  let mutationQueue: Promise<void> = Promise.resolve();

  function enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationQueue.then(fn, fn);
    mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function isGenerationStale(expectedGeneration: number | undefined): boolean {
    return (
      expectedGeneration !== undefined && expectedGeneration !== generation
    );
  }

  function notifyClearListeners(): void {
    for (const listener of clearListeners) {
      try {
        listener();
      } catch {
        continue;
      }
    }
  }

  async function ensureSpaceUnlocked(
    spaceId: string,
    ownerId?: string | null,
    expectedGeneration?: number,
  ): Promise<EnsureOfflineSpaceResult> {
    if (isGenerationStale(expectedGeneration)) {
      return { spaceId, wiped: false, previousSpaceId: null, aborted: true };
    }
    const normalizedOwnerId =
      ownerId !== undefined && ownerId !== null && ownerId.length > 0
        ? ownerId
        : null;
    const [previousSpaceId, previousOwnerId] = await Promise.all([
      backend.getMeta(ACTIVE_SPACE_KEY),
      backend.getMeta(ACTIVE_OWNER_KEY),
    ]);
    if (isGenerationStale(expectedGeneration)) {
      return { spaceId, wiped: false, previousSpaceId: null, aborted: true };
    }
    if (previousSpaceId !== null && previousSpaceId !== spaceId) {
      await backend.clearAll();
      if (isGenerationStale(expectedGeneration)) {
        return { spaceId, wiped: false, previousSpaceId: null, aborted: true };
      }
      await backend.setMeta(ACTIVE_SPACE_KEY, spaceId);
      if (normalizedOwnerId !== null) {
        await backend.setMeta(ACTIVE_OWNER_KEY, normalizedOwnerId);
      }
      return { spaceId, wiped: true, previousSpaceId };
    }
    if (
      normalizedOwnerId !== null &&
      previousOwnerId !== null &&
      previousOwnerId !== normalizedOwnerId
    ) {
      await backend.clearAll();
      if (isGenerationStale(expectedGeneration)) {
        return { spaceId, wiped: false, previousSpaceId: null, aborted: true };
      }
      await backend.setMeta(ACTIVE_SPACE_KEY, spaceId);
      await backend.setMeta(ACTIVE_OWNER_KEY, normalizedOwnerId);
      return { spaceId, wiped: true, previousSpaceId };
    }
    if (previousSpaceId === null) {
      const [existingDrafts, existingReviews, existingCaches] =
        await Promise.all([
          backend.getAllDrafts(),
          backend.getAllReviewEvents(),
          backend.getAllReviewCaches(),
        ]);
      if (isGenerationStale(expectedGeneration)) {
        return { spaceId, wiped: false, previousSpaceId: null, aborted: true };
      }
      const hasForeign =
        existingDrafts.some((draft) => draft.spaceId !== spaceId) ||
        existingReviews.some((entry) => entry.spaceId !== spaceId) ||
        existingCaches.some((entry) => entry.spaceId !== spaceId);
      if (hasForeign) {
        await backend.clearAll();
        if (isGenerationStale(expectedGeneration)) {
          return {
            spaceId,
            wiped: false,
            previousSpaceId: null,
            aborted: true,
          };
        }
        await backend.setMeta(ACTIVE_SPACE_KEY, spaceId);
        if (normalizedOwnerId !== null) {
          await backend.setMeta(ACTIVE_OWNER_KEY, normalizedOwnerId);
        }
        return { spaceId, wiped: true, previousSpaceId: null };
      }
      await backend.setMeta(ACTIVE_SPACE_KEY, spaceId);
    }
    if (
      normalizedOwnerId !== null &&
      previousOwnerId !== normalizedOwnerId &&
      !isGenerationStale(expectedGeneration)
    ) {
      await backend.setMeta(ACTIVE_OWNER_KEY, normalizedOwnerId);
    }
    return { spaceId, wiped: false, previousSpaceId };
  }

  function ensureSpace(
    spaceId: string,
    ownerId?: string | null,
    options?: EnsureOfflineSpaceOptions,
  ): Promise<EnsureOfflineSpaceResult> {
    if (isGenerationStale(options?.expectedGeneration)) {
      return Promise.resolve({
        spaceId,
        wiped: false,
        previousSpaceId: null,
        aborted: true,
      });
    }
    return enqueueMutation(() =>
      ensureSpaceUnlocked(spaceId, ownerId, options?.expectedGeneration),
    );
  }

  function sortReviewEventsChronologically(
    entries: readonly OfflineReviewEvent[],
  ): readonly OfflineReviewEvent[] {
    return [...entries].sort((left, right) => {
      const cmp = left.createdAt.localeCompare(right.createdAt);
      if (cmp !== 0) return cmp;
      return left.clientEventId.localeCompare(right.clientEventId);
    });
  }

  async function listReviewEvents(
    spaceId: string,
  ): Promise<readonly OfflineReviewEvent[]> {
    const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
    if (activeSpaceId !== spaceId) {
      return [];
    }
    const all = await backend.getAllReviewEvents();
    return sortReviewEventsChronologically(
      all.filter((entry) => entry.spaceId === spaceId),
    );
  }

  async function pruneCachedDailyReviewsUnlocked(params: {
    readonly spaceId: string;
    readonly events: readonly ReviewEventInput[];
    readonly expectedGeneration?: number | undefined;
  }): Promise<void> {
    if (
      params.events.length === 0 ||
      isGenerationStale(params.expectedGeneration)
    ) {
      return;
    }
    const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
    if (
      activeSpaceId !== params.spaceId ||
      isGenerationStale(params.expectedGeneration)
    ) {
      return;
    }
    const all = await backend.getAllReviewCaches();
    for (const entry of all) {
      if (isGenerationStale(params.expectedGeneration)) {
        return;
      }
      if (entry.spaceId !== params.spaceId) {
        continue;
      }
      const nextPlan = pruneDailyReviewPlan(entry.plan, params.events);
      if (nextPlan !== entry.plan) {
        await backend.putReviewCache({
          ...entry,
          plan: nextPlan,
        });
      }
    }
  }

  function pruneCachedDailyReviews(params: {
    readonly spaceId: string;
    readonly events: readonly ReviewEventInput[];
    readonly expectedGeneration?: number | undefined;
  }): Promise<void> {
    if (
      params.events.length === 0 ||
      isGenerationStale(params.expectedGeneration)
    ) {
      return Promise.resolve();
    }
    return enqueueMutation(() => pruneCachedDailyReviewsUnlocked(params));
  }

  async function flushReviewEventsInternal(params: {
    readonly spaceId: string;
    readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
      readonly results: readonly SyncPushNoteOpResult[];
    }>;
  }): Promise<FlushOfflineReviewQueueResult> {
    const startGeneration = generation;
    const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
    if (activeSpaceId !== params.spaceId || generation !== startGeneration) {
      return {
        flushedCount: 0,
        conflictCount: 0,
        errorCount: 0,
        appliedEventIds: [],
      };
    }
    const all = await backend.getAllReviewEvents();
    const queued = sortReviewEventsChronologically(
      all.filter(
        (entry) =>
          entry.spaceId === params.spaceId && entry.status === "queued",
      ),
    );
    if (queued.length === 0) {
      return {
        flushedCount: 0,
        conflictCount: 0,
        errorCount: 0,
        appliedEventIds: [],
      };
    }

    let flushedCount = 0;
    let conflictCount = 0;
    let errorCount = 0;
    const appliedEventIds: string[] = [];

    for (
      let offset = 0;
      offset < queued.length;
      offset += SYNC_PUSH_MAX_BATCH_SIZE
    ) {
      if (
        generation !== startGeneration ||
        (await backend.getMeta(ACTIVE_SPACE_KEY)) !== params.spaceId
      ) {
        break;
      }
      const batch = queued.slice(offset, offset + SYNC_PUSH_MAX_BATCH_SIZE);
      const ops: SyncPushOpInput[] = batch.map((entry) => ({
        clientOpId: entry.clientEventId,
        kind: "review.event.record",
        event: entry.event,
      }));
      const response = await params.pushSyncOps(ops);
      const resultsByOpId = new Map(
        response.results.map((result) => [result.clientOpId, result]),
      );
      const continued = await enqueueMutation(async () => {
        if (
          generation !== startGeneration ||
          (await backend.getMeta(ACTIVE_SPACE_KEY)) !== params.spaceId
        ) {
          return false;
        }
        const batchAppliedEvents: ReviewEventInput[] = [];
        for (const entry of batch) {
          const result = resultsByOpId.get(entry.clientEventId);
          if (result?.status === "applied") {
            batchAppliedEvents.push(entry.event);
          }
        }
        if (batchAppliedEvents.length > 0) {
          await pruneCachedDailyReviewsUnlocked({
            spaceId: params.spaceId,
            events: batchAppliedEvents,
            expectedGeneration: startGeneration,
          });
        }
        for (const entry of batch) {
          if (generation !== startGeneration) {
            return false;
          }
          const result = resultsByOpId.get(entry.clientEventId);
          if (result === undefined) {
            continue;
          }
          switch (result.status) {
            case "applied":
              await backend.deleteReviewEvent(entry.clientEventId);
              appliedEventIds.push(entry.clientEventId);
              flushedCount += 1;
              break;
            case "conflict":
              await backend.putReviewEvent({
                ...entry,
                status: "conflict",
                errorMessage:
                  result.message ??
                  "Review event conflicted with an existing record.",
              });
              conflictCount += 1;
              break;
            case "rejected":
              await backend.putReviewEvent({
                ...entry,
                status: "error",
                errorMessage:
                  result.message ?? "Review event was rejected by the server.",
              });
              errorCount += 1;
              break;
            default: {
              const unhandled: never = result.status;
              return unhandled;
            }
          }
        }
        return true;
      });
      if (!continued) {
        break;
      }
    }

    return {
      flushedCount,
      conflictCount,
      errorCount,
      appliedEventIds,
    };
  }

  async function listDrafts(
    spaceId: string,
  ): Promise<readonly OfflineNoteDraft[]> {
    const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
    if (activeSpaceId !== spaceId) {
      return [];
    }
    const all = await backend.getAllDrafts();
    return sortDraftsByUpdatedDesc(
      all.filter((draft) => draft.spaceId === spaceId),
    );
  }

  async function flushDraftsInternal(params: {
    readonly spaceId: string;
    readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
      readonly results: readonly SyncPushNoteOpResult[];
    }>;
  }): Promise<FlushOfflineNoteDraftsResult> {
    const startGeneration = generation;
    const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
    if (activeSpaceId !== params.spaceId || generation !== startGeneration) {
      return {
        flushedCount: 0,
        conflictCount: 0,
        errorCount: 0,
        appliedNotes: [],
      };
    }
    const all = await backend.getAllDrafts();
    const queued = all.filter(
      (draft) => draft.spaceId === params.spaceId && draft.status === "queued",
    );
    if (queued.length === 0) {
      return {
        flushedCount: 0,
        conflictCount: 0,
        errorCount: 0,
        appliedNotes: [],
      };
    }

    let flushedCount = 0;
    let conflictCount = 0;
    let errorCount = 0;
    const appliedNotes: AppliedOfflineNote[] = [];

    interface FlushAttemptDescriptor {
      readonly draft: OfflineNoteDraft;
      readonly sentOpId: string;
      readonly sentBodyMarkdown: string;
      readonly includeLinks: boolean;
      readonly stage: ReflectRecoveryAttemptStage;
    }

    const buildPushOp = (entry: FlushAttemptDescriptor): SyncPushOpInput => ({
      clientOpId: entry.sentOpId,
      kind: "note.upsert",
      ...(entry.draft.noteId !== null
        ? { noteId: entry.draft.noteId }
        : { createOnly: true }),
      title: entry.draft.title,
      slug: entry.draft.slug,
      bodyMarkdown: entry.sentBodyMarkdown,
      ...(entry.includeLinks &&
      entry.draft.links !== undefined &&
      entry.draft.links.length > 0
        ? { links: [...entry.draft.links] }
        : {}),
      ...(entry.draft.baseSyncSeq !== undefined
        ? { baseSyncSeq: entry.draft.baseSyncSeq }
        : {}),
      ...(entry.draft.baseUpdatedAt !== undefined
        ? { baseUpdatedAt: entry.draft.baseUpdatedAt }
        : {}),
    });

    const applyBatchResults = async (
      entries: readonly FlushAttemptDescriptor[],
      resultsByOpId: ReadonlyMap<string, SyncPushNoteOpResult>,
    ): Promise<{
      readonly continued: boolean;
      readonly nextRetries: readonly FlushAttemptDescriptor[];
    }> => {
      const nextRetries: FlushAttemptDescriptor[] = [];

      const continued = await enqueueMutation(async () => {
        if (
          generation !== startGeneration ||
          (await backend.getMeta(ACTIVE_SPACE_KEY)) !== params.spaceId
        ) {
          return false;
        }
        const currentDrafts = await backend.getAllDrafts();
        const latestByKey = new Map(
          currentDrafts.map((entry) => [entry.draftKey, entry]),
        );

        for (const entry of entries) {
          if (generation !== startGeneration) {
            return false;
          }
          const { draft, sentOpId, sentBodyMarkdown } = entry;
          const latest = latestByKey.get(draft.draftKey);
          if (latest === undefined) {
            continue;
          }
          const result = resultsByOpId.get(sentOpId);
          if (result === undefined) {
            continue;
          }
          if (latest.clientOpId !== draft.clientOpId) {
            if (result.status !== "applied") {
              continue;
            }
            const parsedServer =
              result.serverRecord !== undefined
                ? ServerNotePatchSchema.safeParse(result.serverRecord)
                : null;
            const server = parsedServer?.success
              ? parsedServer.data
              : undefined;
            const resolvedId =
              result.entityId ?? server?.id ?? draft.noteId ?? "";
            const sameBase =
              latest.baseSyncSeq === draft.baseSyncSeq &&
              latest.baseUpdatedAt === draft.baseUpdatedAt;
            const nextNoteId =
              latest.noteId ?? (resolvedId.length > 0 ? resolvedId : null);
            const nextBaseSyncSeq = sameBase
              ? (server?.syncSeq ?? latest.baseSyncSeq)
              : latest.baseSyncSeq;
            const nextBaseUpdatedAt = sameBase
              ? (server?.updatedAt ?? latest.baseUpdatedAt)
              : latest.baseUpdatedAt;
            await backend.putDraft({
              ...latest,
              noteId: nextNoteId,
              ...(nextBaseSyncSeq !== undefined
                ? { baseSyncSeq: nextBaseSyncSeq }
                : {}),
              ...(nextBaseUpdatedAt !== undefined
                ? { baseUpdatedAt: nextBaseUpdatedAt }
                : {}),
            });
            if (resolvedId.length > 0) {
              appliedNotes.push({
                draftKey: draft.draftKey,
                noteId: resolvedId,
                slug: server?.slug ?? draft.slug,
                title: server?.title ?? draft.title,
                bodyMarkdown: server?.bodyMarkdown ?? sentBodyMarkdown,
                ...(server?.syncSeq !== undefined
                  ? { syncSeq: server.syncSeq }
                  : {}),
                ...(server?.updatedAt !== undefined
                  ? { updatedAt: server.updatedAt }
                  : {}),
              });
            }
            flushedCount += 1;
            continue;
          }
          switch (result.status) {
            case "applied": {
              await backend.deleteDraft(draft.draftKey);
              const parsedServer =
                result.serverRecord !== undefined
                  ? ServerNotePatchSchema.safeParse(result.serverRecord)
                  : null;
              const server = parsedServer?.success
                ? parsedServer.data
                : undefined;
              const resolvedId =
                result.entityId ?? server?.id ?? draft.noteId ?? "";
              if (resolvedId.length > 0) {
                appliedNotes.push({
                  draftKey: draft.draftKey,
                  noteId: resolvedId,
                  slug: server?.slug ?? draft.slug,
                  title: server?.title ?? draft.title,
                  bodyMarkdown: server?.bodyMarkdown ?? sentBodyMarkdown,
                  ...(server?.syncSeq !== undefined
                    ? { syncSeq: server.syncSeq }
                    : {}),
                  ...(server?.updatedAt !== undefined
                    ? { updatedAt: server.updatedAt }
                    : {}),
                });
              }
              flushedCount += 1;
              break;
            }
            case "conflict": {
              await backend.putDraft({
                ...draft,
                status: "conflict",
                errorMessage:
                  result.message ??
                  result.reason ??
                  "Note changed on the server.",
              });
              conflictCount += 1;
              break;
            }
            case "rejected": {
              const sourceLinks = draft.links ?? [];
              const isReflectDraft =
                draft.noteId === null && sourceLinks.length > 0;
              const hasExplicitLinks = entry.includeLinks && isReflectDraft;
              const hasBodyLinks =
                parseNoteReferences(sentBodyMarkdown).length > 0;
              const canRecover =
                isReflectDraft &&
                entry.stage !== "stripped_all" &&
                isMissingLinkTargetError(result, {
                  hasLinks: hasExplicitLinks || hasBodyLinks,
                  isNewNote: true,
                });
              if (canRecover) {
                const candidate = computeNextReflectRecoveryStep({
                  originalBodyMarkdown: draft.bodyMarkdown,
                  sourceLinks,
                  currentStage: entry.stage,
                });
                if (candidate !== null) {
                  const nextRecovery: OfflineNoteDraftRecovery = {
                    stage: candidate.stage,
                    clientOpId: createDraftOpId(),
                    bodyMarkdown: candidate.bodyMarkdown,
                    includeLinks: candidate.includeLinks,
                  };
                  const persistedDraft: OfflineNoteDraft = {
                    ...latest,
                    recovery: nextRecovery,
                  };
                  await backend.putDraft(persistedDraft);
                  nextRetries.push({
                    draft: persistedDraft,
                    sentOpId: nextRecovery.clientOpId,
                    sentBodyMarkdown: nextRecovery.bodyMarkdown,
                    includeLinks: nextRecovery.includeLinks,
                    stage: nextRecovery.stage,
                  });
                  break;
                }
              }
              await backend.putDraft({
                ...latest,
                status: "error",
                errorMessage:
                  result.message ?? result.reason ?? "Note sync was rejected.",
              });
              errorCount += 1;
              break;
            }
            default: {
              const unhandled: never = result.status;
              return unhandled;
            }
          }
        }
        return true;
      });

      return { continued, nextRetries };
    };

    for (
      let offset = 0;
      offset < queued.length;
      offset += SYNC_PUSH_MAX_BATCH_SIZE
    ) {
      if (
        generation !== startGeneration ||
        (await backend.getMeta(ACTIVE_SPACE_KEY)) !== params.spaceId
      ) {
        break;
      }
      const batch = queued.slice(offset, offset + SYNC_PUSH_MAX_BATCH_SIZE);
      const initialDescriptors: FlushAttemptDescriptor[] = batch.map(
        (draft) => {
          if (draft.recovery !== undefined) {
            return {
              draft,
              sentOpId: draft.recovery.clientOpId,
              sentBodyMarkdown: draft.recovery.bodyMarkdown,
              includeLinks: draft.recovery.includeLinks,
              stage: draft.recovery.stage,
            };
          }
          return {
            draft,
            sentOpId: draft.clientOpId,
            sentBodyMarkdown: draft.bodyMarkdown,
            includeLinks: draft.links !== undefined && draft.links.length > 0,
            stage: "initial",
          };
        },
      );
      const ops: SyncPushOpInput[] = initialDescriptors.map(buildPushOp);

      const response = await params.pushSyncOps(ops);
      const resultsByOpId = new Map(
        response.results.map((result) => [result.clientOpId, result]),
      );
      let stepResult = await applyBatchResults(
        initialDescriptors,
        resultsByOpId,
      );
      if (!stepResult.continued) {
        break;
      }

      for (
        let retryAttempt = 0;
        retryAttempt < 3 && stepResult.nextRetries.length > 0;
        retryAttempt += 1
      ) {
        if (
          generation !== startGeneration ||
          (await backend.getMeta(ACTIVE_SPACE_KEY)) !== params.spaceId
        ) {
          stepResult = { continued: false, nextRetries: [] };
          break;
        }
        const retryDescriptors = stepResult.nextRetries;
        const retryOps: SyncPushOpInput[] = retryDescriptors.map(buildPushOp);
        const retryResponse = await params.pushSyncOps(retryOps);
        const retryResultsByOpId = new Map(
          retryResponse.results.map((result) => [result.clientOpId, result]),
        );
        stepResult = await applyBatchResults(
          retryDescriptors,
          retryResultsByOpId,
        );
        if (!stepResult.continued) {
          break;
        }
      }

      if (!stepResult.continued) {
        break;
      }
    }

    return {
      flushedCount,
      conflictCount,
      errorCount,
      appliedNotes,
    };
  }

  return {
    getGeneration: () => generation,
    subscribeClear(listener) {
      clearListeners.add(listener);
      return () => {
        clearListeners.delete(listener);
      };
    },
    readActiveSpaceId: () => backend.getMeta(ACTIVE_SPACE_KEY),
    readActiveOwnerId: () => backend.getMeta(ACTIVE_OWNER_KEY),
    ensureSpace,
    saveDraft(input) {
      if (isGenerationStale(input.expectedGeneration)) {
        return Promise.reject(new OfflineStoreStaleGenerationError());
      }
      return enqueueMutation(async () => {
        if (isGenerationStale(input.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        const ensured = await ensureSpaceUnlocked(
          input.spaceId,
          undefined,
          input.expectedGeneration,
        );
        if (
          ensured.aborted === true ||
          isGenerationStale(input.expectedGeneration)
        ) {
          throw new OfflineStoreStaleGenerationError();
        }
        const clientOpId = input.clientOpId ?? createDraftOpId();
        const draftKey = buildOfflineDraftKey({
          draftKey: input.draftKey,
          noteId: input.noteId,
          slug: input.slug,
          clientOpId,
        });
        const existingDrafts = await backend.getAllDrafts();
        if (isGenerationStale(input.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        const occupiedSlugs = new Set<string>(input.extraOccupiedSlugs ?? []);
        for (const existing of existingDrafts) {
          if (existing.spaceId !== input.spaceId) continue;
          if (existing.draftKey === draftKey) continue;
          if (
            input.noteId !== undefined &&
            input.noteId !== null &&
            existing.noteId === input.noteId
          ) {
            continue;
          }
          occupiedSlugs.add(existing.slug);
        }
        let resolvedSlug = input.slug;
        if (occupiedSlugs.has(resolvedSlug)) {
          if (input.autoAllocateSlug === false) {
            throw new Error(
              "A Note or offline draft with this slug already exists.",
            );
          }
          resolvedSlug = allocateAvailableNoteSlug(resolvedSlug, occupiedSlugs);
        }
        const existingDraft = existingDrafts.find(
          (existing) =>
            existing.spaceId === input.spaceId &&
            existing.draftKey === draftKey,
        );
        const existingReflectLinks =
          existingDraft !== undefined &&
          existingDraft.noteId === null &&
          (input.noteId ?? null) === null &&
          existingDraft.links !== undefined &&
          existingDraft.links.length > 0
            ? existingDraft.links
            : undefined;
        const existingSourceDeleted =
          existingDraft?.recovery?.stage === "stripped_source_deleted" ||
          (existingDraft?.recovery?.stage === "stripped_all" &&
            !existingDraft.recovery.includeLinks);

        let parsedLinks: NoteLinkInput[] | undefined;
        if (input.links !== undefined) {
          parsedLinks = OfflineNoteLinksSchema.parse(input.links);
        } else if (existingReflectLinks !== undefined) {
          if (existingSourceDeleted) {
            parsedLinks = [...existingReflectLinks];
          } else {
            const editedRefs = parseNoteReferences(input.bodyMarkdown);
            const sourceTargetKeys = new Set(
              existingReflectLinks.map(
                (link) => `${link.toType}:${link.toId.toLowerCase()}`,
              ),
            );
            const seenRefreshed = new Set<string>();
            const refreshedLinks: NoteLinkInput[] = [];
            for (const ref of editedRefs) {
              const targetKey = `${ref.toType}:${ref.toId}`;
              if (!sourceTargetKeys.has(targetKey)) {
                continue;
              }
              const edgeKey = `${targetKey}:${ref.relation}`;
              if (seenRefreshed.has(edgeKey)) {
                continue;
              }
              seenRefreshed.add(edgeKey);
              refreshedLinks.push({
                toType: ref.toType,
                toId: ref.toId,
                relation: ref.relation,
              });
            }
            parsedLinks =
              refreshedLinks.length > 0 ? refreshedLinks : undefined;
          }
        }

        let parsedRecovery: OfflineNoteDraftRecovery | undefined;
        if (input.initialRecovery !== undefined) {
          parsedRecovery = OfflineNoteDraftRecoverySchema.parse({
            ...input.initialRecovery,
            clientOpId: createDraftOpId(),
          });
        } else if (
          existingReflectLinks !== undefined &&
          existingSourceDeleted &&
          parsedLinks !== undefined &&
          parsedLinks.length > 0
        ) {
          const candidate = computeNextReflectRecoveryStep({
            originalBodyMarkdown: input.bodyMarkdown,
            sourceLinks: parsedLinks,
            currentStage: "initial",
          });
          if (candidate !== null) {
            parsedRecovery = OfflineNoteDraftRecoverySchema.parse({
              stage:
                candidate.stage === "stripped_all"
                  ? "stripped_all"
                  : "stripped_source_deleted",
              clientOpId: createDraftOpId(),
              bodyMarkdown: candidate.bodyMarkdown,
              includeLinks: false,
            });
          }
        }
        const draft: OfflineNoteDraft = {
          draftKey,
          spaceId: input.spaceId,
          clientOpId,
          noteId: input.noteId ?? null,
          title: input.title,
          slug: resolvedSlug,
          bodyMarkdown: input.bodyMarkdown,
          ...(parsedLinks !== undefined ? { links: parsedLinks } : {}),
          ...(parsedRecovery !== undefined ? { recovery: parsedRecovery } : {}),
          ...(input.baseSyncSeq !== undefined
            ? { baseSyncSeq: input.baseSyncSeq }
            : {}),
          ...(input.baseUpdatedAt !== undefined
            ? { baseUpdatedAt: input.baseUpdatedAt }
            : {}),
          updatedAt: input.updatedAt ?? new Date().toISOString(),
          status: "queued",
        };
        if (isGenerationStale(input.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        await backend.putDraft(draft);
        return draft;
      });
    },
    listDrafts,
    async getDraft(spaceId, draftKeyOrNoteId) {
      const drafts = await listDrafts(spaceId);
      return (
        drafts.find(
          (draft) =>
            draft.draftKey === draftKeyOrNoteId ||
            draft.noteId === draftKeyOrNoteId ||
            `note:${draftKeyOrNoteId}` === draft.draftKey,
        ) ?? null
      );
    },
    deleteDraft: (draftKey) =>
      enqueueMutation(() => backend.deleteDraft(draftKey)),
    enqueueReviewEvent(input) {
      if (isGenerationStale(input.expectedGeneration)) {
        return Promise.reject(new OfflineStoreStaleGenerationError());
      }
      return enqueueMutation(async () => {
        if (isGenerationStale(input.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        const ensured = await ensureSpaceUnlocked(
          input.spaceId,
          undefined,
          input.expectedGeneration,
        );
        if (
          ensured.aborted === true ||
          isGenerationStale(input.expectedGeneration)
        ) {
          throw new OfflineStoreStaleGenerationError();
        }
        const parsedEvent = ReviewEventInputSchema.parse(input.event);
        const existingAll = await backend.getAllReviewEvents();
        if (isGenerationStale(input.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        const existing = existingAll.find(
          (entry) =>
            entry.spaceId === input.spaceId &&
            entry.clientEventId === parsedEvent.clientEventId,
        );
        if (existing !== undefined) {
          return existing;
        }
        const entry: OfflineReviewEvent = {
          clientEventId: parsedEvent.clientEventId,
          spaceId: input.spaceId,
          event: parsedEvent,
          createdAt: input.createdAt ?? parsedEvent.reviewedAt,
          status: "queued",
        };
        await backend.putReviewEvent(entry);
        return entry;
      });
    },
    listReviewEvents,
    deleteReviewEvent: (clientEventId) =>
      enqueueMutation(() => backend.deleteReviewEvent(clientEventId)),
    cacheDailyReview(params) {
      if (isGenerationStale(params.expectedGeneration)) {
        return Promise.reject(new OfflineStoreStaleGenerationError());
      }
      return enqueueMutation(async () => {
        if (isGenerationStale(params.expectedGeneration)) {
          throw new OfflineStoreStaleGenerationError();
        }
        const ensured = await ensureSpaceUnlocked(
          params.spaceId,
          params.ownerId,
          params.expectedGeneration,
        );
        if (
          ensured.aborted === true ||
          isGenerationStale(params.expectedGeneration)
        ) {
          throw new OfflineStoreStaleGenerationError();
        }
        const parsedPlan = DailyReviewPlanSchema.parse(params.plan);
        const normalizedProjectId =
          params.projectId !== undefined &&
          params.projectId !== null &&
          params.projectId.length > 0
            ? params.projectId
            : null;
        const entry: CachedDailyReview = {
          cacheKey: buildReviewCacheKey(params.spaceId, normalizedProjectId),
          spaceId: params.spaceId,
          projectId: normalizedProjectId,
          plan: parsedPlan,
          cachedAt: params.cachedAt ?? new Date().toISOString(),
        };
        await backend.putReviewCache(entry);
        return entry;
      });
    },
    async readCachedDailyReview(params) {
      const activeSpaceId = await backend.getMeta(ACTIVE_SPACE_KEY);
      if (activeSpaceId !== params.spaceId) {
        return null;
      }
      const key = buildReviewCacheKey(params.spaceId, params.projectId);
      const all = await backend.getAllReviewCaches();
      return (
        all.find(
          (entry) => entry.spaceId === params.spaceId && entry.cacheKey === key,
        ) ?? null
      );
    },
    pruneCachedDailyReviews,
    invalidateReviewPlans: (target) =>
      enqueueMutation(async () => {
        const [spaceId, caches] = await Promise.all([
          backend.getMeta(ACTIVE_SPACE_KEY),
          backend.getAllReviewCaches(),
        ]);
        const keys = caches
          .filter((entry) => {
            if (entry.spaceId !== spaceId) return false;
            const { recall, rediscover, reflect, totalDueRecall } = entry.plan;
            if (totalDueRecall > recall.length) return true;
            return [...recall, ...rediscover, ...reflect].some((item) =>
              target.kind === "document"
                ? item.documentId === target.documentId
                : isSameLearningSubject(item.subject, target),
            );
          })
          .map((entry) => entry.cacheKey);
        if (keys.length) await backend.deleteReviewCaches(keys);
      }),
    async clear() {
      generation += 1;
      inFlightFlushes.clear();
      inFlightReviewFlushes.clear();
      notifyClearListeners();
      await enqueueMutation(() => backend.clearAll());
    },
    flushDrafts(params) {
      const existing = inFlightFlushes.get(params.spaceId);
      if (existing !== undefined) {
        return existing;
      }
      const pending = flushDraftsInternal(params).finally(() => {
        inFlightFlushes.delete(params.spaceId);
      });
      inFlightFlushes.set(params.spaceId, pending);
      return pending;
    },
    flushReviewEvents(params) {
      const existing = inFlightReviewFlushes.get(params.spaceId);
      if (existing !== undefined) {
        return existing;
      }
      const pending = flushReviewEventsInternal(params).finally(() => {
        inFlightReviewFlushes.delete(params.spaceId);
      });
      inFlightReviewFlushes.set(params.spaceId, pending);
      return pending;
    },
  };
}

let defaultStore: OfflineStore | null = null;

export function getOfflineStore(): OfflineStore {
  defaultStore ??= createOfflineStore();
  return defaultStore;
}

export function resetDefaultOfflineStoreForTests(
  store: OfflineStore | null = null,
): void {
  defaultStore = store;
}

export function getOfflineStoreGeneration(): number {
  return getOfflineStore().getGeneration();
}

export function subscribeOfflineStoreClear(listener: () => void): () => void {
  return getOfflineStore().subscribeClear(listener);
}

export function readOfflineStoreSpaceId(): Promise<string | null> {
  return getOfflineStore().readActiveSpaceId();
}

export function readOfflineStoreOwnerId(): Promise<string | null> {
  return getOfflineStore().readActiveOwnerId();
}

export function ensureOfflineSpace(
  spaceId: string,
  ownerId?: string | null,
  options?: EnsureOfflineSpaceOptions,
): Promise<EnsureOfflineSpaceResult> {
  return getOfflineStore().ensureSpace(spaceId, ownerId, options);
}

export function isAuthRejectedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return false;
  }
  const status = error.status;
  return status === 401 || status === 403;
}

async function readBrowserSessionIdentity(): Promise<BrowserSessionIdentity> {
  if (typeof window === "undefined" || readSupabasePublicEnv() === null) {
    return { kind: "not_configured" };
  }
  try {
    const supabase = createBrowserSupabaseClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userId = session?.user.id;
    if (typeof userId !== "string" || userId.length === 0) {
      return { kind: "signed_out" };
    }
    return { kind: "authenticated", userId };
  } catch {
    return { kind: "signed_out" };
  }
}

export async function recoverAuthorizedOfflineSpaceId(params?: {
  readonly error?: unknown;
  readonly store?: OfflineStore | undefined;
  readonly readSessionIdentity?:
    (() => Promise<BrowserSessionIdentity>) | undefined;
}): Promise<string | null> {
  const store = params?.store ?? getOfflineStore();
  if (isAuthRejectedError(params?.error)) {
    await store.clear();
    return null;
  }
  const session = await (
    params?.readSessionIdentity ?? readBrowserSessionIdentity
  )();
  if (session.kind === "signed_out") {
    await store.clear();
    return null;
  }
  const cachedSpaceId = await store.readActiveSpaceId();
  if (cachedSpaceId === null) {
    return null;
  }
  if (session.kind === "authenticated") {
    const cachedOwnerId = await store.readActiveOwnerId();
    if (cachedOwnerId === null || cachedOwnerId !== session.userId) {
      await store.clear();
      return null;
    }
  }
  return cachedSpaceId;
}

export async function isOfflineOwnerAuthorized(
  ownerId: string | null | undefined,
  params?: {
    readonly store?: OfflineStore | undefined;
    readonly readSessionIdentity?:
      (() => Promise<BrowserSessionIdentity>) | undefined;
  },
): Promise<boolean> {
  const store = params?.store ?? getOfflineStore();
  const session = await (
    params?.readSessionIdentity ?? readBrowserSessionIdentity
  )();
  if (session.kind === "not_configured") {
    return true;
  }
  if (session.kind === "signed_out") {
    await store.clear();
    return false;
  }
  if (
    ownerId !== undefined &&
    ownerId !== null &&
    ownerId.length > 0 &&
    session.userId !== ownerId
  ) {
    await store.clear();
    return false;
  }
  return true;
}

export function subscribeOfflineAuthInvalidation(
  onInvalidate: () => void,
): () => void {
  const unsubscribeStoreClear = getOfflineStore().subscribeClear(onInvalidate);
  if (typeof window === "undefined" || readSupabasePublicEnv() === null) {
    return unsubscribeStoreClear;
  }
  let lastObservedUserId: string | null = null;
  const supabase = createBrowserSupabaseClient();
  const {
    data: { subscription },
  } = supabase.auth.onAuthStateChange(
    (
      event: string,
      session: { readonly user?: { readonly id?: string } } | null,
    ) => {
      if (event === "SIGNED_OUT") {
        lastObservedUserId = null;
        void clearOfflineStore().catch(() => undefined);
        return;
      }
      const nextUserId = session?.user?.id;
      if (typeof nextUserId !== "string" || nextUserId.length === 0) {
        return;
      }
      if (lastObservedUserId !== null && lastObservedUserId !== nextUserId) {
        lastObservedUserId = nextUserId;
        void clearOfflineStore().catch(() => undefined);
        return;
      }
      lastObservedUserId = nextUserId;
      void readOfflineStoreOwnerId()
        .then((storedOwnerId) => {
          if (storedOwnerId !== null && storedOwnerId !== nextUserId) {
            return clearOfflineStore();
          }
          return undefined;
        })
        .catch(() => undefined);
    },
  );
  return () => {
    unsubscribeStoreClear();
    subscription.unsubscribe();
  };
}

export function saveOfflineNoteDraft(
  input: SaveOfflineNoteDraftInput,
): Promise<OfflineNoteDraft> {
  return getOfflineStore().saveDraft(input);
}

export function listOfflineNoteDrafts(
  spaceId: string,
): Promise<readonly OfflineNoteDraft[]> {
  return getOfflineStore().listDrafts(spaceId);
}

export function getOfflineNoteDraft(
  spaceId: string,
  draftKeyOrNoteId: string,
): Promise<OfflineNoteDraft | null> {
  return getOfflineStore().getDraft(spaceId, draftKeyOrNoteId);
}

export function deleteOfflineNoteDraft(draftKey: string): Promise<void> {
  return getOfflineStore().deleteDraft(draftKey);
}

export function clearOfflineStore(): Promise<void> {
  return getOfflineStore().clear();
}

export function flushOfflineNoteDrafts(params: {
  readonly spaceId: string;
  readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
    readonly results: readonly SyncPushNoteOpResult[];
  }>;
}): Promise<FlushOfflineNoteDraftsResult> {
  return getOfflineStore().flushDrafts(params);
}

export function enqueueOfflineReviewEvent(
  input: EnqueueOfflineReviewEventInput,
): Promise<OfflineReviewEvent> {
  return getOfflineStore().enqueueReviewEvent(input);
}

export function listOfflineReviewEvents(
  spaceId: string,
): Promise<readonly OfflineReviewEvent[]> {
  return getOfflineStore().listReviewEvents(spaceId);
}

export function deleteOfflineReviewEvent(clientEventId: string): Promise<void> {
  return getOfflineStore().deleteReviewEvent(clientEventId);
}

export function cacheDailyReviewPlan(params: {
  readonly spaceId: string;
  readonly ownerId?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly plan: DailyReviewPlan;
  readonly cachedAt?: string | undefined;
  readonly expectedGeneration?: number | undefined;
}): Promise<CachedDailyReview> {
  return getOfflineStore().cacheDailyReview(params);
}

export function readCachedDailyReviewPlan(params: {
  readonly spaceId: string;
  readonly projectId?: string | null | undefined;
}): Promise<CachedDailyReview | null> {
  return getOfflineStore().readCachedDailyReview(params);
}

export function pruneCachedDailyReviewPlans(params: {
  readonly spaceId: string;
  readonly events: readonly ReviewEventInput[];
  readonly expectedGeneration?: number | undefined;
}): Promise<void> {
  return getOfflineStore().pruneCachedDailyReviews(params);
}

export function flushOfflineReviewQueue(params: {
  readonly spaceId: string;
  readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
    readonly results: readonly SyncPushNoteOpResult[];
  }>;
}): Promise<FlushOfflineReviewQueueResult> {
  return getOfflineStore().flushReviewEvents(params);
}

export async function flushAllOfflineQueues(params: {
  readonly spaceId: string;
  readonly pushSyncOps: (ops: readonly SyncPushOpInput[]) => Promise<{
    readonly results: readonly SyncPushNoteOpResult[];
  }>;
}): Promise<FlushAllOfflineQueuesResult> {
  const notes = await flushOfflineNoteDrafts(params);
  const reviews = await flushOfflineReviewQueue(params);
  return { notes, reviews };
}
