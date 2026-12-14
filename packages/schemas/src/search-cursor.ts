import { z } from "zod";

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
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeLibrarySearchCursor(
  raw: string,
): LibrarySearchCursor | null {
  let payload: unknown;
  try {
    const normalized = raw.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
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
