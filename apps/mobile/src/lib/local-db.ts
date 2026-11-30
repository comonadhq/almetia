import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  wrapExpoSqlite,
} from "@almetia/sqlite-sync/mobile";
import { deleteDatabaseSync, openDatabaseSync } from "expo-sqlite";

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

export function deleteMobileSpaceDatabase(): void {
  if (singletonStore !== null) {
    singletonStore.wipe();
    singletonStore.close();
    singletonStore = null;
  }
  deleteDatabaseSync(MOBILE_SQLITE_DB_NAME);
}
