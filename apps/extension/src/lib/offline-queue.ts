import {
  MAX_MEDIA_PER_DOCUMENT,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  type PageCaptureUploadedMedia,
  PageCaptureUploadedMediaSchema,
  UNATTACHED_MEDIA_TTL_HOURS,
} from "@almetia/schemas";
import { z } from "zod";
import {
  isExtensionTokenExpired,
  saveExtensionConfig,
  updateExtensionAuthStatus,
} from "./auth";
import {
  attachDocumentTranscript,
  captureActivePage,
  createDocumentHighlight,
  createStandaloneHighlight,
  ExtensionApiError,
  type ExtensionConfig,
  type FetchLike,
  getCaptureDetail,
  isRetryableCaptureError,
  normalizeBaseUrl,
  retryCaptureEvent,
  testApiConnection,
} from "./clipper";
import { utf8ByteLength } from "./dom-capture";

export const STORAGE_KEY_OFFLINE_QUEUE = "almetia_offline_queue_v1";
export const OFFLINE_QUEUE_DB_NAME = "almetia_extension_queue_v1";
export const OFFLINE_QUEUE_STORE_NAME = "payloads";
export const OFFLINE_QUEUE_ALARM_NAME = "almetia-offline-queue-flush";
export const DEFAULT_QUEUE_MAX_ATTEMPTS = 8;

const MEDIA_EXPIRY_SAFETY_BUFFER_MS = 5 * 60 * 1000;
const UNATTACHED_MEDIA_TTL_MS = UNATTACHED_MEDIA_TTL_HOURS * 60 * 60 * 1000;

function areUploadedMediaReferencesExpired(
  createdAt: number,
  uploadedMedia: readonly PageCaptureUploadedMedia[],
  nowMs: number,
): boolean {
  if (uploadedMedia.length === 0) return false;
  return (
    nowMs - createdAt >= UNATTACHED_MEDIA_TTL_MS - MEDIA_EXPIRY_SAFETY_BUFFER_MS
  );
}

function mergeUploadedMediaIntoRemoteUrls(
  uploadedMedia: readonly PageCaptureUploadedMedia[],
  remoteMediaUrls: readonly string[],
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const url of remoteMediaUrls) {
    if (seen.has(url) || merged.length >= MAX_MEDIA_PER_DOCUMENT) continue;
    seen.add(url);
    merged.push(url);
  }
  for (const item of uploadedMedia) {
    if (seen.has(item.sourceUrl) || merged.length >= MAX_MEDIA_PER_DOCUMENT) {
      continue;
    }
    seen.add(item.sourceUrl);
    merged.push(item.sourceUrl);
  }
  return merged;
}

const QueueEntryStatusSchema = z.enum([
  "pending",
  "polling",
  "paused_auth",
  "paused_lapsed",
  "failed",
]);
export type QueueEntryStatus = z.infer<typeof QueueEntryStatusSchema>;

const QueueEntryKindSchema = z.enum([
  "page_capture",
  "document_highlight",
  "standalone_highlight",
]);
export type QueueEntryKind = z.infer<typeof QueueEntryKindSchema>;

export const OfflineQueueEntrySchema = z.object({
  id: z.string().min(1),
  idempotencyKey: z.string().min(1),
  ownerSpaceId: z.string().min(1).nullable().default(null),
  ownerTokenId: z.string().min(1).nullable().default(null),
  ownerApiBaseUrl: z.string().min(1).nullable().default(null),
  kind: QueueEntryKindSchema,
  status: QueueEntryStatusSchema,
  url: z.string().min(1),
  title: z.string().optional(),
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  projectId: z.uuid().nullable().default(null),
  fallbackToInbox: z.boolean().default(true),
  readingStatus: z.enum(["inbox", "later", "archived"]).default("inbox"),
  payloadBlobKey: z.string().nullable().default(null),
  uploadedMedia: z
    .array(PageCaptureUploadedMediaSchema)
    .max(MAX_MEDIA_PER_DOCUMENT)
    .default([]),
  remoteMediaUrls: z.array(z.string()).max(MAX_MEDIA_PER_DOCUMENT).default([]),
  documentId: z.string().nullable().default(null),
  captureEventId: z.string().nullable().default(null),
  serverCaptureFailed: z.boolean().default(false),
  highlightText: z.string().optional(),
  highlightNote: z.string().optional(),
  highlightColor: z.string().optional(),
  transcriptText: z.string().optional(),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().default(DEFAULT_QUEUE_MAX_ATTEMPTS),
  nextAttemptAt: z.number().int().nonnegative().default(0),
  lastError: z.string().nullable().default(null),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type OfflineQueueEntry = z.infer<typeof OfflineQueueEntrySchema>;

export interface QueuePayloadStore {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** Creates an in-memory payload store for unit tests. */
export function createMemoryPayloadStore(): QueuePayloadStore {
  const map = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      map.set(key, new Uint8Array(data));
    },
    async get(key) {
      const found = map.get(key);
      return found === undefined ? null : new Uint8Array(found);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

function openQueueDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_QUEUE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OFFLINE_QUEUE_STORE_NAME)) {
        db.createObjectStore(OFFLINE_QUEUE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Failed to open IndexedDB queue"));
  });
}

/** Creates an IndexedDB-backed store for compressed page HTML blobs without `unlimitedStorage`. */
export function createIndexedDbPayloadStore(): QueuePayloadStore {
  return {
    async put(key, data) {
      const db = await openQueueDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readwrite");
          tx.objectStore(OFFLINE_QUEUE_STORE_NAME).put(data, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () =>
            reject(tx.error ?? new Error("IndexedDB write failed"));
        });
      } finally {
        db.close();
      }
    },
    async get(key) {
      const db = await openQueueDb();
      try {
        return await new Promise<Uint8Array | null>((resolve, reject) => {
          const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readonly");
          const req = tx.objectStore(OFFLINE_QUEUE_STORE_NAME).get(key);
          req.onsuccess = () => {
            const val: unknown = req.result;
            if (val instanceof Uint8Array) {
              resolve(val);
            } else if (val instanceof ArrayBuffer) {
              resolve(new Uint8Array(val));
            } else {
              resolve(null);
            }
          };
          req.onerror = () =>
            reject(req.error ?? new Error("IndexedDB read failed"));
        });
      } finally {
        db.close();
      }
    },
    async delete(key) {
      const db = await openQueueDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readwrite");
          tx.objectStore(OFFLINE_QUEUE_STORE_NAME).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () =>
            reject(tx.error ?? new Error("IndexedDB delete failed"));
        });
      } finally {
        db.close();
      }
    },
  };
}

/** Compresses a UTF-8 HTML string using Web `CompressionStream("gzip")` when available. */
export async function gzipCompressText(text: string): Promise<Uint8Array> {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream === "undefined") {
    return raw;
  }
  const compressedStream = new Blob([raw])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const buffer = await new Response(compressedStream).arrayBuffer();
  return new Uint8Array(buffer);
}

/** Decompresses gzip bytes back to UTF-8 text (or decodes plain UTF-8 fallback). */
export async function gzipDecompressText(bytes: Uint8Array): Promise<string> {
  const isGzip =
    bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!isGzip || typeof DecompressionStream === "undefined") {
    return new TextDecoder().decode(bytes);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const decompressedStream = new Blob([copy])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(decompressedStream).text();
}

/** Computes capped exponential backoff in milliseconds (15 s up to 30 min). */
export function computeQueueBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(30 * 60_000, 15_000 * 2 ** exponent);
}

export function generateQueueIdempotencyKey(): string {
  return `ext:${crypto.randomUUID()}`;
}

const storageMutationChains = new WeakMap<WebExtStorageArea, Promise<void>>();
const flushLockChains = new WeakMap<WebExtStorageArea, Promise<void>>();

async function runWithQueueLock<T>(
  chains: WeakMap<WebExtStorageArea, Promise<void>>,
  storage: WebExtStorageArea,
  lockName: string,
  fn: () => Promise<T>,
): Promise<T> {
  const runSerialized = (): Promise<T> => {
    const prev = chains.get(storage) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    chains.set(
      storage,
      resultPromise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return resultPromise;
  };

  const maybeNavigator = globalThis.navigator;
  const maybeLocks: unknown =
    typeof maybeNavigator === "object" && maybeNavigator !== null
      ? Reflect.get(maybeNavigator, "locks")
      : undefined;
  const requestFn: unknown =
    typeof maybeLocks === "object" && maybeLocks !== null
      ? Reflect.get(maybeLocks, "request")
      : undefined;

  if (typeof requestFn === "function") {
    const box: {
      result: { readonly ok: true; readonly value: T } | { readonly ok: false };
    } = { result: { ok: false } };
    await Promise.resolve(
      Reflect.apply(requestFn, maybeLocks, [
        lockName,
        async () => {
          const value = await runSerialized();
          box.result = { ok: true, value };
        },
      ]),
    );
    if (box.result.ok) {
      return box.result.value;
    }
  }

  return runSerialized();
}

async function mutateOfflineQueue<T>(
  storage: WebExtStorageArea,
  updater: (entries: readonly OfflineQueueEntry[]) => {
    readonly next: readonly OfflineQueueEntry[];
    readonly result: T;
    readonly changed?: boolean;
  },
): Promise<T> {
  return runWithQueueLock(
    storageMutationChains,
    storage,
    "almetia-offline-queue-storage",
    async () => {
      const current = await readOfflineQueue(storage);
      const { next, result, changed } = updater(current);
      if (changed !== false) {
        await writeOfflineQueue(storage, next);
      }
      return result;
    },
  );
}

export async function readOfflineQueue(
  storage: WebExtStorageArea,
): Promise<readonly OfflineQueueEntry[]> {
  const data = await storage.get(STORAGE_KEY_OFFLINE_QUEUE);
  const parsed = z
    .array(OfflineQueueEntrySchema)
    .safeParse(data[STORAGE_KEY_OFFLINE_QUEUE]);
  return parsed.success ? parsed.data : [];
}

async function writeOfflineQueue(
  storage: WebExtStorageArea,
  entries: readonly OfflineQueueEntry[],
): Promise<void> {
  await storage.set({ [STORAGE_KEY_OFFLINE_QUEUE]: entries });
}

export interface EnqueuePageCaptureInput {
  readonly url: string;
  readonly title?: string | undefined;
  readonly mode: "page_as_seen" | "url_only";
  readonly html?: string | null | undefined;
  readonly uploadedMedia?: readonly {
    readonly sourceUrl: string;
    readonly mediaId: string;
  }[];
  readonly remoteMediaUrls?: readonly string[];
  readonly projectId?: string | null | undefined;
  readonly fallbackToInbox?: boolean | undefined;
  readonly readingStatus?: "inbox" | "later" | "archived" | undefined;
  readonly highlightText?: string | undefined;
  readonly highlightNote?: string | undefined;
  readonly highlightColor?: string | undefined;
  readonly transcriptText?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly ownerSpaceId?: string | null | undefined;
  readonly ownerTokenId?: string | null | undefined;
  readonly ownerApiBaseUrl?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly captureEventId?: string | null | undefined;
  readonly serverCaptureFailed?: boolean | undefined;
  readonly initialStatus?: "pending" | "polling" | "failed" | undefined;
  readonly lastError?: string | null | undefined;
}

/** Enqueues a page capture (compressing HTML <= 5 MB UTF-8 into IndexedDB) with a stable idempotency key. */
export async function enqueuePageCapture(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly payloadStore: QueuePayloadStore;
    readonly nowMs?: () => number;
  },
  input: EnqueuePageCaptureInput,
): Promise<OfflineQueueEntry> {
  const now = (deps.nowMs ?? Date.now)();
  const id = crypto.randomUUID();
  const idempotencyKey = input.idempotencyKey ?? generateQueueIdempotencyKey();

  let effectiveMode = input.mode;
  let payloadBlobKey: string | null = null;

  if (
    effectiveMode === "page_as_seen" &&
    (input.captureEventId ?? null) === null &&
    input.html !== undefined &&
    input.html !== null &&
    input.html.trim().length > 0
  ) {
    if (utf8ByteLength(input.html) <= MAX_WEB_CLIP_UPLOAD_BYTES) {
      const compressed = await gzipCompressText(input.html);
      payloadBlobKey = `html:${id}`;
      await deps.payloadStore.put(payloadBlobKey, compressed);
    } else {
      effectiveMode = "url_only";
    }
  }

  const entry: OfflineQueueEntry = OfflineQueueEntrySchema.parse({
    id,
    idempotencyKey,
    ownerSpaceId: input.ownerSpaceId ?? null,
    ownerTokenId: input.ownerTokenId ?? null,
    ownerApiBaseUrl:
      input.ownerApiBaseUrl !== undefined && input.ownerApiBaseUrl !== null
        ? normalizeBaseUrl(input.ownerApiBaseUrl)
        : null,
    kind: "page_capture",
    status: input.initialStatus ?? "pending",
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    mode: effectiveMode,
    projectId: input.projectId ?? null,
    fallbackToInbox: input.fallbackToInbox ?? true,
    readingStatus: input.readingStatus ?? "inbox",
    payloadBlobKey,
    uploadedMedia: [...(input.uploadedMedia ?? [])],
    remoteMediaUrls: [...(input.remoteMediaUrls ?? [])],
    documentId: input.documentId ?? null,
    captureEventId: input.captureEventId ?? null,
    serverCaptureFailed: input.serverCaptureFailed ?? false,
    ...(input.highlightText !== undefined
      ? { highlightText: input.highlightText }
      : {}),
    ...(input.highlightNote !== undefined
      ? { highlightNote: input.highlightNote }
      : {}),
    ...(input.highlightColor !== undefined
      ? { highlightColor: input.highlightColor }
      : {}),
    ...(input.transcriptText !== undefined
      ? { transcriptText: input.transcriptText }
      : {}),
    attempts: 0,
    maxAttempts: DEFAULT_QUEUE_MAX_ATTEMPTS,
    nextAttemptAt: now,
    lastError: input.lastError ?? null,
    createdAt: now,
    updatedAt: now,
  });

  await mutateOfflineQueue(deps.storage, (existing) => ({
    next: [...existing, entry],
    result: undefined,
  }));
  return entry;
}

export async function enqueueStandaloneHighlight(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly nowMs?: () => number;
  },
  input: {
    readonly url: string;
    readonly title?: string | undefined;
    readonly text: string;
    readonly note?: string | undefined;
    readonly color?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly ownerSpaceId?: string | null | undefined;
    readonly ownerTokenId?: string | null | undefined;
    readonly ownerApiBaseUrl?: string | null | undefined;
  },
): Promise<OfflineQueueEntry> {
  const now = (deps.nowMs ?? Date.now)();
  const entry = OfflineQueueEntrySchema.parse({
    id: crypto.randomUUID(),
    idempotencyKey: input.idempotencyKey ?? generateQueueIdempotencyKey(),
    ownerSpaceId: input.ownerSpaceId ?? null,
    ownerTokenId: input.ownerTokenId ?? null,
    ownerApiBaseUrl:
      input.ownerApiBaseUrl !== undefined && input.ownerApiBaseUrl !== null
        ? normalizeBaseUrl(input.ownerApiBaseUrl)
        : null,
    kind: "standalone_highlight",
    status: "pending",
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    projectId: input.projectId ?? null,
    fallbackToInbox: true,
    readingStatus: "inbox",
    payloadBlobKey: null,
    uploadedMedia: [],
    remoteMediaUrls: [],
    documentId: null,
    captureEventId: null,
    highlightText: input.text,
    ...(input.note !== undefined ? { highlightNote: input.note } : {}),
    ...(input.color !== undefined ? { highlightColor: input.color } : {}),
    attempts: 0,
    maxAttempts: DEFAULT_QUEUE_MAX_ATTEMPTS,
    nextAttemptAt: now,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  });
  await mutateOfflineQueue(deps.storage, (existing) => ({
    next: [...existing, entry],
    result: undefined,
  }));
  return entry;
}

export async function enqueueDocumentHighlight(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly nowMs?: () => number;
  },
  input: {
    readonly url: string;
    readonly documentId: string;
    readonly title?: string | undefined;
    readonly text: string;
    readonly note?: string | undefined;
    readonly color?: string | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly ownerSpaceId?: string | null | undefined;
    readonly ownerTokenId?: string | null | undefined;
    readonly ownerApiBaseUrl?: string | null | undefined;
  },
): Promise<OfflineQueueEntry> {
  const now = (deps.nowMs ?? Date.now)();
  const entry = OfflineQueueEntrySchema.parse({
    id: crypto.randomUUID(),
    idempotencyKey: input.idempotencyKey ?? generateQueueIdempotencyKey(),
    ownerSpaceId: input.ownerSpaceId ?? null,
    ownerTokenId: input.ownerTokenId ?? null,
    ownerApiBaseUrl:
      input.ownerApiBaseUrl !== undefined && input.ownerApiBaseUrl !== null
        ? normalizeBaseUrl(input.ownerApiBaseUrl)
        : null,
    kind: "document_highlight",
    status: "pending",
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    projectId: null,
    fallbackToInbox: true,
    readingStatus: "inbox",
    payloadBlobKey: null,
    uploadedMedia: [],
    remoteMediaUrls: [],
    documentId: input.documentId,
    captureEventId: null,
    highlightText: input.text,
    ...(input.note !== undefined ? { highlightNote: input.note } : {}),
    ...(input.color !== undefined ? { highlightColor: input.color } : {}),
    attempts: 0,
    maxAttempts: DEFAULT_QUEUE_MAX_ATTEMPTS,
    nextAttemptAt: now,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  });
  await mutateOfflineQueue(deps.storage, (existing) => ({
    next: [...existing, entry],
    result: undefined,
  }));
  return entry;
}

export async function retryOfflineQueueEntry(
  storage: WebExtStorageArea,
  entryId: string,
  nowMs: () => number = Date.now,
  ownerConfig?: ExtensionConfig,
): Promise<boolean> {
  const now = nowMs();
  return mutateOfflineQueue(storage, (entries) => {
    let found = false;
    const updated = entries.map((entry) => {
      if (entry.id !== entryId) return entry;
      found = true;
      const nextStatus: QueueEntryStatus =
        entry.captureEventId !== null ? "polling" : "pending";
      const normalizedOwnerApi =
        ownerConfig !== undefined
          ? normalizeBaseUrl(ownerConfig.apiBaseUrl)
          : null;
      const canClaimUnresolvedSpace =
        entry.ownerSpaceId === null &&
        ownerConfig !== undefined &&
        ownerConfig.spaceId !== undefined &&
        ownerConfig.spaceId !== null &&
        (entry.ownerApiBaseUrl === null ||
          entry.ownerApiBaseUrl === normalizedOwnerApi);
      return {
        ...entry,
        ...(canClaimUnresolvedSpace
          ? {
              ownerSpaceId: ownerConfig.spaceId ?? null,
              ownerTokenId: ownerConfig.tokenId ?? null,
            }
          : {}),
        status: nextStatus,
        attempts: 0,
        nextAttemptAt: now,
        lastError: null,
        updatedAt: now,
      };
    });
    return { next: updated, result: found, changed: found };
  });
}

export async function discardOfflineQueueEntry(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly payloadStore: QueuePayloadStore;
  },
  entryId: string,
): Promise<boolean> {
  const removed = await mutateOfflineQueue(deps.storage, (entries) => {
    const target = entries.find((e) => e.id === entryId);
    if (target === undefined) {
      return { next: entries, result: null, changed: false };
    }
    return {
      next: entries.filter((e) => e.id !== entryId),
      result: target,
      changed: true,
    };
  });
  if (removed === null) return false;
  if (removed.payloadBlobKey !== null) {
    await deps.payloadStore.delete(removed.payloadBlobKey).catch(() => {});
  }
  return true;
}

export type QueueEntryOwnership = "owned" | "foreign" | "unresolved";

export function classifyQueueEntryOwnership(
  entry: OfflineQueueEntry,
  config: ExtensionConfig,
): QueueEntryOwnership {
  const normalizedApi = normalizeBaseUrl(config.apiBaseUrl);
  if (
    entry.ownerApiBaseUrl !== null &&
    entry.ownerApiBaseUrl !== normalizedApi
  ) {
    return "foreign";
  }
  const configSpaceId = config.spaceId ?? null;
  if (entry.ownerSpaceId !== null && configSpaceId !== null) {
    return entry.ownerSpaceId === configSpaceId ? "owned" : "foreign";
  }
  if (entry.ownerSpaceId === null && configSpaceId !== null) {
    if (
      entry.ownerTokenId !== null &&
      config.tokenId !== undefined &&
      entry.ownerTokenId === config.tokenId
    ) {
      return "owned";
    }
    return "unresolved";
  }
  if (entry.ownerSpaceId !== null) {
    return "unresolved";
  }
  if (
    entry.ownerTokenId !== null &&
    config.tokenId !== undefined &&
    entry.ownerTokenId !== config.tokenId
  ) {
    return "unresolved";
  }
  return "owned";
}

export function isQueueEntryOwnedByConfig(
  entry: OfflineQueueEntry,
  config: ExtensionConfig,
): boolean {
  return classifyQueueEntryOwnership(entry, config) === "owned";
}

export async function clearOfflineQueue(deps: {
  readonly storage: WebExtStorageArea;
  readonly payloadStore: QueuePayloadStore;
}): Promise<number> {
  const removed = await mutateOfflineQueue(deps.storage, (entries) => ({
    next: [],
    result: entries,
    changed: entries.length > 0,
  }));
  for (const entry of removed) {
    if (entry.payloadBlobKey !== null) {
      await deps.payloadStore.delete(entry.payloadBlobKey).catch(() => {});
    }
  }
  return removed.length;
}

export async function purgeForeignOfflineQueueEntries(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly payloadStore: QueuePayloadStore;
  },
  config: ExtensionConfig,
): Promise<number> {
  if (config.spaceId === undefined || config.spaceId === null) {
    return 0;
  }
  const resolvedSpaceId = config.spaceId;
  const removed = await mutateOfflineQueue(deps.storage, (entries) => {
    const kept: OfflineQueueEntry[] = [];
    const foreign: OfflineQueueEntry[] = [];
    let changed = false;
    for (const entry of entries) {
      const ownership = classifyQueueEntryOwnership(entry, config);
      switch (ownership) {
        case "foreign":
          foreign.push(entry);
          changed = true;
          break;
        case "owned":
          if (entry.ownerSpaceId === null) {
            kept.push({
              ...entry,
              ownerSpaceId: resolvedSpaceId,
            });
            changed = true;
          } else {
            kept.push(entry);
          }
          break;
        case "unresolved":
          if (entry.ownerSpaceId === null) {
            const note =
              "Space ownership could not be verified before reconnect. Click Retry to save to the current Space or Discard.";
            if (entry.status !== "paused_auth" || entry.lastError !== note) {
              kept.push({
                ...entry,
                status: "paused_auth",
                lastError: note,
              });
              changed = true;
            } else {
              kept.push(entry);
            }
          } else {
            kept.push(entry);
          }
          break;
        default: {
          const _exhaustive: never = ownership;
          return _exhaustive;
        }
      }
    }
    return { next: kept, result: foreign, changed };
  });
  for (const entry of removed) {
    if (entry.payloadBlobKey !== null) {
      await deps.payloadStore.delete(entry.payloadBlobKey).catch(() => {});
    }
  }
  return removed.length;
}

export async function resumeAuthPausedQueueEntries(
  storage: WebExtStorageArea,
  nowMs: () => number = Date.now,
  ownerConfig?: ExtensionConfig,
): Promise<number> {
  const now = nowMs();
  return mutateOfflineQueue(storage, (entries) => {
    let resumed = 0;
    const updated = entries.map((entry) => {
      if (entry.status !== "paused_auth") return entry;
      if (
        ownerConfig !== undefined &&
        !isQueueEntryOwnedByConfig(entry, ownerConfig)
      ) {
        return entry;
      }
      resumed += 1;
      const nextStatus: QueueEntryStatus =
        entry.captureEventId !== null ? "polling" : "pending";
      return {
        ...entry,
        status: nextStatus,
        nextAttemptAt: now,
        lastError: null,
        updatedAt: now,
      };
    });
    return { next: updated, result: resumed, changed: resumed > 0 };
  });
}

export async function resumeLapsedPausedQueueEntries(
  storage: WebExtStorageArea,
  nowMs: () => number = Date.now,
): Promise<number> {
  const now = nowMs();
  return mutateOfflineQueue(storage, (entries) => {
    let resumed = 0;
    const updated = entries.map((entry) => {
      if (entry.status !== "paused_lapsed") return entry;
      resumed += 1;
      const nextStatus: QueueEntryStatus =
        entry.captureEventId !== null ? "polling" : "pending";
      return {
        ...entry,
        status: nextStatus,
        nextAttemptAt: now,
        lastError: null,
        updatedAt: now,
      };
    });
    return { next: updated, result: resumed, changed: resumed > 0 };
  });
}

export interface QueueFlushSummary {
  readonly completed: number;
  readonly polling: number;
  readonly retried: number;
  readonly failed: number;
  readonly pausedAuth: boolean;
  readonly pausedLapsed: boolean;
  readonly remaining: number;
  readonly completedDocuments: readonly {
    readonly url: string;
    readonly documentId: string;
    readonly title?: string | undefined;
  }[];
}

function hasChainedWork(entry: OfflineQueueEntry): boolean {
  const hasHighlight =
    entry.highlightText !== undefined && entry.highlightText.trim().length > 0;
  const hasTranscript =
    entry.transcriptText !== undefined &&
    entry.transcriptText.trim().length > 0;
  return hasHighlight || hasTranscript;
}

/** Flushes due offline queue entries, pausing intact on 401/expiry and chaining Highlights onto `resultDocumentId`. */
export async function flushOfflineQueue(deps: {
  readonly config: ExtensionConfig | null;
  readonly storage: WebExtStorageArea;
  readonly payloadStore: QueuePayloadStore;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
  readonly force?: boolean;
}): Promise<QueueFlushSummary> {
  return runWithQueueLock(
    flushLockChains,
    deps.storage,
    "almetia-offline-queue-flush",
    async () => {
      const now = (deps.nowMs ?? Date.now)();
      const fetchImpl = deps.fetchImpl ?? fetch;
      let entries = [...(await readOfflineQueue(deps.storage))];

      if (entries.length === 0) {
        return {
          completed: 0,
          polling: 0,
          retried: 0,
          failed: 0,
          pausedAuth: false,
          pausedLapsed: false,
          remaining: 0,
          completedDocuments: [],
        };
      }

      if (deps.config === null || isExtensionTokenExpired(deps.config, now)) {
        const remainingCount = await mutateOfflineQueue(
          deps.storage,
          (current) => {
            const paused = current.map((entry) =>
              entry.status === "pending" || entry.status === "polling"
                ? {
                    ...entry,
                    status: "paused_auth" as const,
                    lastError: "Sign in again to resume queued saves.",
                    updatedAt: now,
                  }
                : entry,
            );
            return { next: paused, result: paused.length };
          },
        );
        if (deps.config !== null) {
          await updateExtensionAuthStatus("expired", deps.storage);
        }
        return {
          completed: 0,
          polling: 0,
          retried: 0,
          failed: 0,
          pausedAuth: true,
          pausedLapsed: false,
          remaining: remainingCount,
          completedDocuments: [],
        };
      }

      let activeConfig: ExtensionConfig = deps.config;
      const needsSpaceCheckForForeignGuard = entries.some(
        (entry) => entry.ownerSpaceId !== null,
      );
      if (
        (activeConfig.spaceId === undefined || activeConfig.spaceId === null) &&
        (needsSpaceCheckForForeignGuard ||
          entries.some((entry) => entry.ownerTokenId !== null))
      ) {
        try {
          const space = await testApiConnection(activeConfig, fetchImpl);
          activeConfig = await saveExtensionConfig(
            { ...activeConfig, spaceId: space.id, spaceName: space.name },
            deps.storage,
          );
          await purgeForeignOfflineQueueEntries(
            { storage: deps.storage, payloadStore: deps.payloadStore },
            activeConfig,
          );
          await resumeAuthPausedQueueEntries(
            deps.storage,
            () => now,
            activeConfig,
          );
          entries = [...(await readOfflineQueue(deps.storage))];
        } catch (spaceError) {
          if (
            spaceError instanceof ExtensionApiError &&
            spaceError.isAuthError
          ) {
            await updateExtensionAuthStatus("expired", deps.storage);
            const remainingCount = await mutateOfflineQueue(
              deps.storage,
              (current) => {
                const paused = current.map((entry) =>
                  entry.status === "pending" || entry.status === "polling"
                    ? {
                        ...entry,
                        status: "paused_auth" as const,
                        lastError: spaceError.message,
                        updatedAt: now,
                      }
                    : entry,
                );
                return { next: paused, result: paused.length };
              },
            );
            return {
              completed: 0,
              polling: 0,
              retried: 0,
              failed: 0,
              pausedAuth: true,
              pausedLapsed: false,
              remaining: remainingCount,
              completedDocuments: [],
            };
          }
          if (needsSpaceCheckForForeignGuard) {
            return {
              completed: 0,
              polling: 0,
              retried: 0,
              failed: 0,
              pausedAuth: false,
              pausedLapsed: false,
              remaining: entries.length,
              completedDocuments: [],
            };
          }
        }
      }

      let completed = 0;
      let polling = 0;
      let retried = 0;
      let failed = 0;
      let pausedAuth = false;
      let pausedLapsed = false;
      const completedDocuments: {
        readonly url: string;
        readonly documentId: string;
        readonly title?: string | undefined;
      }[] = [];
      const entryUpdates = new Map<string, OfflineQueueEntry | null>();

      for (let idx = 0; idx < entries.length; idx += 1) {
        const snapshotEntry = entries[idx];
        if (snapshotEntry === undefined) continue;

        const liveEntries = await readOfflineQueue(deps.storage);
        const entry = liveEntries.find(
          (candidate) => candidate.id === snapshotEntry.id,
        );
        if (entry === undefined) continue;

        if (pausedAuth) {
          if (entry.status === "pending" || entry.status === "polling") {
            entryUpdates.set(entry.id, {
              ...entry,
              status: "paused_auth",
              lastError: "Session expired. Reconnect to resume queued saves.",
              updatedAt: now,
            });
          }
          continue;
        }

        if (pausedLapsed) {
          if (entry.status === "pending" || entry.status === "polling") {
            entryUpdates.set(entry.id, {
              ...entry,
              status: "paused_lapsed",
              lastError:
                "Space subscription lapsed. Update billing in Settings to resume.",
              updatedAt: now,
            });
          }
          continue;
        }

        const isRunnableStatus =
          entry.status === "pending" ||
          entry.status === "polling" ||
          (deps.force === true && entry.status === "paused_lapsed");
        const isDue = deps.force === true || entry.nextAttemptAt <= now;
        if (!isRunnableStatus || !isDue) {
          continue;
        }
        if (!isQueueEntryOwnedByConfig(entry, activeConfig)) {
          continue;
        }

        let persistedCaptureEventId = entry.captureEventId;
        let persistedDocumentId = entry.documentId;
        let persistedBlobKey = entry.payloadBlobKey;
        let persistedServerCaptureFailed = entry.serverCaptureFailed;
        let persistedUploadedMedia = entry.uploadedMedia;
        let persistedRemoteMediaUrls = entry.remoteMediaUrls;
        let persistedTranscriptText = entry.transcriptText;

        try {
          if (entry.kind === "standalone_highlight") {
            await createStandaloneHighlight(
              activeConfig,
              {
                text: entry.highlightText ?? "",
                note: entry.highlightNote,
                color: entry.highlightColor,
                attributedUrl: entry.url,
                attributedWork: entry.title,
                projectId: entry.projectId,
                idempotencyKey: entry.idempotencyKey,
              },
              fetchImpl,
            );
            completed += 1;
            entryUpdates.set(entry.id, null);
            continue;
          }

          if (entry.kind === "document_highlight") {
            if (entry.documentId === null) {
              failed += 1;
              entryUpdates.set(entry.id, {
                ...entry,
                status: "failed",
                lastError: "Missing Document ID for queued Highlight.",
                updatedAt: now,
              });
              continue;
            }
            await createDocumentHighlight(
              activeConfig,
              {
                documentId: entry.documentId,
                text: entry.highlightText ?? "",
                note: entry.highlightNote,
                color: entry.highlightColor,
                idempotencyKey: entry.idempotencyKey,
              },
              fetchImpl,
            );
            completed += 1;
            entryUpdates.set(entry.id, null);
            continue;
          }

          if (
            persistedDocumentId === null &&
            persistedCaptureEventId === null
          ) {
            let html: string | undefined;
            let effectiveMode: "page_as_seen" | "url_only" =
              entry.mode ?? "page_as_seen";
            if (effectiveMode === "page_as_seen" && persistedBlobKey !== null) {
              const blob = await deps.payloadStore.get(persistedBlobKey);
              if (blob !== null) {
                html = await gzipDecompressText(blob);
              } else {
                effectiveMode = "url_only";
              }
            } else if (effectiveMode === "page_as_seen") {
              effectiveMode = "url_only";
            }

            if (
              effectiveMode === "page_as_seen" &&
              areUploadedMediaReferencesExpired(
                entry.createdAt,
                persistedUploadedMedia,
                now,
              )
            ) {
              persistedRemoteMediaUrls = mergeUploadedMediaIntoRemoteUrls(
                persistedUploadedMedia,
                persistedRemoteMediaUrls,
              );
              persistedUploadedMedia = [];
            }

            let submitted: Awaited<ReturnType<typeof captureActivePage>>;
            try {
              submitted = await captureActivePage(
                activeConfig,
                {
                  url: entry.url,
                  title: entry.title,
                  mode: effectiveMode,
                  html,
                  uploadedMedia: persistedUploadedMedia,
                  remoteMediaUrls: persistedRemoteMediaUrls,
                  projectId: entry.projectId,
                  fallbackToInbox: entry.fallbackToInbox,
                  readingStatus: entry.readingStatus,
                  idempotencyKey: entry.idempotencyKey,
                },
                fetchImpl,
              );
            } catch (captureError) {
              if (
                effectiveMode === "page_as_seen" &&
                persistedUploadedMedia.length > 0 &&
                captureError instanceof ExtensionApiError &&
                captureError.status === 400
              ) {
                persistedRemoteMediaUrls = mergeUploadedMediaIntoRemoteUrls(
                  persistedUploadedMedia,
                  persistedRemoteMediaUrls,
                );
                persistedUploadedMedia = [];
                submitted = await captureActivePage(
                  activeConfig,
                  {
                    url: entry.url,
                    title: entry.title,
                    mode: effectiveMode,
                    html,
                    uploadedMedia: persistedUploadedMedia,
                    remoteMediaUrls: persistedRemoteMediaUrls,
                    projectId: entry.projectId,
                    fallbackToInbox: entry.fallbackToInbox,
                    readingStatus: entry.readingStatus,
                    idempotencyKey: entry.idempotencyKey,
                  },
                  fetchImpl,
                );
              } else {
                throw captureError;
              }
            }

            persistedCaptureEventId = submitted.captureEventId;
            persistedDocumentId = submitted.documentId;
            const dispatchFailed =
              persistedDocumentId === null &&
              !submitted.jobQueued &&
              !submitted.duplicate;

            const blobKeyToDelete = persistedBlobKey;
            persistedBlobKey = null;

            await mutateOfflineQueue(deps.storage, (currentEntries) => {
              let changed = false;
              const next = currentEntries.map((current) => {
                if (current.id !== entry.id) return current;
                changed = true;
                return {
                  ...current,
                  status: dispatchFailed
                    ? ("failed" as const)
                    : ("polling" as const),
                  captureEventId: persistedCaptureEventId,
                  serverCaptureFailed: dispatchFailed,
                  documentId: persistedDocumentId,
                  payloadBlobKey: null,
                  uploadedMedia: persistedUploadedMedia,
                  remoteMediaUrls: persistedRemoteMediaUrls,
                  lastError: dispatchFailed
                    ? "Capture dispatch failed on server. Click Retry to re-dispatch."
                    : null,
                  updatedAt: now,
                };
              });
              return { next, result: undefined, changed };
            });

            if (blobKeyToDelete !== null) {
              await deps.payloadStore.delete(blobKeyToDelete).catch(() => {});
            }

            if (dispatchFailed) {
              failed += 1;
              entryUpdates.set(entry.id, {
                ...entry,
                status: "failed",
                captureEventId: persistedCaptureEventId,
                serverCaptureFailed: true,
                documentId: null,
                payloadBlobKey: null,
                uploadedMedia: persistedUploadedMedia,
                remoteMediaUrls: persistedRemoteMediaUrls,
                lastError:
                  "Capture dispatch failed on server. Click Retry to re-dispatch.",
                updatedAt: now,
              });
              continue;
            }
          }

          if (
            persistedDocumentId === null &&
            persistedCaptureEventId !== null &&
            persistedServerCaptureFailed
          ) {
            let retryConflictMessage: string | null = null;
            try {
              const retriedServer = await retryCaptureEvent(
                activeConfig,
                persistedCaptureEventId,
                fetchImpl,
              );
              if (retriedServer.capture.resultDocumentId !== null) {
                persistedDocumentId = retriedServer.capture.resultDocumentId;
                persistedServerCaptureFailed = false;
              } else if (!retriedServer.jobQueued) {
                failed += 1;
                entryUpdates.set(entry.id, {
                  ...entry,
                  status: "failed",
                  captureEventId: persistedCaptureEventId,
                  serverCaptureFailed: true,
                  documentId: null,
                  payloadBlobKey: persistedBlobKey,
                  lastError:
                    "Capture retry dispatch failed on server. Click Retry again.",
                  updatedAt: now,
                });
                continue;
              } else {
                persistedServerCaptureFailed = false;
                polling += 1;
                entryUpdates.set(entry.id, {
                  ...entry,
                  status: "polling",
                  captureEventId: persistedCaptureEventId,
                  serverCaptureFailed: false,
                  documentId: null,
                  payloadBlobKey: persistedBlobKey,
                  attempts: 1,
                  nextAttemptAt: now + 5_000,
                  lastError: null,
                  updatedAt: now,
                });
                continue;
              }
            } catch (retryError) {
              if (
                retryError instanceof ExtensionApiError &&
                retryError.status === 409
              ) {
                retryConflictMessage = retryError.message;
                persistedServerCaptureFailed = false;
              } else {
                throw retryError;
              }
            }

            if (retryConflictMessage !== null) {
              const detail = await getCaptureDetail(
                activeConfig,
                persistedCaptureEventId,
                fetchImpl,
              );
              if (detail.capture.resultDocumentId !== null) {
                persistedDocumentId = detail.capture.resultDocumentId;
              } else if (
                detail.capture.state === "failed" ||
                detail.capture.state === "discarded"
              ) {
                failed += 1;
                entryUpdates.set(entry.id, {
                  ...entry,
                  status: "failed",
                  captureEventId: persistedCaptureEventId,
                  serverCaptureFailed: false,
                  documentId: null,
                  payloadBlobKey: persistedBlobKey,
                  lastError: retryConflictMessage,
                  updatedAt: now,
                });
                continue;
              }
            }
          }

          if (
            persistedDocumentId === null &&
            persistedCaptureEventId !== null
          ) {
            const detail = await getCaptureDetail(
              activeConfig,
              persistedCaptureEventId,
              fetchImpl,
            );
            if (
              detail.capture.state === "failed" ||
              detail.capture.state === "discarded"
            ) {
              failed += 1;
              entryUpdates.set(entry.id, {
                ...entry,
                status: "failed",
                captureEventId: persistedCaptureEventId,
                serverCaptureFailed: detail.capture.state === "failed",
                documentId: persistedDocumentId,
                payloadBlobKey: persistedBlobKey,
                lastError:
                  detail.capture.errorMessage ??
                  `Capture ended with state ${detail.capture.state}.`,
                updatedAt: now,
              });
              continue;
            }
            persistedDocumentId = detail.capture.resultDocumentId;
          }

          if (persistedDocumentId === null) {
            const nextAttempts = entry.attempts + 1;
            if (nextAttempts >= entry.maxAttempts) {
              failed += 1;
              entryUpdates.set(entry.id, {
                ...entry,
                status: "failed",
                captureEventId: persistedCaptureEventId,
                serverCaptureFailed: persistedServerCaptureFailed,
                documentId: persistedDocumentId,
                payloadBlobKey: persistedBlobKey,
                attempts: nextAttempts,
                lastError: hasChainedWork(entry)
                  ? "Timed out waiting for Document extraction before attaching Highlight."
                  : "Timed out waiting for Document extraction to complete.",
                updatedAt: now,
              });
            } else {
              polling += 1;
              entryUpdates.set(entry.id, {
                ...entry,
                status: "polling",
                captureEventId: persistedCaptureEventId,
                serverCaptureFailed: persistedServerCaptureFailed,
                documentId: persistedDocumentId,
                payloadBlobKey: persistedBlobKey,
                attempts: nextAttempts,
                nextAttemptAt: now + Math.min(60_000, 5_000 * nextAttempts),
                lastError: null,
                updatedAt: now,
              });
            }
            continue;
          }

          if (
            persistedTranscriptText !== undefined &&
            persistedTranscriptText.trim().length > 0
          ) {
            await attachDocumentTranscript(
              activeConfig,
              {
                documentId: persistedDocumentId,
                transcript: persistedTranscriptText,
              },
              fetchImpl,
            );
            persistedTranscriptText = undefined;
            if (
              entry.highlightText !== undefined &&
              entry.highlightText.trim().length > 0
            ) {
              await mutateOfflineQueue(deps.storage, (currentEntries) => {
                let changed = false;
                const next = currentEntries.map((current) => {
                  if (current.id !== entry.id) return current;
                  changed = true;
                  const {
                    transcriptText: _clearedTranscript,
                    ...withoutTranscript
                  } = current;
                  return {
                    ...withoutTranscript,
                    documentId: persistedDocumentId,
                    updatedAt: now,
                  };
                });
                return { next, result: undefined, changed };
              });
            }
          }
          if (
            entry.highlightText !== undefined &&
            entry.highlightText.trim().length > 0
          ) {
            await createDocumentHighlight(
              activeConfig,
              {
                documentId: persistedDocumentId,
                text: entry.highlightText,
                note: entry.highlightNote,
                color: entry.highlightColor,
                idempotencyKey: `${entry.idempotencyKey}:hl`,
              },
              fetchImpl,
            );
          }
          completedDocuments.push({
            url: entry.url,
            documentId: persistedDocumentId,
            title: entry.title,
          });
          completed += 1;
          entryUpdates.set(entry.id, null);
        } catch (error) {
          const {
            transcriptText: _ignoredTranscript,
            ...entryWithoutTranscript
          } = entry;
          const updatedBase = {
            ...entryWithoutTranscript,
            ...(persistedTranscriptText !== undefined
              ? { transcriptText: persistedTranscriptText }
              : {}),
            captureEventId: persistedCaptureEventId,
            serverCaptureFailed: persistedServerCaptureFailed,
            documentId: persistedDocumentId,
            payloadBlobKey: persistedBlobKey,
            uploadedMedia: persistedUploadedMedia,
            remoteMediaUrls: persistedRemoteMediaUrls,
            updatedAt: now,
          };
          if (error instanceof ExtensionApiError && error.isAuthError) {
            pausedAuth = true;
            await updateExtensionAuthStatus("expired", deps.storage);
            entryUpdates.set(entry.id, {
              ...updatedBase,
              status: "paused_auth",
              lastError: error.message,
            });
            continue;
          }
          if (error instanceof ExtensionApiError && error.isLapsedError) {
            pausedLapsed = true;
            await updateExtensionAuthStatus("lapsed", deps.storage);
            entryUpdates.set(entry.id, {
              ...updatedBase,
              status: "paused_lapsed",
              lastError: error.message,
            });
            continue;
          }

          const nextAttempts = entry.attempts + 1;
          const retryable =
            isRetryableCaptureError(error) && nextAttempts < entry.maxAttempts;
          const errMessage =
            error instanceof Error ? error.message : "Queue delivery failed.";
          if (retryable) {
            retried += 1;
            entryUpdates.set(entry.id, {
              ...updatedBase,
              status: persistedCaptureEventId !== null ? "polling" : "pending",
              attempts: nextAttempts,
              nextAttemptAt: now + computeQueueBackoffMs(nextAttempts),
              lastError: errMessage,
            });
          } else {
            failed += 1;
            entryUpdates.set(entry.id, {
              ...updatedBase,
              status: "failed",
              attempts: nextAttempts,
              lastError: errMessage,
            });
          }
        }
      }

      if (
        activeConfig.authStatus === "lapsed" &&
        !pausedLapsed &&
        !pausedAuth &&
        (completed > 0 || polling > 0)
      ) {
        await updateExtensionAuthStatus("valid", deps.storage);
      }

      const remainingCount = await mutateOfflineQueue(
        deps.storage,
        (currentEntries) => {
          const merged: OfflineQueueEntry[] = [];
          for (const current of currentEntries) {
            if (!entryUpdates.has(current.id)) {
              merged.push(current);
              continue;
            }
            const decision = entryUpdates.get(current.id);
            if (decision !== null && decision !== undefined) {
              merged.push(decision);
            }
          }
          return {
            next: merged,
            result: merged.length,
            changed: entryUpdates.size > 0,
          };
        },
      );

      return {
        completed,
        polling,
        retried,
        failed,
        pausedAuth,
        pausedLapsed,
        remaining: remainingCount,
        completedDocuments,
      };
    },
  );
}
