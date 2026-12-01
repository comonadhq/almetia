import {
  evaluateSelectionSubstrates,
  mapNativeSelection,
  type NativeSelectionError,
  type NativeSelectionEvent,
  type SubstrateBenchmarkReport,
} from "@almetia/mobile/reader-anchors";
import {
  readVerifiedDocumentReaderView,
  type VerifiedDocumentReaderView,
} from "@almetia/mobile/space-view";
import {
  type DocumentSnapshotState,
  type EnsureDocumentSnapshotOptions,
  ensureDocumentSnapshot,
  type QueueAnchoredHighlightError,
  type QueueAnchoredHighlightInput,
  type QueuedAnchoredHighlight,
  type QueuedReadingProgress,
  type QueueReadingProgressInput,
  queueAnchoredHighlight,
  queueReadingProgress,
} from "@almetia/mobile/sync";
import type { HighlightAnchor, Result } from "@almetia/schemas";
import type {
  DocumentDownloadState,
  LocalSpaceStore,
  SnapshotCacheStats,
  SnapshotEvictionReport,
} from "@almetia/sqlite-sync";

export type B10NativeSelectionEvent = NativeSelectionEvent;
export type B10HighlightAnchor = HighlightAnchor;
export type B10SnapshotCacheStats = SnapshotCacheStats;
export type B10SnapshotEvictionReport = SnapshotEvictionReport;
export type B10DocumentDownloadState = DocumentDownloadState;
export type B10DocumentSnapshotState = DocumentSnapshotState;
export type B10VerifiedDocumentReaderView = VerifiedDocumentReaderView;

export const mapNativeSelectionWitness: (
  event: NativeSelectionEvent,
) => Result<HighlightAnchor, NativeSelectionError> = mapNativeSelection;

export const evaluateSubstratesWitness: (
  markdown: string,
  snapshotId: string,
) => SubstrateBenchmarkReport = evaluateSelectionSubstrates;

export const queueAnchoredHighlightWitness: (
  store: LocalSpaceStore,
  input: QueueAnchoredHighlightInput,
) => Result<QueuedAnchoredHighlight, QueueAnchoredHighlightError> =
  queueAnchoredHighlight;

export const queueReadingProgressWitness: (
  store: LocalSpaceStore,
  input: QueueReadingProgressInput,
) => Result<QueuedReadingProgress, "unauthorized_space" | "invalid_progress"> =
  queueReadingProgress;

export const ensureDocumentSnapshotWitness: (
  options: EnsureDocumentSnapshotOptions,
) => Promise<DocumentSnapshotState> = ensureDocumentSnapshot;

export const readVerifiedReaderViewWitness: typeof readVerifiedDocumentReaderView =
  readVerifiedDocumentReaderView;
