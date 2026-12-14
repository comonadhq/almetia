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
  readonly isInFlight: () => boolean;
  readonly hasPendingRetry: () => boolean;
}

export interface ShareKeyStore {
  readonly get: (key: string) => string | undefined;
  readonly set: (key: string, value: string) => void;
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
        const projectId =
          typeof payload === "object" &&
          payload !== null &&
          "projectId" in payload &&
          typeof payload.projectId === "string"
            ? payload.projectId
            : null;
        const identity = JSON.stringify([
          spaceId,
          storageFingerprint,
          projectId,
        ]);
        const existing =
          fingerprint === null ? undefined : storage.get(identity);
        const key = existing ?? mintKey();
        if (fingerprint !== null && existing === undefined)
          storage.set(identity, key);
        activeSubmit = { fingerprint, spaceId, key, payload };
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
      const submittedFingerprint = activeSubmit?.fingerprint ?? null;
      const appliesToCurrentIntent =
        currentIntentFingerprint === undefined ||
        currentIntentFingerprint === submittedFingerprint;
      inFlight = false;
      switch (outcome) {
        case "succeeded":
          activeSubmit = null;
          return {
            shouldResetIntent: appliesToCurrentIntent,
            appliesToCurrentIntent,
          };
        case "failed_retryable":
          return { shouldResetIntent: false, appliesToCurrentIntent };
        case "failed_terminal":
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
      inFlight = false;
      activeSubmit = null;
      lastHydratedFingerprint = null;
      return { shouldResetIntent };
    },
    isInFlight() {
      return inFlight;
    },
    hasPendingRetry() {
      return !inFlight && activeSubmit !== null;
    },
  };
}
