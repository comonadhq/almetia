import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import {
  encodeZipArchive,
  type ExportBundleV1,
  type ExportCreateInput,
  type ExportManifestV1,
  type ExportMarkdownFile,
  type ExportRestoreInput,
  type ExportRestoreSummary,
  filterExportManifestForProject,
  renderExportBundle,
  type SpaceDeleteInput,
  type SpaceDeleteResult,
} from "@almetia/schemas";
import type { SpacePrincipal } from "../../../apps/api/src/auth/jwks";
import {
  createSpaceExport,
  deleteOwnerSpace,
  restoreSpaceExport,
  type SpaceDeleteDeps,
} from "../../../apps/api/src/services/export";

export type B17ExportManifestV1 = ExportManifestV1;
export type B17ExportBundleV1 = ExportBundleV1;
export type B17ExportRestoreSummary = ExportRestoreSummary;
export type B17SpaceDeleteResult = SpaceDeleteResult;

export const renderExportBundleWitness: (
  manifest: ExportManifestV1,
) => ExportBundleV1 = renderExportBundle;

export const filterExportManifestForProjectWitness: (
  manifest: ExportManifestV1,
  projectId: string,
) => ExportManifestV1 | null = filterExportManifestForProject;

export const encodeZipArchiveWitness: (
  files: readonly ExportMarkdownFile[],
) => Uint8Array = encodeZipArchive;

export const createSpaceExportWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: ExportCreateInput,
  exportedAtIso?: string,
) => ReturnType<typeof createSpaceExport> = createSpaceExport;

export const restoreSpaceExportWitness: (
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: ExportRestoreInput,
) => ReturnType<typeof restoreSpaceExport> = restoreSpaceExport;

export const deleteOwnerSpaceWitness: (
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: SpaceDeleteInput,
  deps?: SpaceDeleteDeps,
) => ReturnType<typeof deleteOwnerSpace> = deleteOwnerSpace;
