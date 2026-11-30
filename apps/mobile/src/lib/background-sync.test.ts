import { describe, expect, test } from "bun:test";
import {
  ALMETIA_BACKGROUND_SYNC_TASK,
  type BackgroundSyncBackend,
  bootstrapBackgroundSync,
  createBackgroundSyncCoordinator,
} from "./background-sync-registry";

function createFakeBackend(initialRegistered = false): {
  readonly backend: BackgroundSyncBackend;
  readonly registerCalls: {
    readonly taskName: string;
    readonly minimumInterval: number;
  }[];
  readonly unregisterCalls: string[];
} {
  let registered = initialRegistered;
  const registerCalls: {
    readonly taskName: string;
    readonly minimumInterval: number;
  }[] = [];
  const unregisterCalls: string[] = [];

  const backend: BackgroundSyncBackend = {
    async isTaskRegisteredAsync() {
      return registered;
    },
    async registerTaskAsync(taskName, options) {
      registerCalls.push({
        taskName,
        minimumInterval: options.minimumInterval,
      });
      registered = true;
    },
    async unregisterTaskAsync(taskName) {
      unregisterCalls.push(taskName);
      registered = false;
    },
  };

  return { backend, registerCalls, unregisterCalls };
}

describe("@almetia/mobile background sync registration", () => {
  test("does not register before sign-in and registers exactly once after sign-in", async () => {
    const { backend, registerCalls, unregisterCalls } = createFakeBackend();
    const coordinator = createBackgroundSyncCoordinator(backend);

    expect(
      await bootstrapBackgroundSync({
        isSignedIn: false,
        registerTask: () => coordinator.register(false),
      }),
    ).toBe(false);
    expect(registerCalls).toEqual([]);

    const [first, second] = await Promise.all([
      bootstrapBackgroundSync({
        isSignedIn: true,
        registerTask: () => coordinator.register(true),
      }),
      bootstrapBackgroundSync({
        isSignedIn: true,
        registerTask: () => coordinator.register(true),
      }),
    ]);
    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(registerCalls).toEqual([
      { taskName: ALMETIA_BACKGROUND_SYNC_TASK, minimumInterval: 15 },
    ]);

    const third = await bootstrapBackgroundSync({
      isSignedIn: true,
      registerTask: () => coordinator.register(true),
    });
    expect(third).toBe(false);
    expect(registerCalls.length).toBe(1);

    await coordinator.unregister();
    expect(unregisterCalls).toEqual([ALMETIA_BACKGROUND_SYNC_TASK]);

    const afterReSignIn = await coordinator.register(true);
    expect(afterReSignIn).toBe(true);
    expect(registerCalls.length).toBe(2);
  });

  test("skips registration when task is already registered in OS storage", async () => {
    const { backend, registerCalls } = createFakeBackend(true);
    const coordinator = createBackgroundSyncCoordinator(backend);

    expect(await coordinator.register(true)).toBe(false);
    expect(registerCalls).toEqual([]);
  });

  test("waits for an in-flight registration and unregisters the native task when unregister runs mid-register", async () => {
    let nativeRegistered = false;
    const unregisterCalls: string[] = [];
    let releaseRegisterTask: (() => void) | null = null;
    const registerStarted = new Promise<void>((resolve) => {
      releaseRegisterTask = resolve;
    });
    let finishRegisterTask: (() => void) | null = null;

    const backend: BackgroundSyncBackend = {
      async isTaskRegisteredAsync() {
        return nativeRegistered;
      },
      async registerTaskAsync() {
        releaseRegisterTask?.();
        await new Promise<void>((resolve) => {
          finishRegisterTask = resolve;
        });
        nativeRegistered = true;
      },
      async unregisterTaskAsync(taskName) {
        unregisterCalls.push(taskName);
        nativeRegistered = false;
      },
    };

    const coordinator = createBackgroundSyncCoordinator(backend);
    const registerPromise = coordinator.register(true);
    await registerStarted;

    let unregisterResolved = false;
    const unregisterPromise = coordinator.unregister().then(() => {
      unregisterResolved = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(unregisterResolved).toBe(false);

    if (finishRegisterTask === null) {
      throw new Error("Expected deferred registerTaskAsync resolver");
    }
    const resolveRegister: () => void = finishRegisterTask;
    resolveRegister();

    const [registerResult] = await Promise.all([
      registerPromise,
      unregisterPromise,
    ]);
    expect(registerResult).toBe(false);
    expect(unregisterResolved).toBe(true);
    expect(nativeRegistered).toBe(false);
    expect(unregisterCalls).toEqual([ALMETIA_BACKGROUND_SYNC_TASK]);
  });

  test("cancels registration before native registerTaskAsync when unregister runs during isTaskRegisteredAsync", async () => {
    let nativeRegistered = false;
    let registerTaskCalls = 0;
    let finishCheck: (() => void) | null = null;
    let signalCheckStarted: (() => void) | null = null;
    const checkStarted = new Promise<void>((resolve) => {
      signalCheckStarted = resolve;
    });

    const backend: BackgroundSyncBackend = {
      async isTaskRegisteredAsync() {
        if (signalCheckStarted !== null) {
          const notify = signalCheckStarted;
          signalCheckStarted = null;
          notify();
          await new Promise<void>((resolve) => {
            finishCheck = resolve;
          });
        }
        return nativeRegistered;
      },
      async registerTaskAsync() {
        registerTaskCalls += 1;
        nativeRegistered = true;
      },
      async unregisterTaskAsync() {
        nativeRegistered = false;
      },
    };

    const coordinator = createBackgroundSyncCoordinator(backend);
    const registerPromise = coordinator.register(true);
    await checkStarted;

    const unregisterPromise = coordinator.unregister();
    if (finishCheck === null) {
      throw new Error("Expected deferred isTaskRegisteredAsync resolver");
    }
    const resolveCheck: () => void = finishCheck;
    resolveCheck();

    const [registerResult] = await Promise.all([
      registerPromise,
      unregisterPromise,
    ]);
    expect(registerResult).toBe(false);
    expect(registerTaskCalls).toBe(0);
    expect(nativeRegistered).toBe(false);
  });
});
