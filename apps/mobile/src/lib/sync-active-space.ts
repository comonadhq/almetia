import { dailyRecallWidget } from "../../widgets/daily-recall";
import {
  DEFAULT_MOBILE_API_URL,
  getMobileAccessToken,
  switchMobileSpace,
} from "./auth/supabase";
import { getMobileSpaceStore } from "./local-db";
import { type MobileSyncResult, runActiveMobileSpaceSync } from "./mobile-sync";

export async function syncActiveMobileSpace(): Promise<MobileSyncResult | null> {
  return runActiveMobileSpaceSync({
    getAccessToken: getMobileAccessToken,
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
}
