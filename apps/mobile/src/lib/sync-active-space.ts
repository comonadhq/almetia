import { dailyRecallWidget } from "../../widgets/daily-recall";
import {
  DEFAULT_MOBILE_API_URL,
  getMobileAccessToken,
  switchMobileSpace,
} from "./auth/supabase";
import { getMobileSpaceStore } from "./local-db";
import { type MobileSyncResult, syncMobileSpace } from "./mobile-sync";

export async function syncActiveMobileSpace(): Promise<MobileSyncResult | null> {
  const authToken = await getMobileAccessToken();
  if (authToken.length === 0) {
    return null;
  }
  const result = await syncMobileSpace({
    store: getMobileSpaceStore(),
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
    authToken,
    switchSpace: async (nextSpaceId) => {
      const outcome = await switchMobileSpace(nextSpaceId, {
        force: true,
        clearSessionKeys: false,
      });
      if (outcome.status === "cancelled") {
        return { status: "cancelled" };
      }
      return {
        status: outcome.status,
        store: getMobileSpaceStore(),
      };
    },
  });
  if (!result.requiresSignIn) {
    dailyRecallWidget.updateSnapshot(result.widgetProps);
  }
  return result;
}
