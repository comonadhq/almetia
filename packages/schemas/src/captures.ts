import { z } from "zod";
import { CitationSchema } from "./citations";

export const CAPTURE_PROVIDERS = [
  "web_clip",
  "ios_share",
  "email",
  "readwise",
  "kindle_clippings",
  "kindle_cloud",
  "apple_books",
  "kobo",
  "newsletter",
  "highlight",
  "standalone_highlight",
  "note",
  "api",
  "rss",
  "opml",
  "telegram",
  "google_play_books",
  "pocket",
  "instapaper",
] as const;

export const CaptureProviderSchema = z.enum(CAPTURE_PROVIDERS);
export type CaptureProvider = z.infer<typeof CaptureProviderSchema>;

export const CAPTURE_EVENT_STATES = [
  "received",
  "processing",
  "completed",
  "failed",
  "discarded",
] as const;

export const CaptureEventStateSchema = z.enum(CAPTURE_EVENT_STATES);
export type CaptureEventState = z.infer<typeof CaptureEventStateSchema>;

export const CaptureEventIdSchema = z.uuid().brand<"CaptureEventId">();
export type CaptureEventId = z.infer<typeof CaptureEventIdSchema>;

export const DEFAULT_CAPTURE_MAX_RETRIES = 5;
export const DEFAULT_CAPTURE_LEASE_SECONDS = 300;
export const DEFAULT_CAPTURE_PURGE_DAYS = 30;
export const MAX_CAPTURE_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_WEB_CLIP_UPLOAD_BYTES = 5 * 1024 * 1024;
export const IMAGE_CAPTURE_TITLE_MAX_LENGTH = 500;
export const IMAGE_CAPTURE_CAPTION_MAX_LENGTH = 20_000;

export const ImageCaptureProviderSchema = z.enum(["ios_share", "api"]);
export type ImageCaptureProvider = z.infer<typeof ImageCaptureProviderSchema>;

export const ImageCaptureInputSchema = z.strictObject({
  mediaId: z.uuid(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(IMAGE_CAPTURE_TITLE_MAX_LENGTH)
    .optional(),
  caption: z.string().max(IMAGE_CAPTURE_CAPTION_MAX_LENGTH).optional(),
  projectId: z.uuid().nullable().optional(),
  fallbackToInbox: z.boolean().default(true),
  readingStatus: z.enum(["inbox", "later"]).default("inbox"),
  provider: ImageCaptureProviderSchema.default("ios_share"),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});
export type ImageCaptureInput = z.infer<typeof ImageCaptureInputSchema>;

export const ImageCaptureResultSchema = z.strictObject({
  captureEventId: z.uuid(),
  documentId: z.uuid(),
  snapshotId: z.uuid(),
  mediaId: z.uuid(),
  duplicate: z.boolean(),
  resolvedToInbox: z.boolean(),
});
export type ImageCaptureResult = z.infer<typeof ImageCaptureResultSchema>;

/** Builds Snapshot Markdown for a `kind = 'image'` Document keeping captions in a separate paragraph so brackets and newlines stay lossless. */
export function buildImageDocumentSnapshotMarkdown(
  mediaId: string,
  caption?: string | null,
): string {
  const imageLine = `![](almetia-media:${mediaId.toLowerCase()})`;
  const trimmedCaption = caption?.trim() ?? "";
  return trimmedCaption.length > 0
    ? `${imageLine}\n\n${trimmedCaption}`
    : imageLine;
}

/** Derives a safe title for an image Document from explicit title, first caption line, or fallback. */
export function deriveImageDocumentTitle(
  title?: string | null,
  caption?: string | null,
): string {
  const trimmedTitle = title?.trim() ?? "";
  if (trimmedTitle.length > 0) {
    return trimmedTitle.slice(0, IMAGE_CAPTURE_TITLE_MAX_LENGTH);
  }
  const trimmedCaption = caption?.trim() ?? "";
  if (trimmedCaption.length > 0) {
    const firstLine =
      trimmedCaption
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    if (firstLine.length > 0) {
      return firstLine.slice(0, 120);
    }
  }
  return "Shared Image";
}

export const CAPTURE_UPLOAD_PROVIDERS = [
  "web_clip",
  "readwise",
  "kindle_clippings",
  "kindle_cloud",
  "apple_books",
  "kobo",
  "newsletter",
  "opml",
  "google_play_books",
  "pocket",
  "instapaper",
] as const;

export const CaptureUploadProviderSchema = z.enum(CAPTURE_UPLOAD_PROVIDERS);
export type CaptureUploadProvider = z.infer<typeof CaptureUploadProviderSchema>;

export const CaptureUploadCreateInputSchema = z
  .strictObject({
    provider: CaptureUploadProviderSchema,
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(1).max(128).default("text/plain"),
    contentText: z.string().min(1),
  })
  .refine(
    (value) => {
      const byteLength = new TextEncoder().encode(value.contentText).byteLength;
      return byteLength >= 1 && byteLength <= MAX_CAPTURE_UPLOAD_BYTES;
    },
    {
      message: "Upload content must be between 1 byte and 20 MB",
      path: ["contentText"],
    },
  );
export type CaptureUploadCreateInput = z.infer<
  typeof CaptureUploadCreateInputSchema
>;

export const CaptureUploadSummarySchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  provider: CaptureUploadProviderSchema,
  filename: z.string().min(1),
  contentType: z.string().min(1),
  byteSize: z.number().int().min(1).max(MAX_CAPTURE_UPLOAD_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime(),
});
export type CaptureUploadSummary = z.infer<typeof CaptureUploadSummarySchema>;

export const ImportSummarySchema = z.strictObject({
  sourceId: z.uuid(),
  documentsCreated: z.number().int().nonnegative(),
  documentsMatched: z.number().int().nonnegative(),
  highlightsCreated: z.number().int().nonnegative(),
  highlightsSkipped: z.number().int().nonnegative(),
  recallCardsCreated: z.number().int().nonnegative(),
});
export type ImportSummaryData = z.infer<typeof ImportSummarySchema>;

const OptionalQueryBooleanSchema = z
  .union([
    z.boolean(),
    z.enum(["true", "false"]).transform((value) => value === "true"),
  ])
  .optional();

export const CaptureListInputSchema = z.strictObject({
  state: CaptureEventStateSchema.optional(),
  provider: CaptureProviderSchema.optional(),
  includeExpiredProcessing: OptionalQueryBooleanSchema,
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type CaptureListInput = z.infer<typeof CaptureListInputSchema>;

export const CaptureIdInputSchema = z.strictObject({
  id: CaptureEventIdSchema,
});
export type CaptureIdInput = z.infer<typeof CaptureIdInputSchema>;

export const CaptureRetryInputSchema = z.strictObject({
  id: CaptureEventIdSchema,
});
export type CaptureRetryInput = z.infer<typeof CaptureRetryInputSchema>;

export const CaptureDiscardInputSchema = z.strictObject({
  id: CaptureEventIdSchema,
});
export type CaptureDiscardInput = z.infer<typeof CaptureDiscardInputSchema>;

export const CaptureEventSummarySchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  provider: CaptureProviderSchema,
  idempotencyKey: z.string().min(1),
  state: CaptureEventStateSchema,
  destinationProjectId: z.uuid().nullable(),
  fallbackToInbox: z.boolean(),
  resolvedToInbox: z.boolean(),
  resultDocumentId: z.uuid().nullable(),
  resultHighlightId: z.uuid().nullable(),
  resultNoteId: z.uuid().nullable(),
  uploadId: z.uuid().nullable().optional(),
  resultSummary: z.record(z.string(), z.unknown()).nullable().optional(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  retryCount: z.number().int().nonnegative(),
  payloadPurgedAt: z.iso.datetime().nullable(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});
export type CaptureEventSummary = z.infer<typeof CaptureEventSummarySchema>;

export const CaptureEventDetailSchema = CaptureEventSummarySchema.extend({
  payload: z.record(z.string(), z.unknown()).nullable(),
  leaseExpiresAt: z.iso.datetime().nullable(),
});
export type CaptureEventDetail = z.infer<typeof CaptureEventDetailSchema>;

export const AgentCaptureReceiptSchema = CaptureEventSummarySchema.pick({
  id: true,
  provider: true,
  state: true,
  destinationProjectId: true,
  resolvedToInbox: true,
  resultDocumentId: true,
  resultHighlightId: true,
  resultNoteId: true,
  retryCount: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
}).extend({
  errorCode: z
    .enum([
      "dispatch_failed",
      "cannot_save_here",
      "web_copy_failed",
      "capture_failed",
    ])
    .nullable(),
  webCopyStatus: z.enum(["pending", "ready", "failed"]).nullable(),
  citation: CitationSchema.nullable(),
  appUrl: z.url().nullable(),
});
export type AgentCaptureReceipt = z.infer<typeof AgentCaptureReceiptSchema>;

export const AgentCaptureSubmissionSchema = AgentCaptureReceiptSchema.extend({
  captureEventId: z.uuid(),
  queued: z.boolean(),
  jobQueued: z.boolean(),
  deduplicated: z.boolean(),
});
export type AgentCaptureSubmission = z.infer<
  typeof AgentCaptureSubmissionSchema
>;

export type CaptureCreateInput = {
  readonly provider: CaptureProvider;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly uploadId?: string | null;
  readonly destinationProjectId?: string | null;
  readonly fallbackToInbox?: boolean;
};

export type CaptureEventRecord = CaptureEventDetail;

/** Produces stable JSON with recursively sorted object keys for capture payload digest hashing. */
export function canonicalizeCaptureValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeCaptureValue(entry)).join(",")}]`;
  }
  const keys = Object.keys(value).sort((a, b) => a.localeCompare(b));
  const entries: string[] = [];
  for (const key of keys) {
    const fieldValue = Reflect.get(value, key);
    if (fieldValue === undefined) continue;
    entries.push(
      `${JSON.stringify(key)}:${canonicalizeCaptureValue(fieldValue)}`,
    );
  }
  return `{${entries.join(",")}}`;
}
