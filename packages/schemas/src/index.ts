import { z } from "zod";

export const SpacePlanSchema = z.enum([
  "beta",
  "trial",
  "core",
  "pro",
  "comp",
  "lapsed",
]);
export type SpacePlan = z.infer<typeof SpacePlanSchema>;

export const SourceKindSchema = z.enum([
  "kindle_cloud",
  "kindle_usb",
  "readwise_import",
  "web_clip",
  "apple_books",
  "kobo",
  "newsletter",
  "manual",
]);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const DocumentKindSchema = z.enum([
  "book",
  "web",
  "pdf",
  "epub",
  "newsletter",
  "video",
  "podcast",
]);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const TriageStateSchema = z.enum([
  "inbox",
  "later",
  "archived",
  "discarded",
]);
export type TriageState = z.infer<typeof TriageStateSchema>;

export const BrainStateSchema = z.enum(["none", "reference", "evergreen"]);
export type BrainState = z.infer<typeof BrainStateSchema>;

export const FetchStatusSchema = z.enum([
  "pending",
  "fetching",
  "ready",
  "failed",
]);
export type FetchStatus = z.infer<typeof FetchStatusSchema>;

export const RecallModeSchema = z.enum(["passive_resurface", "cloze", "qa"]);
export type RecallMode = z.infer<typeof RecallModeSchema>;

export const ReviewRatingSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type ReviewRating = z.infer<typeof ReviewRatingSchema>;

export const KnowledgeRelationSchema = z.enum([
  "backlink",
  "supports",
  "contradicts",
  "related_ai",
]);
export type KnowledgeRelation = z.infer<typeof KnowledgeRelationSchema>;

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

export * from "./captures";
export * from "./ghostreader";
export * from "./highlights";
export * from "./projects";
export * from "./reader-text";
export * from "./result";
export * from "./subjects";
