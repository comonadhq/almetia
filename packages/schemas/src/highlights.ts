import { z } from "zod";
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from "./cursor";
import type { Result } from "./result";
import { decodeLibrarySearchCursor } from "./search-cursor";

export const HighlightProvenanceSchema = z.enum([
  "unverified",
  "verified",
  "secondhand",
  "disputed",
]);
export type HighlightProvenance = z.infer<typeof HighlightProvenanceSchema>;

const HttpUrlSchema = z.url().refine((value) => /^https?:\/\//i.test(value), {
  message: "Attribution URL must use http or https",
});

export const HighlightAttributionSchema = z.strictObject({
  attributedTo: z.string().trim().min(1).max(256).nullable().optional(),
  attributedWork: z.string().trim().min(1).max(512).nullable().optional(),
  attributedUrl: HttpUrlSchema.nullable().optional(),
  attributedLocator: z.string().trim().min(1).max(128).nullable().optional(),
});
export type HighlightAttributionInput = z.infer<
  typeof HighlightAttributionSchema
>;

export interface HighlightAttribution {
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
}

export const HighlightAnchorSchema = z
  .strictObject({
    snapshotId: z.uuid(),
    exact: z.string().min(1).max(20_000),
    prefix: z.string().max(500).default(""),
    suffix: z.string().max(500).default(""),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
  })
  .refine((anchor) => anchor.startOffset < anchor.endOffset, {
    message: "endOffset must be strictly greater than startOffset",
    path: ["endOffset"],
  });
export type HighlightAnchor = z.infer<typeof HighlightAnchorSchema>;

export const StandaloneHighlightCreateInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(20_000),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  provenance: HighlightProvenanceSchema.default("unverified"),
  attributedTo: z.string().trim().min(1).max(256).nullable().optional(),
  attributedWork: z.string().trim().min(1).max(512).nullable().optional(),
  attributedUrl: HttpUrlSchema.nullable().optional(),
  attributedLocator: z.string().trim().min(1).max(128).nullable().optional(),
  projectId: z.uuid().optional(),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});
export type StandaloneHighlightCreateInput = z.infer<
  typeof StandaloneHighlightCreateInputSchema
>;

export const StandaloneHighlightUpdateInputSchema = z.strictObject({
  id: z.uuid(),
  text: z.string().trim().min(1).max(20_000).optional(),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  provenance: HighlightProvenanceSchema.optional(),
  attributedTo: z.string().trim().min(1).max(256).nullable().optional(),
  attributedWork: z.string().trim().min(1).max(512).nullable().optional(),
  attributedUrl: HttpUrlSchema.nullable().optional(),
  attributedLocator: z.string().trim().min(1).max(128).nullable().optional(),
});
export type StandaloneHighlightUpdateInput = z.infer<
  typeof StandaloneHighlightUpdateInputSchema
>;

export const HighlightUpdateInputSchema = z
  .strictObject({
    id: z.uuid(),
    text: z.string().trim().min(1).max(20_000).optional(),
    note: z.string().max(20_000).nullable().optional(),
    color: z.string().max(32).nullable().optional(),
    chapter: z.string().trim().min(1).max(256).nullable().optional(),
    isFavorite: z.boolean().optional(),
    provenance: HighlightProvenanceSchema.optional(),
    attributedTo: z.string().trim().min(1).max(256).nullable().optional(),
    attributedWork: z.string().trim().min(1).max(512).nullable().optional(),
    attributedUrl: HttpUrlSchema.nullable().optional(),
    attributedLocator: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .refine(
    (value) =>
      value.text !== undefined ||
      value.note !== undefined ||
      value.color !== undefined ||
      value.chapter !== undefined ||
      value.isFavorite !== undefined ||
      value.provenance !== undefined ||
      value.attributedTo !== undefined ||
      value.attributedWork !== undefined ||
      value.attributedUrl !== undefined ||
      value.attributedLocator !== undefined,
    {
      message: "At least one Highlight field must be provided for update",
    },
  );
export type HighlightUpdateInput = z.infer<typeof HighlightUpdateInputSchema>;

export const HighlightDeleteInputSchema = z.strictObject({
  id: z.uuid(),
});
export type HighlightDeleteInput = z.infer<typeof HighlightDeleteInputSchema>;

export interface HighlightListCursor {
  readonly createdAt: string;
  readonly id: string;
}

export function encodeHighlightListCursor(cursor: HighlightListCursor): string {
  return encodeTimestampIdCursor(cursor.createdAt, cursor.id);
}

export function decodeHighlightListCursor(
  raw: string,
): HighlightListCursor | null {
  const decoded = decodeTimestampIdCursor(raw);
  return decoded !== null ? { createdAt: decoded[0], id: decoded[1] } : null;
}

export const HighlightListCursorSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (raw) =>
      decodeHighlightListCursor(raw) !== null ||
      decodeLibrarySearchCursor(raw) !== null,
    { message: "Invalid Highlight list cursor" },
  );

export const ListHighlightsInputSchema = z.strictObject({
  highlightId: z.uuid().optional(),
  documentId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  origin: z.enum(["document", "standalone"]).optional(),
  provenance: HighlightProvenanceSchema.optional(),
  query: z
    .string()
    .trim()
    .max(200)
    .refine((value) => !value.includes("\0"), {
      message: "Query must not contain NUL bytes",
    })
    .optional(),
  cursor: HighlightListCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListHighlightsInput = z.infer<typeof ListHighlightsInputSchema>;

export type HighlightOrigin =
  | { readonly kind: "document"; readonly documentId: string }
  | {
      readonly kind: "standalone";
      readonly provenance: HighlightProvenance;
      readonly attribution: HighlightAttribution;
    };

export interface HighlightOriginColumns {
  readonly documentId: string | null;
  readonly provenance: string | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
}

export function normalizeHighlightAttribution(
  input?: HighlightAttributionInput,
): HighlightAttribution {
  return {
    attributedTo: input?.attributedTo ?? null,
    attributedWork: input?.attributedWork ?? null,
    attributedUrl: input?.attributedUrl ?? null,
    attributedLocator: input?.attributedLocator ?? null,
  };
}

export function highlightOriginToColumns(
  origin: HighlightOrigin,
): HighlightOriginColumns {
  switch (origin.kind) {
    case "document":
      return {
        documentId: origin.documentId,
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      };
    case "standalone":
      return {
        documentId: null,
        provenance: origin.provenance,
        attributedTo: origin.attribution.attributedTo,
        attributedWork: origin.attribution.attributedWork,
        attributedUrl: origin.attribution.attributedUrl,
        attributedLocator: origin.attribution.attributedLocator,
      };
    default: {
      const exhaustive: never = origin;
      return exhaustive;
    }
  }
}

export function highlightOriginFromColumns(
  columns: HighlightOriginColumns,
): Result<HighlightOrigin, "origin_columns_invalid"> {
  const hasAttribution =
    columns.attributedTo !== null ||
    columns.attributedWork !== null ||
    columns.attributedUrl !== null ||
    columns.attributedLocator !== null;

  if (columns.documentId !== null) {
    if (columns.provenance !== null || hasAttribution) {
      return { ok: false, error: "origin_columns_invalid" };
    }
    return {
      ok: true,
      value: { kind: "document", documentId: columns.documentId },
    };
  }

  const parsedProvenance = HighlightProvenanceSchema.safeParse(
    columns.provenance,
  );
  if (!parsedProvenance.success) {
    return { ok: false, error: "origin_columns_invalid" };
  }

  return {
    ok: true,
    value: {
      kind: "standalone",
      provenance: parsedProvenance.data,
      attribution: {
        attributedTo: columns.attributedTo,
        attributedWork: columns.attributedWork,
        attributedUrl: columns.attributedUrl,
        attributedLocator: columns.attributedLocator,
      },
    },
  };
}

export function normalizeHighlightText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type HighlightHashTarget =
  | {
      readonly kind: "document";
      readonly documentKey: string;
      readonly locationStart?: string | null | undefined;
    }
  | {
      readonly kind: "standalone";
    };

const HASH_FIELD_SEPARATOR = "\x1f";

/** Returns the exact canonical string every door and connector hashes into `highlights.content_hash`. */
export function contentHashMaterial(
  target: HighlightHashTarget,
  text: string,
): string {
  const normalized = normalizeHighlightText(text).toLowerCase();
  switch (target.kind) {
    case "document": {
      const loc = (target.locationStart ?? "").trim();
      return `document${HASH_FIELD_SEPARATOR}${target.documentKey}${HASH_FIELD_SEPARATOR}${loc}${HASH_FIELD_SEPARATOR}${normalized}`;
    }
    case "standalone":
      return `standalone${HASH_FIELD_SEPARATOR}${normalized}`;
    default: {
      const exhaustive: never = target;
      return exhaustive;
    }
  }
}

export interface PreparedHighlight {
  readonly origin: HighlightOrigin;
  readonly originColumns: HighlightOriginColumns;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly locationEnd: string | null;
  readonly chapter: string | null;
  readonly anchor: HighlightAnchor | null;
  readonly hashMaterial: string;
}

export type PrepareHighlightInput =
  | {
      readonly kind: "document";
      readonly documentId: string;
      readonly text: string;
      readonly note?: string | null | undefined;
      readonly color?: string | null | undefined;
      readonly locationStart?: string | null | undefined;
      readonly locationEnd?: string | null | undefined;
      readonly chapter?: string | null | undefined;
      readonly anchor?: HighlightAnchor | null | undefined;
    }
  | {
      readonly kind: "standalone";
      readonly text: string;
      readonly note?: string | null | undefined;
      readonly color?: string | null | undefined;
      readonly provenance: HighlightProvenance;
      readonly attribution?: HighlightAttributionInput | undefined;
    };

export function resolveHighlightLocationStart(
  locationStart: string | null | undefined,
  anchor: HighlightAnchor | null | undefined,
): string | null {
  const explicit = locationStart?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  if (anchor !== undefined && anchor !== null) {
    return `offset:${anchor.startOffset}`;
  }
  return null;
}

/** Normalizes a Document or Standalone Highlight into origin columns and canonical hash material. */
export function prepareHighlight(
  input: PrepareHighlightInput,
): PreparedHighlight {
  switch (input.kind) {
    case "document": {
      const origin: HighlightOrigin = {
        kind: "document",
        documentId: input.documentId,
      };
      const anchor = input.anchor ?? null;
      const locationStart = resolveHighlightLocationStart(
        input.locationStart,
        anchor,
      );
      const locationEnd = input.locationEnd?.trim() || null;
      const chapter = input.chapter?.trim() || null;
      return {
        origin,
        originColumns: highlightOriginToColumns(origin),
        text: input.text.trim(),
        note: input.note ?? null,
        color: input.color ?? null,
        locationStart,
        locationEnd,
        chapter,
        anchor,
        hashMaterial: contentHashMaterial(
          {
            kind: "document",
            documentKey: input.documentId,
            locationStart,
          },
          input.text,
        ),
      };
    }
    case "standalone": {
      const origin: HighlightOrigin = {
        kind: "standalone",
        provenance: input.provenance,
        attribution: normalizeHighlightAttribution(input.attribution),
      };
      return {
        origin,
        originColumns: highlightOriginToColumns(origin),
        text: input.text.trim(),
        note: input.note ?? null,
        color: input.color ?? null,
        locationStart: null,
        locationEnd: null,
        chapter: null,
        anchor: null,
        hashMaterial: contentHashMaterial({ kind: "standalone" }, input.text),
      };
    }
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}
