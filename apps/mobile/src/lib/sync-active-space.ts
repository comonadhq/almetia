import { dailyRecallWidget } from "../../widgets/daily-recall";
import {
  DEFAULT_MOBILE_API_URL,
  getMobileSession,
  switchMobileSpace,
} from "./auth/supabase";
import { getMobileSpaceStore } from "./local-db";
import {
  markMobileSpaceBlocked,
  markMobileSpaceVerified,
} from "./mobile-space-view";
import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  type MobileSyncResult,
  runActiveMobileSpaceSync,
} from "./mobile-sync";

export async function syncActiveMobileSpace(): Promise<MobileSyncResult | null> {
  const startEpoch = getMobileSyncEpoch();
  if (isMobileSyncInvalidated(startEpoch)) {
    return null;
  }
  const session = await getMobileSession();
  if (isMobileSyncInvalidated(startEpoch)) {
    return null;
  }
  const userId = session?.user.id ?? null;
  const authToken = session?.access_token ?? "";
  if (authToken.length === 0) {
    return null;
  }
  try {
    const result = await runActiveMobileSpaceSync({
      getAccessToken: async () => authToken,
      getStore: getMobileSpaceStore,
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
      switchSpace: async (nextSpaceId) => {
        const outcome = await switchMobileSpace(nextSpaceId, {
          force: true,
          clearSessionKeys: false,
        });
        if (outcome.status === "cancelled") {
          return { status: "cancelled" };
        }
        return { status: outcome.status };
      },
      updateWidget: (props) => {
        dailyRecallWidget.updateSnapshot(props);
      },
    });
    if (
      result === null ||
      result.cancelled === true ||
      isMobileSyncInvalidated(startEpoch)
    ) {
      return null;
    }
    if (result.requiresSignIn) {
      markMobileSpaceBlocked("auth_required");
      return result;
    }
    if (userId !== null && result.spaceId !== undefined) {
      markMobileSpaceVerified({
        userId,
        spaceId: result.spaceId,
        syncEpoch: startEpoch,
      });
    }
    return result;
  } catch (error) {
    if (!isMobileSyncInvalidated(startEpoch)) {
      markMobileSpaceBlocked("lookup_failed");
    }
    throw error;
  }
}
