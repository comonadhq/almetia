import { documents, spaces } from "@almetia/db";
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
import { createTRPCRouter, scopedProcedure } from "./init";

const EmptyInputSchema = z.strictObject({});

const ListDocumentsInputSchema = z.strictObject({
  readingStatus: TriageStateSchema.optional(),
  brainStatus: BrainStateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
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
  }),
});

export type AppRouter = typeof appRouter;
