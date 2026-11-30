import { type LocalSpaceStore, wipe } from "@almetia/sqlite-sync";
import type { MobileAuthStorage } from "./secure-storage";

export {
  createChunkedSecureStorage,
  type MobileAuthStorage,
  type SecureStoreBackend,
} from "./secure-storage";

export interface MobileSignOutParams {
  readonly store: LocalSpaceStore;
  readonly storage: MobileAuthStorage;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly signOutRemote?: () => Promise<void>;
  readonly onRemoteSignOutError?: (error: unknown) => void;
  readonly unregisterBackgroundSync?: () => Promise<void>;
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

export async function performMobileSignOut(
  params: MobileSignOutParams,
): Promise<SignOutMobileResult> {
  const pendingCount = params.store.countPendingOutbox();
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

  try {
    await params.signOutRemote?.();
  } catch (error) {
    params.onRemoteSignOutError?.(error);
  } finally {
    wipe(params.store);
    await params.deleteLocalDatabaseFile?.();
    await params.storage.clearAll();
    await params.unregisterBackgroundSync?.();
  }

  return {
    status: "signed_out",
    discardedPendingCount: pendingCount,
    warned: pendingCount > 0,
  };
}

export interface MobileSpaceSwitchParams {
  readonly store: LocalSpaceStore;
  readonly storage: MobileAuthStorage;
  readonly nextSpaceId: string;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly reopenStore?: () => LocalSpaceStore;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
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
  const cachedSpace = params.store.resolveCachedSpace();
  switch (cachedSpace.kind) {
    case "empty":
      params.store.setActiveSpaceId(params.nextSpaceId);
      return {
        status: "unchanged",
        wiped: false,
        discardedPendingCount: 0,
        warned: false,
      };
    case "assigned":
      if (cachedSpace.spaceId === params.nextSpaceId) {
        params.store.setActiveSpaceId(params.nextSpaceId);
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

  const pendingCount = params.store.countPendingOutbox();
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

  wipe(params.store);
  await params.deleteLocalDatabaseFile?.();
  await params.storage.clearAll();
  const nextStore =
    params.reopenStore !== undefined ? params.reopenStore() : params.store;
  nextStore.setActiveSpaceId(params.nextSpaceId);

  return {
    status: "switched",
    wiped: true,
    discardedPendingCount: pendingCount,
    warned: pendingCount > 0,
  };
}
