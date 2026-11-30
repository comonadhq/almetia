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
  let generation = 0;
  let inFlightRegister: Promise<boolean> | null = null;
  let inFlightUnregister: Promise<void> | null = null;

  async function register(isSignedIn: boolean): Promise<boolean> {
    if (!isSignedIn) {
      return false;
    }
    const myGen = generation;
    while (inFlightUnregister !== null) {
      await inFlightUnregister.catch(() => undefined);
    }
    if (myGen !== generation || registered) {
      return false;
    }
    if (inFlightRegister !== null) {
      return inFlightRegister;
    }
    const pending = (async (): Promise<boolean> => {
      const alreadyRegistered = await backend.isTaskRegisteredAsync(
        ALMETIA_BACKGROUND_SYNC_TASK,
      );
      if (myGen !== generation) {
        return false;
      }
      if (alreadyRegistered) {
        registered = true;
        return false;
      }
      await backend.registerTaskAsync(ALMETIA_BACKGROUND_SYNC_TASK, {
        minimumInterval: 15,
      });
      if (myGen !== generation) {
        return false;
      }
      registered = true;
      return true;
    })();
    inFlightRegister = pending;
    try {
      return await pending;
    } finally {
      if (inFlightRegister === pending) {
        inFlightRegister = null;
      }
    }
  }

  async function unregister(): Promise<void> {
    generation += 1;
    registered = false;
    const prevRegister = inFlightRegister;
    const prevUnregister = inFlightUnregister;
    const pending = (async (): Promise<void> => {
      if (prevRegister !== null) {
        await prevRegister.catch(() => undefined);
      }
      if (prevUnregister !== null) {
        await prevUnregister.catch(() => undefined);
      }
      const isRegistered = await backend.isTaskRegisteredAsync(
        ALMETIA_BACKGROUND_SYNC_TASK,
      );
      if (isRegistered) {
        await backend.unregisterTaskAsync(ALMETIA_BACKGROUND_SYNC_TASK);
      }
    })();
    inFlightUnregister = pending;
    try {
      await pending;
    } finally {
      if (inFlightUnregister === pending) {
        inFlightUnregister = null;
      }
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
