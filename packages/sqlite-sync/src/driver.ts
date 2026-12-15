import { existsSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import {
  createBunRuntimeLeaseLiveness,
  type SqliteDriver,
  type SqliteLeaseLiveness,
} from "./expo-driver";

export * from "./expo-driver";

function createNodeLeaseProbe(): SqliteLeaseLiveness {
  return {
    acquire() {
      return null;
    },
    release() {},
    isAlive(socketPath) {
      if (!existsSync(socketPath)) {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (alive: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve(alive);
        };
        const timeoutId = setTimeout(() => {
          finish(true);
        }, 2_000);
        timeoutId.unref();
        try {
          const client = createConnection(socketPath);
          client.once("connect", () => {
            client.destroy();
            finish(true);
          });
          client.once("error", (error) => {
            client.destroy();
            const code =
              typeof error === "object" && error !== null
                ? Reflect.get(error, "code")
                : undefined;
            finish(code !== "ENOENT" && code !== "ECONNREFUSED");
          });
        } catch (error) {
          const code =
            typeof error === "object" && error !== null
              ? Reflect.get(error, "code")
              : undefined;
          finish(code !== "ENOENT" && code !== "ECONNREFUSED");
        }
      });
    },
    cleanupDeadSocket(socketPath) {
      try {
        if (existsSync(socketPath)) {
          unlinkSync(socketPath);
        }
      } catch {}
    },
  };
}

export async function openBunSqlite(filename: string): Promise<SqliteDriver> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(filename);
  db.exec("pragma journal_mode = WAL;");
  const leaseLiveness =
    filename === ":memory:"
      ? undefined
      : createBunRuntimeLeaseLiveness(dirname(filename));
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
      db.close();
    },
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
  };
}

export async function openNodeSqlite(filename: string): Promise<SqliteDriver> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename);
  db.exec("pragma journal_mode = WAL;");
  const leaseLiveness =
    filename === ":memory:" ? undefined : createNodeLeaseProbe();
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
      db.close();
    },
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
  };
}

export async function openAutoSqlite(filename: string): Promise<SqliteDriver> {
  if ("Bun" in globalThis) {
    return openBunSqlite(filename);
  }
  return openNodeSqlite(filename);
}
