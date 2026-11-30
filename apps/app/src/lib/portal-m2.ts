import type {
  HighlightProjectMembership,
  HighlightProvenance,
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
