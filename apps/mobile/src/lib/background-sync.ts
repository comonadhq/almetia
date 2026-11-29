import * as BackgroundTask from "expo-background-task";
import * as SecureStore from "expo-secure-store";
import * as TaskManager from "expo-task-manager";
import { dailyRecallWidget } from "../../widgets/daily-recall";
import { getMobileSpaceStore } from "./local-db";
import { syncMobileSpace } from "./mobile-sync";

export const ALMETIA_BACKGROUND_SYNC_TASK = "almetia-background-sync";
const TOKEN_KEY = "almetia_api_token";

TaskManager.defineTask(ALMETIA_BACKGROUND_SYNC_TASK, async () => {
  try {
    const authToken = await SecureStore.getItemAsync(TOKEN_KEY);
    if (authToken === null || authToken.length === 0) {
      return BackgroundTask.BackgroundTaskResult.Success;
    }
    const apiBaseUrl =
      process.env.EXPO_PUBLIC_API_URL ?? "http://127.0.0.1:3602";
    const result = await syncMobileSpace({
      store: getMobileSpaceStore(),
      apiBaseUrl,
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
