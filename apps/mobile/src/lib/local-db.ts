import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  wrapExpoSqlite,
} from "@almetia/sqlite-sync/mobile";
import { openDatabaseSync } from "expo-sqlite";

let singletonStore: LocalSpaceStore | null = null;

export function getMobileSpaceStore(): LocalSpaceStore {
  if (singletonStore === null) {
    const db = openDatabaseSync("almetia-mobile.db");
    const driver = wrapExpoSqlite(db);
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    singletonStore = store;
  }
  return singletonStore;
}
