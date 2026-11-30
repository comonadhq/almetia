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
});
