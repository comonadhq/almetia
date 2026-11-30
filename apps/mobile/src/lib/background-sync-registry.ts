export const ALMETIA_BACKGROUND_SYNC_TASK = "almetia-background-sync";

export interface BackgroundSyncBackend {
  readonly isTaskRegisteredAsync: (taskName: string) => Promise<boolean>;
  readonly registerTaskAsync: (
    taskName: string,
    options: { readonly minimumInterval: number },
  ) => Promise<void>;
  readonly unregisterTaskAsync: (taskName: string) => Promise<void>;
}

export interface BackgroundSyncCoordinator {
  readonly register: (isSignedIn: boolean) => Promise<boolean>;
  readonly unregister: () => Promise<void>;
}

export function createBackgroundSyncCoordinator(
  backend: BackgroundSyncBackend,
): BackgroundSyncCoordinator {
  let registered = false;
  let inFlight: Promise<boolean> | null = null;

  async function register(isSignedIn: boolean): Promise<boolean> {
    if (!isSignedIn || registered) {
      return false;
    }
    if (inFlight !== null) {
      return inFlight;
    }
    const pending = (async () => {
      const alreadyRegistered = await backend.isTaskRegisteredAsync(
        ALMETIA_BACKGROUND_SYNC_TASK,
      );
      if (alreadyRegistered) {
        registered = true;
        return false;
      }
      await backend.registerTaskAsync(ALMETIA_BACKGROUND_SYNC_TASK, {
        minimumInterval: 15,
      });
      registered = true;
      return true;
    })();
    inFlight = pending;
    try {
      return await pending;
    } finally {
      inFlight = null;
    }
  }

  async function unregister(): Promise<void> {
    registered = false;
    inFlight = null;
    const isRegistered = await backend.isTaskRegisteredAsync(
      ALMETIA_BACKGROUND_SYNC_TASK,
    );
    if (isRegistered) {
      await backend.unregisterTaskAsync(ALMETIA_BACKGROUND_SYNC_TASK);
    }
  }

  return { register, unregister };
}

export async function bootstrapBackgroundSync(options: {
  readonly isSignedIn: boolean;
  readonly registerTask: () => Promise<boolean>;
}): Promise<boolean> {
  if (!options.isSignedIn) {
    return false;
  }
  return options.registerTask();
}
