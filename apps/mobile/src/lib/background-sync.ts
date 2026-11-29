import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { dailyRecallWidget } from "../../widgets/daily-recall";
import { DEFAULT_MOBILE_API_URL, getMobileAccessToken } from "./auth/supabase";
import { getMobileSpaceStore } from "./local-db";
import { syncMobileSpace } from "./mobile-sync";

export const ALMETIA_BACKGROUND_SYNC_TASK = "almetia-background-sync";

TaskManager.defineTask(ALMETIA_BACKGROUND_SYNC_TASK, async () => {
  try {
    const authToken = await getMobileAccessToken();
    if (authToken.length === 0) {
      return BackgroundTask.BackgroundTaskResult.Success;
    }
    const result = await syncMobileSpace({
      store: getMobileSpaceStore(),
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
      authToken,
    });
    dailyRecallWidget.updateSnapshot(result.widgetProps);
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export async function registerAlmetiaBackgroundSync(): Promise<void> {
  await BackgroundTask.registerTaskAsync(ALMETIA_BACKGROUND_SYNC_TASK, {
    minimumInterval: 15,
  });
}
