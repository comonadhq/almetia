import { Alert } from "react-native";
import {
  dailyRecallWidget,
  resetDailyRecallWidget,
} from "../../widgets/daily-recall";
import {
  DEFAULT_MOBILE_API_URL,
  getMobileSession,
  switchMobileSpace,
} from "./auth/supabase";
import { getMobileSpaceStore, getOpenMobileSpaceStore } from "./local-db";
import {
  drainPendingMediaDeletes,
  recoverMediaStorageOnStartup,
} from "./mobile-media";
import { createExpoMediaFileBackend } from "./mobile-media-fs";
import { executeActiveMobileSpaceSync } from "./mobile-space-view";
import {
  type ActiveMobileSpaceSyncOptions,
  type ActiveMobileSpaceSyncOutcome,
  type CoalescedSyncScheduler,
  createCoalescedSyncScheduler,
} from "./mobile-sync";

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
  const outcome = await executeActiveMobileSpaceSync(
    {
      getSession: getMobileSession,
      getStore: getMobileSpaceStore,
      getOpenStore: getOpenMobileSpaceStore,
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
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
      resetWidget: resetDailyRecallWidget,
    },
    options,
  );
  const openStore = getOpenMobileSpaceStore();
  if (openStore !== null) {
    await drainPendingMediaDeletes(
      openStore,
      createExpoMediaFileBackend(),
    ).catch(() => undefined);
  }
  return outcome;
}

export async function recoverMobileMediaStorage(): Promise<void> {
  await recoverMediaStorageOnStartup({
    getStore: getMobileSpaceStore,
    fileBackend: createExpoMediaFileBackend(),
  }).catch(() => undefined);
}

export function createReconnectSyncScheduler(
  runDrain: () => Promise<void>,
): CoalescedSyncScheduler {
  return createCoalescedSyncScheduler(runDrain);
}
