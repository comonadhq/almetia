import {
  MAX_MEDIA_PER_DOCUMENT,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  type PageCaptureUploadedMedia,
  PageCaptureUploadedMediaSchema,
} from "@almetia/schemas";
import { z } from "zod";
import {
  isExtensionTokenExpired,
  readExtensionConfig,
  saveExtensionConfig,
} from "./auth";
import {
  attachDocumentTranscript,
  captureActivePage,
  resolveVideoCapture,
  saveClipUrl,
  type CaptureDetailResponse,
  type CaptureRetryResponse,
  createDocumentHighlight,
  createStandaloneHighlight,
  ExtensionApiError,
  type ExtensionConfig,
  type FetchLike,
  getCaptureDetail,
  isRetryableCaptureError,
  normalizeBaseUrl,
  retryCaptureEvent,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
  STORAGE_KEY_PROJECTS_CACHE,
  testApiConnection,
} from "./clipper";
import { utf8ByteLength } from "./dom-capture";
import {
  type QueueReceipt,
  QueueReceiptSchema,
  queueReceiptUpdate,
  runWithQueueLock,
  STORAGE_KEY_RECEIPTS,
} from "./queue-receipts";

export const STORAGE_KEY_OFFLINE_QUEUE = "almetia_offline_queue_v1";
export const OFFLINE_QUEUE_DB_NAME = "almetia_extension_queue_v1";
export const OFFLINE_QUEUE_STORE_NAME = "payloads";
export const OFFLINE_QUEUE_ALARM_NAME = "almetia-offline-queue-flush";
export const DEFAULT_QUEUE_MAX_ATTEMPTS = 8;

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
  video: z.boolean().optional(),
  status: QueueEntryStatusSchema,
  url: z.string().min(1),
  title: z.string().optional(),
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  truncatedToUrlOnly: z.boolean().optional(),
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
  pendingReceipt: QueueReceiptSchema.optional(),
  serverCaptureFailed: z.boolean().default(false),
  discarded: z.boolean().default(false),
  duplicate: z.boolean().default(false),
  resolvedToInbox: z.boolean().default(false),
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

async function mutateOfflineQueue<T>(
  storage: WebExtStorageArea,
  updater: (entries: readonly OfflineQueueEntry[]) => {
    readonly next: readonly OfflineQueueEntry[];
    readonly result: T;
    readonly changed?: boolean;
    readonly completion?: {
      readonly config: ExtensionConfig;
      readonly receipt: QueueReceipt;
    };
  },
): Promise<T> {
  return runWithQueueLock(storage, "storage", async () => {
    const { entries, original, unreadable } = await readQueueSnapshot(storage);
    const { next, result, changed, completion } = updater(entries);
    if (changed !== false) {
      const receipts = completion
        ? await queueReceiptUpdate(
            storage,
            completion.config,
            completion.receipt,
          )
        : {};
      const rows = next.map((entry) => original.get(entry) ?? entry);
      await storage.set({
        [STORAGE_KEY_OFFLINE_QUEUE]: [...unreadable, ...rows],
        ...receipts,
      });
    }
    return result;
  });
}

async function readQueueSnapshot(storage: WebExtStorageArea) {
  const data = await storage.get(STORAGE_KEY_OFFLINE_QUEUE);
  const rows = z
    .array(z.unknown())
    .parse(data[STORAGE_KEY_OFFLINE_QUEUE] ?? []);
  const entries: OfflineQueueEntry[] = [];
  const original = new Map<OfflineQueueEntry, unknown>();
  const unreadable: unknown[] = [];
  for (const row of rows) {
    const parsed = OfflineQueueEntrySchema.safeParse(row);
    if (parsed.success) {
      entries.push(parsed.data);
      original.set(parsed.data, row);
    } else {
      unreadable.push(row);
    }
  }
  return { entries, original, unreadable };
}

export async function readOfflineQueue(
  storage: WebExtStorageArea,
): Promise<readonly OfflineQueueEntry[]> {
  return (await readQueueSnapshot(storage)).entries;
}

async function appendQueueEntry(
  storage: WebExtStorageArea,
  entry: OfflineQueueEntry,
): Promise<OfflineQueueEntry> {
  return runWithQueueLock(storage, "storage", async () => {
    if (!(await readExtensionConfig(storage))) {
      throw new ExtensionApiError(
        "Almetia disconnected before the browser could queue this save.",
        { status: 409, code: "disconnected" },
      );
    }
    const raw = await storage.get(STORAGE_KEY_OFFLINE_QUEUE);
    const entries = z
      .array(z.unknown())
      .parse(raw[STORAGE_KEY_OFFLINE_QUEUE] ?? []);
    await storage.set({ [STORAGE_KEY_OFFLINE_QUEUE]: [...entries, entry] });
    return entry;
  });
}

export interface EnqueuePageCaptureInput {
  readonly truncatedToUrlOnly?: boolean;
  readonly video?: boolean;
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
  readonly discarded?: boolean | undefined;
  readonly duplicate?: boolean | undefined;
  readonly resolvedToInbox?: boolean | undefined;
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
    (input.documentId ?? null) === null &&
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
    status: input.discarded ? "failed" : (input.initialStatus ?? "pending"),
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    mode: effectiveMode,
    ...(input.truncatedToUrlOnly ? { truncatedToUrlOnly: true } : {}),
    ...(input.video ? { video: true } : {}),
    projectId: input.projectId ?? null,
    fallbackToInbox: input.fallbackToInbox ?? true,
    readingStatus: input.readingStatus ?? "inbox",
    payloadBlobKey,
    uploadedMedia: [...(input.uploadedMedia ?? [])],
    remoteMediaUrls: [...(input.remoteMediaUrls ?? [])],
    documentId: input.documentId ?? null,
    captureEventId: input.captureEventId ?? null,
    serverCaptureFailed: input.serverCaptureFailed ?? false,
    discarded: input.discarded ?? false,
    duplicate: input.duplicate ?? false,
    resolvedToInbox: input.resolvedToInbox ?? false,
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

  try {
    return await appendQueueEntry(deps.storage, entry);
  } catch (error) {
    if (payloadBlobKey) await deps.payloadStore.delete(payloadBlobKey);
    throw error;
  }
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
  return appendQueueEntry(deps.storage, entry);
}

export async function enqueueDocumentHighlight(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly nowMs?: () => number;
  },
  input: {
    readonly url: string;
    readonly documentId: string;
    readonly projectId?: string | null | undefined;
    readonly captureEventId?: string | undefined;
    readonly resolvedToInbox?: boolean | undefined;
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
    projectId: input.projectId ?? null,
    fallbackToInbox: true,
    readingStatus: "inbox",
    payloadBlobKey: null,
    uploadedMedia: [],
    remoteMediaUrls: [],
    documentId: input.documentId,
    captureEventId: input.captureEventId ?? null,
    resolvedToInbox: input.resolvedToInbox ?? false,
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
  return appendQueueEntry(deps.storage, entry);
}

export type QueueEntryOwnership = "owned" | "foreign" | "unresolved";

export function classifyQueueEntryOwnership(
  entry: OfflineQueueEntry,
  config: ExtensionConfig,
): QueueEntryOwnership {
  if (entry.ownerApiBaseUrl === null) return "unresolved";
  if (entry.ownerApiBaseUrl !== normalizeBaseUrl(config.apiBaseUrl)) {
    return "foreign";
  }
  if (!config.spaceId) return "unresolved";
  if (entry.ownerSpaceId !== null) {
    return entry.ownerSpaceId === config.spaceId ? "owned" : "foreign";
  }
  return entry.ownerTokenId !== null && entry.ownerTokenId === config.tokenId
    ? "owned"
    : "unresolved";
}

export function isQueueEntryOwnedByConfig(
  entry: OfflineQueueEntry,
  config: ExtensionConfig,
): boolean {
  return classifyQueueEntryOwnership(entry, config) === "owned";
}

export async function disconnectExtension(deps: {
  storage: WebExtStorageArea;
  payloadStore: QueuePayloadStore;
}) {
  return runWithQueueLock(deps.storage, "storage", async () => {
    const raw = await deps.storage.get(STORAGE_KEY_OFFLINE_QUEUE);
    await deps.storage.remove([
      STORAGE_KEY_CONFIG,
      STORAGE_KEY_OFFLINE_QUEUE,
      STORAGE_KEY_PROJECTS_CACHE,
      STORAGE_KEY_RECEIPTS,
      STORAGE_KEY_PREFERENCES,
    ]);
    const keys = z.array(z.unknown()).safeParse(raw[STORAGE_KEY_OFFLINE_QUEUE]);
    let undeletedPages = 0;
    for (const row of keys.success ? keys.data : []) {
      const entry = z
        .object({ payloadBlobKey: z.string().min(1) })
        .safeParse(row);
      if (!entry.success) continue;
      try {
        await deps.payloadStore.delete(entry.data.payloadBlobKey);
      } catch {
        undeletedPages++;
      }
    }
    return { undeletedPages };
  });
}

export async function reconcileQueueOwnership(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
): Promise<number> {
  if (
    isExtensionTokenExpired(config) ||
    (await connectionChanged(storage, config))
  )
    return 0;
  return bindQueueEntries(storage, config);
}

async function bindQueueEntries(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
  entryId?: string,
): Promise<number> {
  const spaceId = config.spaceId;
  if (!spaceId) return 0;
  return mutateOfflineQueue(storage, (entries) => {
    let resolved = 0;
    const next = entries.map((entry) => {
      if (
        (entryId !== undefined && entry.id !== entryId) ||
        entry.ownerSpaceId !== null ||
        !isQueueEntryOwnedByConfig(entry, config)
      ) {
        return entry;
      }
      resolved += 1;
      return { ...entry, ownerSpaceId: spaceId };
    });
    return { next, result: resolved, changed: resolved > 0 };
  });
}

export async function retryOfflineQueueEntry(
  storage: WebExtStorageArea,
  entryId: string,
  nowMs: () => number = Date.now,
  ownerConfig?: ExtensionConfig,
): Promise<boolean> {
  const now = nowMs();
  if (
    !ownerConfig ||
    isExtensionTokenExpired(ownerConfig, now) ||
    (await connectionChanged(storage, ownerConfig))
  )
    return false;
  return mutateOfflineQueue(storage, (entries) => {
    let found = false;
    const next = entries.map((entry): OfflineQueueEntry => {
      if (
        entry.id !== entryId ||
        entry.discarded ||
        !isQueueEntryOwnedByConfig(entry, ownerConfig)
      ) {
        return entry;
      }
      found = true;
      return {
        ...entry,
        ownerSpaceId: entry.ownerSpaceId ?? ownerConfig.spaceId ?? null,
        status: entry.captureEventId !== null ? "polling" : "pending",
        attempts: 0,
        nextAttemptAt: now,
        lastError: null,
        updatedAt: now,
      };
    });
    return { next, result: found, changed: found };
  });
}

export async function discardOfflineQueueEntry(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly payloadStore: QueuePayloadStore;
  },
  entryId: string,
  ownerConfig?: ExtensionConfig,
): Promise<boolean> {
  if (!ownerConfig || (await connectionChanged(deps.storage, ownerConfig)))
    return false;
  const removed = await mutateOfflineQueue(deps.storage, (entries) => {
    const target = entries.find((entry) => entry.id === entryId);
    if (!target || !isQueueEntryOwnedByConfig(target, ownerConfig)) {
      return { next: entries, result: null, changed: false };
    }
    return {
      next: entries.filter((entry) => entry !== target),
      result: target,
    };
  });
  if (removed === null) return false;
  if (removed.payloadBlobKey !== null) {
    await deps.payloadStore.delete(removed.payloadBlobKey);
  }
  return true;
}

async function resumePausedQueueEntries(
  storage: WebExtStorageArea,
  status: "paused_auth" | "paused_lapsed",
  now: number,
  ownerConfig: ExtensionConfig | undefined,
  entryId?: string,
): Promise<number> {
  if (
    !ownerConfig ||
    isExtensionTokenExpired(ownerConfig, now) ||
    (await connectionChanged(storage, ownerConfig))
  )
    return 0;
  return mutateOfflineQueue(storage, (entries) => {
    let resumed = 0;
    const next = entries.map((entry): OfflineQueueEntry => {
      if (
        entry.status !== status ||
        entry.discarded ||
        (entryId !== undefined && entry.id !== entryId) ||
        !isQueueEntryOwnedByConfig(entry, ownerConfig)
      )
        return entry;
      resumed += 1;
      return {
        ...entry,
        ownerSpaceId: entry.ownerSpaceId ?? ownerConfig.spaceId ?? null,
        status: entry.captureEventId !== null ? "polling" : "pending",
        nextAttemptAt: now,
        lastError: null,
        updatedAt: now,
      };
    });
    return { next, result: resumed, changed: resumed > 0 };
  });
}

export function resumeAuthPausedQueueEntries(
  storage: WebExtStorageArea,
  nowMs: () => number = Date.now,
  ownerConfig?: ExtensionConfig,
): Promise<number> {
  return resumePausedQueueEntries(storage, "paused_auth", nowMs(), ownerConfig);
}

export function resumeLapsedPausedQueueEntries(
  storage: WebExtStorageArea,
  nowMs: () => number = Date.now,
  ownerConfig?: ExtensionConfig,
): Promise<number> {
  return resumePausedQueueEntries(
    storage,
    "paused_lapsed",
    nowMs(),
    ownerConfig,
  );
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

function sameConnection(
  left: ExtensionConfig,
  right: ExtensionConfig,
): boolean {
  return (
    normalizeBaseUrl(left.apiBaseUrl) === normalizeBaseUrl(right.apiBaseUrl) &&
    left.token === right.token &&
    left.tokenId === right.tokenId &&
    left.spaceId === right.spaceId
  );
}

export function needsSpaceCheck(
  config: ExtensionConfig,
  entries: readonly OfflineQueueEntry[],
): boolean {
  return (
    !config.spaceId &&
    config.authStatus !== "expired" &&
    config.authStatus !== "lapsed" &&
    (config.spaceCheckFailures ?? 0) < DEFAULT_QUEUE_MAX_ATTEMPTS &&
    entries.some(
      (entry) =>
        entry.ownerApiBaseUrl === normalizeBaseUrl(config.apiBaseUrl) &&
        (entry.ownerSpaceId !== null ||
          (entry.ownerTokenId !== null &&
            entry.ownerTokenId === config.tokenId)),
    )
  );
}

export async function verifyConnectionSpace(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
  fetchImpl: FetchLike,
): Promise<ExtensionConfig | null> {
  const space = await testApiConnection(config, fetchImpl);
  if (!space.id || (await connectionChanged(storage, config))) return null;
  return saveExtensionConfig(
    { ...config, spaceId: space.id, spaceName: space.name },
    storage,
  );
}

async function connectionChanged(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
): Promise<boolean> {
  const current = await readExtensionConfig(storage);
  return !current || !sameConnection(current, config);
}

async function setQueueAuthStatus(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
  authStatus: "expired" | "lapsed" | "valid",
): Promise<void> {
  const current = await readExtensionConfig(storage);
  if (
    current &&
    sameConnection(current, config) &&
    current.authStatus !== authStatus
  ) {
    await saveExtensionConfig({ ...current, authStatus }, storage);
  }
}

interface QueueDelivery {
  readonly storage: WebExtStorageArea;
  readonly payloadStore: QueuePayloadStore;
  readonly config: ExtensionConfig;
  readonly now: number;
  readonly fetchImpl: FetchLike;
  readonly stillConnected: () => Promise<boolean>;
}

type DeliveryResult =
  | { readonly kind: "completed"; readonly receipt: QueueReceipt }
  | {
      readonly kind:
        | "polling"
        | "retried"
        | "failed"
        | "paused_auth"
        | "paused_lapsed"
        | "removed";
    };

function saveProgress(
  { storage, config }: QueueDelivery,
  entry: OfflineQueueEntry,
  receipt?: QueueReceipt,
): Promise<boolean> {
  return mutateOfflineQueue(storage, (entries) => {
    const current = entries.find((row) => row.id === entry.id);
    if (
      !current ||
      current.discarded ||
      !isQueueEntryOwnedByConfig(current, config)
    ) {
      return { next: entries, result: false, changed: false };
    }
    if (receipt) {
      return {
        next: entries.filter((row) => row !== current),
        result: true,
        completion: { config, receipt: { ...receipt, queueEntryId: entry.id } },
      };
    }
    return {
      next: entries.map((row) => (row === current ? entry : row)),
      result: true,
    };
  });
}

function captureProgress(
  entry: OfflineQueueEntry,
  config: ExtensionConfig,
  capture: CaptureDetailResponse["capture"],
  dispatchFailed: boolean,
): OfflineQueueEntry {
  if (
    capture.id !== entry.captureEventId ||
    capture.spaceId !== config.spaceId
  ) {
    return {
      ...entry,
      status: "failed",
      serverCaptureFailed: false,
      lastError: "The server returned another Capture Event.",
    };
  }
  const result = {
    ...entry,
    serverCaptureFailed: false,
    projectId:
      capture.destinationProjectId !== undefined
        ? capture.destinationProjectId
        : entry.projectId,
    resolvedToInbox: entry.resolvedToInbox || capture.resolvedToInbox === true,
  };
  switch (capture.state) {
    case "completed":
      return capture.resultDocumentId
        ? { ...result, documentId: capture.resultDocumentId }
        : {
            ...result,
            status: "failed",
            lastError: "The completed Capture Event has no Document.",
          };
    case "discarded":
    case "failed":
      return {
        ...result,
        status: "failed",
        discarded: capture.state === "discarded",
        serverCaptureFailed: capture.state === "failed",
        lastError:
          capture.errorMessage ?? `Capture ended with state ${capture.state}.`,
      };
    case "received":
    case "processing":
      if (dispatchFailed) {
        return {
          ...result,
          status: "failed",
          serverCaptureFailed: true,
          lastError: "The server could not dispatch the retry.",
        };
      }
      return { ...result, status: "polling" };
    default: {
      const unhandled: never = capture.state;
      return unhandled;
    }
  }
}

async function checkpoint(
  deps: QueueDelivery,
  progress: OfflineQueueEntry,
): Promise<boolean> {
  return (await saveProgress(deps, progress)) && deps.stillConnected();
}

async function deliverEntry(
  deps: QueueDelivery,
  entry: OfflineQueueEntry,
): Promise<DeliveryResult> {
  const { config, fetchImpl, payloadStore, now } = deps;
  let progress = { ...entry, updatedAt: now };
  const stop = async (
    next: OfflineQueueEntry,
    kind: Exclude<DeliveryResult["kind"], "completed" | "removed">,
  ): Promise<DeliveryResult> =>
    (await saveProgress(deps, next)) ? { kind } : { kind: "removed" };
  const finish = async (receipt: QueueReceipt): Promise<DeliveryResult> =>
    (await saveProgress(deps, progress, receipt))
      ? { kind: "completed", receipt }
      : { kind: "removed" };
  try {
    if (entry.pendingReceipt) return await finish(entry.pendingReceipt);
    if (
      entry.kind === "page_capture" &&
      !entry.documentId &&
      !entry.captureEventId
    ) {
      if (entry.video) {
        const saved = resolveVideoCapture(
          await saveClipUrl(config, entry, fetchImpl),
        );
        progress = {
          ...progress,
          documentId: saved.documentId,
          captureEventId: saved.captureEventId,
          duplicate: saved.duplicate,
          resolvedToInbox: saved.resolvedToInbox,
        };
        if (saved.state === "failed") {
          return stop(
            {
              ...progress,
              status: "failed",
              serverCaptureFailed: true,
              lastError: saved.error,
            },
            "failed",
          );
        }
        if (saved.state === "pending") {
          return stop(
            {
              ...progress,
              status: "polling",
              nextAttemptAt: now + 5_000,
              lastError: null,
            },
            "polling",
          );
        }
        if (!(await checkpoint(deps, progress))) return { kind: "removed" };
      } else {
        const blob =
          entry.mode === "page_as_seen" && entry.payloadBlobKey !== null
            ? await payloadStore.get(entry.payloadBlobKey)
            : null;
        if (entry.payloadBlobKey !== null && blob === null) {
          return stop(
            {
              ...progress,
              status: "failed",
              lastError: "The saved HTML is unavailable.",
            },
            "failed",
          );
        }
        const html = blob === null ? undefined : await gzipDecompressText(blob);
        const submit = () =>
          captureActivePage(
            config,
            {
              url: entry.url,
              title: entry.title,
              mode: html === undefined ? "url_only" : "page_as_seen",
              html,
              uploadedMedia: progress.uploadedMedia,
              remoteMediaUrls: progress.remoteMediaUrls,
              projectId: entry.projectId,
              fallbackToInbox: entry.fallbackToInbox,
              readingStatus: entry.readingStatus,
              idempotencyKey: entry.idempotencyKey,
            },
            fetchImpl,
          );
        let submitted: Awaited<ReturnType<typeof captureActivePage>>;
        try {
          submitted = await submit();
        } catch (error) {
          if (
            html === undefined ||
            entry.uploadedMedia.length === 0 ||
            !(error instanceof ExtensionApiError) ||
            error.status !== 400
          )
            throw error;
          progress = {
            ...progress,
            remoteMediaUrls: mergeUploadedMediaIntoRemoteUrls(
              entry.uploadedMedia,
              entry.remoteMediaUrls,
            ),
            uploadedMedia: [],
          };
          if (!(await checkpoint(deps, progress))) return { kind: "removed" };
          submitted = await submit();
        }
        const dispatchFailed =
          !submitted.jobQueued &&
          !submitted.duplicate &&
          submitted.documentId === null;
        progress = {
          ...progress,
          status: dispatchFailed ? "failed" : "polling",
          captureEventId: submitted.captureEventId,
          documentId: submitted.documentId,
          duplicate: submitted.duplicate,
          resolvedToInbox: submitted.resolvedToInbox,
          serverCaptureFailed: dispatchFailed,
          lastError: dispatchFailed
            ? "The server could not dispatch the capture. Select Retry."
            : null,
          payloadBlobKey: null,
        };
        if (!(await saveProgress(deps, progress))) return { kind: "removed" };
        if (entry.payloadBlobKey !== null) {
          await payloadStore.delete(entry.payloadBlobKey);
        }
        if (dispatchFailed) return { kind: "failed" };
        if (!(await deps.stillConnected())) return { kind: "removed" };
      }
    }

    if (
      entry.kind === "page_capture" &&
      progress.captureEventId &&
      (progress.documentId === null || progress.serverCaptureFailed)
    ) {
      const id = progress.captureEventId;
      let response: CaptureDetailResponse | CaptureRetryResponse | undefined;
      if (progress.serverCaptureFailed) {
        try {
          response = await retryCaptureEvent(config, id, fetchImpl);
        } catch (error) {
          if (!(error instanceof ExtensionApiError) || error.status !== 409)
            throw error;
          progress = { ...progress, serverCaptureFailed: false };
          if (!(await checkpoint(deps, progress))) return { kind: "removed" };
        }
      }
      response ??= await getCaptureDetail(config, id, fetchImpl);
      progress = captureProgress(
        { ...progress, documentId: null },
        config,
        response.capture,
        "jobQueued" in response && !response.jobQueued,
      );
      if (progress.status === "failed") return stop(progress, "failed");
      if (progress.documentId === null) {
        const attempts = progress.attempts + 1;
        if (attempts >= progress.maxAttempts) {
          return stop(
            {
              ...progress,
              status: "failed",
              attempts,
              lastError:
                "Timed out waiting for Document extraction to complete.",
            },
            "failed",
          );
        }
        return stop(
          {
            ...progress,
            status: "polling",
            attempts,
            nextAttemptAt: now + Math.min(60_000, 5_000 * attempts),
            lastError: null,
          },
          "polling",
        );
      }
      if (hasChainedWork(progress) && !(await checkpoint(deps, progress)))
        return { kind: "removed" };
    }

    const documentId = progress.documentId;
    let receipt: QueueReceipt = {
      url: progress.url,
      ...(progress.kind === "page_capture" && progress.mode && !progress.video
        ? {
            pageRequest: {
              key: progress.idempotencyKey,
              mode: progress.mode,
              ...(progress.truncatedToUrlOnly
                ? { truncatedToUrlOnly: true }
                : {}),
            },
          }
        : {}),
      projectId: progress.resolvedToInbox ? null : progress.projectId,
      documentId,
      highlightId: null,
      captureEventId: progress.captureEventId,
      duplicate: progress.duplicate,
      resolvedToInbox: progress.resolvedToInbox,
    };
    if (entry.kind === "standalone_highlight") {
      const created = await createStandaloneHighlight(
        config,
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
      receipt = {
        ...receipt,
        documentId: null,
        highlightId: created.highlight.id,
        captureEventId: created.captureEventId ?? null,
        duplicate: created.deduplicated ?? false,
      };
    } else {
      if (!documentId) {
        return stop(
          {
            ...progress,
            status: "failed",
            lastError: "The queued save has no Document ID.",
          },
          "failed",
        );
      }
      if (progress.transcriptText?.trim()) {
        await attachDocumentTranscript(
          config,
          {
            documentId,
            transcript: progress.transcriptText,
          },
          fetchImpl,
        );
        const { transcriptText: _attached, ...remaining } = progress;
        progress = remaining;
        if (!(await checkpoint(deps, progress))) return { kind: "removed" };
      }
      if (entry.kind === "document_highlight" || entry.highlightText?.trim()) {
        const chained = entry.kind === "page_capture";
        const created = await createDocumentHighlight(
          config,
          {
            documentId,
            text: entry.highlightText ?? "",
            note: entry.highlightNote,
            color: entry.highlightColor,
            idempotencyKey: chained
              ? `${entry.idempotencyKey}:hl`
              : entry.idempotencyKey,
          },
          fetchImpl,
        );
        const eventId = created.captureEventId ?? null;
        receipt = {
          ...receipt,
          documentId: created.highlight.documentId,
          highlightId: created.highlight.id,
          captureEventId: progress.captureEventId ?? eventId,
          ...(progress.captureEventId && eventId
            ? { highlightCaptureEventId: eventId }
            : {}),
          duplicate: created.deduplicated,
        };
      }
    }
    const {
      highlightText: _text,
      highlightNote: _note,
      highlightColor: _color,
      ...saved
    } = progress;
    progress = { ...saved, pendingReceipt: receipt };
    return await finish(receipt);
  } catch (error) {
    const lastError =
      error instanceof Error ? error.message : "Queue delivery failed.";
    if (
      error instanceof ExtensionApiError &&
      (error.isAuthError || error.isLapsedError)
    ) {
      const status = error.isAuthError ? "paused_auth" : "paused_lapsed";
      await setQueueAuthStatus(
        deps.storage,
        config,
        error.isAuthError ? "expired" : "lapsed",
      );
      return stop({ ...progress, status, lastError }, status);
    }
    const attempts = progress.attempts + 1;
    if (!isRetryableCaptureError(error) || attempts >= progress.maxAttempts) {
      return stop(
        { ...progress, status: "failed", attempts, lastError },
        "failed",
      );
    }
    return stop(
      {
        ...progress,
        status: progress.captureEventId === null ? "pending" : "polling",
        attempts,
        nextAttemptAt: now + computeQueueBackoffMs(attempts),
        lastError,
      },
      "retried",
    );
  }
}

const EMPTY_SUMMARY: QueueFlushSummary = {
  completed: 0,
  polling: 0,
  retried: 0,
  failed: 0,
  pausedAuth: false,
  pausedLapsed: false,
  remaining: 0,
  completedDocuments: [],
};

export async function flushOfflineQueue(deps: {
  readonly config: ExtensionConfig | null;
  readonly storage: WebExtStorageArea;
  readonly payloadStore: QueuePayloadStore;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
  readonly force?: boolean;
  readonly entryId?: string | undefined;
}): Promise<QueueFlushSummary> {
  return runWithQueueLock(deps.storage, "flush", async () => {
    const now = (deps.nowMs ?? Date.now)();
    const fetchImpl = deps.fetchImpl ?? fetch;
    const { storage, config, entryId } = deps;
    const selected = (entry: OfflineQueueEntry) =>
      entryId === undefined || entry.id === entryId;
    let entries = (await readOfflineQueue(storage)).filter(selected);
    if (!config) return EMPTY_SUMMARY;
    const manualCheck = deps.force === true && !config.spaceId && !entryId;
    if (entries.length === 0 && !manualCheck) return EMPTY_SUMMARY;

    const before = await readExtensionConfig(storage);
    if (!before || !sameConnection(before, config)) return EMPTY_SUMMARY;
    let activeConfig = config;
    const stillConnected = async () => {
      const current = await readExtensionConfig(storage);
      return current !== null && sameConnection(current, activeConfig);
    };
    const expired = isExtensionTokenExpired(config, now);
    const lapsed = config.authStatus === "lapsed" && deps.force !== true;
    if (!config.spaceId) {
      if (
        expired ||
        lapsed ||
        (!manualCheck && !needsSpaceCheck(config, entries))
      )
        return EMPTY_SUMMARY;
      try {
        const verified = await verifyConnectionSpace(
          storage,
          config,
          fetchImpl,
        );
        if (!verified) return EMPTY_SUMMARY;
        activeConfig = verified;
      } catch (error) {
        const pausedAuth =
          error instanceof ExtensionApiError && error.isAuthError;
        const pausedLapsed =
          error instanceof ExtensionApiError && error.isLapsedError;
        if (pausedAuth || pausedLapsed) {
          await setQueueAuthStatus(
            storage,
            config,
            pausedAuth ? "expired" : "lapsed",
          );
        } else if (!(await connectionChanged(storage, config))) {
          await saveExtensionConfig(
            {
              ...config,
              spaceCheckFailures: (config.spaceCheckFailures ?? 0) + 1,
            },
            storage,
          );
        }
        return { ...EMPTY_SUMMARY, pausedAuth, pausedLapsed };
      }
      await resumePausedQueueEntries(
        storage,
        "paused_auth",
        now,
        activeConfig,
        entryId,
      );
    }
    const owned = (entry: OfflineQueueEntry) =>
      isQueueEntryOwnedByConfig(entry, activeConfig);
    if (
      !expired &&
      !lapsed &&
      entries.some((entry) => entry.ownerSpaceId === null && owned(entry))
    ) {
      await bindQueueEntries(storage, activeConfig, entryId);
    }
    entries = entries.filter(owned);
    if (entries.length === 0) return EMPTY_SUMMARY;
    if (expired) await setQueueAuthStatus(storage, activeConfig, "expired");

    let completed = 0;
    let polling = 0;
    let retried = 0;
    let failed = 0;
    let pausedAuth = expired;
    let pausedLapsed = lapsed;
    const completedDocuments: {
      readonly url: string;
      readonly documentId: string;
      readonly title?: string | undefined;
    }[] = [];
    const delivery = {
      storage,
      payloadStore: deps.payloadStore,
      config: activeConfig,
      fetchImpl,
      now,
      stillConnected,
    };
    for (const snapshot of entries) {
      if (!(await stillConnected())) return EMPTY_SUMMARY;
      const live = await readOfflineQueue(storage);
      const entry = live.find((candidate) => candidate.id === snapshot.id);
      if (!entry || entry.discarded || !owned(entry)) continue;

      const active = entry.status === "pending" || entry.status === "polling";
      if (pausedAuth || pausedLapsed) {
        if (active) {
          await saveProgress(delivery, {
            ...entry,
            status: pausedAuth ? "paused_auth" : "paused_lapsed",
            lastError: pausedAuth
              ? "Reconnect to resume queued saves."
              : "Update billing in Settings to resume queued saves.",
            updatedAt: now,
          });
        }
        continue;
      }
      if (!active && !(deps.force && entry.status === "paused_lapsed"))
        continue;
      if (!deps.force && entry.nextAttemptAt > now) continue;

      const result = await deliverEntry(delivery, entry);
      switch (result.kind) {
        case "completed":
          if (
            entry.kind === "page_capture" &&
            result.receipt.documentId !== null
          ) {
            completedDocuments.push({
              url: entry.url,
              documentId: result.receipt.documentId,
              title: entry.title,
            });
          }
          completed += 1;
          break;
        case "polling":
          polling += 1;
          break;
        case "retried":
          retried += 1;
          break;
        case "failed":
          failed += 1;
          break;
        case "paused_auth":
          pausedAuth = true;
          break;
        case "paused_lapsed":
          pausedLapsed = true;
          break;
        case "removed":
          break;
        default: {
          const unhandled: never = result;
          return unhandled;
        }
      }
    }

    if (
      activeConfig.authStatus === "lapsed" &&
      !pausedLapsed &&
      !pausedAuth &&
      (completed > 0 || polling > 0)
    ) {
      await setQueueAuthStatus(storage, activeConfig, "valid");
    }
    if (!(await stillConnected())) return EMPTY_SUMMARY;
    const remaining = (await readOfflineQueue(storage)).filter(owned).length;
    return {
      completed,
      polling,
      retried,
      failed,
      pausedAuth,
      pausedLapsed,
      remaining,
      completedDocuments,
    };
  });
}
