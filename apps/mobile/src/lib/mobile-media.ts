import {
  extensionForMediaMime,
  MAX_MEDIA_RESOLVE_IDS,
  MediaMimeSchema,
  MediaResolveResultSchema,
  type ReaderMediaSlot,
} from "@almetia/schemas";
import type {
  LocalDocumentMediaRow,
  LocalSpaceStore,
  MediaStorageRoot,
  SyncFetch,
} from "@almetia/sqlite-sync";
import {
  notifyMobileSpaceViewChange,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import { sha256BytesHex } from "./share-intent-guard";
import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  isMobileSyncSignalInvalidated,
  MobileSyncAbortedError,
  raceMobileSyncWithAbort,
  runWithMobileSyncAbort,
  subscribeMobileSyncInvalidation,
} from "./sync-lifecycle";

export const MOBILE_MEDIA_CACHE_DIR_NAME = "almetia-media";

interface InFlightMediaDownload {
  readonly promise: Promise<boolean>;
  readonly controller: AbortController;
  readonly ownerLeaseIds: Set<string>;
  owners: number;
  settled: boolean;
}

type CleanupUnreferencedMediaMode =
  | {
      readonly kind: "queued_corrupt_entry";
      readonly expectedEntrySeq: number;
    }
  | {
      readonly kind: "uncommitted_write";
      readonly expectedCommitSeq: number;
    };

const inFlightDownloadsByBackend = new WeakMap<
  MobileMediaFileBackend,
  Map<string, InFlightMediaDownload>
>();
const activeMediaWritePaths = new Map<string, number>();
const committedActiveMediaPaths = new Set<string>();
const pendingCleanupActiveMediaPaths = new Map<
  string,
  CleanupUnreferencedMediaMode
>();
const pendingPinDocuments = new Map<string, number>();
interface PendingMediaWriteLeaseRelease {
  readonly store: LocalSpaceStore;
  readonly unsubscribeClose: () => void;
}

const liveLocalMediaWriteLeaseIds = new Set<string>();
const pendingMediaWriteLeaseReleases = new Map<
  string,
  PendingMediaWriteLeaseRelease
>();
const MEDIA_WRITE_LEASE_HEARTBEAT_MS = 30_000;
const MEDIA_WRITE_LEASE_RELEASE_RETRY_MS = 25;
let pendingLeaseReleaseRetryTimer: ReturnType<typeof setTimeout> | null = null;
const MEDIA_WRITE_LEASE_OWNER_INSTANCE_ID = `${
  typeof process !== "undefined" && typeof process.pid === "number"
    ? process.pid
    : "rn"
}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
let nextMediaWriteLeaseSeq = 0;

function unrefTimerIfSupported(
  timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>,
): void {
  if (typeof timer === "object" && timer !== null) {
    const unref = Reflect.get(timer, "unref");
    if (typeof unref === "function") {
      unref.call(timer);
    }
  }
}

function isTransientSqliteBusyError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const code = Reflect.get(error, "code");
    if (
      typeof code === "string" &&
      (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))
    ) {
      return true;
    }
    const errno = Reflect.get(error, "errno");
    if (errno === 5 || errno === 6 || errno === 261 || errno === 517) {
      return true;
    }
    const message = Reflect.get(error, "message");
    if (typeof message === "string") {
      const lower = message.toLowerCase();
      return (
        lower.includes("database is locked") ||
        lower.includes("database is busy") ||
        lower.includes("sqlite_busy") ||
        lower.includes("sqlite_locked")
      );
    }
  }
  return false;
}

function removePendingMediaWriteLeaseRelease(leaseId: string): void {
  const existing = pendingMediaWriteLeaseReleases.get(leaseId);
  if (existing !== undefined) {
    pendingMediaWriteLeaseReleases.delete(leaseId);
    try {
      existing.unsubscribeClose();
    } catch {}
  }
  if (
    pendingMediaWriteLeaseReleases.size === 0 &&
    pendingLeaseReleaseRetryTimer !== null
  ) {
    clearTimeout(pendingLeaseReleaseRetryTimer);
    pendingLeaseReleaseRetryTimer = null;
  }
}

function flushPendingMediaWriteLeaseReleases(): void {
  if (pendingMediaWriteLeaseReleases.size === 0) {
    if (pendingLeaseReleaseRetryTimer !== null) {
      clearTimeout(pendingLeaseReleaseRetryTimer);
      pendingLeaseReleaseRetryTimer = null;
    }
    return;
  }
  for (const [leaseId, entry] of pendingMediaWriteLeaseReleases) {
    if (entry.store.isClosed?.() === true) {
      removePendingMediaWriteLeaseRelease(leaseId);
      continue;
    }
    try {
      entry.store.releaseMediaWriteLease(leaseId);
      removePendingMediaWriteLeaseRelease(leaseId);
    } catch (error) {
      if (
        entry.store.isClosed?.() === true ||
        !isTransientSqliteBusyError(error)
      ) {
        removePendingMediaWriteLeaseRelease(leaseId);
      }
    }
  }
  if (
    pendingMediaWriteLeaseReleases.size > 0 &&
    pendingLeaseReleaseRetryTimer === null
  ) {
    pendingLeaseReleaseRetryTimer = setTimeout(() => {
      pendingLeaseReleaseRetryTimer = null;
      flushPendingMediaWriteLeaseReleases();
    }, MEDIA_WRITE_LEASE_RELEASE_RETRY_MS);
    unrefTimerIfSupported(pendingLeaseReleaseRetryTimer);
  }
}

function schedulePendingMediaWriteLeaseRelease(
  leaseId: string,
  leaseStore: LocalSpaceStore,
): void {
  if (leaseStore.isClosed?.() === true) {
    removePendingMediaWriteLeaseRelease(leaseId);
    return;
  }
  removePendingMediaWriteLeaseRelease(leaseId);
  const unsubscribeClose =
    leaseStore.onClose?.(() => {
      removePendingMediaWriteLeaseRelease(leaseId);
    }) ?? (() => {});
  if (leaseStore.isClosed?.() === true) {
    unsubscribeClose();
    return;
  }
  pendingMediaWriteLeaseReleases.set(leaseId, {
    store: leaseStore,
    unsubscribeClose,
  });
  if (pendingLeaseReleaseRetryTimer === null) {
    pendingLeaseReleaseRetryTimer = setTimeout(() => {
      pendingLeaseReleaseRetryTimer = null;
      flushPendingMediaWriteLeaseReleases();
    }, MEDIA_WRITE_LEASE_RELEASE_RETRY_MS);
    unrefTimerIfSupported(pendingLeaseReleaseRetryTimer);
  }
}

function createMediaWriteLeaseId(): string {
  nextMediaWriteLeaseSeq += 1;
  return `${MEDIA_WRITE_LEASE_OWNER_INSTANCE_ID}:${nextMediaWriteLeaseSeq}`;
}

function getActiveMediaWriteLeaseCheckOptions(
  excludeLeaseIds?: ReadonlySet<string>,
) {
  return {
    currentOwnerInstanceId: MEDIA_WRITE_LEASE_OWNER_INSTANCE_ID,
    liveLocalLeaseIds: liveLocalMediaWriteLeaseIds,
    ...(excludeLeaseIds !== undefined ? { excludeLeaseIds } : {}),
  };
}

interface ActiveMediaWriteHandle {
  readonly leaseId: string | null;
  readonly markSqlLeaseReleased: () => void;
  readonly release: (options?: {
    readonly cleanupMode?: CleanupUnreferencedMediaMode | null;
    readonly pathWasCommitted?: boolean;
  }) => CleanupUnreferencedMediaMode | null;
}

function acquireActiveMediaWriteHandle(
  path: string,
  store?: LocalSpaceStore,
): ActiveMediaWriteHandle {
  flushPendingMediaWriteLeaseReleases();
  let leaseId: string | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeHeartbeatClose: (() => void) | null = null;
  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (unsubscribeHeartbeatClose !== null) {
      const unsubscribe = unsubscribeHeartbeatClose;
      unsubscribeHeartbeatClose = null;
      try {
        unsubscribe();
      } catch {}
    }
  };
  if (store !== undefined) {
    const candidateLeaseId = createMediaWriteLeaseId();
    store.acquireMediaWriteLease({
      leaseId: candidateLeaseId,
      localPath: path,
      ownerInstanceId: MEDIA_WRITE_LEASE_OWNER_INSTANCE_ID,
      trackLiveness: true,
    });
    leaseId = candidateLeaseId;
    liveLocalMediaWriteLeaseIds.add(candidateLeaseId);
    heartbeatTimer = setInterval(() => {
      if (store.isClosed?.() === true) {
        stopHeartbeat();
        return;
      }
      try {
        store.touchMediaWriteLease(candidateLeaseId);
      } catch (error) {
        if (store.isClosed?.() === true || !isTransientSqliteBusyError(error)) {
          stopHeartbeat();
        }
      }
    }, MEDIA_WRITE_LEASE_HEARTBEAT_MS);
    unrefTimerIfSupported(heartbeatTimer);
    unsubscribeHeartbeatClose =
      store.onClose?.(() => {
        stopHeartbeat();
      }) ?? null;
  }
  activeMediaWritePaths.set(path, (activeMediaWritePaths.get(path) ?? 0) + 1);
  let sqlLeaseReleased = leaseId === null;
  let released = false;
  return {
    leaseId,
    markSqlLeaseReleased() {
      stopHeartbeat();
      if (leaseId !== null) {
        liveLocalMediaWriteLeaseIds.delete(leaseId);
        removePendingMediaWriteLeaseRelease(leaseId);
      }
      sqlLeaseReleased = true;
    },
    release(releaseOptions) {
      if (released) return null;
      released = true;
      stopHeartbeat();
      if (leaseId !== null) {
        liveLocalMediaWriteLeaseIds.delete(leaseId);
        if (!sqlLeaseReleased && store !== undefined) {
          sqlLeaseReleased = true;
          try {
            store.releaseMediaWriteLease(leaseId);
            removePendingMediaWriteLeaseRelease(leaseId);
          } catch (error) {
            if (
              store.isClosed?.() !== true &&
              isTransientSqliteBusyError(error)
            ) {
              schedulePendingMediaWriteLeaseRelease(leaseId, store);
            }
          }
        }
      }
      const requestedMode = releaseOptions?.cleanupMode ?? null;
      const existingMode = pendingCleanupActiveMediaPaths.get(path);
      if (releaseOptions?.pathWasCommitted === true) {
        committedActiveMediaPaths.add(path);
        if (requestedMode?.kind === "queued_corrupt_entry") {
          if (
            existingMode === undefined ||
            existingMode.kind === "uncommitted_write" ||
            requestedMode.expectedEntrySeq > existingMode.expectedEntrySeq
          ) {
            pendingCleanupActiveMediaPaths.set(path, requestedMode);
          }
        } else if (existingMode?.kind === "uncommitted_write") {
          pendingCleanupActiveMediaPaths.delete(path);
        }
      } else if (
        requestedMode !== null &&
        !(
          requestedMode.kind === "uncommitted_write" &&
          committedActiveMediaPaths.has(path)
        )
      ) {
        if (existingMode === undefined) {
          pendingCleanupActiveMediaPaths.set(path, requestedMode);
        } else if (
          requestedMode.kind === "queued_corrupt_entry" &&
          (existingMode.kind === "uncommitted_write" ||
            requestedMode.expectedEntrySeq > existingMode.expectedEntrySeq)
        ) {
          pendingCleanupActiveMediaPaths.set(path, requestedMode);
        } else if (
          requestedMode.kind === "uncommitted_write" &&
          existingMode.kind === "uncommitted_write" &&
          requestedMode.expectedCommitSeq < existingMode.expectedCommitSeq
        ) {
          pendingCleanupActiveMediaPaths.set(path, requestedMode);
        }
      }
      const remaining = (activeMediaWritePaths.get(path) ?? 1) - 1;
      if (remaining <= 0) {
        activeMediaWritePaths.delete(path);
        committedActiveMediaPaths.delete(path);
        const resolvedMode = pendingCleanupActiveMediaPaths.get(path) ?? null;
        pendingCleanupActiveMediaPaths.delete(path);
        return resolvedMode;
      }
      activeMediaWritePaths.set(path, remaining);
      return null;
    },
  };
}

export function acquireActiveMediaWritePath(
  path: string,
  store?: LocalSpaceStore,
): () => void {
  const handle = acquireActiveMediaWriteHandle(path, store);
  return () => {
    handle.release();
  };
}

function isActiveMediaWritePath(path: string): boolean {
  return (activeMediaWritePaths.get(path) ?? 0) > 0;
}

function findQueuedDeleteSeq(
  queuedDeletes: readonly {
    readonly localPath: string;
    readonly entrySeq: number;
  }[],
  localPath: string,
): number | null {
  for (let i = queuedDeletes.length - 1; i >= 0; i -= 1) {
    const entry = queuedDeletes[i];
    if (entry !== undefined && entry.localPath === localPath) {
      return entry.entrySeq;
    }
  }
  return null;
}

async function cleanupUnreferencedMediaCopyInSpace(params: {
  readonly getStore: () => LocalSpaceStore;
  readonly fileBackend: MobileMediaFileBackend;
  readonly spaceId: string;
  readonly sessionUserId: string;
  readonly path: string;
  readonly cleanupMode: CleanupUnreferencedMediaMode;
}): Promise<void> {
  if (isActiveMediaWritePath(params.path)) {
    return;
  }
  flushPendingMediaWriteLeaseReleases();
  const cleanupStore = params.getStore();
  try {
    await cleanupStore.withMediaWriteLock(async (tx) => {
      if (
        isActiveMediaWritePath(params.path) ||
        (await tx.hasActiveMediaWriteLease(
          params.path,
          getActiveMediaWriteLeaseCheckOptions(),
        )) ||
        tx.getActiveSpaceId() !== params.spaceId ||
        tx.getVerifiedUserId() !== params.sessionUserId
      ) {
        return;
      }
      const guardState = tx.getMediaPathDeleteGuardState(params.path);
      switch (params.cleanupMode.kind) {
        case "queued_corrupt_entry":
          if (
            guardState.kind !== "pending" ||
            guardState.entrySeq !== params.cleanupMode.expectedEntrySeq
          ) {
            return;
          }
          break;
        case "uncommitted_write":
          if (
            guardState.kind !== "untracked" ||
            tx.getMediaPathCommitSeq(params.path) !==
              params.cleanupMode.expectedCommitSeq
          ) {
            return;
          }
          break;
        default: {
          const exhaustive: never = params.cleanupMode;
          throw new Error(
            `Unhandled unreferenced media cleanup mode: ${String(exhaustive)}`,
          );
        }
      }
      try {
        await params.fileBackend.deleteFileIfExists(params.path);
      } catch {
        return;
      }
      if (params.cleanupMode.kind === "queued_corrupt_entry") {
        tx.acknowledgeMediaDeletes([
          {
            localPath: params.path,
            expectedEntrySeq: params.cleanupMode.expectedEntrySeq,
          },
        ]);
      }
    });
  } catch {}
}

function listActiveMediaWritePaths(): readonly string[] {
  return [...activeMediaWritePaths.keys()];
}

async function waitForPromiseOrAbort(
  promise: Promise<unknown>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  if (signal === undefined) {
    await promise.catch(() => undefined);
    return true;
  }
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise
      .catch(() => undefined)
      .finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted);
      });
  });
}

export function acquireDocumentPinIntent(documentId: string): () => void {
  pendingPinDocuments.set(
    documentId,
    (pendingPinDocuments.get(documentId) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (pendingPinDocuments.get(documentId) ?? 1) - 1;
    if (remaining <= 0) {
      pendingPinDocuments.delete(documentId);
    } else {
      pendingPinDocuments.set(documentId, remaining);
    }
  };
}

function isDocumentPinRequestedOrPinned(
  store: LocalSpaceStore,
  documentId: string,
): boolean {
  return (
    (pendingPinDocuments.get(documentId) ?? 0) > 0 ||
    store.isDocumentPinnedOffline(documentId)
  );
}

function getInFlightDownloadMap(
  backend: MobileMediaFileBackend,
): Map<string, InFlightMediaDownload> {
  let map = inFlightDownloadsByBackend.get(backend);
  if (map === undefined) {
    map = new Map();
    inFlightDownloadsByBackend.set(backend, map);
  }
  return map;
}

function hasInFlightDownload(
  backend: MobileMediaFileBackend,
  targetPath: string,
): boolean {
  const entry = inFlightDownloadsByBackend.get(backend)?.get(targetPath);
  return entry !== undefined && entry.owners > 0;
}

async function deleteMediaPathQuietly(
  backend: MobileMediaFileBackend,
  targetPath: string,
): Promise<void> {
  try {
    await backend.deleteFileIfExists(targetPath);
  } catch {
    return;
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function matchesExpectedMediaBytes(
  bytes: Uint8Array | null,
  expectedByteSize: number,
  expectedContentHash: string,
): boolean {
  if (bytes === null) {
    return false;
  }
  if (expectedByteSize > 0 && bytes.byteLength !== expectedByteSize) {
    return false;
  }
  return sha256BytesHex(bytes) === expectedContentHash.toLowerCase();
}

type LocalMediaFileVerificationStatus =
  "verified" | "missing" | "corrupt" | "read_error";

async function verifyLocalMediaFileStatus(params: {
  readonly fileBackend: MobileMediaFileBackend;
  readonly localPath: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly skipInitialExistsCheck?: boolean;
}): Promise<LocalMediaFileVerificationStatus> {
  if (params.skipInitialExistsCheck !== true) {
    let exists: boolean;
    try {
      exists = await params.fileBackend.fileExists(params.localPath);
    } catch {
      return "read_error";
    }
    if (!exists) {
      return "missing";
    }
  }
  if (params.fileBackend.readFileBytes === undefined) {
    return "verified";
  }
  const { stem } = parseCachedMediaFileName(params.localPath, params.mimeType);
  if (!SHA256_HEX_RE.test(stem)) {
    return "verified";
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await params.fileBackend.readFileBytes(params.localPath);
  } catch {
    return "read_error";
  }
  if (bytes === null) {
    try {
      return (await params.fileBackend.fileExists(params.localPath))
        ? "read_error"
        : "missing";
    } catch {
      return "read_error";
    }
  }
  return matchesExpectedMediaBytes(bytes, params.byteSize, stem)
    ? "verified"
    : "corrupt";
}

export async function isVerifiedLocalMediaFile(params: {
  readonly fileBackend: MobileMediaFileBackend;
  readonly localPath: string;
  readonly mimeType: string;
  readonly byteSize: number;
}): Promise<boolean> {
  return (await verifyLocalMediaFileStatus(params)) === "verified";
}

async function isVerifiedExistingMediaFile(params: {
  readonly backend: MobileMediaFileBackend;
  readonly targetPath: string;
  readonly expectedContentHash: string;
  readonly expectedByteSize: number;
  readonly hasLiveSqlRef: boolean;
  readonly preserveOnReadError?: boolean;
}): Promise<boolean> {
  try {
    if (!(await params.backend.fileExists(params.targetPath))) {
      return false;
    }
    if (params.backend.readFileBytes !== undefined) {
      const bytes = await params.backend.readFileBytes(params.targetPath);
      if (bytes === null) {
        if (
          params.preserveOnReadError === true &&
          (await params.backend.fileExists(params.targetPath))
        ) {
          return true;
        }
        return false;
      }
      return matchesExpectedMediaBytes(
        bytes,
        params.expectedByteSize,
        params.expectedContentHash,
      );
    }
    return params.hasLiveSqlRef;
  } catch {
    return params.preserveOnReadError === true;
  }
}

async function downloadMediaPathShared(params: {
  readonly backend: MobileMediaFileBackend;
  readonly url: string;
  readonly targetPath: string;
  readonly expectedContentHash: string;
  readonly expectedByteSize: number;
  readonly getStore: () => LocalSpaceStore;
  readonly ownerLeaseId?: string | null;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly hasOtherOwners: () => boolean;
  readonly release: () => void;
} | null> {
  if (params.signal?.aborted) {
    throw new MobileSyncAbortedError();
  }
  const { backend, url, targetPath } = params;
  const isLiveReferencedSafely = (): boolean => {
    try {
      return (
        params.getStore().getMediaPathDeleteGuardState(targetPath).kind !==
        "untracked"
      );
    } catch {
      return true;
    }
  };
  const map = getInFlightDownloadMap(backend);
  let entry = map.get(targetPath);
  if (entry === undefined) {
    const controller = new AbortController();
    const ownerLeaseIds = new Set<string>(
      params.ownerLeaseId !== undefined && params.ownerLeaseId !== null
        ? [params.ownerLeaseId]
        : [],
    );
    const startSyncEpoch = getMobileSyncEpoch();
    const startSpaceId = (() => {
      try {
        return params.getStore().getActiveSpaceId();
      } catch {
        return null;
      }
    })();
    let createdEntry: InFlightMediaDownload | null = null;
    const cleanupNonAtomicTarget = async (
      baselineCommitSeq: number,
      allowDeleteVerifiedOnAbort: boolean,
    ): Promise<void> => {
      if (backend.atomicDownloadStaging === true) {
        return;
      }
      if (!allowDeleteVerifiedOnAbort) {
        const hasVerifiedBytes =
          backend.readFileBytes !== undefined &&
          (await isVerifiedExistingMediaFile({
            backend,
            targetPath,
            expectedContentHash: params.expectedContentHash,
            expectedByteSize: params.expectedByteSize,
            hasLiveSqlRef: false,
            preserveOnReadError: true,
          }));
        if (hasVerifiedBytes) {
          return;
        }
      }
      try {
        const store = params.getStore();
        if (store.isClosed?.() === true) {
          return;
        }
        await store.withMediaWriteLock(async (tx) => {
          const liveEntry = map.get(targetPath);
          const currentCommitSeq = tx.getMediaPathCommitSeq(targetPath);
          const activeSpaceId = tx.getActiveSpaceId();
          const wipedOrSwitchedSpace =
            isMobileSyncInvalidated(startSyncEpoch) ||
            (startSpaceId !== null && activeSpaceId !== startSpaceId);
          const commitSeqMatches =
            currentCommitSeq === baselineCommitSeq ||
            (allowDeleteVerifiedOnAbort &&
              wipedOrSwitchedSpace &&
              currentCommitSeq === 0);
          if (
            (liveEntry !== undefined &&
              liveEntry !== createdEntry &&
              liveEntry.owners > 0) ||
            (await tx.hasActiveMediaWriteLease(
              targetPath,
              getActiveMediaWriteLeaseCheckOptions(ownerLeaseIds),
            )) ||
            tx.getMediaPathDeleteGuardState(targetPath).kind !== "untracked" ||
            !commitSeqMatches
          ) {
            return;
          }
          await deleteMediaPathQuietly(backend, targetPath);
        });
      } catch {}
    };
    const promise = (async (): Promise<boolean> => {
      if (controller.signal.aborted) {
        throw new MobileSyncAbortedError();
      }
      if (
        await isVerifiedExistingMediaFile({
          backend,
          targetPath,
          expectedContentHash: params.expectedContentHash,
          expectedByteSize: params.expectedByteSize,
          hasLiveSqlRef: isLiveReferencedSafely(),
        })
      ) {
        return false;
      }
      if (controller.signal.aborted) {
        throw new MobileSyncAbortedError();
      }
      const baselineCommitSeq = params
        .getStore()
        .getMediaPathCommitSeq(targetPath);
      const verifyBytes = (bytes: Uint8Array): boolean =>
        matchesExpectedMediaBytes(
          bytes,
          params.expectedByteSize,
          params.expectedContentHash,
        );
      let rawDownloadPromise: Promise<void> | null = null;
      let rawDownloadSettled = false;
      try {
        rawDownloadPromise = backend
          .downloadToPath(url, targetPath, {
            verifyBytes,
            acquireWritePath: (path) =>
              acquireActiveMediaWritePath(path, params.getStore()),
            signal: controller.signal,
          })
          .finally(() => {
            rawDownloadSettled = true;
          });
        await raceMobileSyncWithAbort(rawDownloadPromise, controller.signal);
        if (controller.signal.aborted) {
          throw new MobileSyncAbortedError();
        }
        if (
          backend.atomicDownloadStaging !== true &&
          backend.readFileBytes !== undefined
        ) {
          const downloadedBytes = await raceMobileSyncWithAbort(
            backend.readFileBytes(targetPath),
            controller.signal,
          );
          if (controller.signal.aborted) {
            throw new MobileSyncAbortedError();
          }
          if (downloadedBytes === null || !verifyBytes(downloadedBytes)) {
            throw new Error("Downloaded media content hash did not match.");
          }
        }
        return true;
      } catch (error) {
        const aborted =
          controller.signal.aborted || error instanceof MobileSyncAbortedError;
        await cleanupNonAtomicTarget(baselineCommitSeq, aborted);
        if (
          aborted &&
          backend.atomicDownloadStaging !== true &&
          rawDownloadPromise !== null &&
          !rawDownloadSettled
        ) {
          void rawDownloadPromise.then(
            () => cleanupNonAtomicTarget(baselineCommitSeq, true),
            () => cleanupNonAtomicTarget(baselineCommitSeq, true),
          );
        }
        throw error;
      }
    })();
    const createdEntryValue: InFlightMediaDownload = {
      promise,
      controller,
      ownerLeaseIds,
      owners: 1,
      settled: false,
    };
    createdEntry = createdEntryValue;
    void promise
      .finally(() => {
        createdEntryValue.settled = true;
      })
      .catch(() => undefined);
    entry = createdEntryValue;
    map.set(targetPath, entry);
  } else {
    if (params.ownerLeaseId !== undefined && params.ownerLeaseId !== null) {
      entry.ownerLeaseIds.add(params.ownerLeaseId);
    }
    entry.owners += 1;
  }
  const activeEntry = entry;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeEntry.owners -= 1;
    if (activeEntry.owners > 0) {
      if (params.ownerLeaseId !== undefined && params.ownerLeaseId !== null) {
        activeEntry.ownerLeaseIds.delete(params.ownerLeaseId);
      }
      return;
    }
    if (map.get(targetPath) === activeEntry) {
      map.delete(targetPath);
    }
    if (!activeEntry.settled && !activeEntry.controller.signal.aborted) {
      activeEntry.controller.abort();
    } else if (
      params.ownerLeaseId !== undefined &&
      params.ownerLeaseId !== null
    ) {
      activeEntry.ownerLeaseIds.delete(params.ownerLeaseId);
    }
  };
  try {
    const downloaded =
      params.signal !== undefined
        ? await raceMobileSyncWithAbort(activeEntry.promise, params.signal)
        : await activeEntry.promise;
    if (!downloaded) {
      release();
      return null;
    }
    return {
      hasOtherOwners: () => activeEntry.owners > 1,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export type NativeReaderMediaState =
  "cached" | "evicted" | "loading" | "missing";

export interface NativeReaderMediaSlotProp {
  readonly id: string;
  readonly mediaId: string;
  readonly anchorOffset: number;
  readonly alt: string;
  readonly placement: "block" | "inline";
  readonly localPath: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly state: NativeReaderMediaState;
}

export interface MobileMediaFileBackend {
  readonly mediaFilePath: (
    spaceId: string,
    contentHash: string,
    extension: string,
    root?: MediaStorageRoot,
  ) => string;
  readonly ensureSpaceMediaDir: (
    spaceId: string,
    root?: MediaStorageRoot,
  ) => Promise<void>;
  readonly fileExists: (path: string) => Promise<boolean>;
  readonly downloadToPath: (
    url: string,
    targetPath: string,
    options?: {
      readonly verifyBytes?: (bytes: Uint8Array) => boolean;
      readonly acquireWritePath?: (path: string) => () => void;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<void>;
  readonly atomicDownloadStaging?: boolean;
  readonly atomicCopyStaging?: boolean;
  readonly deleteFileIfExists: (path: string) => Promise<void>;
  readonly purgeAllMedia: () => Promise<void>;
  readonly getFileSize?: (path: string) => Promise<number | null>;
  readonly readFileBytes?: (path: string) => Promise<Uint8Array | null>;
  readonly copyFileVerified?: (
    sourcePath: string,
    targetPath: string,
    options?: {
      readonly verifyBytes?: (bytes: Uint8Array) => boolean;
      readonly acquireWritePath?: (path: string) => () => void;
    },
  ) => Promise<{ readonly byteSize: number }>;
  readonly sweepLeftoverMedia?: (
    livePaths: ReadonlySet<string>,
  ) => Promise<readonly string[]>;
  readonly purgeUnreferencedMedia?: (
    livePaths: ReadonlySet<string>,
  ) => Promise<readonly string[]>;
  readonly markPendingMediaPurge?: () => Promise<void> | void;
  readonly clearPendingMediaPurge?: () => Promise<void> | void;
  readonly hasPendingMediaPurge?: () => Promise<boolean> | boolean;
}

export interface EnsureDocumentMediaCachedOptions {
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly sessionUserId: string;
  readonly spaceId: string;
  readonly documentId: string;
  readonly mediaSlots: readonly ReaderMediaSlot[];
  readonly getStore: () => LocalSpaceStore;
  readonly fileBackend: MobileMediaFileBackend;
  readonly fetchFn?: SyncFetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly syncEpoch?: number | undefined;
  readonly nowIso?: string | undefined;
  readonly getCurrentSessionUserId?:
    (() => Promise<string | null> | string | null) | undefined;
}

export type EnsureDocumentMediaCachedResult =
  | {
      readonly kind: "ok";
      readonly cachedCount: number;
      readonly downloadedCount: number;
      readonly failedCount: number;
      readonly deletedPaths: readonly string[];
    }
  | { readonly kind: "auth_required" }
  | { readonly kind: "cancelled" };

export async function drainPendingMediaDeletes(
  store: LocalSpaceStore,
  fileBackend: MobileMediaFileBackend,
  drainOptions?: {
    readonly isStillValid?: () => boolean;
    readonly waitForLock?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<readonly string[]> {
  const isStillValid = drainOptions?.isStillValid;
  if (isStillValid !== undefined && !isStillValid()) {
    return [];
  }
  const pending = store.listPendingMediaDeleteEntries();
  if (pending.length === 0) {
    return [];
  }
  const removed: string[] = [];
  const acknowledged: {
    readonly localPath: string;
    readonly expectedEntrySeq: number;
    readonly onlyIfLive?: boolean;
  }[] = [];
  for (const entry of pending) {
    const path = entry.local_path;
    if (isStillValid !== undefined && !isStillValid()) {
      return removed;
    }
    const initialGuardState = store.getMediaPathDeleteGuardState(path);
    switch (initialGuardState.kind) {
      case "live":
        acknowledged.push({
          localPath: path,
          expectedEntrySeq: entry.entry_seq,
          onlyIfLive: true,
        });
        continue;
      case "untracked":
        continue;
      case "pending":
        if (initialGuardState.entrySeq !== entry.entry_seq) {
          continue;
        }
        break;
      default: {
        const exhaustive: never = initialGuardState;
        throw new Error(`Unhandled delete guard state: ${String(exhaustive)}`);
      }
    }
    if (
      isActiveMediaWritePath(path) ||
      (await store.hasActiveMediaWriteLease(
        path,
        getActiveMediaWriteLeaseCheckOptions(),
      ))
    ) {
      continue;
    }
    const hasProvenance =
      entry.space_id !== null &&
      entry.media_id !== null &&
      entry.mime_type !== null &&
      entry.byte_size !== null &&
      entry.byte_size > 0;
    let allowDeleteViaCorruptPending = false;
    let verifiedByDocForLock: ReadonlyMap<
      string,
      { readonly localPath: string; readonly revision: number }
    > | null = null;
    if (
      hasProvenance &&
      entry.space_id !== null &&
      entry.media_id !== null &&
      entry.mime_type !== null &&
      entry.byte_size !== null
    ) {
      let skipDelete = false;
      let verifiedStableSnapshot = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const snapshotRows = store.listMediaRowsWithLiveSnapshotInSpace(
          entry.space_id,
          entry.media_id,
        );
        const liveCopies = store.listLiveMediaInSpace(
          entry.space_id,
          entry.media_id,
        );
        const rowsToInspectByDoc = new Map<string, LocalDocumentMediaRow>();
        for (const row of snapshotRows) {
          rowsToInspectByDoc.set(row.document_id, row);
        }
        for (const row of liveCopies) {
          rowsToInspectByDoc.set(row.document_id, row);
        }
        const verifiedByDoc = new Map<
          string,
          { readonly localPath: string; readonly revision: number }
        >();
        let hasMissingLiveReplacement = false;
        let hasVerifiedLiveCopy = false;
        for (const row of rowsToInspectByDoc.values()) {
          if (row.evicted_at !== null || row.local_path === null) {
            hasMissingLiveReplacement = true;
            continue;
          }
          if (row.local_path === path) {
            continue;
          }
          const liveVerified = await isVerifiedLocalMediaFile({
            fileBackend,
            localPath: row.local_path,
            mimeType: row.mime_type,
            byteSize: row.byte_size,
          });
          if (isStillValid !== undefined && !isStillValid()) {
            return removed;
          }
          if (!liveVerified) {
            hasMissingLiveReplacement = true;
            continue;
          }
          hasVerifiedLiveCopy = true;
          verifiedByDoc.set(row.document_id, {
            localPath: row.local_path,
            revision: row.revision,
          });
        }
        if (hasMissingLiveReplacement && !hasVerifiedLiveCopy) {
          const pendingStatus = await verifyLocalMediaFileStatus({
            fileBackend,
            localPath: path,
            mimeType: entry.mime_type,
            byteSize: entry.byte_size,
          });
          if (isStillValid !== undefined && !isStillValid()) {
            return removed;
          }
          switch (pendingStatus) {
            case "verified":
            case "read_error":
            case "missing":
              skipDelete = true;
              break;
            case "corrupt":
              allowDeleteViaCorruptPending = true;
              verifiedStableSnapshot = true;
              break;
            default: {
              const exhaustive: never = pendingStatus;
              throw new Error(
                `Unhandled local media verification status: ${String(exhaustive)}`,
              );
            }
          }
          break;
        }
        if (store.hasLiveMediaPathReference(path)) {
          acknowledged.push({
            localPath: path,
            expectedEntrySeq: entry.entry_seq,
            onlyIfLive: true,
          });
          skipDelete = true;
          break;
        }
        if (
          isActiveMediaWritePath(path) ||
          (await store.hasActiveMediaWriteLease(
            path,
            getActiveMediaWriteLeaseCheckOptions(),
          ))
        ) {
          skipDelete = true;
          break;
        }
        const currentSnapshotRows = store.listMediaRowsWithLiveSnapshotInSpace(
          entry.space_id,
          entry.media_id,
        );
        const currentLiveCopies = store.listLiveMediaInSpace(
          entry.space_id,
          entry.media_id,
        );
        const currentRowsByDoc = new Map<string, LocalDocumentMediaRow>();
        for (const row of currentSnapshotRows) {
          currentRowsByDoc.set(row.document_id, row);
        }
        for (const row of currentLiveCopies) {
          currentRowsByDoc.set(row.document_id, row);
        }
        let currentNeedsRecovery = false;
        let currentHasVerifiedLiveCopy = false;
        let currentHasUnverifiedLiveRow = false;
        for (const row of currentRowsByDoc.values()) {
          if (row.evicted_at !== null || row.local_path === null) {
            currentNeedsRecovery = true;
            continue;
          }
          if (row.local_path === path) {
            currentHasUnverifiedLiveRow = true;
            break;
          }
          const verified = verifiedByDoc.get(row.document_id);
          if (
            verified !== undefined &&
            verified.localPath === row.local_path &&
            verified.revision === row.revision
          ) {
            currentHasVerifiedLiveCopy = true;
          } else {
            currentHasUnverifiedLiveRow = true;
            break;
          }
        }
        if (
          !currentHasUnverifiedLiveRow &&
          (!currentNeedsRecovery || currentHasVerifiedLiveCopy)
        ) {
          verifiedByDocForLock = verifiedByDoc;
          verifiedStableSnapshot = true;
          break;
        }
      }
      if (skipDelete || !verifiedStableSnapshot) {
        continue;
      }
    }
    if (
      isActiveMediaWritePath(path) ||
      (await store.hasActiveMediaWriteLease(
        path,
        getActiveMediaWriteLeaseCheckOptions(),
      ))
    ) {
      continue;
    }
    let lockOutcome: "deleted" | "skipped" | "cancelled" | "live" = "skipped";
    try {
      lockOutcome = await store.withMediaWriteLock(
        async (tx) => {
          if (isStillValid !== undefined && !isStillValid()) {
            return "cancelled" as const;
          }
          if (
            isActiveMediaWritePath(path) ||
            (await tx.hasActiveMediaWriteLease(
              path,
              getActiveMediaWriteLeaseCheckOptions(),
            ))
          ) {
            return "skipped" as const;
          }
          const finalGuardState = tx.getMediaPathDeleteGuardState(path);
          switch (finalGuardState.kind) {
            case "live":
              return "live" as const;
            case "untracked":
              return "skipped" as const;
            case "pending":
              if (finalGuardState.entrySeq !== entry.entry_seq) {
                return "skipped" as const;
              }
              break;
            default: {
              const exhaustive: never = finalGuardState;
              throw new Error(
                `Unhandled delete guard state: ${String(exhaustive)}`,
              );
            }
          }
          if (
            hasProvenance &&
            !allowDeleteViaCorruptPending &&
            entry.space_id !== null &&
            entry.media_id !== null
          ) {
            const lockedSnapshotRows = tx.listMediaRowsWithLiveSnapshotInSpace(
              entry.space_id,
              entry.media_id,
            );
            const lockedLiveCopies = tx.listLiveMediaInSpace(
              entry.space_id,
              entry.media_id,
            );
            const lockedRowsByDoc = new Map<string, LocalDocumentMediaRow>();
            for (const row of lockedSnapshotRows) {
              lockedRowsByDoc.set(row.document_id, row);
            }
            for (const row of lockedLiveCopies) {
              lockedRowsByDoc.set(row.document_id, row);
            }
            let lockedNeedsRecovery = false;
            let lockedHasVerifiedLiveCopy = false;
            for (const row of lockedRowsByDoc.values()) {
              if (row.evicted_at !== null || row.local_path === null) {
                lockedNeedsRecovery = true;
                continue;
              }
              if (row.local_path === path) {
                return "skipped" as const;
              }
              const verified = verifiedByDocForLock?.get(row.document_id);
              if (
                verified !== undefined &&
                verified.localPath === row.local_path &&
                verified.revision === row.revision
              ) {
                lockedHasVerifiedLiveCopy = true;
              } else {
                return "skipped" as const;
              }
            }
            if (lockedNeedsRecovery && !lockedHasVerifiedLiveCopy) {
              return "skipped" as const;
            }
          }
          try {
            await fileBackend.deleteFileIfExists(path);
          } catch {
            return "skipped" as const;
          }
          if (isStillValid !== undefined && !isStillValid()) {
            return "cancelled" as const;
          }
          tx.acknowledgeMediaDeletes([
            {
              localPath: path,
              expectedEntrySeq: entry.entry_seq,
            },
          ]);
          return "deleted" as const;
        },
        drainOptions?.waitForLock === true
          ? {
              waitForLock: true,
              ...(drainOptions.signal !== undefined
                ? { signal: drainOptions.signal }
                : {}),
            }
          : undefined,
      );
    } catch {
      continue;
    }
    switch (lockOutcome) {
      case "cancelled":
        return removed;
      case "deleted":
        removed.push(path);
        break;
      case "live":
        acknowledged.push({
          localPath: path,
          expectedEntrySeq: entry.entry_seq,
          onlyIfLive: true,
        });
        break;
      case "skipped":
        break;
      default: {
        const exhaustive: never = lockOutcome;
        throw new Error(`Unhandled drain lock outcome: ${String(exhaustive)}`);
      }
    }
  }
  if (isStillValid !== undefined && !isStillValid()) {
    return removed;
  }
  if (acknowledged.length > 0) {
    if (drainOptions?.waitForLock === true) {
      try {
        await store.withMediaWriteLock(
          (tx) => {
            if (isStillValid !== undefined && !isStillValid()) {
              return;
            }
            tx.acknowledgeMediaDeletes(acknowledged);
          },
          {
            waitForLock: true,
            ...(drainOptions.signal !== undefined
              ? { signal: drainOptions.signal }
              : {}),
          },
        );
      } catch {}
    } else {
      store.acknowledgeMediaDeletes(acknowledged);
    }
  }
  return removed;
}

export async function purgeLocalMediaCache(
  fileBackend: MobileMediaFileBackend,
): Promise<void> {
  await fileBackend.purgeAllMedia();
}

export function resolveVerifiedCachedMediaUri(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly mediaId: string;
}): string | null {
  let cached: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cached ??= params.getStore();
    return cached;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
  });
  if (spaceId === null) {
    return null;
  }
  return getStoreOnce().getCachedMediaPathById(params.mediaId);
}

function mergeMediaAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (secondary === undefined) {
    return { signal: primary, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort);
      secondary.removeEventListener("abort", onAbort);
    },
  };
}

export async function ensureDocumentMediaCached(
  options: EnsureDocumentMediaCachedOptions,
): Promise<EnsureDocumentMediaCachedResult> {
  const startEpoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (options.signal?.aborted || isMobileSyncInvalidated(startEpoch)) {
    return { kind: "cancelled" };
  }

  const uniqueMediaIds: string[] = [];
  const seen = new Set<string>();
  for (const slot of options.mediaSlots) {
    const id = slot.mediaId.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      uniqueMediaIds.push(id);
    }
  }
  if (uniqueMediaIds.length === 0) {
    const isEmptyDrainValid = (): boolean =>
      !options.signal?.aborted && !isMobileSyncInvalidated(startEpoch);
    const deletedPaths = await drainPendingMediaDeletes(
      options.getStore(),
      options.fileBackend,
      {
        isStillValid: isEmptyDrainValid,
      },
    );
    if (!isEmptyDrainValid()) {
      return { kind: "cancelled" };
    }
    return {
      kind: "ok",
      cachedCount: 0,
      downloadedCount: 0,
      failedCount: 0,
      deletedPaths,
    };
  }

  flushPendingMediaWriteLeaseReleases();
  const store = options.getStore();
  const isContextStillValidSync = (): boolean => {
    if (options.signal?.aborted || isMobileSyncInvalidated(startEpoch)) {
      return false;
    }
    const liveStore = options.getStore();
    return (
      liveStore.getActiveSpaceId() === options.spaceId &&
      liveStore.getVerifiedUserId() === options.sessionUserId
    );
  };
  const isContextStillValidAsync = async (): Promise<boolean> => {
    if (!isContextStillValidSync()) {
      return false;
    }
    if (options.getCurrentSessionUserId !== undefined) {
      const currentUser = await options.getCurrentSessionUserId();
      if (currentUser !== options.sessionUserId) {
        return false;
      }
      if (!isContextStillValidSync()) {
        return false;
      }
    }
    return true;
  };
  if (!isContextStillValidSync()) {
    return { kind: "cancelled" };
  }

  const existingByMediaId = new Map<string, LocalDocumentMediaRow>();
  for (const row of store.listDocumentMedia(options.documentId)) {
    existingByMediaId.set(row.media_id.toLowerCase(), row);
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const missingIds: string[] = [];
  const unreadableLiveRevisionByMediaId = new Map<string, number>();
  const clearedRowsByMediaId = new Map<string, LocalDocumentMediaRow>();
  const staleOnDiskEntries: {
    readonly mediaId: string;
    readonly expectedLocalPath: string;
    readonly expectedRevision: number;
    readonly row: LocalDocumentMediaRow;
  }[] = [];
  const isLiveMediaPathInStore = (
    mediaId: string,
    expectedPath: string,
    expectedRevision: number,
  ): boolean => {
    const liveRow = options
      .getStore()
      .listDocumentMedia(options.documentId)
      .find((entry) => entry.media_id.toLowerCase() === mediaId);
    return (
      liveRow !== undefined &&
      liveRow.evicted_at === null &&
      liveRow.local_path === expectedPath &&
      liveRow.revision === expectedRevision
    );
  };

  for (const mediaId of uniqueMediaIds) {
    const row = existingByMediaId.get(mediaId);
    if (
      row !== undefined &&
      row.local_path !== null &&
      row.evicted_at === null
    ) {
      let existingStatus = await verifyLocalMediaFileStatus({
        fileBackend: options.fileBackend,
        localPath: row.local_path,
        mimeType: row.mime_type,
        byteSize: row.byte_size,
      });
      if (!isContextStillValidSync()) {
        return { kind: "cancelled" };
      }
      if (existingStatus !== "verified") {
        const activeDownload = inFlightDownloadsByBackend
          .get(options.fileBackend)
          ?.get(row.local_path);
        if (activeDownload !== undefined && activeDownload.owners > 0) {
          const completed = await waitForPromiseOrAbort(
            activeDownload.promise,
            options.signal,
          );
          if (!completed || !isContextStillValidSync()) {
            return { kind: "cancelled" };
          }
          existingStatus = await verifyLocalMediaFileStatus({
            fileBackend: options.fileBackend,
            localPath: row.local_path,
            mimeType: row.mime_type,
            byteSize: row.byte_size,
          });
          if (!isContextStillValidSync()) {
            return { kind: "cancelled" };
          }
        } else {
          if (!isContextStillValidSync()) {
            return { kind: "cancelled" };
          }
          existingStatus = await verifyLocalMediaFileStatus({
            fileBackend: options.fileBackend,
            localPath: row.local_path,
            mimeType: row.mime_type,
            byteSize: row.byte_size,
          });
          if (!isContextStillValidSync()) {
            return { kind: "cancelled" };
          }
        }
      }
      switch (existingStatus) {
        case "verified": {
          const liveAfterVerify = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find((entry) => entry.media_id.toLowerCase() === mediaId);
          if (
            liveAfterVerify !== undefined &&
            liveAfterVerify.evicted_at === null &&
            liveAfterVerify.local_path !== null
          ) {
            if (
              liveAfterVerify.local_path !== row.local_path ||
              liveAfterVerify.revision !== row.revision
            ) {
              const switchedOk = await isVerifiedLocalMediaFile({
                fileBackend: options.fileBackend,
                localPath: liveAfterVerify.local_path,
                mimeType: liveAfterVerify.mime_type,
                byteSize: liveAfterVerify.byte_size,
              });
              if (!isContextStillValidSync()) {
                return { kind: "cancelled" };
              }
              if (
                !switchedOk ||
                !isLiveMediaPathInStore(
                  mediaId,
                  liveAfterVerify.local_path,
                  liveAfterVerify.revision,
                )
              ) {
                missingIds.push(mediaId);
              }
            }
          } else {
            missingIds.push(mediaId);
          }
          break;
        }
        case "read_error":
          unreadableLiveRevisionByMediaId.set(mediaId, row.revision);
          missingIds.push(mediaId);
          break;
        case "missing":
        case "corrupt":
          staleOnDiskEntries.push({
            mediaId,
            expectedLocalPath: row.local_path,
            expectedRevision: row.revision,
            row,
          });
          break;
        default: {
          const exhaustive: never = existingStatus;
          throw new Error(
            `Unhandled local media verification status: ${String(exhaustive)}`,
          );
        }
      }
    } else {
      missingIds.push(mediaId);
    }
  }

  if (staleOnDiskEntries.length > 0) {
    if (!isContextStillValidSync()) {
      return { kind: "cancelled" };
    }
    const liveStore = options.getStore();
    liveStore.markDocumentMediaMissingOnDisk(
      options.documentId,
      staleOnDiskEntries,
      nowIso,
    );
    const refreshedByMediaId = new Map<string, LocalDocumentMediaRow>();
    for (const row of liveStore.listDocumentMedia(options.documentId)) {
      refreshedByMediaId.set(row.media_id.toLowerCase(), row);
    }
    let clearedAny = false;
    for (const entry of staleOnDiskEntries) {
      const current = refreshedByMediaId.get(entry.mediaId);
      if (
        current !== undefined &&
        current.local_path !== null &&
        current.evicted_at === null &&
        (current.local_path !== entry.expectedLocalPath ||
          current.revision !== entry.expectedRevision)
      ) {
        const repairedStatus = await verifyLocalMediaFileStatus({
          fileBackend: options.fileBackend,
          localPath: current.local_path,
          mimeType: current.mime_type,
          byteSize: current.byte_size,
        });
        if (!isContextStillValidSync()) {
          return { kind: "cancelled" };
        }
        if (
          repairedStatus === "verified" &&
          isLiveMediaPathInStore(
            entry.mediaId,
            current.local_path,
            current.revision,
          )
        ) {
          continue;
        }
        if (repairedStatus === "verified" || repairedStatus === "read_error") {
          clearedAny = true;
          if (repairedStatus === "read_error") {
            unreadableLiveRevisionByMediaId.set(
              entry.mediaId,
              current.revision,
            );
          }
          clearedRowsByMediaId.set(entry.mediaId, current);
          missingIds.push(entry.mediaId);
        } else {
          liveStore.markDocumentMediaMissingOnDisk(
            options.documentId,
            [
              {
                mediaId: entry.mediaId,
                expectedLocalPath: current.local_path,
                expectedRevision: current.revision,
              },
            ],
            nowIso,
          );
          const afterRecheck = liveStore
            .listDocumentMedia(options.documentId)
            .find((row) => row.media_id.toLowerCase() === entry.mediaId);
          if (
            afterRecheck !== undefined &&
            afterRecheck.local_path !== null &&
            afterRecheck.evicted_at === null &&
            (afterRecheck.local_path !== current.local_path ||
              afterRecheck.revision !== current.revision)
          ) {
            const recheckedOk = await isVerifiedLocalMediaFile({
              fileBackend: options.fileBackend,
              localPath: afterRecheck.local_path,
              mimeType: afterRecheck.mime_type,
              byteSize: afterRecheck.byte_size,
            });
            if (!isContextStillValidSync()) {
              return { kind: "cancelled" };
            }
            if (
              !recheckedOk ||
              !isLiveMediaPathInStore(
                entry.mediaId,
                afterRecheck.local_path,
                afterRecheck.revision,
              )
            ) {
              clearedAny = true;
              clearedRowsByMediaId.set(entry.mediaId, afterRecheck);
              missingIds.push(entry.mediaId);
            }
          } else {
            clearedAny = true;
            clearedRowsByMediaId.set(entry.mediaId, current);
            missingIds.push(entry.mediaId);
          }
        }
      } else {
        clearedAny = true;
        clearedRowsByMediaId.set(entry.mediaId, entry.row);
        missingIds.push(entry.mediaId);
      }
    }
    if (clearedAny) {
      notifyMobileSpaceViewChange();
    }
  }

  type RestoreVerifiedMediaOutcome = "restored" | "not_found" | "cancelled";

  const tryRestoreVerifiedMedia = async (
    mediaId: string,
  ): Promise<RestoreVerifiedMediaOutcome> => {
    if (!isContextStillValidSync()) {
      return "cancelled";
    }
    if (options.fileBackend.readFileBytes === undefined) {
      return "not_found";
    }
    const triedRevisionByRowKey = new Map<string, number>();
    const toRowKey = (row: LocalDocumentMediaRow): string =>
      `${row.document_id}\0${row.media_id.toLowerCase()}\0${row.storage_root}\0${row.local_path ?? ""}\0${row.byte_size}\0${row.mime_type}`;
    const toPathKey = (row: LocalDocumentMediaRow): string =>
      `${row.storage_root}\0${row.local_path ?? ""}\0${row.byte_size}\0${row.mime_type}`;
    for (let pass = 0; pass < 3; pass += 1) {
      if (!isContextStillValidSync()) {
        return "cancelled";
      }
      const passStore = options.getStore();
      const rawCandidates: LocalDocumentMediaRow[] = [];
      if (pass === 0) {
        const prior = clearedRowsByMediaId.get(mediaId);
        if (prior !== undefined) {
          rawCandidates.push(prior);
        }
      }
      rawCandidates.push(
        ...passStore.listLiveMediaInSpace(options.spaceId, mediaId),
      );
      for (const pendingEntry of passStore.listPendingMediaDeletesForMedia(
        options.spaceId,
        mediaId,
      )) {
        if (
          pendingEntry.mime_type === null ||
          pendingEntry.byte_size === null ||
          pendingEntry.byte_size <= 0
        ) {
          continue;
        }
        rawCandidates.push({
          document_id: `__pending__:${pendingEntry.document_id ?? options.documentId}`,
          media_id: pendingEntry.media_id ?? mediaId,
          space_id: pendingEntry.space_id ?? options.spaceId,
          local_path: pendingEntry.local_path,
          storage_root: pendingEntry.storage_root ?? "cache",
          mime_type: pendingEntry.mime_type,
          byte_size: pendingEntry.byte_size,
          width: pendingEntry.width,
          height: pendingEntry.height,
          evicted_at: null,
          last_accessed_at: pendingEntry.queued_at,
          revision: 0,
        });
      }
      const orderedRawCandidates = [
        ...rawCandidates.filter((row) => row.storage_root === "document"),
        ...rawCandidates.filter((row) => row.storage_root !== "document"),
      ];
      const rowsByPathKey = new Map<string, LocalDocumentMediaRow[]>();
      const freshPathKeys = new Set<string>();
      for (const row of orderedRawCandidates) {
        if (row.local_path === null) continue;
        const pathKey = toPathKey(row);
        const rowKey = toRowKey(row);
        const prevRev = triedRevisionByRowKey.get(rowKey);
        if (prevRev === undefined || row.revision > prevRev) {
          freshPathKeys.add(pathKey);
        }
        const group = rowsByPathKey.get(pathKey);
        if (group === undefined) {
          rowsByPathKey.set(pathKey, [row]);
        } else {
          group.push(row);
        }
      }
      const candidates: {
        readonly row: LocalDocumentMediaRow;
        readonly rowKeys: readonly string[];
      }[] = [];
      for (const pathKey of freshPathKeys) {
        const group = rowsByPathKey.get(pathKey);
        const firstRow = group?.[0];
        if (group === undefined || firstRow === undefined) continue;
        let representative = firstRow;
        const rowKeys: string[] = [];
        for (const row of group) {
          const rowKey = toRowKey(row);
          rowKeys.push(rowKey);
          const prevRev = triedRevisionByRowKey.get(rowKey);
          if (prevRev === undefined || row.revision > prevRev) {
            triedRevisionByRowKey.set(rowKey, row.revision);
          }
          if (row.revision > representative.revision) {
            representative = row;
          }
        }
        candidates.push({ row: representative, rowKeys });
      }
      let sawVanishedCandidate = false;
      for (const candidateEntry of candidates) {
        const candidate = candidateEntry.row;
        const resetCandidateRetry = () => {
          for (const rowKey of candidateEntry.rowKeys) {
            triedRevisionByRowKey.delete(rowKey);
          }
        };
        if (!isContextStillValidSync()) {
          return "cancelled";
        }
        if (candidate.local_path === null) continue;
        const { stem, extension } = parseCachedMediaFileName(
          candidate.local_path,
          candidate.mime_type,
        );
        if (!SHA256_HEX_RE.test(stem)) continue;
        const verifiedOnDisk = await isVerifiedLocalMediaFile({
          fileBackend: options.fileBackend,
          localPath: candidate.local_path,
          mimeType: candidate.mime_type,
          byteSize: candidate.byte_size,
        });
        if (!isContextStillValidSync()) {
          return "cancelled";
        }
        if (!verifiedOnDisk) {
          sawVanishedCandidate = true;
          continue;
        }
        if (!(await isContextStillValidAsync())) {
          return "cancelled";
        }
        const postStore = options.getStore();
        if (
          isDocumentPinRequestedOrPinned(postStore, options.documentId) &&
          candidate.storage_root !== "document"
        ) {
          const copyFileVerified = options.fileBackend.copyFileVerified;
          if (copyFileVerified === undefined) {
            continue;
          }
          const documentPath = options.fileBackend.mediaFilePath(
            options.spaceId,
            stem,
            extension,
            "document",
          );
          const documentPathBaselineCommitSeq = options
            .getStore()
            .getMediaPathCommitSeq(documentPath);
          let documentPathHandle: ActiveMediaWriteHandle | null = null;
          let copyCompleted = false;
          let durablePathStored = false;
          let documentPathEverCommitted = false;
          let allowedDocumentCleanupSeq: number | null = null;
          try {
            documentPathHandle = acquireActiveMediaWriteHandle(
              documentPath,
              options.getStore(),
            );
            await options.fileBackend.ensureSpaceMediaDir(
              options.spaceId,
              "document",
            );
            if (!isContextStillValidSync()) {
              return "cancelled";
            }
            const verifyCopiedBytes = (bytes: Uint8Array): boolean =>
              matchesExpectedMediaBytes(bytes, candidate.byte_size, stem);
            const copied = await copyFileVerified(
              candidate.local_path,
              documentPath,
              {
                verifyBytes: verifyCopiedBytes,
                acquireWritePath: (path) =>
                  acquireActiveMediaWritePath(path, options.getStore()),
              },
            );
            copyCompleted = true;
            if (!isContextStillValidSync()) {
              return "cancelled";
            }
            const copiedHashValid =
              options.fileBackend.atomicCopyStaging === true ||
              options.fileBackend.readFileBytes === undefined
                ? true
                : verifyCopiedBytes(
                    (await options.fileBackend.readFileBytes(documentPath)) ??
                      new Uint8Array(),
                  );
            if (!(await isContextStillValidAsync())) {
              return "cancelled";
            }
            if (
              copied.byteSize <= 0 ||
              (candidate.byte_size > 0 &&
                copied.byteSize !== candidate.byte_size) ||
              !copiedHashValid
            ) {
              sawVanishedCandidate = true;
              continue;
            }
            const commitStore = options.getStore();
            const unreadableRev = unreadableLiveRevisionByMediaId.get(mediaId);
            commitStore.upsertDocumentMediaCache(
              {
                documentId: options.documentId,
                mediaId,
                spaceId: options.spaceId,
                localPath: documentPath,
                storageRoot: "document",
                mimeType: candidate.mime_type,
                byteSize:
                  candidate.byte_size > 0
                    ? candidate.byte_size
                    : copied.byteSize,
                width: candidate.width,
                height: candidate.height,
              },
              {
                nowIso,
                pinDocument: true,
                onlyIfEvicted: true,
                ...(unreadableRev !== undefined
                  ? { allowReplaceLiveRevision: unreadableRev }
                  : {}),
                releaseLeaseId: documentPathHandle.leaseId,
                onApplied: () => {
                  documentPathEverCommitted = true;
                  documentPathHandle?.markSqlLeaseReleased();
                },
              },
            );
            const restored = commitStore
              .listDocumentMedia(options.documentId)
              .find((row) => row.media_id.toLowerCase() === mediaId);
            if (
              restored !== undefined &&
              restored.evicted_at === null &&
              restored.local_path !== null
            ) {
              const restoredPath = restored.local_path;
              if (restoredPath === documentPath) {
                documentPathEverCommitted = true;
              }
              const restoredStatus = await verifyLocalMediaFileStatus({
                fileBackend: options.fileBackend,
                localPath: restoredPath,
                mimeType: restored.mime_type,
                byteSize: restored.byte_size,
              });
              if (!isContextStillValidSync()) {
                return "cancelled";
              }
              if (restoredStatus === "read_error") {
                durablePathStored = restored.local_path === documentPath;
                sawVanishedCandidate = true;
                continue;
              }
              if (restoredStatus !== "verified") {
                const recheckStore = options.getStore();
                if (
                  recheckStore.getActiveSpaceId() === options.spaceId &&
                  recheckStore.getVerifiedUserId() === options.sessionUserId
                ) {
                  const queuedDeletes =
                    recheckStore.markDocumentMediaMissingOnDisk(
                      options.documentId,
                      [
                        {
                          mediaId,
                          expectedLocalPath: restoredPath,
                          expectedRevision: restored.revision,
                        },
                      ],
                      nowIso,
                    );
                  notifyMobileSpaceViewChange();
                  if (restoredStatus === "corrupt") {
                    if (restoredPath === documentPath) {
                      allowedDocumentCleanupSeq = findQueuedDeleteSeq(
                        queuedDeletes,
                        documentPath,
                      );
                    } else {
                      const restoredQueuedSeq = findQueuedDeleteSeq(
                        queuedDeletes,
                        restoredPath,
                      );
                      if (restoredQueuedSeq !== null) {
                        try {
                          await cleanupUnreferencedMediaCopyInSpace({
                            getStore: options.getStore,
                            fileBackend: options.fileBackend,
                            spaceId: options.spaceId,
                            sessionUserId: options.sessionUserId,
                            path: restoredPath,
                            cleanupMode: {
                              kind: "queued_corrupt_entry",
                              expectedEntrySeq: restoredQueuedSeq,
                            },
                          });
                        } catch {}
                        if (!isContextStillValidSync()) {
                          return "cancelled";
                        }
                      }
                    }
                  }
                }
                if (restoredPath !== candidate.local_path) {
                  resetCandidateRetry();
                }
                sawVanishedCandidate = true;
                continue;
              }
              if (
                !isLiveMediaPathInStore(
                  mediaId,
                  restoredPath,
                  restored.revision,
                )
              ) {
                resetCandidateRetry();
                sawVanishedCandidate = true;
                continue;
              }
              durablePathStored = restored.local_path === documentPath;
              clearedRowsByMediaId.delete(mediaId);
              notifyMobileSpaceViewChange();
              return "restored";
            }
          } catch {
            sawVanishedCandidate = true;
            if (!isContextStillValidSync()) {
              return "cancelled";
            }
          } finally {
            const shouldRequestCleanup =
              (copyCompleted ||
                options.fileBackend.atomicCopyStaging !== true) &&
              !durablePathStored;
            const requestedCleanupMode: CleanupUnreferencedMediaMode | null =
              !shouldRequestCleanup
                ? null
                : documentPathEverCommitted
                  ? allowedDocumentCleanupSeq !== null
                    ? {
                        kind: "queued_corrupt_entry",
                        expectedEntrySeq: allowedDocumentCleanupSeq,
                      }
                    : null
                  : {
                      kind: "uncommitted_write",
                      expectedCommitSeq: documentPathBaselineCommitSeq,
                    };
            const cleanupMode =
              documentPathHandle?.release({
                cleanupMode: requestedCleanupMode,
                pathWasCommitted: documentPathEverCommitted,
              }) ?? null;
            if (cleanupMode !== null) {
              try {
                await cleanupUnreferencedMediaCopyInSpace({
                  getStore: options.getStore,
                  fileBackend: options.fileBackend,
                  spaceId: options.spaceId,
                  sessionUserId: options.sessionUserId,
                  path: documentPath,
                  cleanupMode,
                });
              } catch {}
            }
          }
          continue;
        }
        let adoptPathHandle: ActiveMediaWriteHandle | null = null;
        let adoptedPathCommitted = false;
        try {
          adoptPathHandle = acquireActiveMediaWriteHandle(
            candidate.local_path,
            options.getStore(),
          );
          const stillVerifiedBeforeCommit = await isVerifiedLocalMediaFile({
            fileBackend: options.fileBackend,
            localPath: candidate.local_path,
            mimeType: candidate.mime_type,
            byteSize: candidate.byte_size,
          });
          if (!isContextStillValidSync()) {
            return "cancelled";
          }
          if (!stillVerifiedBeforeCommit) {
            sawVanishedCandidate = true;
            continue;
          }
          const commitStore = options.getStore();
          if (
            isDocumentPinRequestedOrPinned(commitStore, options.documentId) &&
            candidate.storage_root !== "document"
          ) {
            resetCandidateRetry();
            sawVanishedCandidate = true;
            continue;
          }
          const unreadableRev = unreadableLiveRevisionByMediaId.get(mediaId);
          commitStore.upsertDocumentMediaCache(
            {
              documentId: options.documentId,
              mediaId,
              spaceId: options.spaceId,
              localPath: candidate.local_path,
              storageRoot: candidate.storage_root,
              mimeType: candidate.mime_type,
              byteSize: candidate.byte_size,
              width: candidate.width,
              height: candidate.height,
            },
            {
              nowIso,
              pinDocument: true,
              onlyIfEvicted: true,
              ...(unreadableRev !== undefined
                ? { allowReplaceLiveRevision: unreadableRev }
                : {}),
              releaseLeaseId: adoptPathHandle.leaseId,
              onApplied: () => {
                adoptedPathCommitted = true;
                adoptPathHandle?.markSqlLeaseReleased();
              },
            },
          );
          const restored = commitStore
            .listDocumentMedia(options.documentId)
            .find((row) => row.media_id.toLowerCase() === mediaId);
          if (
            restored !== undefined &&
            restored.evicted_at === null &&
            restored.local_path !== null
          ) {
            const restoredPath = restored.local_path;
            if (restoredPath === candidate.local_path) {
              adoptedPathCommitted = true;
            }
            const restoredStatus = await verifyLocalMediaFileStatus({
              fileBackend: options.fileBackend,
              localPath: restoredPath,
              mimeType: restored.mime_type,
              byteSize: restored.byte_size,
            });
            if (!isContextStillValidSync()) {
              return "cancelled";
            }
            if (restoredStatus === "read_error") {
              sawVanishedCandidate = true;
              continue;
            }
            if (restoredStatus !== "verified") {
              const recheckStore = options.getStore();
              if (
                recheckStore.getActiveSpaceId() === options.spaceId &&
                recheckStore.getVerifiedUserId() === options.sessionUserId
              ) {
                const queuedDeletes =
                  recheckStore.markDocumentMediaMissingOnDisk(
                    options.documentId,
                    [
                      {
                        mediaId,
                        expectedLocalPath: restoredPath,
                        expectedRevision: restored.revision,
                      },
                    ],
                    nowIso,
                  );
                notifyMobileSpaceViewChange();
                if (
                  restoredStatus === "corrupt" &&
                  restoredPath !== candidate.local_path
                ) {
                  const restoredQueuedSeq = findQueuedDeleteSeq(
                    queuedDeletes,
                    restoredPath,
                  );
                  if (restoredQueuedSeq !== null) {
                    try {
                      await cleanupUnreferencedMediaCopyInSpace({
                        getStore: options.getStore,
                        fileBackend: options.fileBackend,
                        spaceId: options.spaceId,
                        sessionUserId: options.sessionUserId,
                        path: restoredPath,
                        cleanupMode: {
                          kind: "queued_corrupt_entry",
                          expectedEntrySeq: restoredQueuedSeq,
                        },
                      });
                    } catch {}
                    if (!isContextStillValidSync()) {
                      return "cancelled";
                    }
                  }
                }
              }
              if (restoredPath !== candidate.local_path) {
                resetCandidateRetry();
              }
              sawVanishedCandidate = true;
              continue;
            }
            if (
              !isLiveMediaPathInStore(mediaId, restoredPath, restored.revision)
            ) {
              resetCandidateRetry();
              sawVanishedCandidate = true;
              continue;
            }
            clearedRowsByMediaId.delete(mediaId);
            notifyMobileSpaceViewChange();
            return "restored";
          }
          if (
            candidate.storage_root !== "document" &&
            isDocumentPinRequestedOrPinned(commitStore, options.documentId)
          ) {
            resetCandidateRetry();
            sawVanishedCandidate = true;
          }
        } catch {
          if (!isContextStillValidSync()) {
            return "cancelled";
          }
        } finally {
          const deferredCleanupMode =
            adoptPathHandle?.release({
              pathWasCommitted: adoptedPathCommitted,
            }) ?? null;
          if (deferredCleanupMode !== null) {
            try {
              await cleanupUnreferencedMediaCopyInSpace({
                getStore: options.getStore,
                fileBackend: options.fileBackend,
                spaceId: options.spaceId,
                sessionUserId: options.sessionUserId,
                path: candidate.local_path,
                cleanupMode: deferredCleanupMode,
              });
            } catch {}
          }
        }
      }
      if (!sawVanishedCandidate) {
        break;
      }
    }
    return isContextStillValidSync() ? "not_found" : "cancelled";
  };

  if (missingIds.length > 0) {
    const unresolvedMissing: string[] = [];
    for (const id of missingIds) {
      const outcome = await tryRestoreVerifiedMedia(id);
      if (outcome === "cancelled") {
        return { kind: "cancelled" };
      }
      if (outcome !== "restored") {
        unresolvedMissing.push(id);
      }
    }
    missingIds.length = 0;
    missingIds.push(...unresolvedMissing);
  }

  if (!isContextStillValidSync()) {
    return { kind: "cancelled" };
  }

  const recountLiveCachedMedia = async (
    checkValid: () => boolean,
  ): Promise<
    | { readonly kind: "cancelled" }
    | {
        readonly kind: "ok";
        readonly liveCount: number;
        readonly missingLiveIds: readonly string[];
      }
  > => {
    if (!checkValid()) {
      return { kind: "cancelled" };
    }
    const readRowsById = (): Map<string, LocalDocumentMediaRow> => {
      const map = new Map<string, LocalDocumentMediaRow>();
      for (const row of options
        .getStore()
        .listDocumentMedia(options.documentId)) {
        map.set(row.media_id.toLowerCase(), row);
      }
      return map;
    };

    const verifyAndRecordRow = async (
      mediaId: string,
      row: LocalDocumentMediaRow,
      verifiedById: Map<
        string,
        {
          readonly localPath: string;
          readonly revision: number;
          readonly mimeType: string;
          readonly byteSize: number;
        }
      >,
      missingLiveIds: Set<string>,
    ): Promise<"ok" | "cancelled"> => {
      let currentRow: LocalDocumentMediaRow | undefined = row;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (
          currentRow === undefined ||
          currentRow.evicted_at !== null ||
          currentRow.local_path === null
        ) {
          missingLiveIds.add(mediaId);
          return "ok";
        }
        const checkedPath = currentRow.local_path;
        const checkedRevision = currentRow.revision;
        let verificationStatus = await verifyLocalMediaFileStatus({
          fileBackend: options.fileBackend,
          localPath: checkedPath,
          mimeType: currentRow.mime_type,
          byteSize: currentRow.byte_size,
        });
        if (!checkValid()) {
          return "cancelled";
        }
        if (verificationStatus === "missing") {
          verificationStatus = await verifyLocalMediaFileStatus({
            fileBackend: options.fileBackend,
            localPath: checkedPath,
            mimeType: currentRow.mime_type,
            byteSize: currentRow.byte_size,
          });
          if (!checkValid()) {
            return "cancelled";
          }
        }
        const liveRow = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find((entry) => entry.media_id.toLowerCase() === mediaId);
        if (verificationStatus === "verified") {
          if (
            liveRow !== undefined &&
            liveRow.evicted_at === null &&
            liveRow.local_path === checkedPath &&
            liveRow.revision === checkedRevision &&
            liveRow.mime_type === currentRow.mime_type &&
            liveRow.byte_size === currentRow.byte_size
          ) {
            verifiedById.set(mediaId, {
              localPath: checkedPath,
              revision: checkedRevision,
              mimeType: liveRow.mime_type,
              byteSize: liveRow.byte_size,
            });
            return "ok";
          }
          if (
            liveRow !== undefined &&
            liveRow.evicted_at === null &&
            liveRow.local_path !== null
          ) {
            currentRow = liveRow;
            continue;
          }
          missingLiveIds.add(mediaId);
          return "ok";
        }
        if (
          verificationStatus === "read_error" ||
          isActiveMediaWritePath(checkedPath)
        ) {
          missingLiveIds.add(mediaId);
          return "ok";
        }
        const storeNow = options.getStore();
        const queuedDeletes = storeNow.markDocumentMediaMissingOnDisk(
          options.documentId,
          [
            {
              mediaId,
              expectedLocalPath: checkedPath,
              expectedRevision: checkedRevision,
            },
          ],
          nowIso,
        );
        const afterClear = storeNow
          .listDocumentMedia(options.documentId)
          .find((entry) => entry.media_id.toLowerCase() === mediaId);
        const clearedCheckedRow =
          afterClear === undefined ||
          afterClear.evicted_at !== null ||
          afterClear.local_path === null;
        if (clearedCheckedRow) {
          notifyMobileSpaceViewChange();
          if (verificationStatus === "corrupt") {
            const checkedQueuedSeq = findQueuedDeleteSeq(
              queuedDeletes,
              checkedPath,
            );
            if (checkedQueuedSeq !== null) {
              try {
                await cleanupUnreferencedMediaCopyInSpace({
                  getStore: options.getStore,
                  fileBackend: options.fileBackend,
                  spaceId: options.spaceId,
                  sessionUserId: options.sessionUserId,
                  path: checkedPath,
                  cleanupMode: {
                    kind: "queued_corrupt_entry",
                    expectedEntrySeq: checkedQueuedSeq,
                  },
                });
              } catch {}
              if (!checkValid()) {
                return "cancelled";
              }
            }
          }
          missingLiveIds.add(mediaId);
          return "ok";
        }
        if (
          verificationStatus === "corrupt" &&
          afterClear.local_path !== checkedPath
        ) {
          const checkedQueuedSeq = findQueuedDeleteSeq(
            queuedDeletes,
            checkedPath,
          );
          if (checkedQueuedSeq !== null) {
            try {
              await cleanupUnreferencedMediaCopyInSpace({
                getStore: options.getStore,
                fileBackend: options.fileBackend,
                spaceId: options.spaceId,
                sessionUserId: options.sessionUserId,
                path: checkedPath,
                cleanupMode: {
                  kind: "queued_corrupt_entry",
                  expectedEntrySeq: checkedQueuedSeq,
                },
              });
            } catch {}
            if (!checkValid()) {
              return "cancelled";
            }
          }
        }
        if (
          afterClear.local_path !== checkedPath ||
          afterClear.revision !== checkedRevision
        ) {
          currentRow = afterClear;
          continue;
        }
        missingLiveIds.add(mediaId);
        return "ok";
      }
      missingLiveIds.add(mediaId);
      return "ok";
    };

    const initialRowsById = readRowsById();
    const verifiedById = new Map<
      string,
      {
        readonly localPath: string;
        readonly revision: number;
        readonly mimeType: string;
        readonly byteSize: number;
      }
    >();
    const missingLiveIds = new Set<string>();
    for (const mediaId of uniqueMediaIds) {
      const row = initialRowsById.get(mediaId);
      if (
        row === undefined ||
        row.evicted_at !== null ||
        row.local_path === null
      ) {
        missingLiveIds.add(mediaId);
        continue;
      }
      const status = await verifyAndRecordRow(
        mediaId,
        row,
        verifiedById,
        missingLiveIds,
      );
      if (status === "cancelled") {
        return { kind: "cancelled" };
      }
    }

    if (!checkValid()) {
      return { kind: "cancelled" };
    }
    const recheckRowsById = readRowsById();
    for (const [mediaId, verified] of Array.from(verifiedById.entries())) {
      const current = recheckRowsById.get(mediaId);
      if (
        current === undefined ||
        current.evicted_at !== null ||
        current.local_path === null
      ) {
        verifiedById.delete(mediaId);
        missingLiveIds.add(mediaId);
        continue;
      }
      if (
        current.local_path !== verified.localPath ||
        current.revision !== verified.revision ||
        current.mime_type !== verified.mimeType ||
        current.byte_size !== verified.byteSize
      ) {
        verifiedById.delete(mediaId);
        const status = await verifyAndRecordRow(
          mediaId,
          current,
          verifiedById,
          missingLiveIds,
        );
        if (status === "cancelled") {
          return { kind: "cancelled" };
        }
      }
    }

    if (!checkValid()) {
      return { kind: "cancelled" };
    }
    const finalRowsById = readRowsById();
    let liveCount = 0;
    for (const [mediaId, verified] of verifiedById) {
      const current = finalRowsById.get(mediaId);
      if (
        current !== undefined &&
        current.evicted_at === null &&
        current.local_path === verified.localPath &&
        current.revision === verified.revision &&
        current.mime_type === verified.mimeType &&
        current.byte_size === verified.byteSize
      ) {
        liveCount += 1;
      } else {
        missingLiveIds.add(mediaId);
      }
    }
    return {
      kind: "ok",
      liveCount,
      missingLiveIds: [...missingLiveIds],
    };
  };

  if (missingIds.length === 0) {
    const preDrainRecount = await recountLiveCachedMedia(
      isContextStillValidSync,
    );
    if (preDrainRecount.kind === "cancelled") {
      return { kind: "cancelled" };
    }
    if (preDrainRecount.missingLiveIds.length > 0) {
      for (const id of preDrainRecount.missingLiveIds) {
        const outcome = await tryRestoreVerifiedMedia(id);
        if (outcome === "cancelled") {
          return { kind: "cancelled" };
        }
        if (outcome !== "restored") {
          missingIds.push(id);
        }
      }
    }
  }

  let preDeletedPaths: readonly string[] = [];
  if (missingIds.length === 0) {
    const deletedPaths = await drainPendingMediaDeletes(
      options.getStore(),
      options.fileBackend,
      {
        isStillValid: isContextStillValidSync,
      },
    );
    if (!isContextStillValidSync()) {
      return { kind: "cancelled" };
    }
    const postDrainRecount = await recountLiveCachedMedia(
      isContextStillValidSync,
    );
    if (postDrainRecount.kind === "cancelled") {
      return { kind: "cancelled" };
    }
    if (postDrainRecount.missingLiveIds.length === 0) {
      return {
        kind: "ok",
        cachedCount: postDrainRecount.liveCount,
        downloadedCount: 0,
        failedCount: 0,
        deletedPaths,
      };
    }
    for (const id of postDrainRecount.missingLiveIds) {
      const outcome = await tryRestoreVerifiedMedia(id);
      if (outcome === "cancelled") {
        return { kind: "cancelled" };
      }
      if (outcome !== "restored") {
        missingIds.push(id);
      }
    }
    if (missingIds.length === 0) {
      const restoredRecount = await recountLiveCachedMedia(
        isContextStillValidSync,
      );
      if (restoredRecount.kind === "cancelled") {
        return { kind: "cancelled" };
      }
      if (
        restoredRecount.missingLiveIds.length > 0 &&
        options.authToken.trim().length === 0
      ) {
        return { kind: "auth_required" };
      }
      return {
        kind: "ok",
        cachedCount: restoredRecount.liveCount,
        downloadedCount: 0,
        failedCount: restoredRecount.missingLiveIds.length,
        deletedPaths,
      };
    }
    preDeletedPaths = deletedPaths;
  }

  if (options.authToken.trim().length === 0) {
    await drainPendingMediaDeletes(options.getStore(), options.fileBackend, {
      isStillValid: isContextStillValidSync,
    });
    if (!isContextStillValidSync()) {
      return { kind: "cancelled" };
    }
    return { kind: "auth_required" };
  }

  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  let downloadedCount = 0;

  try {
    return await runWithMobileSyncAbort(startEpoch, async (lifecycleSignal) => {
      const merged = mergeMediaAbortSignals(lifecycleSignal, options.signal);
      try {
        const checkValid = async (): Promise<boolean> => {
          if (
            merged.signal.aborted ||
            isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
          ) {
            return false;
          }
          if (options.getCurrentSessionUserId !== undefined) {
            let currentUser: string | null;
            try {
              currentUser = await raceMobileSyncWithAbort(
                Promise.resolve(options.getCurrentSessionUserId()),
                merged.signal,
              );
            } catch {
              return false;
            }
            if (currentUser !== options.sessionUserId) {
              return false;
            }
            if (
              merged.signal.aborted ||
              isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
            ) {
              return false;
            }
          }
          const liveStore = options.getStore();
          return (
            liveStore.getActiveSpaceId() === options.spaceId &&
            liveStore.getVerifiedUserId() === options.sessionUserId
          );
        };

        const tryRestoreWithinRun = async (
          id: string,
        ): Promise<RestoreVerifiedMediaOutcome> => {
          if (!(await checkValid())) {
            return "cancelled";
          }
          const outcome = await tryRestoreVerifiedMedia(id);
          if (
            outcome === "cancelled" ||
            merged.signal.aborted ||
            isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
          ) {
            return "cancelled";
          }
          return outcome;
        };

        const ensuredRoots = new Set<MediaStorageRoot>();
        const ensureMediaRootDir = async (
          root: MediaStorageRoot,
        ): Promise<void> => {
          if (ensuredRoots.has(root)) {
            return;
          }
          await options.fileBackend.ensureSpaceMediaDir(options.spaceId, root);
          ensuredRoots.add(root);
        };

        for (
          let offset = 0;
          offset < missingIds.length;
          offset += MAX_MEDIA_RESOLVE_IDS
        ) {
          if (!(await checkValid())) {
            return { kind: "cancelled" };
          }
          const batch = missingIds.slice(
            offset,
            offset + MAX_MEDIA_RESOLVE_IDS,
          );
          let resp: Response;
          try {
            resp = await raceMobileSyncWithAbort(
              fetchFn(`${base}/v1/media/resolve`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${options.authToken}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ mediaIds: batch }),
                signal: merged.signal,
              }),
              merged.signal,
            );
          } catch (batchError) {
            if (
              batchError instanceof MobileSyncAbortedError ||
              merged.signal.aborted ||
              isMobileSyncInvalidated(startEpoch)
            ) {
              throw batchError;
            }
            for (const id of batch) {
              const outcome = await tryRestoreWithinRun(id);
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
            continue;
          }
          if (resp.status === 401 || resp.status === 403) {
            return { kind: "auth_required" };
          }
          if (!resp.ok) {
            for (const id of batch) {
              const outcome = await tryRestoreWithinRun(id);
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
            continue;
          }
          let raw: unknown;
          try {
            raw = await raceMobileSyncWithAbort(resp.json(), merged.signal);
          } catch (parseError) {
            if (
              parseError instanceof MobileSyncAbortedError ||
              merged.signal.aborted ||
              isMobileSyncInvalidated(startEpoch)
            ) {
              throw parseError;
            }
            for (const id of batch) {
              const outcome = await tryRestoreWithinRun(id);
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
            continue;
          }
          const parsed = MediaResolveResultSchema.safeParse(raw);
          if (!parsed.success) {
            for (const id of batch) {
              const outcome = await tryRestoreWithinRun(id);
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
            continue;
          }

          const resolvedIds = new Set<string>();
          for (const item of parsed.data.items) {
            resolvedIds.add(item.mediaId.toLowerCase());
            if (!(await checkValid())) {
              return { kind: "cancelled" };
            }
            const ext = extensionForMediaMime(item.mimeType);
            const downloadRoot: MediaStorageRoot =
              isDocumentPinRequestedOrPinned(
                options.getStore(),
                options.documentId,
              )
                ? "document"
                : "cache";
            const downloadPath = options.fileBackend.mediaFilePath(
              options.spaceId,
              item.contentHash,
              ext,
              downloadRoot,
            );
            try {
              await ensureMediaRootDir(downloadRoot);
              const downloadPathBaselineCommitSeq = options
                .getStore()
                .getMediaPathCommitSeq(downloadPath);
              const downloadPathHandle = acquireActiveMediaWriteHandle(
                downloadPath,
                options.getStore(),
              );
              const durableCopy: {
                path: string | null;
                completed: boolean;
                handle: ActiveMediaWriteHandle | null;
                baselineCommitSeq: number;
              } = {
                path: null,
                completed: false,
                handle: null,
                baselineCommitSeq: 0,
              };
              let lease: {
                readonly hasOtherOwners: () => boolean;
                readonly release: () => void;
              } | null = null;
              let downloadCompleted = false;
              let downloadPathStoredForDocument = false;
              let durablePathStoredForDocument = false;
              let downloadPathEverCommitted = false;
              let durablePathEverCommitted = false;
              let allowedDownloadCleanupSeq: number | null = null;
              let allowedDurableCleanupSeq: number | null = null;
              let mediaCached = false;
              try {
                lease = await downloadMediaPathShared({
                  backend: options.fileBackend,
                  url: item.url,
                  targetPath: downloadPath,
                  expectedContentHash: item.contentHash,
                  expectedByteSize: item.byteSize,
                  getStore: options.getStore,
                  ownerLeaseId: downloadPathHandle.leaseId,
                  signal: merged.signal,
                });
                downloadCompleted = true;
                if (!(await checkValid())) {
                  return { kind: "cancelled" };
                }
                let finalRoot: MediaStorageRoot = downloadRoot;
                let finalPath = downloadPath;
                const promoteDownloadedToDurable = async (): Promise<
                  "promoted" | "cancelled"
                > => {
                  const copyFileVerified = options.fileBackend.copyFileVerified;
                  if (copyFileVerified === undefined) {
                    throw new Error(
                      "Durable media copy backend is unavailable.",
                    );
                  }
                  await ensureMediaRootDir("document");
                  const documentPath = options.fileBackend.mediaFilePath(
                    options.spaceId,
                    item.contentHash,
                    ext,
                    "document",
                  );
                  durableCopy.path = documentPath;
                  durableCopy.completed = false;
                  durableCopy.baselineCommitSeq = options
                    .getStore()
                    .getMediaPathCommitSeq(documentPath);
                  durableCopy.handle?.release();
                  durableCopy.handle = null;
                  durableCopy.handle = acquireActiveMediaWriteHandle(
                    documentPath,
                    options.getStore(),
                  );
                  const expectedSize =
                    options.fileBackend.getFileSize !== undefined
                      ? await options.fileBackend.getFileSize(downloadPath)
                      : item.byteSize;
                  const verifyCopiedBytes = (bytes: Uint8Array): boolean =>
                    matchesExpectedMediaBytes(
                      bytes,
                      item.byteSize,
                      item.contentHash,
                    );
                  const copied = await copyFileVerified(
                    downloadPath,
                    documentPath,
                    {
                      verifyBytes: verifyCopiedBytes,
                      acquireWritePath: (path) =>
                        acquireActiveMediaWritePath(path, options.getStore()),
                    },
                  );
                  durableCopy.completed = true;
                  const copiedHashValid =
                    options.fileBackend.atomicCopyStaging === true ||
                    options.fileBackend.readFileBytes === undefined
                      ? true
                      : verifyCopiedBytes(
                          (await options.fileBackend.readFileBytes(
                            documentPath,
                          )) ?? new Uint8Array(),
                        );
                  if (
                    copied.byteSize <= 0 ||
                    (expectedSize !== null &&
                      expectedSize > 0 &&
                      copied.byteSize !== expectedSize) ||
                    !copiedHashValid
                  ) {
                    throw new Error(
                      copiedHashValid
                        ? "Copied media byte size did not match downloaded file."
                        : "Copied media content hash did not match.",
                    );
                  }
                  if (!(await checkValid())) {
                    return "cancelled";
                  }
                  finalRoot = "document";
                  finalPath = documentPath;
                  return "promoted";
                };
                if (
                  finalRoot !== "document" &&
                  isDocumentPinRequestedOrPinned(
                    options.getStore(),
                    options.documentId,
                  )
                ) {
                  if ((await promoteDownloadedToDurable()) === "cancelled") {
                    return { kind: "cancelled" };
                  }
                }
                const normalizedMediaId = item.mediaId.toLowerCase();
                const commitDownloadedRow = ():
                  LocalDocumentMediaRow | undefined => {
                  const unreadableRev =
                    unreadableLiveRevisionByMediaId.get(normalizedMediaId);
                  options.getStore().upsertDocumentMediaCache(
                    {
                      documentId: options.documentId,
                      mediaId: normalizedMediaId,
                      spaceId: options.spaceId,
                      localPath: finalPath,
                      storageRoot: finalRoot,
                      mimeType: item.mimeType,
                      byteSize: item.byteSize,
                      width: item.width,
                      height: item.height,
                    },
                    {
                      nowIso,
                      pinDocument: true,
                      onlyIfEvicted: true,
                      ...(unreadableRev !== undefined
                        ? { allowReplaceLiveRevision: unreadableRev }
                        : {}),
                      releaseLeaseId:
                        durableCopy.path !== null &&
                        finalPath === durableCopy.path
                          ? (durableCopy.handle?.leaseId ?? null)
                          : finalPath === downloadPath
                            ? downloadPathHandle.leaseId
                            : null,
                      onApplied: () => {
                        if (finalPath === downloadPath) {
                          downloadPathEverCommitted = true;
                          downloadPathHandle.markSqlLeaseReleased();
                        }
                        if (
                          durableCopy.path !== null &&
                          finalPath === durableCopy.path
                        ) {
                          durablePathEverCommitted = true;
                          durableCopy.handle?.markSqlLeaseReleased();
                        }
                      },
                    },
                  );
                  return options
                    .getStore()
                    .listDocumentMedia(options.documentId)
                    .find(
                      (row) => row.media_id.toLowerCase() === normalizedMediaId,
                    );
                };
                let storedRow: LocalDocumentMediaRow | undefined;
                for (
                  let commitAttempt = 0;
                  commitAttempt < 2;
                  commitAttempt += 1
                ) {
                  if (
                    finalRoot !== "document" &&
                    isDocumentPinRequestedOrPinned(
                      options.getStore(),
                      options.documentId,
                    )
                  ) {
                    if ((await promoteDownloadedToDurable()) === "cancelled") {
                      return { kind: "cancelled" };
                    }
                  }
                  storedRow = commitDownloadedRow();
                  mediaCached =
                    storedRow !== undefined &&
                    storedRow.evicted_at === null &&
                    storedRow.local_path !== null;
                  if (
                    !mediaCached &&
                    finalRoot !== "document" &&
                    isDocumentPinRequestedOrPinned(
                      options.getStore(),
                      options.documentId,
                    )
                  ) {
                    if ((await promoteDownloadedToDurable()) === "cancelled") {
                      return { kind: "cancelled" };
                    }
                    storedRow = commitDownloadedRow();
                    mediaCached =
                      storedRow !== undefined &&
                      storedRow.evicted_at === null &&
                      storedRow.local_path !== null;
                  }
                  if (
                    !mediaCached ||
                    storedRow === undefined ||
                    storedRow.local_path === null
                  ) {
                    break;
                  }
                  const storedPath = storedRow.local_path;
                  if (storedPath === downloadPath) {
                    downloadPathEverCommitted = true;
                  }
                  if (
                    durableCopy.path !== null &&
                    storedPath === durableCopy.path
                  ) {
                    durablePathEverCommitted = true;
                  }
                  const storedStatus = await verifyLocalMediaFileStatus({
                    fileBackend: options.fileBackend,
                    localPath: storedPath,
                    mimeType: storedRow.mime_type,
                    byteSize: storedRow.byte_size,
                  });
                  if (
                    merged.signal.aborted ||
                    isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
                  ) {
                    return { kind: "cancelled" };
                  }
                  const recheckStore = options.getStore();
                  if (
                    recheckStore.getActiveSpaceId() !== options.spaceId ||
                    recheckStore.getVerifiedUserId() !== options.sessionUserId
                  ) {
                    return { kind: "cancelled" };
                  }
                  if (storedStatus === "verified") {
                    if (
                      isLiveMediaPathInStore(
                        normalizedMediaId,
                        storedPath,
                        storedRow.revision,
                      )
                    ) {
                      break;
                    }
                    mediaCached = false;
                    continue;
                  }
                  if (storedStatus === "read_error") {
                    mediaCached = false;
                    break;
                  }
                  const queuedDeletes =
                    recheckStore.markDocumentMediaMissingOnDisk(
                      options.documentId,
                      [
                        {
                          mediaId: normalizedMediaId,
                          expectedLocalPath: storedPath,
                          expectedRevision: storedRow.revision,
                        },
                      ],
                      nowIso,
                    );
                  notifyMobileSpaceViewChange();
                  if (storedStatus === "corrupt") {
                    if (storedPath === downloadPath) {
                      allowedDownloadCleanupSeq = findQueuedDeleteSeq(
                        queuedDeletes,
                        downloadPath,
                      );
                    } else if (storedPath === durableCopy.path) {
                      allowedDurableCleanupSeq = findQueuedDeleteSeq(
                        queuedDeletes,
                        durableCopy.path,
                      );
                    } else {
                      const storedQueuedSeq = findQueuedDeleteSeq(
                        queuedDeletes,
                        storedPath,
                      );
                      if (storedQueuedSeq !== null) {
                        try {
                          await cleanupUnreferencedMediaCopyInSpace({
                            getStore: options.getStore,
                            fileBackend: options.fileBackend,
                            spaceId: options.spaceId,
                            sessionUserId: options.sessionUserId,
                            path: storedPath,
                            cleanupMode: {
                              kind: "queued_corrupt_entry",
                              expectedEntrySeq: storedQueuedSeq,
                            },
                          });
                        } catch {}
                        if (
                          merged.signal.aborted ||
                          isMobileSyncSignalInvalidated(
                            lifecycleSignal,
                            startEpoch,
                          )
                        ) {
                          return { kind: "cancelled" };
                        }
                      }
                    }
                  }
                  mediaCached = false;
                  if (storedPath === finalPath) {
                    break;
                  }
                }
                downloadPathStoredForDocument =
                  mediaCached && storedRow?.local_path === downloadPath;
                durablePathStoredForDocument =
                  mediaCached &&
                  durableCopy.path !== null &&
                  storedRow?.local_path === durableCopy.path;
              } finally {
                if (durableCopy.path !== null && durableCopy.handle !== null) {
                  const shouldRequestDurableCleanup =
                    (durableCopy.completed ||
                      options.fileBackend.atomicCopyStaging !== true) &&
                    !durablePathStoredForDocument;
                  const requestedDurableMode: CleanupUnreferencedMediaMode | null =
                    !shouldRequestDurableCleanup
                      ? null
                      : durablePathEverCommitted
                        ? allowedDurableCleanupSeq !== null
                          ? {
                              kind: "queued_corrupt_entry",
                              expectedEntrySeq: allowedDurableCleanupSeq,
                            }
                          : null
                        : {
                            kind: "uncommitted_write",
                            expectedCommitSeq: durableCopy.baselineCommitSeq,
                          };
                  const durableCleanupMode = durableCopy.handle.release({
                    cleanupMode: requestedDurableMode,
                    pathWasCommitted: durablePathEverCommitted,
                  });
                  if (durableCleanupMode !== null) {
                    try {
                      await cleanupUnreferencedMediaCopyInSpace({
                        getStore: options.getStore,
                        fileBackend: options.fileBackend,
                        spaceId: options.spaceId,
                        sessionUserId: options.sessionUserId,
                        path: durableCopy.path,
                        cleanupMode: durableCleanupMode,
                      });
                    } catch {}
                  }
                }
                const shouldRequestDownloadCleanup =
                  downloadCompleted && !downloadPathStoredForDocument;
                const requestedDownloadMode: CleanupUnreferencedMediaMode | null =
                  !shouldRequestDownloadCleanup
                    ? null
                    : downloadPathEverCommitted
                      ? allowedDownloadCleanupSeq !== null
                        ? {
                            kind: "queued_corrupt_entry",
                            expectedEntrySeq: allowedDownloadCleanupSeq,
                          }
                        : null
                      : {
                          kind: "uncommitted_write",
                          expectedCommitSeq: downloadPathBaselineCommitSeq,
                        };
                const downloadCleanupMode = downloadPathHandle.release({
                  cleanupMode: requestedDownloadMode,
                  pathWasCommitted: downloadPathEverCommitted,
                });
                const hasOtherDownloadOwners =
                  lease !== null
                    ? lease.hasOtherOwners()
                    : hasInFlightDownload(options.fileBackend, downloadPath);
                lease?.release();
                if (downloadCleanupMode !== null && !hasOtherDownloadOwners) {
                  try {
                    await cleanupUnreferencedMediaCopyInSpace({
                      getStore: options.getStore,
                      fileBackend: options.fileBackend,
                      spaceId: options.spaceId,
                      sessionUserId: options.sessionUserId,
                      path: downloadPath,
                      cleanupMode: downloadCleanupMode,
                    });
                  } catch {}
                }
              }
              if (mediaCached) {
                downloadedCount += 1;
              } else {
                const outcome = await tryRestoreWithinRun(
                  item.mediaId.toLowerCase(),
                );
                if (outcome === "cancelled") {
                  return { kind: "cancelled" };
                }
              }
            } catch {
              if (
                merged.signal.aborted ||
                isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
              ) {
                return { kind: "cancelled" };
              }
              const outcome = await tryRestoreWithinRun(
                item.mediaId.toLowerCase(),
              );
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
          }

          for (const id of batch) {
            if (!resolvedIds.has(id)) {
              const outcome = await tryRestoreWithinRun(id);
              if (outcome === "cancelled") {
                return { kind: "cancelled" };
              }
            }
          }
        }

        const isRunDrainValid = (): boolean => {
          if (
            merged.signal.aborted ||
            isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
          ) {
            return false;
          }
          const liveStore = options.getStore();
          return (
            liveStore.getActiveSpaceId() === options.spaceId &&
            liveStore.getVerifiedUserId() === options.sessionUserId
          );
        };
        const deletedPaths = await drainPendingMediaDeletes(
          options.getStore(),
          options.fileBackend,
          { isStillValid: isRunDrainValid },
        );
        if (!isRunDrainValid()) {
          return { kind: "cancelled" };
        }
        const finalRecount = await recountLiveCachedMedia(isRunDrainValid);
        if (finalRecount.kind === "cancelled") {
          return { kind: "cancelled" };
        }
        const allDeletedPaths = [...preDeletedPaths, ...deletedPaths];
        if (downloadedCount > 0 || allDeletedPaths.length > 0) {
          notifyMobileSpaceViewChange();
        }
        return {
          kind: "ok",
          cachedCount: finalRecount.liveCount,
          downloadedCount,
          failedCount: finalRecount.missingLiveIds.length,
          deletedPaths: allDeletedPaths,
        };
      } finally {
        merged.cleanup();
      }
    });
  } catch (error) {
    if (
      error instanceof MobileSyncAbortedError ||
      options.signal?.aborted === true ||
      isMobileSyncInvalidated(startEpoch)
    ) {
      return { kind: "cancelled" };
    }
    throw error;
  }
}

export interface MigratePinnedDocumentMediaOptions {
  readonly documentId: string;
  readonly sessionUserId: string;
  readonly spaceId: string;
  readonly getStore: () => LocalSpaceStore;
  readonly fileBackend: MobileMediaFileBackend;
  readonly signal?: AbortSignal | undefined;
  readonly syncEpoch?: number | undefined;
  readonly nowIso?: string | undefined;
}

export type MigratePinnedDocumentMediaResult =
  | {
      readonly kind: "ok";
      readonly migratedCount: number;
      readonly deletedPaths: readonly string[];
    }
  | {
      readonly kind: "storage_error";
      readonly migratedCount: number;
      readonly failedMediaIds: readonly string[];
      readonly reason: string;
    }
  | { readonly kind: "cancelled" };

function parseCachedMediaFileName(
  localPath: string,
  mimeType: string,
): { readonly stem: string; readonly extension: string } {
  const fileName = localPath.split("/").pop() ?? "";
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < fileName.length - 1) {
    return {
      stem: fileName.slice(0, dotIndex),
      extension: fileName.slice(dotIndex + 1),
    };
  }
  const parsedMime = MediaMimeSchema.safeParse(mimeType);
  return {
    stem: fileName.length > 0 ? fileName : "media",
    extension: parsedMime.success
      ? extensionForMediaMime(parsedMime.data)
      : "bin",
  };
}

export async function migratePinnedDocumentMedia(
  options: MigratePinnedDocumentMediaOptions,
): Promise<MigratePinnedDocumentMediaResult> {
  const startEpoch = options.syncEpoch ?? getMobileSyncEpoch();
  const isStillValid = (): boolean => {
    if (options.signal?.aborted || isMobileSyncInvalidated(startEpoch)) {
      return false;
    }
    const liveStore = options.getStore();
    return (
      liveStore.getActiveSpaceId() === options.spaceId &&
      liveStore.getVerifiedUserId() === options.sessionUserId
    );
  };
  if (!isStillValid()) {
    return { kind: "cancelled" };
  }

  flushPendingMediaWriteLeaseReleases();
  const store = options.getStore();
  const nowIso = options.nowIso ?? new Date().toISOString();
  const allRows = store.listDocumentMedia(options.documentId);
  const allLiveRows = allRows.filter(
    (row) => row.evicted_at === null && row.local_path !== null,
  );
  const evictedRows = allRows.filter(
    (row) => row.evicted_at !== null || row.local_path === null,
  );
  const durableRows = allLiveRows.filter(
    (row) => row.storage_root === "document",
  );
  const candidates: LocalDocumentMediaRow[] = allLiveRows.filter(
    (row) => row.storage_root !== "document",
  );

  let migratedCount = 0;
  const failedMediaIds: string[] = [];
  let failureReason = "Failed to copy pinned media.";

  const isAlreadyDurableOnDisk = async (mediaId: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const liveRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (entry) => entry.media_id.toLowerCase() === mediaId.toLowerCase(),
        );
      if (
        liveRow === undefined ||
        liveRow.evicted_at !== null ||
        liveRow.local_path === null ||
        liveRow.storage_root !== "document"
      ) {
        return false;
      }
      const status = await verifyLocalMediaFileStatus({
        fileBackend: options.fileBackend,
        localPath: liveRow.local_path,
        mimeType: liveRow.mime_type,
        byteSize: liveRow.byte_size,
      });
      if (!isStillValid()) {
        return false;
      }
      const afterRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (entry) => entry.media_id.toLowerCase() === mediaId.toLowerCase(),
        );
      if (
        status === "verified" &&
        afterRow !== undefined &&
        afterRow.evicted_at === null &&
        afterRow.local_path === liveRow.local_path &&
        afterRow.revision === liveRow.revision &&
        afterRow.storage_root === "document"
      ) {
        return true;
      }
      if (
        afterRow !== undefined &&
        afterRow.evicted_at === null &&
        afterRow.local_path !== null &&
        afterRow.storage_root === "document" &&
        (afterRow.local_path !== liveRow.local_path ||
          afterRow.revision !== liveRow.revision)
      ) {
        continue;
      }
      return false;
    }
    return false;
  };

  for (const evictedRow of evictedRows) {
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    let currentEvictedRevision = evictedRow.revision;
    let recoveredEvicted = false;
    let attemptedRestore = false;
    const recoveryStore = options.getStore();
    const durableRecoverySources: {
      readonly localPath: string;
      readonly mimeType: string;
      readonly byteSize: number;
      readonly width: number | null;
      readonly height: number | null;
    }[] = [];
    const seenPaths = new Set<string>();
    for (const sibling of recoveryStore.listLiveMediaInSpace(
      options.spaceId,
      evictedRow.media_id,
    )) {
      if (
        sibling.storage_root !== "document" ||
        sibling.local_path === null ||
        seenPaths.has(sibling.local_path)
      ) {
        continue;
      }
      seenPaths.add(sibling.local_path);
      durableRecoverySources.push({
        localPath: sibling.local_path,
        mimeType: sibling.mime_type,
        byteSize: sibling.byte_size,
        width: sibling.width,
        height: sibling.height,
      });
    }
    for (const pendingEntry of recoveryStore.listPendingMediaDeletesForMedia(
      options.spaceId,
      evictedRow.media_id,
    )) {
      if (
        pendingEntry.storage_root !== "document" ||
        pendingEntry.mime_type === null ||
        pendingEntry.byte_size === null ||
        pendingEntry.byte_size <= 0 ||
        seenPaths.has(pendingEntry.local_path)
      ) {
        continue;
      }
      seenPaths.add(pendingEntry.local_path);
      durableRecoverySources.push({
        localPath: pendingEntry.local_path,
        mimeType: pendingEntry.mime_type,
        byteSize: pendingEntry.byte_size,
        width: pendingEntry.width,
        height: pendingEntry.height,
      });
    }
    for (const source of durableRecoverySources) {
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      if (await isAlreadyDurableOnDisk(evictedRow.media_id)) {
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        recoveredEvicted = true;
        break;
      }
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      let sourceHandle: ActiveMediaWriteHandle | null = null;
      let sourcePathCommitted = false;
      try {
        try {
          sourceHandle = acquireActiveMediaWriteHandle(
            source.localPath,
            options.getStore(),
          );
        } catch {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          attemptedRestore = true;
          continue;
        }
        let sourceExists = false;
        try {
          sourceExists = await options.fileBackend.fileExists(source.localPath);
        } catch {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          attemptedRestore = true;
          continue;
        }
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        if (!sourceExists) {
          continue;
        }
        attemptedRestore = true;
        const sourceStatus = await verifyLocalMediaFileStatus({
          fileBackend: options.fileBackend,
          localPath: source.localPath,
          mimeType: source.mimeType,
          byteSize: source.byteSize,
          skipInitialExistsCheck: true,
        });
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        if (sourceStatus !== "verified") {
          continue;
        }
        let restoredRevision: number | null = null;
        options.getStore().upsertDocumentMediaCache(
          {
            documentId: options.documentId,
            mediaId: evictedRow.media_id,
            spaceId: options.spaceId,
            localPath: source.localPath,
            storageRoot: "document",
            mimeType: source.mimeType,
            byteSize: source.byteSize,
            width: source.width,
            height: source.height,
          },
          {
            nowIso,
            pinDocument: true,
            expectedRevision: currentEvictedRevision,
            onlyIfEvicted: true,
            releaseLeaseId: sourceHandle.leaseId,
            onApplied: (revision) => {
              restoredRevision = revision;
              sourcePathCommitted = true;
              sourceHandle?.markSqlLeaseReleased();
            },
          },
        );
        if (restoredRevision !== null) {
          const postRestoreStatus = await verifyLocalMediaFileStatus({
            fileBackend: options.fileBackend,
            localPath: source.localPath,
            mimeType: source.mimeType,
            byteSize: source.byteSize,
          });
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const postRow = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (entry) =>
                entry.media_id.toLowerCase() ===
                evictedRow.media_id.toLowerCase(),
            );
          if (postRestoreStatus === "read_error") {
            if (
              postRow !== undefined &&
              postRow.evicted_at === null &&
              postRow.local_path !== null &&
              (postRow.local_path !== source.localPath ||
                postRow.revision !== restoredRevision)
            ) {
              if (postRow.storage_root !== "document") {
                candidates.push(postRow);
              } else {
                durableRows.push(postRow);
              }
              recoveredEvicted = true;
              break;
            }
            failedMediaIds.push(evictedRow.media_id);
            failureReason =
              "Failed to verify restored durable media file on disk.";
            recoveredEvicted = true;
            break;
          }
          if (postRestoreStatus === "verified") {
            if (
              postRow !== undefined &&
              postRow.evicted_at === null &&
              postRow.local_path === source.localPath &&
              postRow.revision === restoredRevision &&
              postRow.storage_root === "document"
            ) {
              recoveredEvicted = true;
              migratedCount += 1;
              break;
            }
          }
          if (
            postRestoreStatus !== "verified" &&
            postRow !== undefined &&
            postRow.evicted_at === null &&
            postRow.local_path === source.localPath &&
            postRow.revision === restoredRevision
          ) {
            options.getStore().markDocumentMediaMissingOnDisk(
              options.documentId,
              [
                {
                  mediaId: evictedRow.media_id,
                  expectedLocalPath: source.localPath,
                  expectedRevision: restoredRevision,
                },
              ],
              nowIso,
            );
            const clearedRow = options
              .getStore()
              .listDocumentMedia(options.documentId)
              .find(
                (entry) =>
                  entry.media_id.toLowerCase() ===
                  evictedRow.media_id.toLowerCase(),
              );
            if (
              clearedRow !== undefined &&
              clearedRow.evicted_at === null &&
              clearedRow.local_path !== null
            ) {
              if (await isAlreadyDurableOnDisk(evictedRow.media_id)) {
                if (!isStillValid()) {
                  return { kind: "cancelled" };
                }
                recoveredEvicted = true;
                break;
              }
              if (!isStillValid()) {
                return { kind: "cancelled" };
              }
              if (clearedRow.storage_root !== "document") {
                candidates.push(clearedRow);
              } else {
                durableRows.push(clearedRow);
              }
              recoveredEvicted = true;
              break;
            }
            if (clearedRow !== undefined) {
              currentEvictedRevision = clearedRow.revision;
            }
            continue;
          }
          if (
            postRow !== undefined &&
            postRow.evicted_at === null &&
            postRow.local_path !== null
          ) {
            if (await isAlreadyDurableOnDisk(evictedRow.media_id)) {
              if (!isStillValid()) {
                return { kind: "cancelled" };
              }
              recoveredEvicted = true;
              break;
            }
            if (!isStillValid()) {
              return { kind: "cancelled" };
            }
            if (postRow.storage_root !== "document") {
              candidates.push(postRow);
            } else {
              durableRows.push(postRow);
            }
            recoveredEvicted = true;
            break;
          }
          if (postRow !== undefined) {
            currentEvictedRevision = postRow.revision;
          }
          continue;
        }
        const postRow = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find(
            (entry) =>
              entry.media_id.toLowerCase() ===
              evictedRow.media_id.toLowerCase(),
          );
        if (
          postRow !== undefined &&
          postRow.evicted_at === null &&
          postRow.local_path !== null
        ) {
          if (postRow.storage_root !== "document") {
            candidates.push(postRow);
            recoveredEvicted = true;
            break;
          }
          const concurrentStatus = await verifyLocalMediaFileStatus({
            fileBackend: options.fileBackend,
            localPath: postRow.local_path,
            mimeType: postRow.mime_type,
            byteSize: postRow.byte_size,
          });
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const afterConcurrentCheck = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (entry) =>
                entry.media_id.toLowerCase() ===
                evictedRow.media_id.toLowerCase(),
            );
          if (concurrentStatus === "read_error") {
            if (
              afterConcurrentCheck !== undefined &&
              afterConcurrentCheck.evicted_at === null &&
              afterConcurrentCheck.local_path !== null &&
              (afterConcurrentCheck.local_path !== postRow.local_path ||
                afterConcurrentCheck.revision !== postRow.revision)
            ) {
              if (afterConcurrentCheck.storage_root !== "document") {
                candidates.push(afterConcurrentCheck);
              } else {
                durableRows.push(afterConcurrentCheck);
              }
              recoveredEvicted = true;
              break;
            }
            failedMediaIds.push(evictedRow.media_id);
            failureReason = "Failed to verify durable media file on disk.";
            recoveredEvicted = true;
            break;
          }
          if (concurrentStatus === "verified") {
            if (
              afterConcurrentCheck !== undefined &&
              afterConcurrentCheck.evicted_at === null &&
              afterConcurrentCheck.local_path === postRow.local_path &&
              afterConcurrentCheck.revision === postRow.revision &&
              afterConcurrentCheck.storage_root === "document"
            ) {
              recoveredEvicted = true;
              break;
            }
          }
          durableRows.push(postRow);
          recoveredEvicted = true;
          break;
        }
        if (postRow !== undefined) {
          currentEvictedRevision = postRow.revision;
        }
      } finally {
        const deferredSourceCleanupMode =
          sourceHandle?.release({
            pathWasCommitted: sourcePathCommitted,
          }) ?? null;
        if (deferredSourceCleanupMode !== null) {
          try {
            await cleanupUnreferencedMediaCopyInSpace({
              getStore: options.getStore,
              fileBackend: options.fileBackend,
              spaceId: options.spaceId,
              sessionUserId: options.sessionUserId,
              path: source.localPath,
              cleanupMode: deferredSourceCleanupMode,
            });
          } catch {}
        }
      }
    }
    if (!recoveredEvicted) {
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      const latestRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (entry) =>
            entry.media_id.toLowerCase() === evictedRow.media_id.toLowerCase(),
        );
      if (
        latestRow !== undefined &&
        latestRow.evicted_at === null &&
        latestRow.local_path !== null
      ) {
        if (latestRow.storage_root !== "document") {
          candidates.push(latestRow);
        } else {
          durableRows.push(latestRow);
        }
        recoveredEvicted = true;
      } else if (attemptedRestore) {
        failedMediaIds.push(evictedRow.media_id);
        failureReason = "Evicted durable media vanished during recovery.";
      }
    }
  }

  const durableReadRecheckCount = new Map<string, number>();
  for (const durableRow of durableRows) {
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    if (durableRow.local_path === null) continue;
    const durableStatus = await verifyLocalMediaFileStatus({
      fileBackend: options.fileBackend,
      localPath: durableRow.local_path,
      mimeType: durableRow.mime_type,
      byteSize: durableRow.byte_size,
    });
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    const durableVerified = durableStatus === "verified";
    const liveAfter = options
      .getStore()
      .listDocumentMedia(options.documentId)
      .find(
        (entry) =>
          entry.media_id.toLowerCase() === durableRow.media_id.toLowerCase(),
      );
    if (durableStatus === "read_error") {
      if (
        liveAfter !== undefined &&
        liveAfter.evicted_at === null &&
        liveAfter.local_path !== null &&
        (liveAfter.local_path !== durableRow.local_path ||
          liveAfter.revision !== durableRow.revision)
      ) {
        if (liveAfter.storage_root !== "document") {
          candidates.push(liveAfter);
          continue;
        }
        const mediaKey = durableRow.media_id.toLowerCase();
        const count = durableReadRecheckCount.get(mediaKey) ?? 0;
        if (count < 2) {
          durableReadRecheckCount.set(mediaKey, count + 1);
          durableRows.push(liveAfter);
          continue;
        }
      }
      failedMediaIds.push(durableRow.media_id);
      failureReason = "Failed to verify durable media file on disk.";
      continue;
    }
    if (durableVerified) {
      if (
        liveAfter !== undefined &&
        liveAfter.evicted_at === null &&
        liveAfter.local_path === durableRow.local_path &&
        liveAfter.revision === durableRow.revision &&
        liveAfter.storage_root === "document"
      ) {
        continue;
      }
      if (
        liveAfter !== undefined &&
        liveAfter.evicted_at === null &&
        liveAfter.local_path !== null &&
        liveAfter.storage_root !== "document"
      ) {
        candidates.push(liveAfter);
        continue;
      }
    }
    if (await isAlreadyDurableOnDisk(durableRow.media_id)) {
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      continue;
    }
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    const brokenRow = options
      .getStore()
      .listDocumentMedia(options.documentId)
      .find(
        (entry) =>
          entry.media_id.toLowerCase() === durableRow.media_id.toLowerCase(),
      );
    if (
      brokenRow === undefined ||
      brokenRow.evicted_at !== null ||
      brokenRow.local_path === null
    ) {
      failedMediaIds.push(durableRow.media_id);
      failureReason = "Durable media file is missing on disk.";
      continue;
    }
    if (brokenRow.storage_root !== "document") {
      candidates.push(brokenRow);
      continue;
    }
    const recoveryStore = options.getStore();
    const recoverySources: {
      readonly localPath: string;
      readonly storageRoot: MediaStorageRoot;
      readonly mimeType: string;
      readonly byteSize: number;
    }[] = [];
    const seenRecoveryPaths = new Set<string>([brokenRow.local_path]);
    for (const sibling of recoveryStore.listLiveMediaInSpace(
      options.spaceId,
      brokenRow.media_id,
    )) {
      if (
        sibling.local_path === null ||
        seenRecoveryPaths.has(sibling.local_path)
      ) {
        continue;
      }
      seenRecoveryPaths.add(sibling.local_path);
      recoverySources.push({
        localPath: sibling.local_path,
        storageRoot: sibling.storage_root,
        mimeType: sibling.mime_type,
        byteSize: sibling.byte_size,
      });
    }
    for (const pendingEntry of recoveryStore.listPendingMediaDeletesForMedia(
      options.spaceId,
      brokenRow.media_id,
    )) {
      if (
        seenRecoveryPaths.has(pendingEntry.local_path) ||
        pendingEntry.mime_type === null ||
        pendingEntry.byte_size === null ||
        pendingEntry.byte_size <= 0
      ) {
        continue;
      }
      seenRecoveryPaths.add(pendingEntry.local_path);
      recoverySources.push({
        localPath: pendingEntry.local_path,
        storageRoot: pendingEntry.storage_root ?? "cache",
        mimeType: pendingEntry.mime_type,
        byteSize: pendingEntry.byte_size,
      });
    }
    let recoveredBrokenRow = false;
    let verifiedBrokenPath = brokenRow.local_path;
    let verifiedBrokenRevision = brokenRow.revision;
    for (const source of recoverySources) {
      const sourceOk = await isVerifiedLocalMediaFile({
        fileBackend: options.fileBackend,
        localPath: source.localPath,
        mimeType: source.mimeType,
        byteSize: source.byteSize,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      if (!sourceOk) {
        continue;
      }
      let targetBrokenRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (entry) =>
            entry.media_id.toLowerCase() === brokenRow.media_id.toLowerCase(),
        );
      if (
        targetBrokenRow === undefined ||
        targetBrokenRow.evicted_at !== null ||
        targetBrokenRow.local_path === null
      ) {
        break;
      }
      if (targetBrokenRow.storage_root !== "document") {
        candidates.push(targetBrokenRow);
        recoveredBrokenRow = true;
        break;
      }
      if (
        targetBrokenRow.local_path !== verifiedBrokenPath ||
        targetBrokenRow.revision !== verifiedBrokenRevision
      ) {
        if (await isAlreadyDurableOnDisk(targetBrokenRow.media_id)) {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          recoveredBrokenRow = true;
          break;
        }
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        const rechecked = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find(
            (entry) =>
              entry.media_id.toLowerCase() === brokenRow.media_id.toLowerCase(),
          );
        if (
          rechecked === undefined ||
          rechecked.evicted_at !== null ||
          rechecked.local_path === null
        ) {
          break;
        }
        if (rechecked.storage_root !== "document") {
          candidates.push(rechecked);
          recoveredBrokenRow = true;
          break;
        }
        if (
          rechecked.local_path !== targetBrokenRow.local_path ||
          rechecked.revision !== targetBrokenRow.revision
        ) {
          continue;
        }
        verifiedBrokenPath = rechecked.local_path;
        verifiedBrokenRevision = rechecked.revision;
        targetBrokenRow = rechecked;
      }
      const switched = options.getStore().updateDocumentMediaPath({
        documentId: options.documentId,
        mediaId: targetBrokenRow.media_id,
        localPath: source.localPath,
        storageRoot: source.storageRoot,
        byteSize: source.byteSize,
        expectedLocalPath: verifiedBrokenPath,
        expectedRevision: verifiedBrokenRevision,
        allowDowngrade: source.storageRoot !== "document",
        nowIso,
      });
      if (switched) {
        if (source.storageRoot === "document") {
          if (await isAlreadyDurableOnDisk(targetBrokenRow.media_id)) {
            if (!isStillValid()) {
              return { kind: "cancelled" };
            }
            migratedCount += 1;
            recoveredBrokenRow = true;
            break;
          }
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const postSwitchBroken = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (entry) =>
                entry.media_id.toLowerCase() ===
                brokenRow.media_id.toLowerCase(),
            );
          if (
            postSwitchBroken !== undefined &&
            postSwitchBroken.evicted_at === null &&
            postSwitchBroken.local_path === source.localPath
          ) {
            verifiedBrokenPath = postSwitchBroken.local_path;
            verifiedBrokenRevision = postSwitchBroken.revision;
          }
          continue;
        }
        const restoredCacheRow = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find(
            (entry) =>
              entry.media_id.toLowerCase() ===
              targetBrokenRow.media_id.toLowerCase(),
          );
        if (
          restoredCacheRow !== undefined &&
          restoredCacheRow.evicted_at === null &&
          restoredCacheRow.local_path !== null &&
          restoredCacheRow.storage_root !== "document"
        ) {
          candidates.push(restoredCacheRow);
          recoveredBrokenRow = true;
          break;
        }
      }
      if (await isAlreadyDurableOnDisk(targetBrokenRow.media_id)) {
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        recoveredBrokenRow = true;
        break;
      }
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
    }
    if (recoveredBrokenRow) {
      continue;
    }
    const finalBroken = options
      .getStore()
      .listDocumentMedia(options.documentId)
      .find(
        (entry) =>
          entry.media_id.toLowerCase() === brokenRow.media_id.toLowerCase(),
      );
    if (
      finalBroken !== undefined &&
      finalBroken.evicted_at === null &&
      finalBroken.local_path !== null
    ) {
      const finalBrokenStatus = await verifyLocalMediaFileStatus({
        fileBackend: options.fileBackend,
        localPath: finalBroken.local_path,
        mimeType: finalBroken.mime_type,
        byteSize: finalBroken.byte_size,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      switch (finalBrokenStatus) {
        case "verified": {
          if (await isAlreadyDurableOnDisk(finalBroken.media_id)) {
            if (!isStillValid()) {
              return { kind: "cancelled" };
            }
            continue;
          }
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const latestAfterVerify = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (entry) =>
                entry.media_id.toLowerCase() ===
                brokenRow.media_id.toLowerCase(),
            );
          if (
            latestAfterVerify !== undefined &&
            latestAfterVerify.evicted_at === null &&
            latestAfterVerify.local_path !== null &&
            latestAfterVerify.storage_root !== "document"
          ) {
            candidates.push(latestAfterVerify);
            continue;
          }
          failedMediaIds.push(brokenRow.media_id);
          failureReason =
            "Durable media reference changed during verification.";
          continue;
        }
        case "read_error": {
          const afterErrorRow = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (entry) =>
                entry.media_id.toLowerCase() ===
                brokenRow.media_id.toLowerCase(),
            );
          if (
            afterErrorRow !== undefined &&
            afterErrorRow.evicted_at === null &&
            afterErrorRow.local_path !== null &&
            (afterErrorRow.local_path !== finalBroken.local_path ||
              afterErrorRow.revision !== finalBroken.revision)
          ) {
            if (afterErrorRow.storage_root === "document") {
              if (await isAlreadyDurableOnDisk(brokenRow.media_id)) {
                if (!isStillValid()) {
                  return { kind: "cancelled" };
                }
                continue;
              }
              if (!isStillValid()) {
                return { kind: "cancelled" };
              }
              const postCheckRow = options
                .getStore()
                .listDocumentMedia(options.documentId)
                .find(
                  (entry) =>
                    entry.media_id.toLowerCase() ===
                    brokenRow.media_id.toLowerCase(),
                );
              if (
                postCheckRow !== undefined &&
                postCheckRow.evicted_at === null &&
                postCheckRow.local_path !== null &&
                postCheckRow.storage_root !== "document"
              ) {
                candidates.push(postCheckRow);
                continue;
              }
            } else {
              candidates.push(afterErrorRow);
              continue;
            }
          }
          failedMediaIds.push(brokenRow.media_id);
          failureReason = "Failed to verify durable media file on disk.";
          continue;
        }
        case "missing":
        case "corrupt":
          break;
        default: {
          const exhaustive: never = finalBrokenStatus;
          throw new Error(
            `Unhandled local media verification status: ${String(exhaustive)}`,
          );
        }
      }
      if (await isAlreadyDurableOnDisk(finalBroken.media_id)) {
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        continue;
      }
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      const queuedDeletes = options.getStore().markDocumentMediaMissingOnDisk(
        options.documentId,
        [
          {
            mediaId: finalBroken.media_id,
            expectedLocalPath: finalBroken.local_path,
            expectedRevision: finalBroken.revision,
          },
        ],
        nowIso,
      );
      notifyMobileSpaceViewChange();
      if (finalBrokenStatus === "corrupt") {
        const finalBrokenSeq = findQueuedDeleteSeq(
          queuedDeletes,
          finalBroken.local_path,
        );
        if (finalBrokenSeq !== null) {
          try {
            await cleanupUnreferencedMediaCopyInSpace({
              getStore: options.getStore,
              fileBackend: options.fileBackend,
              spaceId: options.spaceId,
              sessionUserId: options.sessionUserId,
              path: finalBroken.local_path,
              cleanupMode: {
                kind: "queued_corrupt_entry",
                expectedEntrySeq: finalBrokenSeq,
              },
            });
          } catch {}
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
        }
      }
    }
    if (await isAlreadyDurableOnDisk(brokenRow.media_id)) {
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      continue;
    }
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    const postMarkBrokenRow = options
      .getStore()
      .listDocumentMedia(options.documentId)
      .find(
        (entry) =>
          entry.media_id.toLowerCase() === brokenRow.media_id.toLowerCase(),
      );
    if (
      postMarkBrokenRow !== undefined &&
      postMarkBrokenRow.evicted_at === null &&
      postMarkBrokenRow.local_path !== null &&
      postMarkBrokenRow.storage_root !== "document"
    ) {
      candidates.push(postMarkBrokenRow);
      continue;
    }
    failedMediaIds.push(brokenRow.media_id);
    failureReason = "Durable media file is missing on disk.";
  }

  if (candidates.length === 0) {
    if (failedMediaIds.length > 0) {
      if (migratedCount > 0) {
        notifyMobileSpaceViewChange();
      }
      return {
        kind: "storage_error",
        migratedCount,
        failedMediaIds,
        reason: failureReason,
      };
    }
    const deletedPaths = await drainPendingMediaDeletes(
      options.getStore(),
      options.fileBackend,
      {
        isStillValid,
      },
    );
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    if (migratedCount > 0 || deletedPaths.length > 0) {
      notifyMobileSpaceViewChange();
    }
    return { kind: "ok", migratedCount, deletedPaths };
  }

  const copyFileVerified = options.fileBackend.copyFileVerified;
  if (copyFileVerified === undefined) {
    return {
      kind: "storage_error",
      migratedCount,
      failedMediaIds: [
        ...failedMediaIds,
        ...candidates.map((row) => row.media_id),
      ],
      reason: "Durable media copy backend is unavailable.",
    };
  }

  try {
    await options.fileBackend.ensureSpaceMediaDir(options.spaceId, "document");
  } catch (error) {
    return {
      kind: "storage_error",
      migratedCount,
      failedMediaIds: [
        ...failedMediaIds,
        ...candidates.map((row) => row.media_id),
      ],
      reason:
        error instanceof Error
          ? error.message
          : "Failed to create durable media directory.",
    };
  }

  const recoverVanishedMigrationRow = async (params: {
    readonly row: LocalDocumentMediaRow;
    readonly sourcePath: string;
    readonly expectedSize: number;
    readonly targetPath: string;
  }): Promise<
    | { readonly kind: "cancelled" }
    | { readonly kind: "durable"; readonly committedTarget: boolean }
    | { readonly kind: "failed" }
  > => {
    const readRow = (): LocalDocumentMediaRow | undefined =>
      options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (item) =>
            item.media_id.toLowerCase() === params.row.media_id.toLowerCase(),
        );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const liveNow = readRow();
      if (
        liveNow === undefined ||
        liveNow.evicted_at !== null ||
        liveNow.local_path === null ||
        liveNow.local_path === params.sourcePath
      ) {
        return { kind: "failed" };
      }
      const liveNowStatus = await verifyLocalMediaFileStatus({
        fileBackend: options.fileBackend,
        localPath: liveNow.local_path,
        mimeType: liveNow.mime_type,
        byteSize: liveNow.byte_size,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      if (liveNowStatus === "read_error") {
        const afterErrorRow = readRow();
        if (
          afterErrorRow !== undefined &&
          afterErrorRow.evicted_at === null &&
          afterErrorRow.local_path !== null &&
          (afterErrorRow.local_path !== liveNow.local_path ||
            afterErrorRow.revision !== liveNow.revision)
        ) {
          continue;
        }
        return { kind: "failed" };
      }
      if (liveNowStatus === "verified") {
        if (liveNow.storage_root === "document") {
          const afterLiveCheck = readRow();
          if (
            afterLiveCheck !== undefined &&
            afterLiveCheck.evicted_at === null &&
            afterLiveCheck.local_path === liveNow.local_path &&
            afterLiveCheck.revision === liveNow.revision &&
            afterLiveCheck.storage_root === "document"
          ) {
            return {
              kind: "durable",
              committedTarget: liveNow.local_path === params.targetPath,
            };
          }
          continue;
        }
        return { kind: "failed" };
      }
      const sourceStillValidNow = await isVerifiedLocalMediaFile({
        fileBackend: options.fileBackend,
        localPath: params.sourcePath,
        mimeType: params.row.mime_type,
        byteSize: params.expectedSize,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      const beforeMutate = readRow();
      if (
        beforeMutate === undefined ||
        beforeMutate.evicted_at !== null ||
        beforeMutate.local_path === null ||
        beforeMutate.local_path === params.sourcePath
      ) {
        return { kind: "failed" };
      }
      if (
        beforeMutate.local_path !== liveNow.local_path ||
        beforeMutate.revision !== liveNow.revision
      ) {
        continue;
      }
      let liveNowQueuedSeq: number | null = null;
      const reverted = sourceStillValidNow
        ? options.getStore().updateDocumentMediaPath(
            {
              documentId: options.documentId,
              mediaId: params.row.media_id,
              localPath: params.sourcePath,
              storageRoot: "cache",
              byteSize: params.expectedSize,
              expectedLocalPath: liveNow.local_path,
              expectedRevision: liveNow.revision,
              allowDowngrade: true,
              nowIso,
            },
            {
              onQueuedPendingDelete: (queued) => {
                if (queued.localPath === liveNow.local_path) {
                  liveNowQueuedSeq = queued.entrySeq;
                }
              },
            },
          )
        : false;
      if (!reverted) {
        const queuedDeletes = options.getStore().markDocumentMediaMissingOnDisk(
          options.documentId,
          [
            {
              mediaId: params.row.media_id,
              expectedLocalPath: liveNow.local_path,
              expectedRevision: liveNow.revision,
            },
          ],
          nowIso,
        );
        liveNowQueuedSeq = findQueuedDeleteSeq(
          queuedDeletes,
          liveNow.local_path,
        );
      }
      if (
        liveNowStatus === "corrupt" &&
        liveNowQueuedSeq !== null &&
        liveNow.local_path !== params.targetPath &&
        liveNow.local_path !== params.sourcePath
      ) {
        try {
          await cleanupUnreferencedMediaCopyInSpace({
            getStore: options.getStore,
            fileBackend: options.fileBackend,
            spaceId: options.spaceId,
            sessionUserId: options.sessionUserId,
            path: liveNow.local_path,
            cleanupMode: {
              kind: "queued_corrupt_entry",
              expectedEntrySeq: liveNowQueuedSeq,
            },
          });
        } catch {}
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
      }
      if (!reverted && (await isAlreadyDurableOnDisk(params.row.media_id))) {
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        const finalRepaired = readRow();
        return {
          kind: "durable",
          committedTarget: finalRepaired?.local_path === params.targetPath,
        };
      }
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      return { kind: "failed" };
    }
    return { kind: "failed" };
  };

  for (const row of candidates) {
    if (!isStillValid()) {
      return { kind: "cancelled" };
    }
    const sourcePath = row.local_path;
    if (sourcePath === null) continue;
    const { stem, extension } = parseCachedMediaFileName(
      sourcePath,
      row.mime_type,
    );
    const targetPath = options.fileBackend.mediaFilePath(
      options.spaceId,
      stem,
      extension,
      "document",
    );

    const targetPathBaselineCommitSeq = options
      .getStore()
      .getMediaPathCommitSeq(targetPath);
    let targetPathHandle: ActiveMediaWriteHandle | null = null;
    let copyCompleted = false;
    let targetPathCommitted = false;
    let targetPathEverSwitched = false;
    let allowedCleanupPendingEntrySeq: number | null = null;
    try {
      targetPathHandle = acquireActiveMediaWriteHandle(
        targetPath,
        options.getStore(),
      );
      const sourceSize =
        options.fileBackend.getFileSize !== undefined
          ? await options.fileBackend.getFileSize(sourcePath)
          : row.byte_size > 0
            ? row.byte_size
            : null;
      const expectedSize =
        sourceSize ?? (row.byte_size > 0 ? row.byte_size : null);
      if (expectedSize === null || expectedSize <= 0) {
        if (await isAlreadyDurableOnDisk(row.media_id)) {
          continue;
        }
        failedMediaIds.push(row.media_id);
        failureReason = "Source media file is missing or empty.";
        continue;
      }
      if (
        options.fileBackend.readFileBytes !== undefined &&
        SHA256_HEX_RE.test(stem)
      ) {
        let sourceBytes = await options.fileBackend.readFileBytes(sourcePath);
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        if (!matchesExpectedMediaBytes(sourceBytes, expectedSize, stem)) {
          sourceBytes = await options.fileBackend.readFileBytes(sourcePath);
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
        }
        if (sourceBytes === null) {
          if (await isAlreadyDurableOnDisk(row.media_id)) {
            continue;
          }
          failedMediaIds.push(row.media_id);
          failureReason = "Source media file could not be read.";
          continue;
        }
        if (!matchesExpectedMediaBytes(sourceBytes, expectedSize, stem)) {
          options.getStore().markDocumentMediaMissingOnDisk(
            options.documentId,
            [
              {
                mediaId: row.media_id,
                expectedLocalPath: sourcePath,
                expectedRevision: row.revision,
              },
            ],
            nowIso,
          );
          if (await isAlreadyDurableOnDisk(row.media_id)) {
            continue;
          }
          const refreshedRow = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (item) =>
                item.media_id.toLowerCase() === row.media_id.toLowerCase(),
            );
          const repairedAtSource =
            refreshedRow !== undefined &&
            refreshedRow.evicted_at === null &&
            refreshedRow.local_path === sourcePath &&
            refreshedRow.revision !== row.revision &&
            matchesExpectedMediaBytes(
              await options.fileBackend.readFileBytes(sourcePath),
              refreshedRow.byte_size > 0
                ? refreshedRow.byte_size
                : expectedSize,
              stem,
            );
          if (!repairedAtSource) {
            failedMediaIds.push(row.media_id);
            failureReason = "Source media content hash did not match.";
            continue;
          }
        }
      }

      const verifyCopiedBytes = SHA256_HEX_RE.test(stem)
        ? (bytes: Uint8Array): boolean =>
            matchesExpectedMediaBytes(bytes, expectedSize, stem)
        : undefined;
      const copied = await copyFileVerified(sourcePath, targetPath, {
        ...(verifyCopiedBytes !== undefined
          ? { verifyBytes: verifyCopiedBytes }
          : {}),
        acquireWritePath: (path) =>
          acquireActiveMediaWritePath(path, options.getStore()),
      });
      copyCompleted = true;
      const copiedHashValid =
        verifyCopiedBytes === undefined ||
        options.fileBackend.atomicCopyStaging === true ||
        options.fileBackend.readFileBytes === undefined
          ? true
          : verifyCopiedBytes(
              (await options.fileBackend.readFileBytes(targetPath)) ??
                new Uint8Array(),
            );
      if (
        copied.byteSize !== expectedSize ||
        copied.byteSize <= 0 ||
        !copiedHashValid
      ) {
        if (await isAlreadyDurableOnDisk(row.media_id)) {
          continue;
        }
        failedMediaIds.push(row.media_id);
        failureReason = copiedHashValid
          ? "Copied media byte size did not match source."
          : "Copied media content hash did not match.";
        continue;
      }
      const verifiedSize = copied.byteSize;

      if (!isStillValid()) {
        return { kind: "cancelled" };
      }

      const switched = options.getStore().updateDocumentMediaPath(
        {
          documentId: options.documentId,
          mediaId: row.media_id,
          localPath: targetPath,
          storageRoot: "document",
          byteSize: verifiedSize,
          expectedLocalPath: sourcePath,
          expectedStorageRoot: "cache",
          nowIso,
        },
        {
          releaseLeaseId: targetPathHandle.leaseId,
        },
      );
      if (switched) {
        targetPathHandle.markSqlLeaseReleased();
      }
      if (!switched) {
        if (await isAlreadyDurableOnDisk(row.media_id)) {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          continue;
        }
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        failedMediaIds.push(row.media_id);
        failureReason = "Media cache reference no longer exists.";
        continue;
      }
      targetPathEverSwitched = true;
      const switchedRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (item) => item.media_id.toLowerCase() === row.media_id.toLowerCase(),
        );
      const targetStatusAfterSwitch = await verifyLocalMediaFileStatus({
        fileBackend: options.fileBackend,
        localPath: targetPath,
        mimeType: row.mime_type,
        byteSize: verifiedSize,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      if (targetStatusAfterSwitch === "read_error") {
        const afterErrorRow = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find(
            (item) =>
              item.media_id.toLowerCase() === row.media_id.toLowerCase(),
          );
        if (
          afterErrorRow !== undefined &&
          afterErrorRow.evicted_at === null &&
          afterErrorRow.local_path !== null &&
          (afterErrorRow.local_path !== targetPath ||
            (switchedRow !== undefined &&
              afterErrorRow.revision !== switchedRow.revision))
        ) {
          if (await isAlreadyDurableOnDisk(row.media_id)) {
            if (!isStillValid()) {
              return { kind: "cancelled" };
            }
            const verifiedRow = options
              .getStore()
              .listDocumentMedia(options.documentId)
              .find(
                (item) =>
                  item.media_id.toLowerCase() === row.media_id.toLowerCase(),
              );
            targetPathCommitted = verifiedRow?.local_path === targetPath;
            migratedCount += 1;
            continue;
          }
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
        }
        targetPathCommitted = true;
        failedMediaIds.push(row.media_id);
        failureReason = "Failed to verify migrated media file on disk.";
        continue;
      }
      if (targetStatusAfterSwitch !== "verified") {
        const sourceStillValid = await isVerifiedLocalMediaFile({
          fileBackend: options.fileBackend,
          localPath: sourcePath,
          mimeType: row.mime_type,
          byteSize: expectedSize,
        });
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        let revertedToSource = false;
        if (
          switchedRow !== undefined &&
          switchedRow.local_path === targetPath &&
          switchedRow.evicted_at === null
        ) {
          if (sourceStillValid) {
            let revertedTargetSeq: number | null = null;
            revertedToSource = options.getStore().updateDocumentMediaPath(
              {
                documentId: options.documentId,
                mediaId: row.media_id,
                localPath: sourcePath,
                storageRoot: "cache",
                byteSize: expectedSize,
                expectedLocalPath: targetPath,
                expectedRevision: switchedRow.revision,
                allowDowngrade: true,
                nowIso,
              },
              {
                onQueuedPendingDelete: (queued) => {
                  if (queued.localPath === targetPath) {
                    revertedTargetSeq = queued.entrySeq;
                  }
                },
              },
            );
            if (revertedToSource && targetStatusAfterSwitch === "corrupt") {
              allowedCleanupPendingEntrySeq = revertedTargetSeq;
            }
          } else {
            const queuedDeletes = options
              .getStore()
              .markDocumentMediaMissingOnDisk(
                options.documentId,
                [
                  {
                    mediaId: row.media_id,
                    expectedLocalPath: targetPath,
                    expectedRevision: switchedRow.revision,
                  },
                ],
                nowIso,
              );
            if (targetStatusAfterSwitch === "corrupt") {
              allowedCleanupPendingEntrySeq = findQueuedDeleteSeq(
                queuedDeletes,
                targetPath,
              );
            }
          }
        }
        if (!revertedToSource && (await isAlreadyDurableOnDisk(row.media_id))) {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const repairedRow = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (item) =>
                item.media_id.toLowerCase() === row.media_id.toLowerCase(),
            );
          targetPathCommitted = repairedRow?.local_path === targetPath;
          migratedCount += 1;
          continue;
        }
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        if (!revertedToSource) {
          const recovered = await recoverVanishedMigrationRow({
            row,
            sourcePath,
            expectedSize,
            targetPath,
          });
          if (recovered.kind === "cancelled") {
            return { kind: "cancelled" };
          }
          if (recovered.kind === "durable") {
            targetPathCommitted = recovered.committedTarget;
            migratedCount += 1;
            continue;
          }
        }
        failedMediaIds.push(row.media_id);
        failureReason =
          "Migrated media file failed verification before commit.";
        continue;
      }
      const afterSwitchRow = options
        .getStore()
        .listDocumentMedia(options.documentId)
        .find(
          (item) => item.media_id.toLowerCase() === row.media_id.toLowerCase(),
        );
      if (
        afterSwitchRow === undefined ||
        afterSwitchRow.evicted_at !== null ||
        afterSwitchRow.local_path === null ||
        afterSwitchRow.storage_root !== "document"
      ) {
        failedMediaIds.push(row.media_id);
        failureReason = "Media cache reference no longer exists.";
        continue;
      }
      if (
        switchedRow !== undefined &&
        afterSwitchRow.local_path === targetPath &&
        afterSwitchRow.revision === switchedRow.revision
      ) {
        targetPathCommitted = true;
        migratedCount += 1;
        continue;
      }
      if (await isAlreadyDurableOnDisk(row.media_id)) {
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
        const liveDurableRow = options
          .getStore()
          .listDocumentMedia(options.documentId)
          .find(
            (item) =>
              item.media_id.toLowerCase() === row.media_id.toLowerCase(),
          );
        targetPathCommitted = liveDurableRow?.local_path === targetPath;
        migratedCount += 1;
        continue;
      }
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      const targetStillVerified = await isVerifiedLocalMediaFile({
        fileBackend: options.fileBackend,
        localPath: targetPath,
        mimeType: row.mime_type,
        byteSize: verifiedSize,
      });
      if (!isStillValid()) {
        return { kind: "cancelled" };
      }
      if (targetStillVerified) {
        options.getStore().updateDocumentMediaPath({
          documentId: options.documentId,
          mediaId: row.media_id,
          localPath: targetPath,
          storageRoot: "document",
          byteSize: verifiedSize,
          expectedLocalPath: afterSwitchRow.local_path,
          expectedRevision: afterSwitchRow.revision,
          nowIso,
        });
        if (await isAlreadyDurableOnDisk(row.media_id)) {
          if (!isStillValid()) {
            return { kind: "cancelled" };
          }
          const finalRow = options
            .getStore()
            .listDocumentMedia(options.documentId)
            .find(
              (item) =>
                item.media_id.toLowerCase() === row.media_id.toLowerCase(),
            );
          targetPathCommitted = finalRow?.local_path === targetPath;
          migratedCount += 1;
          continue;
        }
        if (!isStillValid()) {
          return { kind: "cancelled" };
        }
      }
      const recoveredAfterSwitch = await recoverVanishedMigrationRow({
        row,
        sourcePath,
        expectedSize,
        targetPath,
      });
      if (recoveredAfterSwitch.kind === "cancelled") {
        return { kind: "cancelled" };
      }
      if (recoveredAfterSwitch.kind === "durable") {
        targetPathCommitted = recoveredAfterSwitch.committedTarget;
        migratedCount += 1;
        continue;
      }
      failedMediaIds.push(row.media_id);
      failureReason = "Concurrent durable media target vanished before commit.";
    } catch (error) {
      if (await isAlreadyDurableOnDisk(row.media_id)) {
        continue;
      }
      failedMediaIds.push(row.media_id);
      failureReason =
        error instanceof Error ? error.message : "Failed to copy pinned media.";
    } finally {
      const shouldRequestTargetCleanup =
        (copyCompleted || options.fileBackend.atomicCopyStaging !== true) &&
        !targetPathCommitted;
      const requestedTargetMode: CleanupUnreferencedMediaMode | null =
        !shouldRequestTargetCleanup
          ? null
          : targetPathEverSwitched
            ? allowedCleanupPendingEntrySeq !== null
              ? {
                  kind: "queued_corrupt_entry",
                  expectedEntrySeq: allowedCleanupPendingEntrySeq,
                }
              : null
            : {
                kind: "uncommitted_write",
                expectedCommitSeq: targetPathBaselineCommitSeq,
              };
      const targetCleanupMode =
        targetPathHandle?.release({
          cleanupMode: requestedTargetMode,
          pathWasCommitted: targetPathEverSwitched,
        }) ?? null;
      if (targetCleanupMode !== null) {
        try {
          await cleanupUnreferencedMediaCopyInSpace({
            getStore: options.getStore,
            fileBackend: options.fileBackend,
            spaceId: options.spaceId,
            sessionUserId: options.sessionUserId,
            path: targetPath,
            cleanupMode: targetCleanupMode,
          });
        } catch {}
      }
    }
  }

  if (failedMediaIds.length > 0) {
    if (migratedCount > 0) {
      notifyMobileSpaceViewChange();
    }
    return {
      kind: "storage_error",
      migratedCount,
      failedMediaIds,
      reason: failureReason,
    };
  }
  const deletedPaths = await drainPendingMediaDeletes(
    options.getStore(),
    options.fileBackend,
    {
      isStillValid,
    },
  );
  if (!isStillValid()) {
    return { kind: "cancelled" };
  }
  if (migratedCount > 0 || deletedPaths.length > 0) {
    notifyMobileSpaceViewChange();
  }
  return { kind: "ok", migratedCount, deletedPaths };
}

export interface RecoverMediaStorageResult {
  readonly recoveredPendingPurge: boolean;
  readonly deletedPaths: readonly string[];
  readonly sweptPaths: readonly string[];
}

export async function recoverMediaStorageOnStartup(options: {
  readonly getStore: () => LocalSpaceStore;
  readonly fileBackend: MobileMediaFileBackend;
}): Promise<RecoverMediaStorageResult> {
  const startEpoch = getMobileSyncEpoch();
  if (isMobileSyncInvalidated(startEpoch)) {
    return {
      recoveredPendingPurge: false,
      deletedPaths: [],
      sweptPaths: [],
    };
  }
  flushPendingMediaWriteLeaseReleases();
  const store = options.getStore();
  if (store.isClosed?.() === true) {
    return {
      recoveredPendingPurge: false,
      deletedPaths: [],
      sweptPaths: [],
    };
  }
  const pendingPurge =
    options.fileBackend.hasPendingMediaPurge !== undefined
      ? await options.fileBackend.hasPendingMediaPurge()
      : false;
  if (isMobileSyncInvalidated(startEpoch) || store.isClosed?.() === true) {
    return {
      recoveredPendingPurge: false,
      deletedPaths: [],
      sweptPaths: [],
    };
  }
  let recoveredPendingPurge = false;
  const sweptPaths: string[] = [];
  const waitAbortController = new AbortController();
  const unsubscribeInvalidation = subscribeMobileSyncInvalidation(() => {
    waitAbortController.abort();
  });
  if (isMobileSyncInvalidated(startEpoch)) {
    waitAbortController.abort();
  }
  try {
    if (pendingPurge) {
      try {
        await store.withMediaSweepLock(
          async (snapshot) => {
            if (isMobileSyncInvalidated(startEpoch)) {
              return;
            }
            const currentSpacePendingPaths =
              snapshot.activeSpaceId === null
                ? []
                : snapshot.pendingMediaDeleteEntries
                    .filter(
                      (entry) =>
                        entry.space_id === snapshot.activeSpaceId ||
                        (entry.space_id === null &&
                          snapshot.allLiveMediaPaths.length > 0),
                    )
                    .map((entry) => entry.local_path);
            const livePaths = new Set([
              ...snapshot.allLiveMediaPaths,
              ...currentSpacePendingPaths,
              ...snapshot.activeMediaWriteLeasePaths,
              ...listActiveMediaWritePaths(),
            ]);
            if (livePaths.size === 0) {
              await options.fileBackend.purgeAllMedia();
            } else if (
              options.fileBackend.purgeUnreferencedMedia !== undefined
            ) {
              sweptPaths.push(
                ...(await options.fileBackend.purgeUnreferencedMedia(
                  livePaths,
                )),
              );
            } else if (options.fileBackend.sweepLeftoverMedia !== undefined) {
              sweptPaths.push(
                ...(await options.fileBackend.sweepLeftoverMedia(livePaths)),
              );
            } else {
              throw new Error(
                "Cannot safely recover pending media purge while live media paths exist.",
              );
            }
            if (isMobileSyncInvalidated(startEpoch)) {
              return;
            }
            await options.fileBackend.clearPendingMediaPurge?.();
            recoveredPendingPurge = true;
          },
          {
            leaseCheckOptions: getActiveMediaWriteLeaseCheckOptions(),
            waitForLock: true,
            signal: waitAbortController.signal,
          },
        );
      } catch (error) {
        if (
          isMobileSyncInvalidated(startEpoch) ||
          store.isClosed?.() === true ||
          waitAbortController.signal.aborted
        ) {
          return {
            recoveredPendingPurge,
            deletedPaths: [],
            sweptPaths,
          };
        }
        throw error;
      }
    }
    if (isMobileSyncInvalidated(startEpoch) || store.isClosed?.() === true) {
      return {
        recoveredPendingPurge,
        deletedPaths: [],
        sweptPaths,
      };
    }
    const deletedPaths = await drainPendingMediaDeletes(
      store,
      options.fileBackend,
      {
        isStillValid: () =>
          !isMobileSyncInvalidated(startEpoch) && store.isClosed?.() !== true,
        waitForLock: true,
        signal: waitAbortController.signal,
      },
    );
    if (isMobileSyncInvalidated(startEpoch) || store.isClosed?.() === true) {
      return {
        recoveredPendingPurge,
        deletedPaths,
        sweptPaths,
      };
    }
    if (
      !recoveredPendingPurge &&
      options.fileBackend.sweepLeftoverMedia !== undefined
    ) {
      const sweepLeftoverMedia = options.fileBackend.sweepLeftoverMedia;
      try {
        await store.withMediaSweepLock(
          async (snapshot) => {
            if (isMobileSyncInvalidated(startEpoch)) {
              return;
            }
            const livePaths = new Set([
              ...snapshot.allLiveMediaPaths,
              ...snapshot.pendingMediaDeletes,
              ...snapshot.activeMediaWriteLeasePaths,
              ...listActiveMediaWritePaths(),
            ]);
            sweptPaths.push(...(await sweepLeftoverMedia(livePaths)));
          },
          {
            leaseCheckOptions: getActiveMediaWriteLeaseCheckOptions(),
            waitForLock: true,
            signal: waitAbortController.signal,
          },
        );
      } catch (error) {
        if (
          isMobileSyncInvalidated(startEpoch) ||
          store.isClosed?.() === true ||
          waitAbortController.signal.aborted
        ) {
          return {
            recoveredPendingPurge,
            deletedPaths,
            sweptPaths,
          };
        }
        throw error;
      }
    }
    return {
      recoveredPendingPurge,
      deletedPaths,
      sweptPaths,
    };
  } finally {
    unsubscribeInvalidation();
  }
}

export function buildNativeReaderMediaProps(
  slots: readonly ReaderMediaSlot[],
  mediaRows: readonly LocalDocumentMediaRow[],
  options?: { readonly loading?: boolean | undefined },
): readonly NativeReaderMediaSlotProp[] {
  const byMediaId = new Map<string, LocalDocumentMediaRow>();
  for (const row of mediaRows) {
    byMediaId.set(row.media_id.toLowerCase(), row);
  }
  const isLoading = options?.loading === true;
  return slots.map((slot) => {
    const row = byMediaId.get(slot.mediaId.toLowerCase());
    if (
      row !== undefined &&
      row.local_path !== null &&
      row.evicted_at === null
    ) {
      return {
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: row.local_path,
        width: row.width,
        height: row.height,
        state: "cached",
      };
    }
    if (row !== undefined && row.evicted_at !== null) {
      return {
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: null,
        width: row.width,
        height: row.height,
        state: "evicted",
      };
    }
    return {
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: null,
      width: row?.width ?? null,
      height: row?.height ?? null,
      state: isLoading ? "loading" : "missing",
    };
  });
}

export function computeAspectPlaceholderHeight(
  width: number | null,
  height: number | null,
  containerWidth: number,
): number {
  const safeWidth = Math.max(120, containerWidth);
  if (
    width !== null &&
    height !== null &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const raw = (safeWidth * height) / width;
    return Math.round(Math.max(72, Math.min(360, raw)));
  }
  return Math.round(Math.max(72, Math.min(240, (safeWidth * 9) / 16)));
}
