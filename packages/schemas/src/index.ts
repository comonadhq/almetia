import { z } from "zod";
import { type SpacePlan, SpacePlanSchema } from "./billing";
import {
  type DocumentKind,
  DocumentKindSchema,
  type FetchStatus,
  FetchStatusSchema,
  type SourceKind,
  SourceKindSchema,
} from "./export";
import {
  BrainStateSchema,
  ReviewRatingSchema,
  TriageStateSchema,
} from "./sync";

export {
  type DocumentKind,
  DocumentKindSchema,
  type FetchStatus,
  FetchStatusSchema,
  type SourceKind,
  SourceKindSchema,
  type SpacePlan,
  SpacePlanSchema,
};

export const SpaceSummarySchema = z.strictObject({
  id: z.uuid(),
  ownerId: z.uuid(),
  name: z.string().nullable(),
  inboxSlug: z.string().regex(/^[0-9a-hjkmnp-tv-z]{10}$/),
  plan: SpacePlanSchema,
  createdAt: z.iso.datetime(),
});
export type SpaceSummary = z.infer<typeof SpaceSummarySchema>;

export const SaveUrlInputSchema = z.strictObject({
  url: z.url(),
  title: z.string().min(1).max(500).optional(),
  readingStatus: TriageStateSchema.default("inbox"),
  tags: z.array(z.string().min(1).max(64)).max(20).default([]),
  projectId: z.uuid().optional(),
  fallbackToInbox: z.boolean().default(true),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});
export type SaveUrlInput = z.infer<typeof SaveUrlInputSchema>;

export const DocumentSummarySchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  kind: DocumentKindSchema,
  title: z.string().min(1),
  author: z.string().nullable(),
  canonicalUrl: z.url().nullable(),
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: FetchStatusSchema,
  readingProgress: z.number().min(0).max(1),
  syncSeq: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;

const CURSOR_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

function isValidCursorTimestamp(value: string): boolean {
  const match = CURSOR_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  if (match[8] !== undefined && match[9] !== undefined) {
    const offsetHours = Number(match[8]);
    const offsetMinutes = Number(match[9]);
    if (
      offsetHours > 14 ||
      offsetMinutes > 59 ||
      (offsetHours === 14 && offsetMinutes > 0)
    ) {
      return false;
    }
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const PostgresTimestamptzTextSchema = z
  .string()
  .refine(isValidCursorTimestamp, {
    message: "Invalid cursor timestamp",
  });

const DocumentListCursorPayloadSchema = z.tuple([
  PostgresTimestamptzTextSchema,
  z.uuid(),
]);

export interface DocumentListCursor {
  readonly updatedAt: string;
  readonly id: string;
}

export function encodeDocumentListCursor(cursor: DocumentListCursor): string {
  return btoa(JSON.stringify([cursor.updatedAt, cursor.id]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeDocumentListCursor(
  raw: string,
): DocumentListCursor | null {
  let payload: unknown;
  try {
    payload = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/")));
  } catch {
    return null;
  }
  const parsed = DocumentListCursorPayloadSchema.safeParse(payload);
  return parsed.success
    ? { updatedAt: parsed.data[0], id: parsed.data[1] }
    : null;
}

export const DocumentListCursorSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((raw) => decodeDocumentListCursor(raw) !== null, {
    message: "Invalid Document list cursor",
  });

const QueryBooleanSchema = z.union([
  z.boolean(),
  z.enum(["true", "false"]).transform((value) => value === "true"),
]);

export const ListDocumentsInputSchema = z.strictObject({
  readingStatus: TriageStateSchema.optional(),
  brainStatus: BrainStateSchema.optional(),
  kind: DocumentKindSchema.optional(),
  excludeDiscarded: QueryBooleanSchema.optional(),
  cursor: DocumentListCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListDocumentsInput = z.infer<typeof ListDocumentsInputSchema>;

export const HighlightCreateInputSchema = z.strictObject({
  documentId: z.uuid(),
  text: z.string().min(1).max(20_000),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  locationStart: z.string().max(128).nullable().optional(),
  locationEnd: z.string().max(128).nullable().optional(),
  chapter: z.string().max(256).nullable().optional(),
  contentHash: z.string().min(8).max(128),
});
export type HighlightCreateInput = z.infer<typeof HighlightCreateInputSchema>;

export const RecallReviewInputSchema = z.strictObject({
  cardId: z.uuid(),
  rating: ReviewRatingSchema,
  eventId: z.uuid().optional(),
  reviewedAt: z.iso.datetime({ offset: true }).optional(),
  reviewDurationMs: z.number().int().nonnegative().max(3_600_000).optional(),
});
export type RecallReviewInput = z.infer<typeof RecallReviewInputSchema>;

export const SyncPullQuerySchema = z.strictObject({
  sinceXid: z.number().int().nonnegative().optional(),
  sinceSeq: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(500).default(100),
});
export type SyncPullQuery = z.infer<typeof SyncPullQuerySchema>;

export * from "./billing";
export * from "./captures";
export * from "./citations";
export * from "./export";
export * from "./feeds";
export * from "./ghostreader";
export * from "./grants";
export * from "./highlights";
export * from "./mcp-prompts";
export * from "./metrics";
export * from "./notes";
export * from "./projects";
export * from "./reader-text";
export * from "./result";
export * from "./review";
export * from "./routing";
export * from "./subjects";
export * from "./sync";
export * from "./telegram";
export * from "./today";
export * from "./youtube";
