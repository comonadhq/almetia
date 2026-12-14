import { z } from "zod";
import { classifySharedText, parseBareHttpUrl } from "./share-classify";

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
  } | null = null;

  return {
    shouldHydrateDraft(fingerprint) {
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
      if (activeSubmit !== null && activeSubmit.spaceId !== spaceId) {
        return { ok: false, reason: "different_space" };
      }
      if (activeSubmit === null || activeSubmit.fingerprint !== fingerprint) {
        const serializableIncoming = toSerializablePayload(payload);
        const incomingSignature = JSON.stringify(serializableIncoming);
        const pendingStorageKey =
          fingerprint === null
            ? null
            : JSON.stringify(["pending", spaceId, storageFingerprint]);
        const pendingRecord =
          pendingStorageKey === null
            ? null
            : readStoredShareRecord(storage, pendingStorageKey);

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
              : JSON.stringify([
                  spaceId,
                  storageFingerprint,
                  restoredProjectId,
                  pendingRecord.payloadSignature,
                ]);
          activeSubmit = {
            fingerprint,
            spaceId,
            key: pendingRecord.key,
            payload: restoredPayload,
            pendingStorageKey,
            completedStorageKey,
            payloadSignature: pendingRecord.payloadSignature,
          };
        } else {
          const projectId = extractProjectId(payload);
          const completedStorageKey =
            fingerprint === null
              ? null
              : JSON.stringify([
                  spaceId,
                  storageFingerprint,
                  projectId,
                  incomingSignature,
                ]);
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
      if (!inFlight || activeSubmit === null) {
        return;
      }
      activeSubmit = {
        ...activeSubmit,
        payload,
      };
    },
    finishSubmit(outcome, currentIntentFingerprint) {
      const submitted = activeSubmit;
      const submittedFingerprint = submitted?.fingerprint ?? null;
      const appliesToCurrentIntent =
        currentIntentFingerprint === undefined ||
        currentIntentFingerprint === submittedFingerprint;
      inFlight = false;
      switch (outcome) {
        case "succeeded":
          if (submitted !== null) {
            if (submitted.pendingStorageKey !== null) {
              clearStoredShareRecord(storage, submitted.pendingStorageKey);
            }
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
        JSON.stringify(["pending", spaceId, storageFingerprint]),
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
