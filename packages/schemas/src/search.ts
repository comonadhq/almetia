import { z } from "zod";
import {
  DocumentCitationSchema,
  HighlightCitationSchema,
  NoteCitationSchema,
} from "./citations";
import {
  decodeHighlightListCursor,
  type HighlightListCursor,
  HighlightProvenanceSchema,
} from "./highlights";
import {
  decodeLibrarySearchCursor,
  type LibrarySearchCursor,
  LibrarySearchCursorSchema,
  LibrarySearchEntityKindSchema,
  LibrarySearchModeSchema,
} from "./search-cursor";
import { type TriageState, BrainStateSchema, TriageStateSchema } from "./sync";

export * from "./search-cursor";

export const LibrarySearchSignalSchema = z.enum(["fts", "vector"]);
export type LibrarySearchSignal = z.infer<typeof LibrarySearchSignalSchema>;

export const LibrarySearchMatchedInSchema = z.enum([
  "title",
  "body",
  "highlight",
  "note",
]);
export type LibrarySearchMatchedIn = z.infer<
  typeof LibrarySearchMatchedInSchema
>;

export const DEFAULT_LIBRARY_READING_STATUSES = [
  "inbox",
  "later",
  "archived",
] as const satisfies readonly TriageState[];

const libraryFilterShape = {
  types: z
    .array(LibrarySearchEntityKindSchema)
    .min(1)
    .max(LibrarySearchEntityKindSchema.options.length)
    .optional(),
  projectIds: z.array(z.uuid()).min(1).max(50).optional(),
  readingStatuses: z
    .array(TriageStateSchema)
    .min(1)
    .max(TriageStateSchema.options.length)
    .default(() => [...DEFAULT_LIBRARY_READING_STATUSES]),
  brainStatuses: z
    .array(BrainStateSchema)
    .min(1)
    .max(BrainStateSchema.options.length)
    .optional(),
  highlightOrigin: z.enum(["document", "standalone"]).optional(),
  highlightProvenance: HighlightProvenanceSchema.optional(),
};

export const LibrarySearchFiltersSchema = z.strictObject(libraryFilterShape);
export type LibrarySearchFilters = z.infer<typeof LibrarySearchFiltersSchema>;

export const LibrarySearchInputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .max(500)
    .refine((value) => !value.includes("\0"), {
      message: "Query must not contain NUL bytes",
    }),
  mode: LibrarySearchModeSchema.default("hybrid"),
  ...libraryFilterShape,
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: LibrarySearchCursorSchema.optional(),
});
export type LibrarySearchInput = z.infer<typeof LibrarySearchInputSchema>;

const libraryHitShape = {
  id: z.uuid(),
  title: z.string().nullable(),
  snippet: z.string(),
  snippetMasked: z.boolean(),
  matchedIn: z.array(LibrarySearchMatchedInSchema).min(1),
  sources: z.array(LibrarySearchSignalSchema).min(1),
  score: z.number(),
  appUrl: z.string().nullable(),
};

export const LibrarySearchHitSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("document"),
    ...libraryHitShape,
    citation: DocumentCitationSchema,
  }),
  z.strictObject({
    kind: z.literal("highlight"),
    ...libraryHitShape,
    citation: HighlightCitationSchema,
  }),
  z.strictObject({
    kind: z.literal("note"),
    ...libraryHitShape,
    citation: NoteCitationSchema,
  }),
]);
export type LibrarySearchHit = z.infer<typeof LibrarySearchHitSchema>;

export const LibrarySearchOutputSchema = z.strictObject({
  query: z.string(),
  requestedMode: LibrarySearchModeSchema,
  effectiveMode: LibrarySearchModeSchema,
  hits: z.array(LibrarySearchHitSchema),
  nextCursor: LibrarySearchCursorSchema.nullable(),
});
export type LibrarySearchOutput = z.infer<typeof LibrarySearchOutputSchema>;

export type ListSearchCursor =
  | ({ readonly kind: "chronological" } & HighlightListCursor)
  | { readonly kind: "ranked"; readonly cursor: LibrarySearchCursor };

export function classifyListCursor(
  rawCursor: string | undefined,
  rawQuery: string | undefined,
): ListSearchCursor | "invalid" | null {
  if (rawCursor === undefined) return null;
  if ((rawQuery?.trim() ?? "").length > 0) {
    const cursor = decodeLibrarySearchCursor(rawCursor);
    return cursor === null ? "invalid" : { kind: "ranked", cursor };
  }
  const chronological = decodeHighlightListCursor(rawCursor);
  return chronological === null
    ? "invalid"
    : { kind: "chronological", ...chronological };
}
