import type {
  LocalMediaWriteLockTx,
  LocalSpaceStore,
} from "@almetia/sqlite-sync";
import type { Session } from "@supabase/supabase-js";
import {
  type AppGroupFileBackend,
  clearProjectsSnapshot,
  countPendingAppGroupCaptures,
  countPendingOutboxAndAppGroup,
  wipeAppGroupQueue,
} from "../share-queue";
import {
  MobileSyncAbortedError,
  notifyMobileLocalDataCleared,
  notifyMobileSpaceMismatch,
  raceMobileSyncWithAbort,
  syncMobileSessionUser,
  withMobileSyncSuspended,
} from "../sync-lifecycle";
import type { MobileAuthStorage } from "./secure-storage";

export {
  createChunkedSecureStorage,
  deriveSupabaseAuthKeys,
  deriveSupabaseStorageKey,
  type MobileAuthStorage,
  type SecureStoreBackend,
} from "./secure-storage";

export interface SupabaseSignOutClient {
  readonly signOut: (options?: {
    readonly scope?: "global" | "local" | "others";
  }) => Promise<{ readonly error: { readonly message: string } | null }>;
}

export async function revokeSupabaseSessionWithLocalFallback(
  auth: SupabaseSignOutClient,
): Promise<void> {
  try {
    const { error } = await auth.signOut();
    if (error === null) {
      return;
    }
  } catch {
    await auth.signOut({ scope: "local" });
    return;
  }
  await auth.signOut({ scope: "local" });
}

export interface MobileLocalWipeParams {
  readonly store?: LocalSpaceStore | null;
  readonly getStore?: () => LocalSpaceStore | null;
  readonly storage: MobileAuthStorage;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly purgeLocalMedia?: () => Promise<void> | void;
  readonly markPendingMediaPurge?: () => Promise<void> | void;
  readonly clearPendingMediaPurge?: () => Promise<void> | void;
  readonly unregisterBackgroundSync?: () => Promise<void>;
  readonly resetWidget?: () => Promise<void> | void;
  readonly clearShareKeys?: () => Promise<void> | void;
  readonly wipeAppGroup?: () => Promise<boolean | void> | boolean | void;
}

async function runAppGroupWipe(
  wipeAppGroup: (() => Promise<boolean | void> | boolean | void) | undefined,
): Promise<void> {
  const wiped =
    wipeAppGroup !== undefined
      ? await wipeAppGroup()
      : await wipeAppGroupQueue();
  if (wiped === false) {
    throw new Error("Failed to wipe pending shared capture queue.");
  }
}

function resolveWipeStore(
  params: Pick<MobileLocalWipeParams, "store" | "getStore">,
): LocalSpaceStore | null {
  if (params.getStore !== undefined) {
    return params.getStore();
  }
  return params.store ?? null;
}

export async function performMobileLocalWipe(
  params: MobileLocalWipeParams,
): Promise<void> {
  await withMobileSyncSuspended(async () => {
    try {
      let markerWritten = false;
      let markerError: unknown = null;
      const writeMarker = async (): Promise<void> => {
        if (params.markPendingMediaPurge === undefined) {
          return;
        }
        try {
          await params.markPendingMediaPurge();
          markerWritten = true;
        } catch (error) {
          markerError = error;
        }
      };
      const store = resolveWipeStore(params);
      if (store !== null) {
        await store.withMediaWriteLock(
          async (tx) => {
            await writeMarker();
            tx.wipe();
          },
          { waitForLock: true },
        );
      } else {
        await writeMarker();
      }
      await params.deleteLocalDatabaseFile?.();
      let mediaPurgeError: unknown = null;
      if (params.purgeLocalMedia !== undefined) {
        try {
          await params.purgeLocalMedia();
        } catch (error) {
          mediaPurgeError = error;
        }
      }
      if (mediaPurgeError === null && markerWritten) {
        await params.clearPendingMediaPurge?.();
      }
      await params.storage.clearAll();
      await params.unregisterBackgroundSync?.();
      if (mediaPurgeError !== null && !markerWritten) {
        throw mediaPurgeError;
      }
      if (markerError !== null && params.purgeLocalMedia === undefined) {
        throw markerError;
      }
    } finally {
      try {
        await params.resetWidget?.();
      } finally {
        try {
          await params.clearShareKeys?.();
        } finally {
          await runAppGroupWipe(params.wipeAppGroup);
        }
      }
    }
  });
}

export async function recoverPendingMobileMediaPurge(params: {
  readonly hasPendingMediaPurge: () => Promise<boolean> | boolean;
  readonly purgeLocalMedia: () => Promise<void> | void;
  readonly clearPendingMediaPurge: () => Promise<void> | void;
}): Promise<boolean> {
  if (!(await params.hasPendingMediaPurge())) {
    return false;
  }
  await params.purgeLocalMedia();
  await params.clearPendingMediaPurge();
  return true;
}

export interface MobileSignOutParams extends MobileLocalWipeParams {
  readonly getPendingCount?: () => Promise<number> | number;
  readonly getPendingAppGroupCount?: () => Promise<number> | number;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly signOutRemote?: () => Promise<void>;
  readonly onRemoteSignOutError?: (error: unknown) => void;
  readonly onExecutionStart?: () => void;
  readonly onExecutionEnd?: () => void;
}

export type SignOutMobileResult =
  | {
      readonly status: "signed_out";
      readonly discardedPendingCount: number;
      readonly warned: boolean;
    }
  | {
      readonly status: "cancelled";
      readonly pendingCount: number;
      readonly warned: true;
    };

async function resolveSignOutPendingCount(
  params: Pick<
    MobileSignOutParams,
    "store" | "getStore" | "getPendingCount" | "getPendingAppGroupCount"
  >,
): Promise<number> {
  if (
    params.getPendingCount === undefined &&
    params.getPendingAppGroupCount === undefined
  ) {
    return countPendingOutboxAndAppGroup(resolveWipeStore(params));
  }
  const appGroupPendingCount =
    params.getPendingAppGroupCount !== undefined
      ? await params.getPendingAppGroupCount()
      : await countPendingAppGroupCaptures();
  const outboxPendingCount =
    params.getPendingCount !== undefined
      ? await params.getPendingCount()
      : (resolveWipeStore(params)?.countPendingOutbox() ?? 0);
  return outboxPendingCount + appGroupPendingCount;
}

export async function performMobileSignOut(
  params: MobileSignOutParams,
): Promise<SignOutMobileResult> {
  const pendingCount = await resolveSignOutPendingCount(params);
  if (pendingCount > 0 && params.force !== true) {
    const confirmed =
      params.confirmDiscardPending !== undefined
        ? await params.confirmDiscardPending(pendingCount)
        : false;
    if (!confirmed) {
      return {
        status: "cancelled",
        pendingCount,
        warned: true,
      };
    }
  }

  params.onExecutionStart?.();
  try {
    await withMobileSyncSuspended(async () => {
      try {
        await params.signOutRemote?.();
      } catch (error) {
        params.onRemoteSignOutError?.(error);
      } finally {
        await performMobileLocalWipe(params);
      }
    });
  } finally {
    params.onExecutionEnd?.();
  }

  return {
    status: "signed_out",
    discardedPendingCount: pendingCount,
    warned: pendingCount > 0,
  };
}

export interface AuthStateChangeHandlerParams {
  readonly onSessionChange: (session: Session | null) => void;
  readonly wipeLocalData: () => Promise<void>;
  readonly isSignOutInFlight?: () => boolean;
}

export function createAuthStateChangeHandler(
  params: AuthStateChangeHandlerParams,
): (event: string, nextSession: Session | null) => Promise<void> {
  let activeWipe: Promise<void> | null = null;
  return async (event, nextSession) => {
    if (event === "SIGNED_OUT" && params.isSignOutInFlight?.() !== true) {
      syncMobileSessionUser(null);
      if (activeWipe === null) {
        activeWipe = params.wipeLocalData().finally(() => {
          activeWipe = null;
        });
      }
      params.onSessionChange(null);
      await activeWipe;
      return;
    }
    syncMobileSessionUser(nextSession?.user.id ?? null);
    params.onSessionChange(nextSession);
  };
}

export interface MobileSignOutCoordinator {
  readonly isSignOutInFlight: () => boolean;
  readonly signOut: (
    params: Omit<MobileSignOutParams, "onExecutionStart" | "onExecutionEnd">,
  ) => Promise<SignOutMobileResult>;
  readonly createAuthStateChangeHandler: (
    params: Omit<AuthStateChangeHandlerParams, "isSignOutInFlight">,
  ) => (event: string, nextSession: Session | null) => Promise<void>;
}

export function createMobileSignOutCoordinator(): MobileSignOutCoordinator {
  let activeExecutionCount = 0;
  const isSignOutInFlight = () => activeExecutionCount > 0;

  return {
    isSignOutInFlight,
    signOut(params) {
      return performMobileSignOut({
        ...params,
        onExecutionStart: () => {
          activeExecutionCount += 1;
        },
        onExecutionEnd: () => {
          activeExecutionCount = Math.max(0, activeExecutionCount - 1);
        },
      });
    },
    createAuthStateChangeHandler(params) {
      return createAuthStateChangeHandler({
        ...params,
        isSignOutInFlight,
      });
    },
  };
}

export interface MobileSpaceSwitchParams {
  readonly store: LocalSpaceStore;
  readonly storage?: MobileAuthStorage;
  readonly nextSpaceId: string;
  readonly clearSessionKeys?: boolean;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly purgeLocalMedia?: () => Promise<void> | void;
  readonly markPendingMediaPurge?: () => Promise<void> | void;
  readonly clearPendingMediaPurge?: () => Promise<void> | void;
  readonly reopenStore?: () => LocalSpaceStore;
  readonly resetWidget?: () => Promise<void> | void;
  readonly clearShareKeys?: () => Promise<void> | void;
  readonly clearProjectsSnapshot?: () =>
    Promise<boolean | void> | boolean | void;
  readonly appGroupBackend?: AppGroupFileBackend | null;
  readonly getPendingAppGroupCount?: () => Promise<number> | number;
  readonly wipeAppGroup?: () => Promise<boolean | void> | boolean | void;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export type MobileSpaceSwitchResult =
  | {
      readonly status: "switched";
      readonly wiped: true;
      readonly discardedPendingCount: number;
      readonly warned: boolean;
    }
  | {
      readonly status: "unchanged";
      readonly wiped: false;
      readonly discardedPendingCount: 0;
      readonly warned: false;
    }
  | {
      readonly status: "cancelled";
      readonly pendingCount: number;
      readonly warned: true;
    };

export async function performMobileSpaceSwitch(
  params: MobileSpaceSwitchParams,
): Promise<MobileSpaceSwitchResult> {
  const runLockedWrite = async <T>(
    operation: (tx: LocalMediaWriteLockTx) => Promise<T> | T,
  ): Promise<T> => {
    if (params.signal?.aborted) {
      throw new MobileSyncAbortedError();
    }
    const locked = params.store.withMediaWriteLock(
      async (tx) => {
        if (params.signal?.aborted) {
          throw new MobileSyncAbortedError();
        }
        return await operation(tx);
      },
      {
        waitForLock: true,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      },
    );
    if (params.signal !== undefined) {
      void locked.catch(() => undefined);
      try {
        return await raceMobileSyncWithAbort(locked, params.signal);
      } catch (error) {
        if (params.signal.aborted) {
          throw new MobileSyncAbortedError();
        }
        throw error;
      }
    }
    return await locked;
  };

  const cachedSpace = await runLockedWrite((tx) => {
    const resolved = tx.resolveCachedSpace();
    switch (resolved.kind) {
      case "assigned":
        if (resolved.spaceId === params.nextSpaceId) {
          tx.setActiveSpaceId(params.nextSpaceId);
        } else {
          tx.clearVerifiedUserId();
        }
        break;
      case "ambiguous":
      case "unowned_data":
        tx.clearVerifiedUserId();
        break;
      case "empty":
        break;
      default: {
        const unhandled: never = resolved;
        return unhandled;
      }
    }
    return resolved;
  });
  switch (cachedSpace.kind) {
    case "empty": {
      const emptyAppGroupPromise =
        params.getPendingAppGroupCount !== undefined
          ? Promise.resolve(params.getPendingAppGroupCount())
          : countPendingAppGroupCaptures(params.appGroupBackend);
      const emptyAppGroupPending =
        params.signal !== undefined
          ? await raceMobileSyncWithAbort(emptyAppGroupPromise, params.signal)
          : await emptyAppGroupPromise;
      if (params.signal?.aborted) {
        throw new MobileSyncAbortedError();
      }
      if (emptyAppGroupPending === 0) {
        await runLockedWrite((tx) => {
          tx.setActiveSpaceId(params.nextSpaceId);
        });
        return {
          status: "unchanged",
          wiped: false,
          discardedPendingCount: 0,
          warned: false,
        };
      }
      await runLockedWrite((tx) => {
        tx.clearVerifiedUserId();
      });
      break;
    }
    case "assigned":
      if (cachedSpace.spaceId === params.nextSpaceId) {
        return {
          status: "unchanged",
          wiped: false,
          discardedPendingCount: 0,
          warned: false,
        };
      }
      break;
    case "ambiguous":
    case "unowned_data":
      break;
    default: {
      const unhandled: never = cachedSpace;
      return unhandled;
    }
  }

  notifyMobileSpaceMismatch(
    params.signal !== undefined ? { keepSignal: params.signal } : undefined,
  );
  try {
    await params.resetWidget?.();
  } finally {
    if (params.clearProjectsSnapshot !== undefined) {
      await params.clearProjectsSnapshot();
    } else {
      await clearProjectsSnapshot();
    }
  }

  const pendingCountPromise =
    params.getPendingAppGroupCount === undefined
      ? countPendingOutboxAndAppGroup(params.store, params.appGroupBackend)
      : Promise.resolve(params.getPendingAppGroupCount()).then(
          (appGroupPendingCount) =>
            appGroupPendingCount + params.store.countPendingOutbox(),
        );
  const pendingCount =
    params.signal !== undefined
      ? await raceMobileSyncWithAbort(pendingCountPromise, params.signal)
      : await pendingCountPromise;
  if (params.signal?.aborted) {
    throw new MobileSyncAbortedError();
  }
  if (pendingCount > 0 && params.force !== true) {
    if (params.signal?.aborted) {
      throw new MobileSyncAbortedError();
    }
    let confirmed = false;
    if (params.confirmDiscardPending !== undefined) {
      const confirmationPromise = Promise.resolve(
        params.confirmDiscardPending(pendingCount),
      );
      confirmed =
        params.signal !== undefined
          ? await raceMobileSyncWithAbort(confirmationPromise, params.signal)
          : await confirmationPromise;
    }
    if (params.signal?.aborted) {
      throw new MobileSyncAbortedError();
    }
    if (!confirmed) {
      return {
        status: "cancelled",
        pendingCount,
        warned: true,
      };
    }
  }

  if (params.signal?.aborted) {
    throw new MobileSyncAbortedError();
  }

  let startedWipe = false;
  try {
    let markerWritten = false;
    let markerError: unknown = null;
    await runLockedWrite(async (tx) => {
      if (params.signal?.aborted) {
        throw new MobileSyncAbortedError();
      }
      if (params.markPendingMediaPurge !== undefined) {
        try {
          const markPromise = Promise.resolve().then(() =>
            params.markPendingMediaPurge?.(),
          );
          if (params.signal !== undefined) {
            await raceMobileSyncWithAbort(markPromise, params.signal);
          } else {
            await markPromise;
          }
          markerWritten = true;
        } catch (error) {
          if (error instanceof MobileSyncAbortedError) {
            throw error;
          }
          markerError = error;
        }
      }
      if (params.signal?.aborted) {
        throw new MobileSyncAbortedError();
      }
      startedWipe = true;
      tx.wipe();
    });
    await params.deleteLocalDatabaseFile?.();
    let mediaPurgeError: unknown = null;
    if (params.purgeLocalMedia !== undefined) {
      try {
        await params.purgeLocalMedia();
      } catch (error) {
        mediaPurgeError = error;
      }
    }
    if (mediaPurgeError === null && markerWritten) {
      await params.clearPendingMediaPurge?.();
    }
    if (params.clearSessionKeys !== false) {
      await params.storage?.clearAll();
    }
    if (mediaPurgeError !== null && !markerWritten) {
      throw mediaPurgeError;
    }
    if (markerError !== null && params.purgeLocalMedia === undefined) {
      throw markerError;
    }
  } finally {
    if (startedWipe) {
      try {
        await params.clearShareKeys?.();
      } finally {
        try {
          await runAppGroupWipe(params.wipeAppGroup);
        } finally {
          notifyMobileLocalDataCleared();
        }
      }
    }
  }
  const nextStore =
    params.reopenStore !== undefined ? params.reopenStore() : params.store;
  await nextStore.withMediaWriteLock(
    (tx) => {
      tx.setActiveSpaceId(params.nextSpaceId);
    },
    { waitForLock: true },
  );

  return {
    status: "switched",
    wiped: true,
    discardedPendingCount: pendingCount,
    warned: pendingCount > 0,
  };
}
