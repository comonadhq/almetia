import { Alert } from "react-native";
import { dailyRecallWidget } from "../../widgets/daily-recall";
import {
  DEFAULT_MOBILE_API_URL,
  getMobileSession,
  switchMobileSpace,
} from "./auth/supabase";
import { getMobileSpaceStore, getOpenMobileSpaceStore } from "./local-db";
import {
  markMobileSpaceBlocked,
  markMobileSpaceVerified,
} from "./mobile-space-view";
import {
  type ActiveMobileSpaceSyncOptions,
  type ActiveMobileSpaceSyncOutcome,
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  runActiveMobileSpaceSync,
} from "./mobile-sync";
import { syncMobileSessionUser } from "./sync-lifecycle";

export function confirmPendingSpaceSwitchChanges(
  pendingCount: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      "Pending changes will be deleted",
      `${String(pendingCount)} local change(s) from another Space have not synced yet. Wipe local data and switch Spaces?`,
      [
        {
          text: "Cancel",
          style: "cancel",
          onPress: () => resolve(false),
        },
        {
          text: "Wipe and switch",
          style: "destructive",
          onPress: () => resolve(true),
        },
      ],
      {
        cancelable: true,
        onDismiss: () => resolve(false),
      },
    );
  });
}

export async function syncActiveMobileSpace(
  options?: ActiveMobileSpaceSyncOptions,
): Promise<ActiveMobileSpaceSyncOutcome> {
  const startEpoch = getMobileSyncEpoch();
  if (isMobileSyncInvalidated(startEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  const session = await getMobileSession();
  if (isMobileSyncInvalidated(startEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  const userId = session?.user.id ?? null;
  if (
    options?.expectedUserId !== undefined &&
    userId !== options.expectedUserId
  ) {
    return { ok: false, reason: "cancelled" };
  }
  const authToken = session?.access_token ?? "";
  if (authToken.length === 0) {
    return { ok: false, reason: "signed_out" };
  }
  const activeEpoch = syncMobileSessionUser(userId);
  const outcome = await runActiveMobileSpaceSync({
    getAccessToken: async () => authToken,
    getStore: getMobileSpaceStore,
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
    syncEpoch: activeEpoch,
    ...(userId !== null ? { userId } : {}),
    getCurrentSessionUserId: async () =>
      (await getMobileSession())?.user.id ?? null,
    ...(options?.confirmPendingChanges !== undefined
      ? { confirmPendingChanges: options.confirmPendingChanges }
      : {}),
    switchSpace: async (nextSpaceId, switchOptions) => {
      const switched = await switchMobileSpace(nextSpaceId, {
        clearSessionKeys: false,
        signal: switchOptions.signal,
        ...(switchOptions.confirmPendingChanges !== undefined
          ? { confirmDiscardPending: switchOptions.confirmPendingChanges }
          : {}),
      });
      if (switched.status === "cancelled") {
        return { status: "cancelled", pendingCount: switched.pendingCount };
      }
      return { status: switched.status };
    },
    updateWidget: (props) => {
      dailyRecallWidget.updateSnapshot(props);
    },
  });
  if (isMobileSyncInvalidated(activeEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  if (!outcome.ok) {
    if (outcome.reason === "pending_space_switch_confirmation") {
      getOpenMobileSpaceStore()?.clearVerifiedUserId();
      markMobileSpaceBlocked("switch_cancelled");
    }
    return outcome;
  }
  const currentSession = await getMobileSession();
  if (
    isMobileSyncInvalidated(activeEpoch) ||
    (currentSession?.user.id ?? null) !== userId
  ) {
    return { ok: false, reason: "cancelled" };
  }
  if (outcome.result.requiresSignIn) {
    const openStore = getOpenMobileSpaceStore();
    if (
      openStore !== null &&
      userId !== null &&
      openStore.getVerifiedUserId() === userId
    ) {
      openStore.clearVerifiedUserId();
    }
    markMobileSpaceBlocked("auth_required");
    return outcome;
  }
  if (userId !== null && outcome.result.spaceId !== undefined) {
    const store = getMobileSpaceStore();
    if (store.getActiveSpaceId() === outcome.result.spaceId) {
      markMobileSpaceVerified({
        userId,
        spaceId: outcome.result.spaceId,
        syncEpoch: activeEpoch,
        store,
      });
    }
  }
  return outcome;
}
