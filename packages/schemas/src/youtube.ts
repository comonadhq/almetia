import { z } from "zod";

export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

export const TranscriptFormatSchema = z.enum(["auto", "vtt", "srt", "txt"]);
export type TranscriptFormat = z.infer<typeof TranscriptFormatSchema>;

export const ResolvedTranscriptFormatSchema = z.enum(["vtt", "srt", "txt"]);
export type ResolvedTranscriptFormat = z.infer<
  typeof ResolvedTranscriptFormatSchema
>;

export const TranscriptSourceSchema = z.enum(["paste", "upload", "clipper"]);
export type TranscriptSource = z.infer<typeof TranscriptSourceSchema>;

export const AttachTranscriptInputSchema = z
  .strictObject({
    documentId: z.uuid(),
    transcript: z.string().trim().min(1),
    format: TranscriptFormatSchema.default("auto"),
    source: TranscriptSourceSchema.default("paste"),
    filename: z.string().trim().min(1).max(255).optional(),
  })
  .superRefine((data, ctx) => {
    if (utf8ByteLength(data.transcript) > MAX_TRANSCRIPT_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["transcript"],
        message: "Transcript must be 2 MB or smaller",
      });
    }
  });
export type AttachTranscriptInput = z.infer<typeof AttachTranscriptInputSchema>;

export const AttachTranscriptResultSchema = z.strictObject({
  documentId: z.uuid(),
  snapshotId: z.uuid(),
  format: ResolvedTranscriptFormatSchema,
  cueCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  chunksCreated: z.number().int().nonnegative(),
});
export type AttachTranscriptResult = z.infer<
  typeof AttachTranscriptResultSchema
>;

export const YouTubeOEmbedResponseSchema = z.object({
  title: z.string().trim().min(1),
  author_name: z.string().trim().min(1).optional(),
  author_url: z.string().trim().optional(),
  thumbnail_url: z.string().trim().optional(),
  thumbnail_width: z.number().int().positive().optional(),
  thumbnail_height: z.number().int().positive().optional(),
  provider_name: z.string().optional(),
});
export type YouTubeOEmbedResponse = z.infer<typeof YouTubeOEmbedResponseSchema>;

export const YouTubeDocumentMetadataSchema = z.object({
  provider: z.literal("youtube"),
  videoId: z.string().regex(YOUTUBE_VIDEO_ID_RE),
  channelName: z.string().nullable().optional(),
  channelUrl: z.string().nullable().optional(),
  thumbnailUrl: z.string().nullable().optional(),
  thumbnailWidth: z.number().int().positive().nullable().optional(),
  thumbnailHeight: z.number().int().positive().nullable().optional(),
  hasTranscript: z.boolean().optional(),
  transcriptSource: TranscriptSourceSchema.nullable().optional(),
  transcriptFormat: ResolvedTranscriptFormatSchema.nullable().optional(),
  transcriptAttachedAt: z.string().nullable().optional(),
});
export type YouTubeDocumentMetadata = z.infer<
  typeof YouTubeDocumentMetadataSchema
>;
