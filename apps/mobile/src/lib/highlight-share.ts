import type { captureRef as ViewShotCaptureRef } from "react-native-view-shot";

export type HighlightCardCaptureTarget = Parameters<
  typeof ViewShotCaptureRef
>[0];

export interface HighlightAttributionInput {
  readonly text: string;
  readonly note?: string | null | undefined;
  readonly sourceTitle?: string | null | undefined;
  readonly author?: string | null | undefined;
  readonly locator?: string | null | undefined;
  readonly url?: string | null | undefined;
}

export interface HighlightShareRuntime {
  readonly copyText?: ((text: string) => Promise<boolean>) | undefined;
  readonly shareText?:
    | ((input: {
        readonly message: string;
        readonly title?: string | undefined;
      }) => Promise<{ readonly action: "sharedAction" | "dismissedAction" }>)
    | undefined;
  readonly captureCard?:
    ((viewRef: HighlightCardCaptureTarget) => Promise<string>) | undefined;
  readonly isFileSharingAvailable?: (() => Promise<boolean>) | undefined;
  readonly shareFile?:
    | ((
        fileUri: string,
        options: {
          readonly mimeType: string;
          readonly UTI: string;
          readonly dialogTitle: string;
        },
      ) => Promise<void | { readonly cancelled?: boolean | undefined }>)
    | undefined;
  readonly deleteTempFile?: ((fileUri: string) => Promise<void>) | undefined;
}

export type HighlightShareOutcome =
  | { readonly kind: "copied"; readonly text: string }
  | {
      readonly kind: "shared_text";
      readonly text: string;
      readonly fallbackFromCard: boolean;
      readonly fallbackReason?: string | undefined;
      readonly cleanedUp: boolean;
      readonly cleanupError?: string | undefined;
      readonly replayed?: boolean | undefined;
    }
  | {
      readonly kind: "shared_card";
      readonly fileUri: string;
      readonly cleanedUp: boolean;
      readonly cleanupError?: string | undefined;
      readonly replayed?: boolean | undefined;
    }
  | {
      readonly kind: "shared_card_unconfirmed";
      readonly fileUri: string;
      readonly fallbackText: string;
      readonly cleanedUp: boolean;
      readonly cleanupError?: string | undefined;
      readonly replayed?: boolean | undefined;
    }
  | {
      readonly kind: "dismissed";
      readonly text: string;
      readonly fallbackFromCard: boolean;
      readonly fallbackReason?: string | undefined;
      readonly cleanedUp: boolean;
      readonly cleanupError?: string | undefined;
    }
  | {
      readonly kind: "error";
      readonly code: "invalid_input" | "share_failed";
      readonly message: string;
      readonly cleanedUp: boolean;
      readonly cleanupError?: string | undefined;
    };

export interface HighlightShareGuard {
  readonly getCompleted: (requestId: string) => HighlightShareOutcome | null;
  readonly recordCompleted: (
    requestId: string,
    outcome: HighlightShareOutcome,
  ) => void;
  readonly getInFlight: (
    requestId: string,
  ) => Promise<HighlightShareOutcome> | null;
  readonly setInFlight: (
    requestId: string,
    promise: Promise<HighlightShareOutcome>,
  ) => void;
  readonly clearInFlight: (requestId: string) => void;
  readonly clear: () => void;
}

const MAX_GUARD_ENTRIES = 64;

export function createHighlightShareGuard(): HighlightShareGuard {
  const completed = new Map<string, HighlightShareOutcome>();
  const inFlight = new Map<string, Promise<HighlightShareOutcome>>();
  return {
    getCompleted(requestId) {
      return completed.get(requestId) ?? null;
    },
    recordCompleted(requestId, outcome) {
      if (completed.size >= MAX_GUARD_ENTRIES) {
        const oldest = completed.keys().next().value;
        if (oldest !== undefined) {
          completed.delete(oldest);
        }
      }
      completed.set(requestId, outcome);
    },
    getInFlight(requestId) {
      return inFlight.get(requestId) ?? null;
    },
    setInFlight(requestId, promise) {
      inFlight.set(requestId, promise);
    },
    clearInFlight(requestId) {
      inFlight.delete(requestId);
    },
    clear() {
      completed.clear();
      inFlight.clear();
    },
  };
}

const defaultShareGuard = createHighlightShareGuard();

export function resetDefaultHighlightShareGuard(): void {
  defaultShareGuard.clear();
}

function cleanPart(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function formatAttributedHighlightText(
  input: HighlightAttributionInput,
): string {
  const quote = input.text.trim();
  if (quote.length === 0) return "";
  const lines: string[] = [`"${quote}"`];
  const note = cleanPart(input.note);
  if (note !== null) {
    lines.push(`Note: ${note}`);
  }
  const attributionParts: string[] = [];
  const seen = new Set<string>();
  for (const part of [input.sourceTitle, input.author, input.locator]) {
    const cleaned = cleanPart(part);
    if (cleaned !== null && !seen.has(cleaned)) {
      seen.add(cleaned);
      attributionParts.push(cleaned);
    }
  }
  if (attributionParts.length > 0) {
    lines.push(`- ${attributionParts.join(" | ")}`);
  }
  const url = cleanPart(input.url);
  if (url !== null) {
    lines.push(url);
  }
  return lines.join("\n\n");
}

async function defaultCopyText(text: string): Promise<boolean> {
  const clipboard = await import("expo-clipboard");
  return clipboard.setStringAsync(text);
}

async function defaultShareText(input: {
  readonly message: string;
  readonly title?: string | undefined;
}): Promise<{ readonly action: "sharedAction" | "dismissedAction" }> {
  const { Share } = await import("react-native");
  const result = await Share.share({
    message: input.message,
    ...(input.title !== undefined ? { title: input.title } : {}),
  });
  return {
    action:
      result.action === "dismissedAction" ? "dismissedAction" : "sharedAction",
  };
}

async function defaultCaptureCard(
  viewRef: HighlightCardCaptureTarget,
): Promise<string> {
  if (viewRef === null) {
    throw new Error("Highlight card view is not mounted.");
  }
  const viewShot = await import("react-native-view-shot");
  return viewShot.captureRef(viewRef, {
    format: "png",
    quality: 1,
    result: "tmpfile",
    fileName: "almetia-highlight-card",
  });
}

async function defaultIsFileSharingAvailable(): Promise<boolean> {
  const sharing = await import("expo-sharing");
  return sharing.isAvailableAsync();
}

async function defaultShareFile(
  fileUri: string,
  options: {
    readonly mimeType: string;
    readonly UTI: string;
    readonly dialogTitle: string;
  },
): Promise<void> {
  const sharing = await import("expo-sharing");
  await sharing.shareAsync(fileUri, options);
}

async function defaultDeleteTempFile(fileUri: string): Promise<void> {
  let releasedByViewShot = false;
  let releaseError: unknown = null;
  try {
    const viewShot = await import("react-native-view-shot");
    if (typeof viewShot.releaseCapture === "function") {
      viewShot.releaseCapture(fileUri);
      releasedByViewShot = true;
    }
  } catch (error) {
    releaseError = error;
  }
  let fileModule: typeof import("expo-file-system") | null = null;
  try {
    fileModule = await import("expo-file-system");
  } catch {
    fileModule = null;
  }
  if (fileModule !== null && typeof fileModule.File === "function") {
    const file = new fileModule.File(fileUri);
    if (file.exists) {
      file.delete();
      if (file.exists) {
        throw new Error("Temporary Highlight card image remained on disk.");
      }
    }
    return;
  }
  if (!releasedByViewShot) {
    throw releaseError instanceof Error
      ? releaseError
      : new Error("Could not delete temporary Highlight card image.");
  }
}

function replayOutcome(outcome: HighlightShareOutcome): HighlightShareOutcome {
  if (
    outcome.kind === "shared_card" ||
    outcome.kind === "shared_card_unconfirmed" ||
    outcome.kind === "shared_text"
  ) {
    return { ...outcome, replayed: true };
  }
  return outcome;
}

export async function copyAttributedHighlight(
  input: HighlightAttributionInput,
  runtime?: HighlightShareRuntime,
): Promise<HighlightShareOutcome> {
  const formatted = formatAttributedHighlightText(input);
  if (formatted.length === 0) {
    return {
      kind: "error",
      code: "invalid_input",
      message: "Highlight text is empty.",
      cleanedUp: true,
    };
  }
  try {
    const copyText = runtime?.copyText ?? defaultCopyText;
    await copyText(formatted);
    return { kind: "copied", text: formatted };
  } catch (error) {
    return {
      kind: "error",
      code: "share_failed",
      message:
        error instanceof Error ? error.message : "Could not copy Highlight.",
      cleanedUp: true,
    };
  }
}

export async function shareAttributedHighlightText(
  input: HighlightAttributionInput,
  options?: {
    readonly requestId?: string | undefined;
    readonly guard?: HighlightShareGuard | undefined;
    readonly runtime?: HighlightShareRuntime | undefined;
  },
): Promise<HighlightShareOutcome> {
  const formatted = formatAttributedHighlightText(input);
  if (formatted.length === 0) {
    return {
      kind: "error",
      code: "invalid_input",
      message: "Highlight text is empty.",
      cleanedUp: true,
    };
  }
  const guard = options?.guard ?? defaultShareGuard;
  const requestId = options?.requestId?.trim();
  if (requestId !== undefined && requestId.length > 0) {
    const previous = guard.getCompleted(requestId);
    if (previous !== null) {
      return replayOutcome(previous);
    }
    const existingInFlight = guard.getInFlight(requestId);
    if (existingInFlight !== null) {
      return replayOutcome(await existingInFlight);
    }
  }
  const run = async (): Promise<HighlightShareOutcome> => {
    try {
      const shareText = options?.runtime?.shareText ?? defaultShareText;
      const title = cleanPart(input.sourceTitle) ?? "Almetia Highlight";
      const shareResult = await shareText({ message: formatted, title });
      if (shareResult.action === "dismissedAction") {
        return {
          kind: "dismissed",
          text: formatted,
          fallbackFromCard: false,
          cleanedUp: true,
        };
      }
      const outcome: HighlightShareOutcome = {
        kind: "shared_text",
        text: formatted,
        fallbackFromCard: false,
        cleanedUp: true,
      };
      if (requestId !== undefined && requestId.length > 0) {
        guard.recordCompleted(requestId, outcome);
      }
      return outcome;
    } catch (error) {
      return {
        kind: "error",
        code: "share_failed",
        message:
          error instanceof Error ? error.message : "Could not share Highlight.",
        cleanedUp: true,
      };
    }
  };
  if (requestId !== undefined && requestId.length > 0) {
    const promise = run();
    guard.setInFlight(requestId, promise);
    try {
      return await promise;
    } finally {
      guard.clearInFlight(requestId);
    }
  }
  return run();
}

export async function shareHighlightCardPng(
  input: HighlightAttributionInput,
  options: {
    readonly viewRef: HighlightCardCaptureTarget;
    readonly requestId?: string | undefined;
    readonly guard?: HighlightShareGuard | undefined;
    readonly runtime?: HighlightShareRuntime | undefined;
  },
): Promise<HighlightShareOutcome> {
  const formatted = formatAttributedHighlightText(input);
  if (formatted.length === 0) {
    return {
      kind: "error",
      code: "invalid_input",
      message: "Highlight text is empty.",
      cleanedUp: true,
    };
  }
  const guard = options.guard ?? defaultShareGuard;
  const requestId = options.requestId?.trim();
  if (requestId !== undefined && requestId.length > 0) {
    const previous = guard.getCompleted(requestId);
    if (previous !== null) {
      return replayOutcome(previous);
    }
    const existingInFlight = guard.getInFlight(requestId);
    if (existingInFlight !== null) {
      return replayOutcome(await existingInFlight);
    }
  }

  const run = async (): Promise<HighlightShareOutcome> => {
    const captureCard = options.runtime?.captureCard ?? defaultCaptureCard;
    const isFileSharingAvailable =
      options.runtime?.isFileSharingAvailable ?? defaultIsFileSharingAvailable;
    const shareFile = options.runtime?.shareFile ?? defaultShareFile;
    const shareText = options.runtime?.shareText ?? defaultShareText;
    const deleteTempFile =
      options.runtime?.deleteTempFile ?? defaultDeleteTempFile;
    const dialogTitle = cleanPart(input.sourceTitle) ?? "Share Highlight Card";

    let tempUri: string | null = null;
    let cleanedUp = true;
    let cleanupError: string | null = null;
    let fallbackReason: string | null = null;
    let confirmedCardShare = false;

    try {
      const captured = (await captureCard(options.viewRef)).trim();
      if (captured.length === 0) {
        fallbackReason = "Card image capture returned an empty file path.";
      } else {
        tempUri = captured;
        cleanedUp = false;
        const available = await isFileSharingAvailable();
        if (!available) {
          fallbackReason = "Image sharing is unavailable on this device.";
        } else {
          const shareResult = await shareFile(tempUri, {
            mimeType: "image/png",
            UTI: "public.png",
            dialogTitle,
          });
          if (
            shareResult !== undefined &&
            typeof shareResult === "object" &&
            shareResult !== null
          ) {
            if (shareResult.cancelled === true) {
              fallbackReason = "Image share was cancelled.";
            } else if (shareResult.cancelled === false) {
              confirmedCardShare = true;
            }
          }
        }
      }
    } catch (error) {
      fallbackReason =
        error instanceof Error
          ? error.message
          : "Card image capture or share failed.";
    } finally {
      if (tempUri !== null) {
        try {
          await deleteTempFile(tempUri);
          cleanedUp = true;
        } catch (error) {
          cleanedUp = false;
          cleanupError =
            error instanceof Error
              ? error.message
              : "Could not delete temporary Highlight card image.";
        }
      }
    }

    if (fallbackReason === null && tempUri !== null) {
      const outcome: HighlightShareOutcome = confirmedCardShare
        ? {
            kind: "shared_card",
            fileUri: tempUri,
            cleanedUp,
            ...(cleanupError !== null ? { cleanupError } : {}),
          }
        : {
            kind: "shared_card_unconfirmed",
            fileUri: tempUri,
            fallbackText: formatted,
            cleanedUp,
            ...(cleanupError !== null ? { cleanupError } : {}),
          };
      if (
        confirmedCardShare &&
        requestId !== undefined &&
        requestId.length > 0
      ) {
        guard.recordCompleted(requestId, outcome);
      }
      return outcome;
    }

    try {
      const textResult = await shareText({
        message: formatted,
        title: dialogTitle,
      });
      if (textResult.action === "dismissedAction") {
        return {
          kind: "dismissed",
          text: formatted,
          fallbackFromCard: true,
          ...(fallbackReason !== null ? { fallbackReason } : {}),
          cleanedUp,
          ...(cleanupError !== null ? { cleanupError } : {}),
        };
      }
      const fallbackOutcome: HighlightShareOutcome = {
        kind: "shared_text",
        text: formatted,
        fallbackFromCard: true,
        ...(fallbackReason !== null ? { fallbackReason } : {}),
        cleanedUp,
        ...(cleanupError !== null ? { cleanupError } : {}),
      };
      if (requestId !== undefined && requestId.length > 0) {
        guard.recordCompleted(requestId, fallbackOutcome);
      }
      return fallbackOutcome;
    } catch (error) {
      const shareMessage =
        error instanceof Error
          ? error.message
          : "Could not share Highlight card or fallback text.";
      return {
        kind: "error",
        code: "share_failed",
        message:
          cleanupError !== null
            ? `${shareMessage} (Temporary image cleanup also failed: ${cleanupError})`
            : shareMessage,
        cleanedUp,
        ...(cleanupError !== null ? { cleanupError } : {}),
      };
    }
  };

  if (requestId !== undefined && requestId.length > 0) {
    const promise = run();
    guard.setInFlight(requestId, promise);
    try {
      return await promise;
    } finally {
      guard.clearInFlight(requestId);
    }
  }
  return run();
}
