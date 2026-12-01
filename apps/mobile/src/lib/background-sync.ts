import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { getMobileSession } from "./auth/supabase";
import {
  ALMETIA_BACKGROUND_SYNC_TASK,
  createBackgroundSyncCoordinator,
} from "./background-sync-registry";
import { getMobileSpaceStore } from "./local-db";
import { resolveAuthorizedMobileSpaceId } from "./mobile-space-view";
import { drainPendingAppGroupShares } from "./mobile-sync";
import { syncActiveMobileSpace } from "./sync-active-space";

export {
  ALMETIA_BACKGROUND_SYNC_TASK,
  type BackgroundSyncBackend,
  type BackgroundSyncCoordinator,
  bootstrapBackgroundSync,
  createBackgroundSyncCoordinator,
} from "./background-sync-registry";

TaskManager.defineTask(ALMETIA_BACKGROUND_SYNC_TASK, async () => {
  try {
    await syncActiveMobileSpace();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    const session = await getMobileSession().catch(() => null);
    const sessionUserId = session?.user.id ?? null;
    if (sessionUserId !== null) {
      const store = getMobileSpaceStore();
      const authorizedSpaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId,
        getStore: () => store,
      });
      if (authorizedSpaceId !== null) {
        await drainPendingAppGroupShares({
          store,
          authorizedSpaceId,
          sessionUserId,
        }).catch(() => undefined);
      }
    }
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
