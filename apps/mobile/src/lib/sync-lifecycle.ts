export class MobileSyncAbortedError extends Error {
  constructor() {
    super("Mobile sync invalidated");
    this.name = "MobileSyncAbortedError";
  }
}

export type MobileSyncInvalidationReason =
  "auth_required" | "switch_cancelled" | "wiped";

interface ActiveMobileSyncEntry {
  readonly controller: AbortController;
  currentEpoch: number;
}

let syncEpoch = 0;
let activeInvalidationCount = 0;
let activeSessionUserId: string | null | undefined;
let syncQueueTail: Promise<void> = Promise.resolve();
const activeSyncs = new Map<AbortSignal, ActiveMobileSyncEntry>();
const syncResultEpochs = new WeakMap<object, number>();
const invalidationListeners = new Set<
  (reason: MobileSyncInvalidationReason) => void
>();
const outboxEnqueuedListeners = new Set<() => void>();

function abortActiveMobileSyncControllers(keepSignal?: AbortSignal): void {
  for (const [signal, entry] of activeSyncs) {
    if (keepSignal !== undefined && signal === keepSignal) {
      continue;
    }
    entry.controller.abort();
  }
}

function advanceEpochForInvalidation(
  reason: MobileSyncInvalidationReason,
  keepSignal?: AbortSignal,
): number {
  syncEpoch += 1;
  if (keepSignal !== undefined) {
    const entry = activeSyncs.get(keepSignal);
    if (entry !== undefined) {
      entry.currentEpoch = syncEpoch;
    }
  }
  abortActiveMobileSyncControllers(keepSignal);
  emitMobileSyncInvalidation(reason);
  return syncEpoch;
}

function emitMobileSyncInvalidation(
  reason: MobileSyncInvalidationReason,
): void {
  for (const listener of invalidationListeners) {
    listener(reason);
  }
}

export function subscribeMobileSyncInvalidation(
  listener: (reason: MobileSyncInvalidationReason) => void,
): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export function subscribeMobileOutboxEnqueued(
  listener: () => void,
): () => void {
  outboxEnqueuedListeners.add(listener);
  return () => {
    outboxEnqueuedListeners.delete(listener);
  };
}

export function notifyMobileOutboxEnqueued(): void {
  for (const listener of outboxEnqueuedListeners) {
    listener();
  }
}

export function notifyMobileLocalDataCleared(): void {
  emitMobileSyncInvalidation("wiped");
}

export function notifyMobileSpaceMismatch(options?: {
  readonly keepSignal?: AbortSignal;
}): number {
  return advanceEpochForInvalidation("switch_cancelled", options?.keepSignal);
}

export function invalidateMobileSyncForAuth(options?: {
  readonly keepSignal?: AbortSignal;
}): number {
  return advanceEpochForInvalidation("auth_required", options?.keepSignal);
}

export function recordMobileSyncResultEpoch(
  result: object,
  epoch: number,
): void {
  syncResultEpochs.set(result, epoch);
}

export function getMobileSyncResultEpoch(result: object): number | undefined {
  return syncResultEpochs.get(result);
}

export function getActiveMobileSyncEpoch(
  signal: AbortSignal,
): number | undefined {
  return activeSyncs.get(signal)?.currentEpoch;
}

export function isMobileSyncSignalInvalidated(
  signal: AbortSignal,
  fallbackEpoch: number,
): boolean {
  if (activeInvalidationCount > 0 || signal.aborted) {
    return true;
  }
  const entry = activeSyncs.get(signal);
  const expectedEpoch =
    entry !== undefined ? entry.currentEpoch : fallbackEpoch;
  return expectedEpoch !== syncEpoch;
}

export function getActiveMobileSessionUserId(): string | null | undefined {
  return activeSessionUserId;
}

export function syncMobileSessionUser(userId: string | null): number {
  const normalized = userId !== null && userId.length > 0 ? userId : null;
  if (
    activeSessionUserId !== undefined &&
    activeSessionUserId !== null &&
    activeSessionUserId !== normalized
  ) {
    syncEpoch += 1;
    abortActiveMobileSyncControllers();
    emitMobileSyncInvalidation(
      normalized === null ? "wiped" : "switch_cancelled",
    );
  }
  activeSessionUserId = normalized;
  return syncEpoch;
}

export function resetMobileSessionUser(): void {
  activeSessionUserId = undefined;
}

export function getMobileSyncEpoch(): number {
  return syncEpoch;
}

export function isMobileSyncInvalidated(epoch: number): boolean {
  return activeInvalidationCount > 0 || epoch !== syncEpoch;
}

export function raceMobileSyncWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.reject(new MobileSyncAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new MobileSyncAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function serializeMobileSync<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const next = syncQueueTail.then(operation, operation);
  syncQueueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export interface CoalescedSyncScheduler {
  readonly trigger: () => Promise<void>;
  readonly cancelPending: () => void;
  readonly isRunning: () => boolean;
}

export function createCoalescedSyncScheduler(
  run: () => Promise<void>,
): CoalescedSyncScheduler {
  let activeCycle: Promise<void> | null = null;
  let pendingFollowUp = false;
  let scheduledEpoch = getMobileSyncEpoch();

  function startCycle(): Promise<void> {
    let cycle: Promise<void> | null = null;
    cycle = (async () => {
      try {
        while (true) {
          await run();
          if (!pendingFollowUp || isMobileSyncInvalidated(scheduledEpoch)) {
            pendingFollowUp = false;
            break;
          }
          pendingFollowUp = false;
        }
      } finally {
        if (activeCycle === cycle) {
          activeCycle = null;
        }
      }
    })();
    activeCycle = cycle;
    return cycle;
  }

  return {
    trigger() {
      scheduledEpoch = getMobileSyncEpoch();
      if (activeCycle !== null) {
        pendingFollowUp = true;
        return activeCycle;
      }
      pendingFollowUp = false;
      return startCycle();
    },
    cancelPending() {
      pendingFollowUp = false;
    },
    isRunning() {
      return activeCycle !== null;
    },
  };
}

export async function runWithMobileSyncAbort<T>(
  epoch: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (isMobileSyncInvalidated(epoch)) {
    throw new MobileSyncAbortedError();
  }
  const controller = new AbortController();
  activeSyncs.set(controller.signal, { controller, currentEpoch: epoch });
  try {
    if (isMobileSyncInvalidated(epoch)) {
      controller.abort();
      throw new MobileSyncAbortedError();
    }
    return await operation(controller.signal);
  } finally {
    activeSyncs.delete(controller.signal);
  }
}

export async function invalidateMobileSync(): Promise<number> {
  syncEpoch += 1;
  abortActiveMobileSyncControllers();
  notifyMobileLocalDataCleared();
  await syncQueueTail;
  return syncEpoch;
}

export async function withMobileSyncSuspended<T>(
  operation: () => Promise<T>,
): Promise<T> {
  activeInvalidationCount += 1;
  syncEpoch += 1;
  abortActiveMobileSyncControllers();
  notifyMobileLocalDataCleared();
  try {
    await syncQueueTail;
    return await operation();
  } finally {
    syncEpoch += 1;
    abortActiveMobileSyncControllers();
    activeInvalidationCount = Math.max(0, activeInvalidationCount - 1);
    notifyMobileLocalDataCleared();
  }
}
