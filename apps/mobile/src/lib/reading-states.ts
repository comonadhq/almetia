import {
  GEIST_MOBILE_TOKENS,
  type HexColor,
  type MobileColorScheme,
} from "../theme/geist-tokens.generated";

export const READING_STATUS_STATES = [
  "loading",
  "empty",
  "offline",
  "queued",
  "failed",
  "synced",
] as const;

export type ReadingStatusState = (typeof READING_STATUS_STATES)[number];
export type MobileSurfaceTarget = "phone" | "tablet" | "android";
export type ReadingStateTone =
  "neutral" | "accent" | "warning" | "danger" | "success";

export interface ReadingStateDescriptor {
  readonly state: ReadingStatusState;
  readonly target: MobileSurfaceTarget;
  readonly label: string;
  readonly defaultMessage: string;
  readonly accessibilityRole: "progressbar" | "text" | "alert";
  readonly accessibilityLiveRegion: "none" | "polite" | "assertive";
  readonly tone: ReadingStateTone;
  readonly backgroundColor: HexColor;
  readonly textColor: HexColor;
  readonly borderColor: HexColor;
  readonly supportsRetry: boolean;
}

export interface DescribeReadingStateOptions {
  readonly scheme?: MobileColorScheme;
  readonly target?: MobileSurfaceTarget;
  readonly detail?: string;
}

export interface ReadingSurfaceStateInput {
  readonly isLoading: boolean;
  readonly isEmpty: boolean;
  readonly isOffline: boolean;
  readonly hasPendingWrites: boolean;
  readonly hasFailure: boolean;
}

export function describeReadingState(
  state: ReadingStatusState,
  options?: DescribeReadingStateOptions,
): ReadingStateDescriptor {
  const scheme = options?.scheme ?? "light";
  const target = options?.target ?? "phone";
  const colors = GEIST_MOBILE_TOKENS[scheme].colors;
  const customDetail = options?.detail?.trim();

  switch (state) {
    case "loading":
      return {
        state,
        target,
        label: "Loading",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Loading your library.",
        accessibilityRole: "progressbar",
        accessibilityLiveRegion: "polite",
        tone: "neutral",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.textMuted,
        borderColor: colors.border,
        supportsRetry: false,
      };
    case "empty":
      return {
        state,
        target,
        label: "Empty",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Nothing here yet.",
        accessibilityRole: "text",
        accessibilityLiveRegion: "none",
        tone: "neutral",
        backgroundColor: colors.surface,
        textColor: colors.textMuted,
        borderColor: colors.border,
        supportsRetry: false,
      };
    case "offline":
      return {
        state,
        target,
        label: "Offline",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Offline. Showing cached content on this device.",
        accessibilityRole: "text",
        accessibilityLiveRegion: "polite",
        tone: "warning",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.warning,
        borderColor: colors.border,
        supportsRetry: false,
      };
    case "queued":
      return {
        state,
        target,
        label: "Queued",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Saved on this device. Waiting to sync.",
        accessibilityRole: "text",
        accessibilityLiveRegion: "polite",
        tone: "accent",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.accent,
        borderColor: colors.border,
        supportsRetry: false,
      };
    case "failed":
      return {
        state,
        target,
        label: "Failed",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Action did not finish. Try again.",
        accessibilityRole: "alert",
        accessibilityLiveRegion: "assertive",
        tone: "danger",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.danger,
        borderColor: colors.danger,
        supportsRetry: true,
      };
    case "synced":
      return {
        state,
        target,
        label: "Synced",
        defaultMessage:
          customDetail && customDetail.length > 0
            ? customDetail
            : "Up to date across your devices.",
        accessibilityRole: "text",
        accessibilityLiveRegion: "polite",
        tone: "success",
        backgroundColor: colors.surfaceRaised,
        textColor: colors.success,
        borderColor: colors.border,
        supportsRetry: false,
      };
    default: {
      const unhandled: never = state;
      return unhandled;
    }
  }
}

export function describeAllReadingStates(
  scheme: MobileColorScheme = "light",
  target: MobileSurfaceTarget = "phone",
): Readonly<Record<ReadingStatusState, ReadingStateDescriptor>> {
  return {
    loading: describeReadingState("loading", { scheme, target }),
    empty: describeReadingState("empty", { scheme, target }),
    offline: describeReadingState("offline", { scheme, target }),
    queued: describeReadingState("queued", { scheme, target }),
    failed: describeReadingState("failed", { scheme, target }),
    synced: describeReadingState("synced", { scheme, target }),
  };
}

export function resolveReadingSurfaceState(
  input: ReadingSurfaceStateInput,
): ReadingStatusState {
  if (input.hasFailure) {
    return "failed";
  }
  if (input.isLoading && input.isEmpty) {
    return "loading";
  }
  if (input.hasPendingWrites) {
    return "queued";
  }
  if (input.isOffline) {
    return "offline";
  }
  if (input.isLoading) {
    return "loading";
  }
  if (input.isEmpty) {
    return "empty";
  }
  return "synced";
}
