import type {
  BrainState,
  CaptureProvider,
  DocumentKind,
  HighlightProjectMembership,
  HighlightProvenance,
  SourceKind,
  TriageState,
} from "@almetia/schemas";
import { ApiClientError } from "./api";

export const PROVENANCE_OPTIONS: readonly {
  readonly value: HighlightProvenance;
  readonly label: string;
}[] = [
  { value: "unverified", label: "Unverified" },
  { value: "verified", label: "Verified" },
  { value: "secondhand", label: "Secondhand" },
  { value: "disputed", label: "Disputed" },
];

export function isHighlightProvenance(
  value: string,
): value is HighlightProvenance {
  return (
    value === "unverified" ||
    value === "verified" ||
    value === "secondhand" ||
    value === "disputed"
  );
}

export function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

export function normalizeOptionalText(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function formatCount(
  count: number,
  singular: string,
  plural: string,
): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

export function formatProvenanceLabel(
  provenance: HighlightProvenance | null,
): string {
  switch (provenance) {
    case "verified":
      return "Verified";
    case "secondhand":
      return "Secondhand";
    case "disputed":
      return "Disputed";
    case "unverified":
      return "Unverified";
    case null:
      return "Document";
    default: {
      const exhaustive: never = provenance;
      return exhaustive;
    }
  }
}

export function provenanceBadgeVariant(
  provenance: HighlightProvenance | null,
): "evergreen" | "primary" | "destructive" | "default" {
  switch (provenance) {
    case "verified":
      return "evergreen";
    case "secondhand":
      return "primary";
    case "disputed":
      return "destructive";
    case "unverified":
    case null:
      return "default";
    default: {
      const exhaustive: never = provenance;
      return exhaustive;
    }
  }
}

export function formatMembershipLabel(
  membership: HighlightProjectMembership,
): string {
  switch (membership) {
    case "explicit":
      return "Explicit";
    case "inherited":
      return "Inherited from Document";
    case "explicit_and_inherited":
      return "Explicit & Inherited";
    default: {
      const exhaustive: never = membership;
      return exhaustive;
    }
  }
}

export function membershipBadgeVariant(
  membership: HighlightProjectMembership,
): "primary" | "outline" | "evergreen" {
  switch (membership) {
    case "explicit":
      return "primary";
    case "inherited":
      return "outline";
    case "explicit_and_inherited":
      return "evergreen";
    default: {
      const exhaustive: never = membership;
      return exhaustive;
    }
  }
}

export interface TargetConflictInfo {
  readonly existingHighlightId: string;
  readonly message: string;
}

export function parseTargetConflict(error: unknown): TargetConflictInfo | null {
  if (
    error instanceof ApiClientError &&
    error.status === 409 &&
    error.reason === "target_conflict" &&
    typeof error.existingHighlightId === "string" &&
    error.existingHighlightId.length > 0
  ) {
    return {
      existingHighlightId: error.existingHighlightId,
      message: error.message,
    };
  }
  return null;
}

export type KnownSourceLabelKey = SourceKind | DocumentKind | CaptureProvider;

const SOURCE_LABELS = {
  kindle_cloud: "Kindle",
  kindle_usb: "Kindle",
  kindle_clippings: "Kindle",
  readwise: "Readwise",
  readwise_import: "Readwise",
  apple_books: "Apple Books",
  kobo: "Kobo",
  google_play_books: "Google Play Books",
  pocket: "Pocket",
  instapaper: "Instapaper",
  newsletter: "Newsletter",
  email: "Email",
  rss: "RSS Feed",
  opml: "OPML Feed",
  telegram: "Telegram",
  web: "Web",
  web_clip: "Web",
  ios_share: "iOS Share",
  book: "Book",
  pdf: "PDF",
  epub: "EPUB",
  video: "Video",
  podcast: "Podcast",
  image: "Image",
  manual: "Standalone",
  standalone_highlight: "Standalone",
  highlight: "Highlight",
  note: "Note",
  api: "API",
} satisfies Readonly<Record<KnownSourceLabelKey, string>>;

const SOURCE_LABEL_MAP = new Map<string, string>(Object.entries(SOURCE_LABELS));

function titleCaseToken(raw: string): string {
  return raw
    .trim()
    .split(/[_\s-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function formatSourceLabel(
  raw: KnownSourceLabelKey | (string & {}),
): string {
  const normalized = raw.trim().toLowerCase();
  return SOURCE_LABEL_MAP.get(normalized) ?? titleCaseToken(raw);
}

export function formatReadingStatusLabel(status: TriageState): string {
  switch (status) {
    case "inbox":
      return "Inbox";
    case "later":
      return "Later";
    case "archived":
      return "Archived";
    case "discarded":
      return "Discarded";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function formatBrainStatusLabel(status: BrainState): string | null {
  switch (status) {
    case "evergreen":
      return "Evergreen";
    case "reference":
      return "Reference";
    case "none":
      return null;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}
