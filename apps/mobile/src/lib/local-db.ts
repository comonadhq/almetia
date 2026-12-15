import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  wrapExpoSqlite,
} from "@almetia/sqlite-sync/mobile";
import { deleteDatabaseSync, openDatabaseSync } from "expo-sqlite";
import Storage from "expo-sqlite/kv-store";
import {
  clearShareKeyNamespace,
  createPrefixedShareKeyStore,
  type ShareKeyStore,
} from "./share-intent-guard";
import { notifyMobileLocalDataCleared } from "./sync-lifecycle";

export const MOBILE_SQLITE_DB_NAME = "almetia-mobile.db";

let singletonStore: LocalSpaceStore | null = null;
let activeDatabaseDelete: Promise<void> | null = null;

export function getMobileSpaceStore(): LocalSpaceStore {
  if (singletonStore !== null) {
    if (activeDatabaseDelete !== null || singletonStore.isClosed?.() !== true) {
      return singletonStore;
    }
    singletonStore = null;
  }
  const db = openDatabaseSync(MOBILE_SQLITE_DB_NAME);
  const driver = wrapExpoSqlite(db);
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  singletonStore = store;
  return singletonStore;
}

export function getOpenMobileSpaceStore(): LocalSpaceStore | null {
  if (singletonStore === null || singletonStore.isClosed?.() === true) {
    return null;
  }
  return singletonStore;
}

export function deleteMobileSpaceDatabase(): Promise<void> {
  if (activeDatabaseDelete !== null) {
    return activeDatabaseDelete;
  }
  let finished = false;
  let pending: Promise<void> | null = null;
  pending = (async (): Promise<void> => {
    try {
      const storeToClose = singletonStore;
      if (storeToClose !== null && storeToClose.isClosed?.() !== true) {
        try {
          await storeToClose.withMediaWriteLock(
            (tx) => {
              tx.wipe();
              tx.closeAfterCommit();
            },
            { waitForLock: true },
          );
        } catch (error) {
          if (storeToClose.isClosed?.() !== true) {
            throw error;
          }
        }
      }
      if (singletonStore === storeToClose) {
        singletonStore = null;
      }
      try {
        deleteDatabaseSync(MOBILE_SQLITE_DB_NAME);
      } catch (error) {
        if (error instanceof Error && /not found/i.test(error.message)) {
          notifyMobileLocalDataCleared();
          return;
        }
        throw error;
      }
      notifyMobileLocalDataCleared();
    } finally {
      finished = true;
      if (activeDatabaseDelete === pending) {
        activeDatabaseDelete = null;
      }
    }
  })();
  if (!finished) {
    activeDatabaseDelete = pending;
  }
  return pending;
}

const expoShareKeyStore = createPrefixedShareKeyStore(Storage);

export function getExpoShareKeyStore(): ShareKeyStore {
  return expoShareKeyStore;
}

export function clearExpoShareKeyStore(): void {
  clearShareKeyNamespace(Storage);
}
