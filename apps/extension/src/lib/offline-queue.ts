import {
  MAX_MEDIA_PER_DOCUMENT,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  PageCaptureUploadedMediaSchema,
} from "@almetia/schemas";
import { z } from "zod";
import { isExtensionTokenExpired, updateExtensionAuthStatus } from "./auth";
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
} from "./clipper";
import { utf8ByteLength } from "./dom-capture";

export const STORAGE_KEY_OFFLINE_QUEUE = "almetia_offline_queue_v1";
export const OFFLINE_QUEUE_DB_NAME = "almetia_extension_queue_v1";
export const OFFLINE_QUEUE_STORE_NAME = "payloads";
export const OFFLINE_QUEUE_ALARM_NAME = "almetia-offline-queue-flush";
export const DEFAULT_QUEUE_MAX_ATTEMPTS = 8;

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
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  await writer.write(raw);
  await writer.close();
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** Decompresses gzip bytes back to UTF-8 text (or decodes plain UTF-8 fallback). */
export async function gzipDecompressText(bytes: Uint8Array): Promise<string> {
  const isGzip =
    bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!isGzip || typeof DecompressionStream === "undefined") {
    return new TextDecoder().decode(bytes);
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  await writer.write(copy);
  await writer.close();
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** Computes capped exponential backoff in milliseconds (15 s up to 30 min). */
export function computeQueueBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(30 * 60_000, 15_000 * 2 ** exponent);
}

export function generateQueueIdempotencyKey(): string {
  return `ext:${crypto.randomUUID()}`;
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
  readonly captureEventId?: string | null | undefined;
  readonly initialStatus?: "pending" | "polling" | undefined;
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
    documentId: null,
    captureEventId: input.captureEventId ?? null,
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

  const existing = await readOfflineQueue(deps.storage);
  await writeOfflineQueue(deps.storage, [...existing, entry]);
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
  },
): Promise<OfflineQueueEntry> {
  const now = (deps.nowMs ?? Date.now)();
  const entry = OfflineQueueEntrySchema.parse({
    id: crypto.randomUUID(),
    idempotencyKey: input.idempotencyKey ?? generateQueueIdempotencyKey(),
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
  const existing = await readOfflineQueue(deps.storage);
  await writeOfflineQueue(deps.storage, [...existing, entry]);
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
  },
): Promise<OfflineQueueEntry> {
  const now = (deps.nowMs ?? Date.now)();
  const entry = OfflineQueueEntrySchema.parse({
    id: crypto.randomUUID(),
    idempotencyKey: input.idempotencyKey ?? generateQueueIdempotencyKey(),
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
  const existing = await readOfflineQueue(deps.storage);
  await writeOfflineQueue(deps.storage, [...existing, entry]);
  return entry;
}

export async function retryOfflineQueueEntry(
  storage: WebExtStorageArea,
  entryId: string,
  nowMs: () => number = Date.now,
): Promise<boolean> {
  const now = nowMs();
  const entries = await readOfflineQueue(storage);
  let found = false;
  const updated = entries.map((entry) => {
    if (entry.id !== entryId) return entry;
    found = true;
    const nextStatus: QueueEntryStatus =
      entry.captureEventId !== null ? "polling" : "pending";
    return {
      ...entry,
      status: nextStatus,
      attempts: 0,
      nextAttemptAt: now,
      lastError: null,
      updatedAt: now,
    };
  });
  if (found) {
    await writeOfflineQueue(storage, updated);
  }
  return found;
}

export async function discardOfflineQueueEntry(
  deps: {
    readonly storage: WebExtStorageArea;
    readonly payloadStore: QueuePayloadStore;
  },
  entryId: string,
): Promise<boolean> {
  const entries = await readOfflineQueue(deps.storage);
  const target = entries.find((e) => e.id === entryId);
  if (target === undefined) return false;
  if (target.payloadBlobKey !== null) {
    await deps.payloadStore.delete(target.payloadBlobKey).catch(() => {});
  }
  await writeOfflineQueue(
    deps.storage,
    entries.filter((e) => e.id !== entryId),
  );
  return true;
}

export async function resumeAuthPausedQueueEntries(
  storage: WebExtStorageArea,
  nowMs: () => number = Date.now,
): Promise<number> {
  const now = nowMs();
  const entries = await readOfflineQueue(storage);
  let resumed = 0;
  const updated = entries.map((entry) => {
    if (entry.status !== "paused_auth") return entry;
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
  if (resumed > 0) {
    await writeOfflineQueue(storage, updated);
  }
  return resumed;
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

async function runChainedAttachments(
  config: ExtensionConfig,
  entry: OfflineQueueEntry,
  documentId: string,
  fetchImpl: FetchLike,
): Promise<void> {
  if (
    entry.transcriptText !== undefined &&
    entry.transcriptText.trim().length > 0
  ) {
    await attachDocumentTranscript(
      config,
      { documentId, transcript: entry.transcriptText },
      fetchImpl,
    );
  }
  if (
    entry.highlightText !== undefined &&
    entry.highlightText.trim().length > 0
  ) {
    await createDocumentHighlight(
      config,
      {
        documentId,
        text: entry.highlightText,
        note: entry.highlightNote,
        color: entry.highlightColor,
        idempotencyKey: `${entry.idempotencyKey}:hl`,
      },
      fetchImpl,
    );
  }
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
  const now = (deps.nowMs ?? Date.now)();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const entries = [...(await readOfflineQueue(deps.storage))];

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
    const paused = entries.map((entry) =>
      entry.status === "pending" || entry.status === "polling"
        ? {
            ...entry,
            status: "paused_auth" as const,
            lastError: "Sign in again to resume queued saves.",
            updatedAt: now,
          }
        : entry,
    );
    await writeOfflineQueue(deps.storage, paused);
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
      remaining: paused.length,
      completedDocuments: [],
    };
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
  const nextEntries: OfflineQueueEntry[] = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (entry === undefined) continue;

    if (pausedAuth) {
      nextEntries.push(
        entry.status === "pending" || entry.status === "polling"
          ? {
              ...entry,
              status: "paused_auth",
              lastError: "Session expired. Reconnect to resume queued saves.",
              updatedAt: now,
            }
          : entry,
      );
      continue;
    }

    if (pausedLapsed) {
      nextEntries.push(
        entry.status === "pending" || entry.status === "polling"
          ? {
              ...entry,
              status: "paused_lapsed",
              lastError:
                "Space subscription lapsed. Update billing in Settings to resume.",
              updatedAt: now,
            }
          : entry,
      );
      continue;
    }

    const isDue = deps.force === true || entry.nextAttemptAt <= now;
    if ((entry.status !== "pending" && entry.status !== "polling") || !isDue) {
      nextEntries.push(entry);
      continue;
    }

    let persistedCaptureEventId = entry.captureEventId;
    let persistedDocumentId = entry.documentId;
    let persistedBlobKey = entry.payloadBlobKey;

    try {
      if (entry.kind === "standalone_highlight") {
        await createStandaloneHighlight(
          deps.config,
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
        continue;
      }

      if (entry.kind === "document_highlight") {
        if (entry.documentId === null) {
          failed += 1;
          nextEntries.push({
            ...entry,
            status: "failed",
            lastError: "Missing Document ID for queued Highlight.",
            updatedAt: now,
          });
          continue;
        }
        await createDocumentHighlight(
          deps.config,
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
        continue;
      }

      if (persistedCaptureEventId === null) {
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

        const submitted = await captureActivePage(
          deps.config,
          {
            url: entry.url,
            title: entry.title,
            mode: effectiveMode,
            html,
            uploadedMedia: entry.uploadedMedia,
            remoteMediaUrls: entry.remoteMediaUrls,
            projectId: entry.projectId,
            fallbackToInbox: entry.fallbackToInbox,
            readingStatus: entry.readingStatus,
            idempotencyKey: entry.idempotencyKey,
          },
          fetchImpl,
        );

        persistedCaptureEventId = submitted.captureEventId;
        persistedDocumentId = submitted.documentId;

        if (persistedBlobKey !== null) {
          await deps.payloadStore.delete(persistedBlobKey).catch(() => {});
          persistedBlobKey = null;
        }
      }

      if (!hasChainedWork(entry)) {
        if (persistedDocumentId !== null) {
          completedDocuments.push({
            url: entry.url,
            documentId: persistedDocumentId,
            title: entry.title,
          });
        }
        completed += 1;
        continue;
      }

      if (persistedDocumentId === null && persistedCaptureEventId !== null) {
        const detail = await getCaptureDetail(
          deps.config,
          persistedCaptureEventId,
          fetchImpl,
        );
        if (
          detail.capture.state === "failed" ||
          detail.capture.state === "discarded"
        ) {
          failed += 1;
          nextEntries.push({
            ...entry,
            status: "failed",
            captureEventId: persistedCaptureEventId,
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
          nextEntries.push({
            ...entry,
            status: "failed",
            captureEventId: persistedCaptureEventId,
            documentId: persistedDocumentId,
            payloadBlobKey: persistedBlobKey,
            attempts: nextAttempts,
            lastError:
              "Timed out waiting for Document extraction before attaching Highlight.",
            updatedAt: now,
          });
        } else {
          polling += 1;
          nextEntries.push({
            ...entry,
            status: "polling",
            captureEventId: persistedCaptureEventId,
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

      await runChainedAttachments(
        deps.config,
        entry,
        persistedDocumentId,
        fetchImpl,
      );
      completedDocuments.push({
        url: entry.url,
        documentId: persistedDocumentId,
        title: entry.title,
      });
      completed += 1;
    } catch (error) {
      const updatedBase = {
        ...entry,
        captureEventId: persistedCaptureEventId,
        documentId: persistedDocumentId,
        payloadBlobKey: persistedBlobKey,
        updatedAt: now,
      };
      if (error instanceof ExtensionApiError && error.isAuthError) {
        pausedAuth = true;
        await updateExtensionAuthStatus("expired", deps.storage);
        nextEntries.push({
          ...updatedBase,
          status: "paused_auth",
          lastError: error.message,
        });
        continue;
      }
      if (error instanceof ExtensionApiError && error.isLapsedError) {
        pausedLapsed = true;
        await updateExtensionAuthStatus("lapsed", deps.storage);
        nextEntries.push({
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
        nextEntries.push({
          ...updatedBase,
          status: persistedCaptureEventId !== null ? "polling" : "pending",
          attempts: nextAttempts,
          nextAttemptAt: now + computeQueueBackoffMs(nextAttempts),
          lastError: errMessage,
        });
      } else {
        failed += 1;
        nextEntries.push({
          ...updatedBase,
          status: "failed",
          attempts: nextAttempts,
          lastError: errMessage,
        });
      }
    }
  }

  await writeOfflineQueue(deps.storage, nextEntries);
  return {
    completed,
    polling,
    retried,
    failed,
    pausedAuth,
    pausedLapsed,
    remaining: nextEntries.length,
    completedDocuments,
  };
}
