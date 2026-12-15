import { z } from "zod";
import { decodeBase64UrlUtf8, encodeBase64UrlUtf8 } from "./cursor";

export const LibrarySearchEntityKindSchema = z.enum([
  "document",
  "highlight",
  "note",
]);
export type LibrarySearchEntityKind = z.infer<
  typeof LibrarySearchEntityKindSchema
>;

export const LibrarySearchModeSchema = z.enum(["hybrid", "lexical"]);
export type LibrarySearchMode = z.infer<typeof LibrarySearchModeSchema>;

const LibrarySearchCursorPayloadSchema = z.strictObject({
  version: z.literal(1),
  fingerprint: z.string().min(1),
  effectiveMode: LibrarySearchModeSchema,
  score: z.number(),
  kind: LibrarySearchEntityKindSchema,
  id: z.uuid(),
});
export type LibrarySearchCursor = z.infer<
  typeof LibrarySearchCursorPayloadSchema
>;

export function encodeLibrarySearchCursor(cursor: LibrarySearchCursor): string {
  return encodeBase64UrlUtf8(JSON.stringify(cursor));
}

export function decodeLibrarySearchCursor(
  raw: string,
): LibrarySearchCursor | null {
  const decoded = decodeBase64UrlUtf8(raw);
  if (decoded === null) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    return null;
  }
  const parsed = LibrarySearchCursorPayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export const LibrarySearchCursorSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((raw) => decodeLibrarySearchCursor(raw) !== null, {
    message: "Invalid search cursor",
  });
