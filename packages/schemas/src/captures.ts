import { z } from "zod";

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

export type CaptureCreateInput = {
  readonly provider: CaptureProvider;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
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
