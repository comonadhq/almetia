import {
  parseKindleClippings,
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "@almetia/connectors";
import { documents, documentSnapshots, highlights, spaces } from "@almetia/db";
import { dispatchJob } from "@almetia/jobs";
import {
  makeSpaceDbLayer,
  runDomainEffect,
  withSpaceTxEffect,
} from "@almetia/runtime";
import {
  BrainStateSchema,
  SaveUrlInputSchema,
  TriageStateSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import {
  enrollDocumentHighlightsForRecall,
  persistImportBatch,
} from "../services/ingestion";
import { createTRPCRouter, scopedProcedure } from "./init";

const EmptyInputSchema = z.strictObject({});

const ListDocumentsInputSchema = z.strictObject({
  readingStatus: TriageStateSchema.optional(),
  brainStatus: BrainStateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const GetDocumentInputSchema = z.strictObject({
  documentId: z.uuid(),
});

const TriageDocumentInputSchema = z.strictObject({
  documentId: z.uuid(),
  readingStatus: TriageStateSchema.optional(),
  brainStatus: BrainStateSchema.optional(),
});

const ImportReadwiseInputSchema = z.strictObject({
  format: z.enum(["v2_json", "csv", "reader_v3"]),
  payload: z.unknown(),
});

const ImportKindleClippingsInputSchema = z.strictObject({
  clippingsText: z.string().min(1).max(20_000_000),
});

export const appRouter = createTRPCRouter({
  space: createTRPCRouter({
    me: scopedProcedure("space:read")
      .meta({
        rest: { method: "GET", path: "/space/me" },
        mcp: {
          tool: "space_me",
          title: "Get active Space",
          description:
            "Returns the authenticated caller's Space metadata and inbox slug.",
          readOnly: true,
        },
        scope: "space:read",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema.optional())
      .query(async ({ ctx }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(() =>
                tx
                  .select({
                    id: spaces.id,
                    ownerId: spaces.ownerId,
                    name: spaces.name,
                    inboxSlug: spaces.inboxSlug,
                    plan: spaces.plan,
                    createdAt: spaces.createdAt,
                  })
                  .from(spaces)
                  .where(eq(spaces.id, ctx.principal.spaceId))
                  .limit(1),
              ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Space lookup failed",
          });
        }
        const row = result.value[0];
        if (row === undefined) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return {
          id: row.id,
          ownerId: row.ownerId,
          name: row.name,
          inboxSlug: row.inboxSlug,
          plan: row.plan,
          createdAt: row.createdAt.toISOString(),
        };
      }),
  }),

  documents: createTRPCRouter({
    list: scopedProcedure("documents:read")
      .meta({
        rest: { method: "GET", path: "/documents" },
        mcp: {
          tool: "documents_list",
          title: "List Documents",
          description:
            "Lists Documents in the active Space filtered by readingStatus and brainStatus.",
          readOnly: true,
        },
        scope: "documents:read",
        inputSchema: ListDocumentsInputSchema,
      })
      .input(ListDocumentsInputSchema.default({ limit: 25 }))
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(() => {
                const conditions = [
                  eq(documents.spaceId, ctx.principal.spaceId),
                  isNull(documents.deletedAt),
                ];
                if (input.readingStatus !== undefined) {
                  conditions.push(
                    eq(documents.readingStatus, input.readingStatus),
                  );
                }
                if (input.brainStatus !== undefined) {
                  conditions.push(eq(documents.brainStatus, input.brainStatus));
                }
                return tx
                  .select({
                    id: documents.id,
                    spaceId: documents.spaceId,
                    kind: documents.kind,
                    title: documents.title,
                    author: documents.author,
                    canonicalUrl: documents.canonicalUrl,
                    readingStatus: documents.readingStatus,
                    brainStatus: documents.brainStatus,
                    fetchStatus: documents.fetchStatus,
                    readingProgress: documents.readingProgress,
                    syncSeq: documents.syncSeq,
                    createdAt: documents.createdAt,
                    updatedAt: documents.updatedAt,
                  })
                  .from(documents)
                  .where(and(...conditions))
                  .orderBy(desc(documents.updatedAt))
                  .limit(input.limit);
              }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Document query failed",
          });
        }
        return {
          documents: result.value.map((row) => ({
            ...row,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          })),
        };
      }),

    get: scopedProcedure("documents:read")
      .meta({
        rest: { method: "GET", path: "/documents/detail" },
        mcp: {
          tool: "documents_get",
          title: "Get Document with Snapshot and Highlights",
          description:
            "Returns one Document, its latest cached Markdown Snapshot, and its Highlights.",
          readOnly: true,
        },
        scope: "documents:read",
        inputSchema: GetDocumentInputSchema,
      })
      .input(GetDocumentInputSchema)
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(async () => {
                const docRows = await tx
                  .select()
                  .from(documents)
                  .where(
                    and(
                      eq(documents.spaceId, ctx.principal.spaceId),
                      eq(documents.id, input.documentId),
                      isNull(documents.deletedAt),
                    ),
                  )
                  .limit(1);
                const doc = docRows[0];
                if (doc === undefined) return null;

                const snapRows = await tx
                  .select({
                    id: documentSnapshots.id,
                    markdownContent: documentSnapshots.markdownContent,
                    extractedWith: documentSnapshots.extractedWith,
                    capturedAt: documentSnapshots.capturedAt,
                  })
                  .from(documentSnapshots)
                  .where(
                    and(
                      eq(documentSnapshots.spaceId, ctx.principal.spaceId),
                      eq(documentSnapshots.documentId, doc.id),
                      isNull(documentSnapshots.deletedAt),
                    ),
                  )
                  .orderBy(desc(documentSnapshots.capturedAt))
                  .limit(1);

                const hlRows = await tx
                  .select({
                    id: highlights.id,
                    text: highlights.text,
                    note: highlights.note,
                    color: highlights.color,
                    locationStart: highlights.locationStart,
                    isFavorite: highlights.isFavorite,
                    createdAt: highlights.createdAt,
                  })
                  .from(highlights)
                  .where(
                    and(
                      eq(highlights.spaceId, ctx.principal.spaceId),
                      eq(highlights.documentId, doc.id),
                      isNull(highlights.deletedAt),
                    ),
                  )
                  .orderBy(desc(highlights.createdAt));

                const latestSnap = snapRows[0] ?? null;
                return {
                  document: {
                    id: doc.id,
                    spaceId: doc.spaceId,
                    kind: doc.kind,
                    title: doc.title,
                    author: doc.author,
                    canonicalUrl: doc.canonicalUrl,
                    readingStatus: doc.readingStatus,
                    brainStatus: doc.brainStatus,
                    fetchStatus: doc.fetchStatus,
                    aiSummary: doc.aiSummary,
                    createdAt: doc.createdAt.toISOString(),
                    updatedAt: doc.updatedAt.toISOString(),
                  },
                  snapshot:
                    latestSnap === null
                      ? null
                      : {
                          id: latestSnap.id,
                          markdownContent: latestSnap.markdownContent,
                          extractedWith: latestSnap.extractedWith,
                          capturedAt: latestSnap.capturedAt.toISOString(),
                        },
                  highlights: hlRows.map((h) => ({
                    ...h,
                    createdAt: h.createdAt.toISOString(),
                  })),
                };
              }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Document lookup failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        return result.value;
      }),

    saveUrl: scopedProcedure("documents:write")
      .meta({
        rest: { method: "POST", path: "/documents/save-url" },
        mcp: {
          tool: "documents_save_url",
          title: "Save URL for background caching",
          description:
            "Creates a pending Document in the active Space and enqueues background caching.",
          readOnly: false,
        },
        scope: "documents:write",
        inputSchema: SaveUrlInputSchema,
      })
      .input(SaveUrlInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const inserted = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(async () => {
                const rows = await tx
                  .insert(documents)
                  .values({
                    spaceId: ctx.principal.spaceId,
                    kind: "web",
                    title: input.title ?? input.url,
                    canonicalUrl: input.url,
                    readingStatus: input.readingStatus,
                    brainStatus: "none",
                    fetchStatus: "pending",
                  })
                  .returning({
                    id: documents.id,
                    spaceId: documents.spaceId,
                    title: documents.title,
                    canonicalUrl: documents.canonicalUrl,
                    readingStatus: documents.readingStatus,
                    brainStatus: documents.brainStatus,
                    fetchStatus: documents.fetchStatus,
                  });
                return rows[0];
              }),
          ),
          layer,
        );
        if (!inserted.ok || inserted.value === undefined) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to save URL",
          });
        }

        const dispatched = await Effect.runPromiseExit(
          dispatchJob(ctx.jobTransport, "document.cache_url", {
            spaceId: ctx.principal.spaceId,
            documentId: inserted.value.id,
          }),
        );

        return {
          document: inserted.value,
          jobQueued: dispatched._tag === "Success",
        };
      }),

    triage: scopedProcedure("documents:write")
      .meta({
        rest: { method: "PATCH", path: "/documents/triage" },
        mcp: {
          tool: "documents_triage",
          title: "Triage Document or promote to Second Brain",
          description:
            "Updates readingStatus and brainStatus independently, enrolling Highlights into recall when promoted to evergreen.",
          readOnly: false,
        },
        scope: "documents:write",
        inputSchema: TriageDocumentInputSchema,
      })
      .input(TriageDocumentInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.readingStatus === undefined &&
          input.brainStatus === undefined
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Provide readingStatus or brainStatus",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(async () => {
                const updates: {
                  readingStatus?: string;
                  brainStatus?: string;
                } = {};
                if (input.readingStatus !== undefined)
                  updates.readingStatus = input.readingStatus;
                if (input.brainStatus !== undefined)
                  updates.brainStatus = input.brainStatus;

                const updatedRows = await tx
                  .update(documents)
                  .set(updates)
                  .where(
                    and(
                      eq(documents.spaceId, ctx.principal.spaceId),
                      eq(documents.id, input.documentId),
                      isNull(documents.deletedAt),
                    ),
                  )
                  .returning({
                    id: documents.id,
                    readingStatus: documents.readingStatus,
                    brainStatus: documents.brainStatus,
                  });
                const updated = updatedRows[0];
                if (updated === undefined) return null;

                let recallCardsEnrolled = 0;
                if (updated.brainStatus === "evergreen") {
                  recallCardsEnrolled = await enrollDocumentHighlightsForRecall(
                    tx,
                    ctx.principal.spaceId,
                    updated.id,
                  );
                }
                return { document: updated, recallCardsEnrolled };
              }),
          ),
          layer,
        );

        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Triage failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        return result.value;
      }),
  }),

  ingestion: createTRPCRouter({
    importReadwise: scopedProcedure("documents:write")
      .meta({
        rest: { method: "POST", path: "/ingestion/readwise" },
        mcp: {
          tool: "ingestion_import_readwise",
          title: "Import Readwise export archive",
          description:
            "Idempotently imports Readwise v2 JSON, Readwise CSV, or Reader v3 JSON into the active Space.",
          readOnly: false,
        },
        scope: "documents:write",
        inputSchema: ImportReadwiseInputSchema,
      })
      .input(ImportReadwiseInputSchema)
      .mutation(async ({ ctx, input }) => {
        let batch;
        try {
          if (input.format === "v2_json") {
            batch = parseReadwiseV2Export(input.payload);
          } else if (input.format === "csv") {
            if (typeof input.payload !== "string") {
              throw new Error("CSV payload must be a string");
            }
            batch = parseReadwiseCsv(input.payload);
          } else {
            batch = parseReadwiseReaderV3(input.payload);
          }
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid Readwise payload",
          });
        }

        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(() =>
                persistImportBatch(tx, ctx.principal.spaceId, batch),
              ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Readwise import failed",
          });
        }
        return result.value;
      }),

    importKindleClippings: scopedProcedure("documents:write")
      .meta({
        rest: { method: "POST", path: "/ingestion/kindle-clippings" },
        mcp: {
          tool: "ingestion_import_kindle_clippings",
          title: "Import Kindle My Clippings.txt",
          description:
            "Parses and idempotently imports Highlights and notes from a Kindle My Clippings.txt file.",
          readOnly: false,
        },
        scope: "documents:write",
        inputSchema: ImportKindleClippingsInputSchema,
      })
      .input(ImportKindleClippingsInputSchema)
      .mutation(async ({ ctx, input }) => {
        const batch = parseKindleClippings(input.clippingsText);
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(
            { userId: ctx.principal.userId, role: "authenticated" },
            (tx) =>
              Effect.promise(() =>
                persistImportBatch(tx, ctx.principal.spaceId, batch),
              ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Kindle clippings import failed",
          });
        }
        return result.value;
      }),
  }),
});

export type AppRouter = typeof appRouter;
