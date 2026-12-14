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

export function getMobileSpaceStore(): LocalSpaceStore {
  if (singletonStore === null) {
    const db = openDatabaseSync(MOBILE_SQLITE_DB_NAME);
    const driver = wrapExpoSqlite(db);
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    singletonStore = store;
  }
  return singletonStore;
}

export function getOpenMobileSpaceStore(): LocalSpaceStore | null {
  return singletonStore;
}

export function deleteMobileSpaceDatabase(): void {
  if (singletonStore !== null) {
    singletonStore.wipe();
    singletonStore.close();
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
}

const expoShareKeyStore = createPrefixedShareKeyStore(Storage);

export function getExpoShareKeyStore(): ShareKeyStore {
  return expoShareKeyStore;
}

export function clearExpoShareKeyStore(): void {
  clearShareKeyNamespace(Storage);
}
