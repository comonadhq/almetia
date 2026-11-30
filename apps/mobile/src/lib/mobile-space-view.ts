import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import {
  type FailedOutboxEntry,
  listFailedOutboxEntries,
} from "./failed-outbox";
import type { ActiveMobileSpaceSyncOutcome } from "./mobile-sync";
import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  subscribeMobileSyncInvalidation,
} from "./sync-lifecycle";

export type MobileSpaceBlockReason =
  "auth_required" | "lookup_failed" | "switch_cancelled" | "wiped";

export type MobileSpaceVerificationState =
  | { readonly status: "idle" }
  | {
      readonly status: "verified";
      readonly userId: string;
      readonly spaceId: string;
      readonly syncEpoch: number;
    }
  | {
      readonly status: "blocked";
      readonly reason: MobileSpaceBlockReason;
      readonly syncEpoch: number;
    };

export interface LibraryDocumentRow {
  readonly id: string;
  readonly title: string;
  readonly author: string | null;
  readonly reading_status: string;
  readonly brain_status: string;
}

export interface LibraryViewSnapshot {
  readonly docs: readonly LibraryDocumentRow[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export interface LibraryRefreshOutcome extends LibraryViewSnapshot {
  readonly syncError: string | null;
  readonly verified: boolean;
}

export interface RecallDueCardRow {
  readonly id: string;
  readonly front: string;
  readonly back: string | null;
  readonly document_title: string | null;
}

let verificationState: MobileSpaceVerificationState = { status: "idle" };
const viewListeners = new Set<() => void>();

function emitMobileSpaceViewChange(): void {
  for (const listener of viewListeners) {
    listener();
  }
}

subscribeMobileSyncInvalidation(() => {
  verificationState = {
    status: "blocked",
    reason: "wiped",
    syncEpoch: getMobileSyncEpoch(),
  };
  emitMobileSpaceViewChange();
});

export function getMobileSpaceVerificationState(): MobileSpaceVerificationState {
  return verificationState;
}

export function subscribeMobileSpaceView(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => {
    viewListeners.delete(listener);
  };
}

export function isTrustedOfflineCache(
  store: LocalSpaceStore,
  sessionUserId: string | null,
): boolean {
  if (sessionUserId === null || sessionUserId.length === 0) {
    return false;
  }
  const activeSpaceId = store.getActiveSpaceId();
  if (activeSpaceId === null || activeSpaceId.length === 0) {
    return false;
  }
  return store.getVerifiedUserId() === sessionUserId;
}

function revokeVerifiedSpaceOwner(
  store: LocalSpaceStore,
  sessionUserId: string | null,
): void {
  if (
    sessionUserId !== null &&
    sessionUserId.length > 0 &&
    store.getVerifiedUserId() === sessionUserId
  ) {
    store.clearVerifiedUserId();
  }
}

export function markMobileSpaceVerified(params: {
  readonly userId: string;
  readonly spaceId: string;
  readonly syncEpoch: number;
  readonly store?: LocalSpaceStore;
}): void {
  if (isMobileSyncInvalidated(params.syncEpoch)) {
    return;
  }
  params.store?.setActiveSpaceOwner(params.spaceId, params.userId);
  verificationState = {
    status: "verified",
    userId: params.userId,
    spaceId: params.spaceId,
    syncEpoch: params.syncEpoch,
  };
  emitMobileSpaceViewChange();
}

export function markMobileSpaceBlocked(reason: MobileSpaceBlockReason): void {
  verificationState = {
    status: "blocked",
    reason,
    syncEpoch: getMobileSyncEpoch(),
  };
  emitMobileSpaceViewChange();
}

export function resetMobileSpaceVerificationState(): void {
  verificationState = { status: "idle" };
  emitMobileSpaceViewChange();
}

export function resolveAuthorizedMobileSpaceId(params: {
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): string | null {
  if (params.sessionUserId === null || params.sessionUserId.length === 0) {
    return null;
  }
  if (
    params.previousUserId !== undefined &&
    params.previousUserId !== null &&
    params.previousUserId !== params.sessionUserId
  ) {
    return null;
  }
  const verification = params.verification ?? verificationState;
  const epoch = params.currentSyncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return null;
  }
  switch (verification.status) {
    case "blocked":
      return null;
    case "verified": {
      if (
        verification.userId !== params.sessionUserId ||
        verification.syncEpoch !== epoch
      ) {
        return null;
      }
      const store = params.getStore();
      if (
        !isTrustedOfflineCache(store, params.sessionUserId) ||
        store.getActiveSpaceId() !== verification.spaceId
      ) {
        return null;
      }
      return verification.spaceId;
    }
    case "idle": {
      const store = params.getStore();
      if (!isTrustedOfflineCache(store, params.sessionUserId)) {
        return null;
      }
      return store.getActiveSpaceId();
    }
    default: {
      const unhandled: never = verification;
      return unhandled;
    }
  }
}

export function readVerifiedLibraryView(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): LibraryViewSnapshot {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= params.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return { docs: [], failedItems: [] };
  }
  const store = getStoreOnce();
  return {
    docs: store.listDocuments(),
    failedItems: listFailedOutboxEntries(store, spaceId),
  };
}

export async function refreshLibraryView(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly sync: () => Promise<ActiveMobileSpaceSyncOutcome>;
}): Promise<LibraryRefreshOutcome> {
  if (params.sessionUserId === null) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  const startEpoch = getMobileSyncEpoch();
  let outcome: ActiveMobileSpaceSyncOutcome;
  try {
    outcome = await params.sync();
  } catch (err) {
    if (isMobileSyncInvalidated(startEpoch)) {
      return { docs: [], failedItems: [], syncError: null, verified: false };
    }
    const syncError = err instanceof Error ? err.message : "Sync failed";
    let cachedStore: LocalSpaceStore | undefined;
    const getStoreOnce = (): LocalSpaceStore => {
      cachedStore ??= params.getStore();
      return cachedStore;
    };
    const trustedSpaceId = resolveAuthorizedMobileSpaceId({
      sessionUserId: params.sessionUserId,
      getStore: getStoreOnce,
      currentSyncEpoch: startEpoch,
    });
    if (trustedSpaceId !== null) {
      const store = getStoreOnce();
      return {
        docs: store.listDocuments(),
        failedItems: listFailedOutboxEntries(store, trustedSpaceId),
        syncError,
        verified: true,
      };
    }
    return {
      docs: [],
      failedItems: [],
      syncError,
      verified: false,
    };
  }
  if (isMobileSyncInvalidated(startEpoch)) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  if (!outcome.ok) {
    switch (outcome.reason) {
      case "pending_space_switch_confirmation":
        markMobileSpaceBlocked("switch_cancelled");
        return {
          docs: [],
          failedItems: [],
          syncError: `Space switch cancelled. Pull to refresh to confirm wiping ${String(outcome.pendingCount)} pending change(s).`,
          verified: false,
        };
      case "signed_out":
      case "cancelled":
        return { docs: [], failedItems: [], syncError: null, verified: false };
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }
  const result = outcome.result;
  if (result.cancelled === true) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  if (result.requiresSignIn) {
    revokeVerifiedSpaceOwner(params.getStore(), params.sessionUserId);
    markMobileSpaceBlocked("auth_required");
    return {
      docs: [],
      failedItems: [],
      syncError: "Sign in to sync your Space.",
      verified: false,
    };
  }
  const store = params.getStore();
  const activeSpaceId = store.getActiveSpaceId();
  const spaceId = result.spaceId ?? activeSpaceId;
  if (
    spaceId === null ||
    spaceId.length === 0 ||
    (result.spaceId !== undefined &&
      activeSpaceId !== null &&
      activeSpaceId !== result.spaceId) ||
    isMobileSyncInvalidated(startEpoch)
  ) {
    revokeVerifiedSpaceOwner(store, params.sessionUserId);
    markMobileSpaceBlocked("lookup_failed");
    return {
      docs: [],
      failedItems: [],
      syncError: "Could not verify active Space.",
      verified: false,
    };
  }
  markMobileSpaceVerified({
    userId: params.sessionUserId,
    spaceId,
    syncEpoch: startEpoch,
    store,
  });
  const snapshot = readVerifiedLibraryView({
    sessionUserId: params.sessionUserId,
    getStore: () => store,
  });
  return {
    docs: snapshot.docs,
    failedItems: snapshot.failedItems,
    syncError: null,
    verified: true,
  };
}

export function readAuthorizedRecallCards(params: {
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): readonly RecallDueCardRow[] {
  let cachedStore: LocalSpaceStore | undefined;
  const getStoreOnce = (): LocalSpaceStore => {
    cachedStore ??= params.getStore();
    return cachedStore;
  };
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    ...(params.previousUserId !== undefined
      ? { previousUserId: params.previousUserId }
      : {}),
    getStore: getStoreOnce,
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.currentSyncEpoch !== undefined
      ? { currentSyncEpoch: params.currentSyncEpoch }
      : {}),
  });
  if (spaceId === null) {
    return [];
  }
  return getStoreOnce().listDueRecallCards(
    params.nowIso ?? new Date().toISOString(),
    params.limit ?? 15,
  );
}
