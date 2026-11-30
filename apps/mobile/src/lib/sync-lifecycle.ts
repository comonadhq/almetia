export class MobileSyncAbortedError extends Error {
  constructor() {
    super("Mobile sync invalidated");
    this.name = "MobileSyncAbortedError";
  }
}

let syncEpoch = 0;
let activeInvalidationCount = 0;
let syncQueueTail: Promise<void> = Promise.resolve();
const activeControllers = new Set<AbortController>();
const invalidationListeners = new Set<() => void>();

function abortActiveMobileSyncControllers(): void {
  for (const controller of activeControllers) {
    controller.abort();
  }
}

export function subscribeMobileSyncInvalidation(
  listener: () => void,
): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export function notifyMobileLocalDataCleared(): void {
  for (const listener of invalidationListeners) {
    listener();
  }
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

export async function runWithMobileSyncAbort<T>(
  epoch: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (isMobileSyncInvalidated(epoch)) {
    throw new MobileSyncAbortedError();
  }
  const controller = new AbortController();
  activeControllers.add(controller);
  try {
    if (isMobileSyncInvalidated(epoch)) {
      controller.abort();
      throw new MobileSyncAbortedError();
    }
    return await operation(controller.signal);
  } finally {
    activeControllers.delete(controller);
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
