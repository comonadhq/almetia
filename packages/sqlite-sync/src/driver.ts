import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  createRuntimeLeaseLiveness,
  createSqliteMediaSweepLock,
  type SqliteDriver,
} from "./expo-driver";

export * from "./expo-driver";

export async function openBunSqlite(filename: string): Promise<SqliteDriver> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(filename);
  db.exec("pragma journal_mode = WAL;");
  const resolvedPath = filename === ":memory:" ? null : resolve(filename);
  const leaseLiveness =
    resolvedPath === null
      ? undefined
      : createRuntimeLeaseLiveness(dirname(resolvedPath));
  const mediaSweepLock =
    resolvedPath === null
      ? undefined
      : createSqliteMediaSweepLock({
          lockPath: `${resolvedPath}.medialock`,
          fileExistsSync: existsSync,
          openLockDb(lockPath) {
            const lockDb = new Database(lockPath);
            return {
              exec(sqlText) {
                lockDb.exec(sqlText);
              },
              close() {
                lockDb.close();
              },
            };
          },
        });
  return {
    exec(sqlText) {
      db.exec(sqlText);
    },
    run(sqlText, params = []) {
      db.query(sqlText).run(...params);
    },
    all(sqlText, params = []) {
      const rows = db.query(sqlText).all(...params);
      return rows.filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null,
      );
    },
    transaction(fn) {
      return db.transaction(fn).immediate();
    },
    close() {
      mediaSweepLock?.close();
      db.close();
    },
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
    ...(mediaSweepLock !== undefined ? { mediaSweepLock } : {}),
  };
}

export async function openNodeSqlite(filename: string): Promise<SqliteDriver> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename);
  db.exec("pragma journal_mode = WAL;");
  const resolvedPath = filename === ":memory:" ? null : resolve(filename);
  const leaseLiveness =
    resolvedPath === null
      ? undefined
      : createRuntimeLeaseLiveness(dirname(resolvedPath));
  const mediaSweepLock =
    resolvedPath === null
      ? undefined
      : createSqliteMediaSweepLock({
          lockPath: `${resolvedPath}.medialock`,
          fileExistsSync: existsSync,
          openLockDb(lockPath) {
            const lockDb = new DatabaseSync(lockPath);
            return {
              exec(sqlText) {
                lockDb.exec(sqlText);
              },
              close() {
                lockDb.close();
              },
            };
          },
        });
  return {
    exec(sqlText) {
      db.exec(sqlText);
    },
    run(sqlText, params = []) {
      db.prepare(sqlText).run(...params);
    },
    all(sqlText, params = []) {
      return db.prepare(sqlText).all(...params);
    },
    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    close() {
      mediaSweepLock?.close();
      db.close();
    },
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
    ...(mediaSweepLock !== undefined ? { mediaSweepLock } : {}),
  };
}

export async function openAutoSqlite(filename: string): Promise<SqliteDriver> {
  if ("Bun" in globalThis) {
    return openBunSqlite(filename);
  }
  return openNodeSqlite(filename);
}
