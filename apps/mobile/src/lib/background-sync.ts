import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { dailyRecallWidget } from "../../widgets/daily-recall";
import { DEFAULT_MOBILE_API_URL, getMobileAccessToken } from "./auth/supabase";
import {
  ALMETIA_BACKGROUND_SYNC_TASK,
  createBackgroundSyncCoordinator,
} from "./background-sync-registry";
import { getMobileSpaceStore } from "./local-db";
import { syncMobileSpace } from "./mobile-sync";

export {
  ALMETIA_BACKGROUND_SYNC_TASK,
  type BackgroundSyncBackend,
  type BackgroundSyncCoordinator,
  bootstrapBackgroundSync,
  createBackgroundSyncCoordinator,
} from "./background-sync-registry";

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

const defaultCoordinator = createBackgroundSyncCoordinator({
  isTaskRegisteredAsync: (taskName) =>
    TaskManager.isTaskRegisteredAsync(taskName),
  registerTaskAsync: (taskName, options) =>
    BackgroundTask.registerTaskAsync(taskName, options),
  unregisterTaskAsync: (taskName) =>
    BackgroundTask.unregisterTaskAsync(taskName),
});

export async function register(isSignedIn = true): Promise<boolean> {
  return defaultCoordinator.register(isSignedIn);
}

export async function registerAlmetiaBackgroundSync(): Promise<void> {
  await register(true);
}

export async function unregisterAlmetiaBackgroundSync(): Promise<void> {
  await defaultCoordinator.unregister();
}
