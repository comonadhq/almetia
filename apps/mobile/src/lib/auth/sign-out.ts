import { type LocalSpaceStore, wipe } from "@almetia/sqlite-sync";
import type { Session } from "@supabase/supabase-js";
import { withMobileSyncSuspended } from "../sync-lifecycle";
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
  readonly store: LocalSpaceStore;
  readonly storage: MobileAuthStorage;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly unregisterBackgroundSync?: () => Promise<void>;
  readonly resetWidget?: () => Promise<void> | void;
}

export async function performMobileLocalWipe(
  params: MobileLocalWipeParams,
): Promise<void> {
  await withMobileSyncSuspended(async () => {
    try {
      wipe(params.store);
      await params.deleteLocalDatabaseFile?.();
      await params.storage.clearAll();
      await params.unregisterBackgroundSync?.();
    } finally {
      await params.resetWidget?.();
    }
  });
}

export interface MobileSignOutParams extends MobileLocalWipeParams {
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly signOutRemote?: () => Promise<void>;
  readonly onRemoteSignOutError?: (error: unknown) => void;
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

  await withMobileSyncSuspended(async () => {
    try {
      await params.signOutRemote?.();
    } catch (error) {
      params.onRemoteSignOutError?.(error);
    } finally {
      await performMobileLocalWipe(params);
    }
  });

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
      if (activeWipe === null) {
        activeWipe = params.wipeLocalData().finally(() => {
          activeWipe = null;
        });
      }
      params.onSessionChange(null);
      await activeWipe;
      return;
    }
    params.onSessionChange(nextSession);
  };
}

export interface MobileSpaceSwitchParams {
  readonly store: LocalSpaceStore;
  readonly storage?: MobileAuthStorage;
  readonly nextSpaceId: string;
  readonly clearSessionKeys?: boolean;
  readonly deleteLocalDatabaseFile?: () => Promise<void> | void;
  readonly reopenStore?: () => LocalSpaceStore;
  readonly resetWidget?: () => Promise<void> | void;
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

  try {
    wipe(params.store);
    await params.deleteLocalDatabaseFile?.();
    if (params.clearSessionKeys !== false) {
      await params.storage?.clearAll();
    }
  } finally {
    await params.resetWidget?.();
  }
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
