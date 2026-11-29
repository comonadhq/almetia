export type SqliteParam = string | number | null;

export interface SqliteDriver {
  readonly exec: (sqlText: string) => void;
  readonly run: (sqlText: string, params?: readonly SqliteParam[]) => void;
  readonly all: (
    sqlText: string,
    params?: readonly SqliteParam[],
  ) => readonly Record<string, unknown>[];
  readonly transaction: <T>(fn: () => T) => T;
  readonly close: () => void;
}

export async function openBunSqlite(filename: string): Promise<SqliteDriver> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(filename);
  db.exec("pragma journal_mode = WAL;");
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
      return db.transaction(fn)();
    },
    close() {
      db.close();
    },
  };
}

export async function openNodeSqlite(filename: string): Promise<SqliteDriver> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename);
  db.exec("pragma journal_mode = WAL;");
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
      db.exec("BEGIN");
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
      db.close();
    },
  };
}

export interface ExpoSqliteLike {
  readonly execSync: (sqlText: string) => void;
  readonly runSync: (
    sqlText: string,
    ...params: readonly SqliteParam[]
  ) => unknown;
  readonly getAllSync: (
    sqlText: string,
    ...params: readonly SqliteParam[]
  ) => readonly Record<string, unknown>[];
  readonly withTransactionSync: (fn: () => void) => void;
  readonly closeSync?: () => void;
}

export function wrapExpoSqlite(db: ExpoSqliteLike): SqliteDriver {
  db.execSync("pragma journal_mode = WAL;");
  return {
    exec(sqlText) {
      db.execSync(sqlText);
    },
    run(sqlText, params = []) {
      db.runSync(sqlText, ...params);
    },
    all(sqlText, params = []) {
      return db.getAllSync(sqlText, ...params);
    },
    transaction<T>(fn: () => T): T {
      let captured: { readonly value: T } | undefined;
      db.withTransactionSync(() => {
        captured = { value: fn() };
      });
      if (captured === undefined) {
        throw new Error("SQLite transaction did not run");
      }
      return captured.value;
    },
    close() {
      db.closeSync?.();
    },
  };
}

export async function openAutoSqlite(filename: string): Promise<SqliteDriver> {
  if ("Bun" in globalThis) {
    return openBunSqlite(filename);
  }
  return openNodeSqlite(filename);
}
