export type SqliteParam = string | number | null;

export interface SqliteLeaseLiveness {
  readonly acquire: (leaseId: string) => string | null;
  readonly release: (socketPath: string) => void;
  readonly isAlive: (socketPath: string) => Promise<boolean>;
  readonly cleanupDeadSocket: (socketPath: string) => void;
}

export interface SqliteDriver {
  readonly exec: (sqlText: string) => void;
  readonly run: (sqlText: string, params?: readonly SqliteParam[]) => void;
  readonly all: (
    sqlText: string,
    params?: readonly SqliteParam[],
  ) => readonly Record<string, unknown>[];
  readonly transaction: <T>(fn: () => T) => T;
  readonly close: () => void;
  readonly leaseLiveness?: SqliteLeaseLiveness | undefined;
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
