import {
  type MobileLocalWipeParams,
  type MobileSpaceSwitchParams,
  type MobileSpaceSwitchResult,
  performMobileLocalWipe,
  performMobileSpaceSwitch,
} from "@almetia/mobile/auth";
import {
  type AppGroupFileBackend,
  type AppGroupShareItem,
  buildSyncOpFromShareItem,
  type DrainAppGroupShareQueueOptions,
  type DrainShareItemOptions,
  type DrainShareItemResult,
  drainAppGroupShareQueue,
  drainShareItem,
  type ParseAppGroupCaptureResult,
  type ProjectsSnapshot,
  parseAppGroupCapture,
  type ShareDrainResult,
  type SyncProjectsSnapshotOptions,
  type SyncProjectsSnapshotResult,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
} from "@almetia/mobile/share-queue";
import {
  drainPendingAppGroupShares,
  type SerializedShareDrainOptions,
} from "@almetia/mobile/sync";
import type { SyncPushOp } from "@almetia/schemas";

export type B12AppGroupFileBackend = AppGroupFileBackend;
export type B12AppGroupShareItem = AppGroupShareItem;
export type B12ProjectsSnapshot = ProjectsSnapshot;
export type B12ShareDrainResult = ShareDrainResult;
export type B12SyncProjectsSnapshotResult = SyncProjectsSnapshotResult;

export const parseAppGroupCaptureWitness: (
  rawJson: string,
) => ParseAppGroupCaptureResult = parseAppGroupCapture;

export const buildSyncOpFromShareItemWitness: (
  item: AppGroupShareItem,
) =>
  | { readonly ok: true; readonly op: SyncPushOp }
  | { readonly ok: false; readonly reason: string } = buildSyncOpFromShareItem;

export const drainShareItemWitness: (
  options: DrainShareItemOptions,
) => Promise<DrainShareItemResult> = drainShareItem;

export const drainAppGroupShareQueueWitness: (
  options: DrainAppGroupShareQueueOptions,
) => Promise<ShareDrainResult> = drainAppGroupShareQueue;

export const drainPendingAppGroupSharesWitness: (
  options: SerializedShareDrainOptions,
) => Promise<ShareDrainResult> = drainPendingAppGroupShares;

export const syncProjectsSnapshotWitness: (
  options: SyncProjectsSnapshotOptions,
) => Promise<SyncProjectsSnapshotResult> = syncProjectsSnapshot;

export const wipeAppGroupQueueWitness: (
  backend?: AppGroupFileBackend | null,
) => Promise<boolean> = wipeAppGroupQueue;

export const performMobileLocalWipeWitness: (
  params: MobileLocalWipeParams,
) => Promise<void> = performMobileLocalWipe;

export const performMobileSpaceSwitchWitness: (
  params: MobileSpaceSwitchParams,
) => Promise<MobileSpaceSwitchResult> = performMobileSpaceSwitch;
