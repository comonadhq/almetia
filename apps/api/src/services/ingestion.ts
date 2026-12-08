import { sessionClaimsForPrincipal } from "../auth/jwks";
import { createHash } from "node:crypto";
import type { CanonicalImportBatch } from "@almetia/connectors";
import {
  type AlmetiaDb,
  captureUploads,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  CANONICAL_URL_DOCUMENT_FIELDS,
  type CanonicalUrlDocumentRow,
  findDocumentByCanonicalUrl,
  type ImportSummary,
  type PersistImportBatchOptions,
  persistImportBatch as persistImportBatchCore,
  tryCanonicalizeUrl,
} from "@almetia/domain-ingestion";
import {
  type CaptureUploadCreateInput,
  type CaptureUploadProvider,
  CaptureUploadProviderSchema,
  type CaptureUploadSummary,
  MAX_CAPTURE_UPLOAD_BYTES,
  MAX_OPML_XML_BYTES,
  MAX_WEB_CLIP_UPLOAD_BYTES,
} from "@almetia/schemas";
import { and, eq } from "drizzle-orm";
import { embedBatchTexts } from "./brain";

export {
  CANONICAL_URL_DOCUMENT_FIELDS,
  type CanonicalUrlDocumentRow,
  findDocumentByCanonicalUrl,
  type ImportSummary,
  type PersistImportBatchOptions,
  tryCanonicalizeUrl,
};

export interface CaptureUploadActor {
  readonly userId: string;
  readonly spaceId: string;
}

export interface LoadedCaptureUpload extends CaptureUploadSummary {
  readonly contentText: string;
}

export type CreateCaptureUploadOutcome =
  | { readonly kind: "ok"; readonly upload: CaptureUploadSummary }
  | { readonly kind: "bad_request"; readonly message: string };

export async function createCaptureUpload(
  spaceDb: SpaceDb,
  actor: CaptureUploadActor,
  input: CaptureUploadCreateInput,
): Promise<CreateCaptureUploadOutcome> {
  const byteSize = Buffer.byteLength(input.contentText, "utf8");
  if (byteSize < 1 || byteSize > MAX_CAPTURE_UPLOAD_BYTES) {
    return {
      kind: "bad_request",
      message: "Upload content must be between 1 byte and 20 MB",
    };
  }
  if (input.provider === "opml" && byteSize > MAX_OPML_XML_BYTES) {
    return {
      kind: "bad_request",
      message: "OPML payload must be 5 MB or smaller",
    };
  }
  if (input.provider === "web_clip" && byteSize > MAX_WEB_CLIP_UPLOAD_BYTES) {
    return {
      kind: "bad_request",
      message: "Web clip HTML payload must be 5 MB or smaller",
    };
  }
  const sha256 = createHash("sha256")
    .update(input.contentText, "utf8")
    .digest("hex");

  const row = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const inserted = await tx
        .insert(captureUploads)
        .values({
          spaceId: actor.spaceId,
          provider: input.provider,
          filename: input.filename,
          contentType: input.contentType,
          byteSize,
          sha256,
          contentText: input.contentText,
        })
        .returning({
          id: captureUploads.id,
          spaceId: captureUploads.spaceId,
          provider: captureUploads.provider,
          filename: captureUploads.filename,
          contentType: captureUploads.contentType,
          byteSize: captureUploads.byteSize,
          sha256: captureUploads.sha256,
          createdAt: captureUploads.createdAt,
        });
      return inserted[0];
    },
  );
  if (row === undefined) {
    throw new Error("Failed to store capture upload");
  }

  return {
    kind: "ok",
    upload: {
      id: row.id,
      spaceId: row.spaceId,
      provider: CaptureUploadProviderSchema.parse(row.provider),
      filename: row.filename,
      contentType: row.contentType,
      byteSize: row.byteSize,
      sha256: row.sha256,
      createdAt: row.createdAt.toISOString(),
    },
  };
}

export async function loadCaptureUpload(
  spaceDb: SpaceDb,
  actor: CaptureUploadActor,
  uploadId: string,
  expectedProvider?: CaptureUploadProvider,
): Promise<
  | { readonly kind: "ok"; readonly upload: LoadedCaptureUpload }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "bad_request"; readonly message: string }
> {
  const row = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rows = await tx
        .select()
        .from(captureUploads)
        .where(
          and(
            eq(captureUploads.spaceId, actor.spaceId),
            eq(captureUploads.id, uploadId),
          ),
        )
        .limit(1);
      return rows[0];
    },
  );
  if (row === undefined) {
    return {
      kind: "not_found",
      message: "Capture upload not found or already purged",
    };
  }
  const provider = CaptureUploadProviderSchema.parse(row.provider);
  if (expectedProvider !== undefined && provider !== expectedProvider) {
    return {
      kind: "bad_request",
      message: `Capture upload provider "${provider}" does not match "${expectedProvider}"`,
    };
  }
  return {
    kind: "ok",
    upload: {
      id: row.id,
      spaceId: row.spaceId,
      provider,
      filename: row.filename,
      contentType: row.contentType,
      byteSize: row.byteSize,
      sha256: row.sha256,
      contentText: row.contentText,
      createdAt: row.createdAt.toISOString(),
    },
  };
}

export async function persistImportBatch(
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
  options?: PersistImportBatchOptions,
): Promise<ImportSummary> {
  return persistImportBatchCore(tx, spaceId, batch, {
    ...options,
    embedTexts: options?.embedTexts ?? embedBatchTexts,
  });
}
