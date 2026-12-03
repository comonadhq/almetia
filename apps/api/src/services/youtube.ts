import { createHash } from "node:crypto";
import { parseTranscript } from "@almetia/connectors";
import {
  chunks,
  documentSnapshots,
  documents,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { chunkMarkdown, sanitize } from "@almetia/domain-ingestion";
import { logError } from "@almetia/logger";
import type {
  AttachTranscriptInput,
  AttachTranscriptResult,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";
import { embedBatchTexts } from "./brain";

const PlainRecordSchema = z.record(z.string(), z.unknown());

function asPlainRecord(value: unknown): Record<string, unknown> {
  const parsed = PlainRecordSchema.safeParse(value);
  return parsed.success ? { ...parsed.data } : {};
}

async function embedTranscriptChunksSafe(
  texts: readonly string[],
): Promise<readonly (readonly number[] | null)[]> {
  if (texts.length === 0) return [];
  try {
    const vectors = await embedBatchTexts(texts);
    return texts.map((_, index) => {
      const vector = vectors[index];
      return vector !== undefined && vector.length === 1536 ? vector : null;
    });
  } catch (err) {
    logError("youtube.transcript.embed_failed", {
      count: texts.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return texts.map(() => null);
  }
}

export async function attachDocumentTranscript(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: AttachTranscriptInput,
): Promise<AttachTranscriptResult> {
  const parsed = parseTranscript({
    content: input.transcript,
    format: input.format,
    filename: input.filename,
  });
  if (!parsed.ok) {
    throw new TRPCError({
      code:
        parsed.code === "transcript_too_large"
          ? "PAYLOAD_TOO_LARGE"
          : "BAD_REQUEST",
      message: parsed.message,
    });
  }

  const sanitizedHtml = sanitize(parsed.value.sanitizedHtml);
  const contentHash = createHash("sha256")
    .update(parsed.value.markdown, "utf8")
    .digest("hex");
  const extractedChunks = chunkMarkdown(parsed.value.markdown);
  const chunkEmbeddings = await embedTranscriptChunksSafe(
    extractedChunks.map((chunk) => chunk.content),
  );
  const attachedAtIso = new Date().toISOString();

  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const docRows = await tx
        .select({
          id: documents.id,
          fetchStatus: documents.fetchStatus,
          metadata: documents.metadata,
        })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, principal.spaceId),
            eq(documents.id, input.documentId),
            isNull(documents.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      const doc = docRows[0];
      if (doc === undefined) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Document not found",
        });
      }

      const nextMetadata: Record<string, unknown> = {
        ...asPlainRecord(doc.metadata),
        hasTranscript: true,
        transcriptSource: input.source,
        transcriptFormat: parsed.value.format,
        transcriptAttachedAt: attachedAtIso,
      };

      const insertedSnaps = await tx
        .insert(documentSnapshots)
        .values({
          spaceId: principal.spaceId,
          documentId: doc.id,
          markdownContent: parsed.value.markdown,
          sanitizedHtml,
          extractedWith: `youtube_transcript_${parsed.value.format}`,
          contentHash,
        })
        .returning({ id: documentSnapshots.id });
      const snap = insertedSnaps[0];
      if (snap === undefined) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to persist transcript Snapshot",
        });
      }

      await tx
        .update(documents)
        .set({
          wordCount: parsed.value.wordCount,
          metadata: nextMetadata,
          ...(doc.fetchStatus === "failed"
            ? { fetchStatus: "ready" as const, fetchError: null }
            : {}),
        })
        .where(
          and(
            eq(documents.spaceId, principal.spaceId),
            eq(documents.id, doc.id),
            isNull(documents.deletedAt),
          ),
        );

      await tx
        .update(chunks)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(chunks.spaceId, principal.spaceId),
            eq(chunks.documentId, doc.id),
            isNull(chunks.highlightId),
            isNull(chunks.noteId),
            isNull(chunks.deletedAt),
          ),
        );

      if (extractedChunks.length > 0) {
        const rowsToInsert = extractedChunks.map((chunk, index) => {
          const vector = chunkEmbeddings[index];
          return {
            spaceId: principal.spaceId,
            documentId: doc.id,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            anchor: { ...chunk.anchor },
            embedding:
              vector !== null && vector !== undefined && vector.length === 1536
                ? [...vector]
                : null,
          };
        });
        const CHUNK_INSERT_BATCH_SIZE = 200;
        for (
          let start = 0;
          start < rowsToInsert.length;
          start += CHUNK_INSERT_BATCH_SIZE
        ) {
          await tx
            .insert(chunks)
            .values(rowsToInsert.slice(start, start + CHUNK_INSERT_BATCH_SIZE));
        }
      }

      return {
        documentId: doc.id,
        snapshotId: snap.id,
        format: parsed.value.format,
        cueCount: parsed.value.cues.length,
        wordCount: parsed.value.wordCount,
        chunksCreated: extractedChunks.length,
      };
    },
  );
}
