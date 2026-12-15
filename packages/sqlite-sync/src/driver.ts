import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqliteDriver, SqliteLeaseLiveness } from "./expo-driver";

export * from "./expo-driver";

const activeBunLeaseSockets = new Map<
  string,
  { readonly stop: (closeActiveConnections?: boolean) => void }
>();
let exitCleanupRegistered = false;

function registerLeaseSocketExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const [socketPath, server] of activeBunLeaseSockets.entries()) {
      try {
        server.stop(true);
      } catch {}
      try {
        if (existsSync(socketPath)) {
          unlinkSync(socketPath);
        }
      } catch {}
    }
    activeBunLeaseSockets.clear();
  });
}

function getLeaseSocketDir(): string {
  const candidate = join(tmpdir(), "aml-000000000000000000000000.sock");
  return candidate.length <= 96 ? tmpdir() : "/tmp";
}

function createBunLeaseLiveness(): SqliteLeaseLiveness {
  return {
    acquire(leaseId) {
      if (typeof Bun === "undefined" || typeof Bun.listen !== "function") {
        return null;
      }
      const digest = createHash("sha256")
        .update(`${process.pid}:${leaseId}:${Math.random()}`)
        .digest("hex")
        .slice(0, 24);
      const socketPath = join(getLeaseSocketDir(), `aml-${digest}.sock`);
      try {
        if (existsSync(socketPath)) {
          unlinkSync(socketPath);
        }
        const server = Bun.listen({
          unix: socketPath,
          socket: {
            open(socket) {
              socket.end();
            },
            data() {},
          },
        });
        server.unref();
        activeBunLeaseSockets.set(socketPath, server);
        registerLeaseSocketExitCleanup();
        return socketPath;
      } catch {
        try {
          if (existsSync(socketPath)) {
            unlinkSync(socketPath);
          }
        } catch {}
        return null;
      }
    },
    release(socketPath) {
      const server = activeBunLeaseSockets.get(socketPath);
      if (server === undefined) {
        return;
      }
      activeBunLeaseSockets.delete(socketPath);
      try {
        server.stop(true);
      } catch {}
      try {
        if (existsSync(socketPath)) {
          unlinkSync(socketPath);
        }
      } catch {}
    },
    isAlive(socketPath) {
      if (activeBunLeaseSockets.has(socketPath)) {
        return Promise.resolve(true);
      }
      if (!existsSync(socketPath)) {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (alive: boolean) => {
          if (settled) return;
          settled = true;
          resolve(alive);
        };
        try {
          const client = createConnection(socketPath);
          client.once("connect", () => {
            client.destroy();
            finish(true);
          });
          client.once("error", () => {
            client.destroy();
            finish(false);
          });
        } catch {
          finish(false);
        }
      });
    },
    cleanupDeadSocket(socketPath) {
      if (activeBunLeaseSockets.has(socketPath)) {
        return;
      }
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
    filename === ":memory:" ? undefined : createBunLeaseLiveness();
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
  };
}

export async function openAutoSqlite(filename: string): Promise<SqliteDriver> {
  if ("Bun" in globalThis) {
    return openBunSqlite(filename);
  }
  return openNodeSqlite(filename);
}
