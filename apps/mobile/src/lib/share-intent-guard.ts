import { z } from "zod";
import { classifySharedText, parseBareHttpUrl } from "./share-classify";
import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  subscribeMobileSyncInvalidation,
} from "./sync-lifecycle";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256BytesHex(input: Uint8Array): string {
  const bitLen = input.byteLength * 8;
  const paddedLen = Math.ceil((input.byteLength + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLen);
  buffer.set(input);
  buffer[input.byteLength] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

const utf8Encoder = new TextEncoder();

function sha256Utf8Hex(text: string): string {
  return sha256BytesHex(utf8Encoder.encode(text));
}

let shareWipeGeneration = 0;

subscribeMobileSyncInvalidation((reason) => {
  if (reason === "wiped" || reason === "switch_cancelled") {
    shareWipeGeneration += 1;
  }
});

export interface ShareIntentImageFile {
  readonly path: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly size?: number | null;
  readonly width?: number | null;
  readonly height?: number | null;
}

export interface ShareIntentSnapshot {
  readonly type?: "media" | "file" | "text" | "weburl" | null;
  readonly webUrl?: string | null;
  readonly text?: string | null;
  readonly meta?: { readonly title?: string | undefined } | null;
  readonly files?: readonly ShareIntentImageFile[] | null;
}

export type SharedIntentDraft =
  | {
      readonly kind: "url";
      readonly url: string;
      readonly title: string;
    }
  | {
      readonly kind: "passage";
      readonly text: string;
      readonly sourceTitle: string;
      readonly sourceUrl: string | null;
    }
  | {
      readonly kind: "image";
      readonly file: ShareIntentImageFile;
      readonly title: string;
      readonly caption: string;
    }
  | { readonly kind: "empty" };

function stripFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf(".");
  return dot > 0 ? trimmed.slice(0, dot) : trimmed;
}

export function extractSharedIntentDraft(
  intent: ShareIntentSnapshot | null | undefined,
): SharedIntentDraft {
  if (intent === null || intent === undefined) {
    return { kind: "empty" };
  }
  const metaTitle = intent.meta?.title?.trim() ?? "";
  const files = intent.files ?? [];
  const firstImage = files.find(
    (file) =>
      file.path.trim().length > 0 &&
      file.mimeType.trim().toLowerCase().startsWith("image/"),
  );
  if (firstImage !== undefined) {
    const suggestedTitle =
      metaTitle.length > 0
        ? metaTitle
        : stripFileExtension(firstImage.fileName);
    return {
      kind: "image",
      file: firstImage,
      title: suggestedTitle,
      caption: intent.text?.trim() ?? "",
    };
  }

  const rawWebUrl = intent.webUrl?.trim() ?? "";
  const parsedWebUrl =
    rawWebUrl.length > 0 ? parseBareHttpUrl(rawWebUrl) : null;
  const rawText = intent.text?.trim() ?? "";
  if (rawText.length > 0) {
    const classified = classifySharedText(rawText);
    switch (classified.kind) {
      case "empty":
        break;
      case "url":
        return {
          kind: "url",
          url: classified.url,
          title:
            classified.title !== null && classified.title.length > 0
              ? classified.title
              : metaTitle,
        };
      case "passage":
        return {
          kind: "passage",
          text: classified.text,
          sourceTitle: metaTitle,
          sourceUrl: classified.sourceUrl ?? parsedWebUrl,
        };
      default: {
        const exhaustive: never = classified;
        return exhaustive;
      }
    }
  }

  if (parsedWebUrl !== null) {
    return {
      kind: "url",
      url: parsedWebUrl,
      title: metaTitle,
    };
  }

  return { kind: "empty" };
}

export function buildShareIntentFingerprint(
  intent: ShareIntentSnapshot | null | undefined,
): string | null {
  const draft = extractSharedIntentDraft(intent);
  switch (draft.kind) {
    case "empty":
      return null;
    case "url":
      return JSON.stringify(["url", draft.url, draft.title]);
    case "passage":
      return JSON.stringify([
        "passage",
        draft.text,
        draft.sourceTitle,
        draft.sourceUrl ?? "",
      ]);
    case "image":
      return JSON.stringify([
        "image",
        draft.file.path,
        draft.file.fileName,
        draft.file.mimeType,
        draft.file.size ?? null,
        draft.title,
        draft.caption,
      ]);
    default: {
      const exhaustive: never = draft;
      return exhaustive;
    }
  }
}

export type BeginShareSubmitResult<TPayload> =
  | {
      readonly ok: true;
      readonly idempotencyKey: string;
      readonly payload: TPayload;
    }
  | { readonly ok: false; readonly reason: "in_flight" | "different_space" };

export type ShareSubmitOutcome =
  "succeeded" | "failed_retryable" | "failed_terminal";

export interface FinishShareSubmitResult {
  readonly shouldResetIntent: boolean;
  readonly appliesToCurrentIntent: boolean;
}

export interface ShareIntentGuard<TPayload = unknown> {
  readonly shouldHydrateDraft: (fingerprint: string | null) => boolean;
  readonly shouldNavigateToShare: (
    fingerprint: string | null,
    currentPathname: string,
  ) => boolean;
  readonly clearNavigation: () => void;
  readonly beginSubmit: (
    fingerprint: string | null,
    mintKey: () => string,
    payload: TPayload,
    spaceId?: string,
    storageFingerprint?: string | null,
  ) => BeginShareSubmitResult<TPayload>;
  readonly cacheActivePayload: (payload: TPayload) => void;
  readonly finishSubmit: (
    outcome: ShareSubmitOutcome,
    currentIntentFingerprint?: string | null,
  ) => FinishShareSubmitResult;
  readonly cancelDraft: (currentIntentFingerprint?: string | null) => {
    readonly shouldResetIntent: boolean;
  };
  readonly clearPendingRecord: (
    spaceId: string,
    storageFingerprint: string,
  ) => void;
  readonly isInFlight: () => boolean;
  readonly hasPendingRetry: () => boolean;
}

export const SHARE_KEY_STORAGE_PREFIX = "share:";

export interface ShareKeyStore {
  readonly get: (key: string) => string | undefined;
  readonly set: (key: string, value: string) => void;
  readonly delete?: (key: string) => void;
}

export interface ShareKeyNamespaceBackend {
  readonly getAllKeysSync: () => readonly string[];
  readonly getItemSync: (key: string) => string | null;
  readonly setItemSync: (key: string, value: string) => void;
  readonly removeItemSync: (key: string) => unknown;
}

export function createPrefixedShareKeyStore(
  backend: ShareKeyNamespaceBackend,
): ShareKeyStore {
  return {
    get: (key) =>
      backend.getItemSync(SHARE_KEY_STORAGE_PREFIX + key) ?? undefined,
    set: (key, value) =>
      backend.setItemSync(SHARE_KEY_STORAGE_PREFIX + key, value),
    delete: (key) => {
      backend.removeItemSync(SHARE_KEY_STORAGE_PREFIX + key);
    },
  };
}

export function clearShareKeyNamespace(
  backend: Pick<ShareKeyNamespaceBackend, "getAllKeysSync" | "removeItemSync">,
): number {
  shareWipeGeneration += 1;
  let removed = 0;
  for (const key of backend.getAllKeysSync()) {
    if (key.startsWith(SHARE_KEY_STORAGE_PREFIX)) {
      backend.removeItemSync(key);
      removed += 1;
    }
  }
  return removed;
}

const StoredShareRecordSchema = z.discriminatedUnion("status", [
  z.strictObject({
    version: z.literal(1),
    status: z.literal("pending"),
    key: z.string().min(1),
    payload: z.unknown(),
    payloadSignature: z.string(),
  }),
  z.strictObject({
    version: z.literal(1),
    status: z.literal("succeeded"),
    key: z.string().min(1),
    payloadSignature: z.string(),
  }),
  z.strictObject({
    version: z.literal(1),
    status: z.literal("cleared"),
  }),
]);

type StoredShareRecord = z.infer<typeof StoredShareRecordSchema>;

function toSerializablePayload(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(toSerializablePayload);
  }
  if (value !== null && typeof value === "object") {
    const record: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Reflect.get(value, key);
      if (entry !== undefined) {
        record[key] = toSerializablePayload(entry);
      }
    }
    return record;
  }
  return value;
}

function readStoredShareRecord(
  storage: ShareKeyStore,
  storageKey: string,
): StoredShareRecord | null {
  const raw = storage.get(storageKey);
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(raw);
    const parsed = StoredShareRecordSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function clearStoredShareRecord(
  storage: ShareKeyStore,
  storageKey: string,
): void {
  if (storage.delete !== undefined) {
    storage.delete(storageKey);
    return;
  }
  storage.set(
    storageKey,
    JSON.stringify({
      version: 1,
      status: "cleared",
    } satisfies StoredShareRecord),
  );
}

function extractProjectId(payload: unknown): string | null {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "projectId" in payload &&
    typeof payload.projectId === "string"
  ) {
    return payload.projectId;
  }
  return null;
}

function isCompatiblePayload<TPayload>(
  stored: unknown,
  template: TPayload,
): stored is TPayload {
  if (template === null) {
    return stored === null;
  }
  if (typeof template !== "object") {
    return typeof stored === typeof template;
  }
  if (Array.isArray(template)) {
    return Array.isArray(stored);
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    return false;
  }
  if ("kind" in template) {
    if (Reflect.get(stored, "kind") !== Reflect.get(template, "kind")) {
      return false;
    }
  }
  for (const key of Object.keys(template)) {
    if (Reflect.get(template, key) !== undefined && !(key in stored)) {
      return false;
    }
  }
  return true;
}

export function createShareIntentGuard<TPayload = unknown>(
  storage: ShareKeyStore = new Map(),
): ShareIntentGuard<TPayload> {
  let lastHydratedFingerprint: string | null = null;
  let lastNavigatedFingerprint: string | null = null;
  let inFlight = false;
  let activeSubmit: {
    readonly fingerprint: string | null;
    readonly spaceId: string | undefined;
    readonly key: string;
    readonly payload: TPayload;
    readonly pendingStorageKey: string | null;
    readonly completedStorageKey: string | null;
    readonly payloadSignature: string;
    readonly startEpoch: number;
    readonly startWipeGeneration: number;
  } | null = null;

  function pendingShareStorageKey(
    spaceId: string | undefined,
    storageFingerprint: string | null,
  ): string {
    const digest =
      storageFingerprint === null ? null : sha256Utf8Hex(storageFingerprint);
    return JSON.stringify(["pending", spaceId, digest]);
  }

  function completedShareStorageKey(
    spaceId: string | undefined,
    storageFingerprint: string | null,
    projectId: string | null,
    payloadSignature: string,
  ): string {
    const digest =
      storageFingerprint === null ? null : sha256Utf8Hex(storageFingerprint);
    return JSON.stringify([spaceId, digest, projectId, payloadSignature]);
  }

  function isActiveSubmitInvalidated(
    submitted: NonNullable<typeof activeSubmit>,
  ): boolean {
    return (
      isMobileSyncInvalidated(submitted.startEpoch) ||
      submitted.startWipeGeneration !== shareWipeGeneration
    );
  }

  return {
    shouldHydrateDraft(fingerprint) {
      if (activeSubmit !== null && isActiveSubmitInvalidated(activeSubmit)) {
        activeSubmit = null;
      }
      if (inFlight || activeSubmit !== null) {
        return false;
      }
      if (fingerprint === null) {
        lastHydratedFingerprint = null;
        return false;
      }
      if (fingerprint === lastHydratedFingerprint) {
        return false;
      }
      lastHydratedFingerprint = fingerprint;
      return true;
    },
    shouldNavigateToShare(fingerprint, currentPathname) {
      if (fingerprint === null || fingerprint === lastNavigatedFingerprint) {
        return false;
      }
      lastNavigatedFingerprint = fingerprint;
      return currentPathname !== "/share";
    },
    clearNavigation() {
      lastNavigatedFingerprint = null;
    },
    beginSubmit(
      fingerprint,
      mintKey,
      payload,
      spaceId,
      storageFingerprint = fingerprint,
    ) {
      if (inFlight) {
        return { ok: false, reason: "in_flight" };
      }
      if (activeSubmit !== null && isActiveSubmitInvalidated(activeSubmit)) {
        activeSubmit = null;
      }
      if (activeSubmit !== null && activeSubmit.spaceId !== spaceId) {
        return { ok: false, reason: "different_space" };
      }
      if (activeSubmit === null || activeSubmit.fingerprint !== fingerprint) {
        const startEpoch = getMobileSyncEpoch();
        const startWipeGeneration = shareWipeGeneration;
        const serializableIncoming = toSerializablePayload(payload);
        const incomingSignature = sha256Utf8Hex(
          JSON.stringify(serializableIncoming),
        );
        const pendingStorageKey =
          fingerprint === null
            ? null
            : pendingShareStorageKey(spaceId, storageFingerprint);
        const rawPendingRecord =
          pendingStorageKey === null
            ? null
            : readStoredShareRecord(storage, pendingStorageKey);
        let pendingRecord = rawPendingRecord;
        if (
          pendingStorageKey !== null &&
          pendingRecord !== null &&
          pendingRecord.status === "pending" &&
          fingerprint !== null
        ) {
          const pendingCompletedKey = completedShareStorageKey(
            spaceId,
            storageFingerprint,
            extractProjectId(pendingRecord.payload),
            pendingRecord.payloadSignature,
          );
          const pendingCompletedRecord = readStoredShareRecord(
            storage,
            pendingCompletedKey,
          );
          if (
            pendingCompletedRecord !== null &&
            pendingCompletedRecord.status === "succeeded" &&
            pendingCompletedRecord.key === pendingRecord.key &&
            pendingCompletedRecord.payloadSignature ===
              pendingRecord.payloadSignature
          ) {
            clearStoredShareRecord(storage, pendingStorageKey);
            pendingRecord = null;
          }
        }

        if (
          pendingRecord !== null &&
          pendingRecord.status === "pending" &&
          isCompatiblePayload(pendingRecord.payload, payload)
        ) {
          const restoredPayload = pendingRecord.payload;
          const restoredProjectId = extractProjectId(restoredPayload);
          const completedStorageKey =
            fingerprint === null
              ? null
              : completedShareStorageKey(
                  spaceId,
                  storageFingerprint,
                  restoredProjectId,
                  pendingRecord.payloadSignature,
                );
          activeSubmit = {
            fingerprint,
            spaceId,
            key: pendingRecord.key,
            payload: restoredPayload,
            pendingStorageKey,
            completedStorageKey,
            payloadSignature: pendingRecord.payloadSignature,
            startEpoch,
            startWipeGeneration,
          };
        } else {
          const projectId = extractProjectId(payload);
          const completedStorageKey =
            fingerprint === null
              ? null
              : completedShareStorageKey(
                  spaceId,
                  storageFingerprint,
                  projectId,
                  incomingSignature,
                );
          const completedRecord =
            completedStorageKey === null
              ? null
              : readStoredShareRecord(storage, completedStorageKey);
          const key =
            completedRecord !== null &&
            completedRecord.status === "succeeded" &&
            completedRecord.payloadSignature === incomingSignature
              ? completedRecord.key
              : mintKey();
          if (pendingStorageKey !== null) {
            storage.set(
              pendingStorageKey,
              JSON.stringify({
                version: 1,
                status: "pending",
                key,
                payload: serializableIncoming,
                payloadSignature: incomingSignature,
              } satisfies StoredShareRecord),
            );
          }
          activeSubmit = {
            fingerprint,
            spaceId,
            key,
            payload,
            pendingStorageKey,
            completedStorageKey,
            payloadSignature: incomingSignature,
            startEpoch,
            startWipeGeneration,
          };
        }
      }
      inFlight = true;
      return {
        ok: true,
        idempotencyKey: activeSubmit.key,
        payload: activeSubmit.payload,
      };
    },
    cacheActivePayload(payload) {
      if (
        !inFlight ||
        activeSubmit === null ||
        isActiveSubmitInvalidated(activeSubmit)
      ) {
        return;
      }
      activeSubmit = {
        ...activeSubmit,
        payload,
      };
    },
    finishSubmit(outcome, currentIntentFingerprint) {
      const submitted = activeSubmit;
      inFlight = false;
      if (submitted !== null && isActiveSubmitInvalidated(submitted)) {
        activeSubmit = null;
        return { shouldResetIntent: false, appliesToCurrentIntent: false };
      }
      const submittedFingerprint = submitted?.fingerprint ?? null;
      const appliesToCurrentIntent =
        currentIntentFingerprint === undefined ||
        currentIntentFingerprint === submittedFingerprint;
      switch (outcome) {
        case "succeeded":
          if (submitted !== null) {
            if (submitted.completedStorageKey !== null) {
              storage.set(
                submitted.completedStorageKey,
                JSON.stringify({
                  version: 1,
                  status: "succeeded",
                  key: submitted.key,
                  payloadSignature: submitted.payloadSignature,
                } satisfies StoredShareRecord),
              );
            }
            if (submitted.pendingStorageKey !== null) {
              clearStoredShareRecord(storage, submitted.pendingStorageKey);
            }
          }
          activeSubmit = null;
          return {
            shouldResetIntent: appliesToCurrentIntent,
            appliesToCurrentIntent,
          };
        case "failed_retryable":
          return { shouldResetIntent: false, appliesToCurrentIntent };
        case "failed_terminal":
          if (submitted?.pendingStorageKey !== null && submitted !== null) {
            clearStoredShareRecord(storage, submitted.pendingStorageKey);
          }
          activeSubmit = null;
          return { shouldResetIntent: false, appliesToCurrentIntent };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    },
    cancelDraft(currentIntentFingerprint) {
      const activeFingerprint =
        activeSubmit?.fingerprint ?? lastHydratedFingerprint;
      const shouldResetIntent =
        currentIntentFingerprint === undefined ||
        currentIntentFingerprint === null ||
        currentIntentFingerprint === activeFingerprint;
      if (activeSubmit !== null && activeSubmit.pendingStorageKey !== null) {
        clearStoredShareRecord(storage, activeSubmit.pendingStorageKey);
      }
      inFlight = false;
      activeSubmit = null;
      lastHydratedFingerprint = null;
      return { shouldResetIntent };
    },
    clearPendingRecord(spaceId, storageFingerprint) {
      if (inFlight || activeSubmit !== null) {
        return;
      }
      clearStoredShareRecord(
        storage,
        pendingShareStorageKey(spaceId, storageFingerprint),
      );
    },
    isInFlight() {
      return inFlight;
    },
    hasPendingRetry() {
      return !inFlight && activeSubmit !== null;
    },
  };
}
