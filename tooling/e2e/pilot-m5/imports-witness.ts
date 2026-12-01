import {
  type CanonicalImportBatch,
  normalizeBookKey,
  normalizeImportBatch,
} from "../../../packages/connectors/src/canonical";
import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import {
  type ImportSummary,
  type PersistImportBatchOptions,
  persistImportBatch,
} from "@almetia/domain-ingestion";
import type { CaptureUploadCreateInput } from "@almetia/schemas";
import {
  type CaptureUploadActor,
  createCaptureUpload,
  type LoadedCaptureUpload,
} from "../../../apps/api/src/services/ingestion";

export type B16CanonicalImportBatch = CanonicalImportBatch;
export type B16ImportSummary = ImportSummary;
export type B16LoadedCaptureUpload = LoadedCaptureUpload;

export const normalizeBookKeyWitness: (
  title: string,
  author: string | null | undefined,
) => string = normalizeBookKey;

export const normalizeImportBatchWitness: (
  batch: CanonicalImportBatch,
) => CanonicalImportBatch = normalizeImportBatch;

export const persistImportBatchWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
  options?: PersistImportBatchOptions,
) => Promise<ImportSummary> = persistImportBatch;

export const createCaptureUploadWitness: (
  spaceDb: SpaceDb,
  actor: CaptureUploadActor,
  input: CaptureUploadCreateInput,
) => ReturnType<typeof createCaptureUpload> = createCaptureUpload;
