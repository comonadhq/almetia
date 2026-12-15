export type SqliteParam = string | number | null;

export interface SqliteLeaseLiveness {
  readonly acquire: (leaseId: string) => string | null;
  readonly release: (socketPath: string) => void;
  readonly isAlive: (socketPath: string) => Promise<boolean>;
  readonly cleanupDeadSocket: (socketPath: string) => Promise<void> | void;
}

export interface SqliteMediaSweepLock {
  readonly acquireExclusive: () => void;
  readonly releaseExclusive: () => void;
  readonly assertNotHeld: () => void;
  readonly close: () => void;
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
  readonly mediaSweepLock?: SqliteMediaSweepLock | undefined;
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

const MAX_UNIX_SOCKET_PATH_BYTES = 96;
const LEASE_PROBE_TIMEOUT_MS = 2_000;
const LEASE_SERVER_IDLE_CLOSE_MS = 1_000;
const LEASE_REFUSED_RECHECK_DELAY_MS = 5;

const activeRuntimeLeaseSockets = new Map<
  string,
  { readonly stop: (closeActiveConnections?: boolean) => void }
>();
let runtimeLeaseExitCleanupRegistered = false;
let runtimeLeaseSocketCounter = 0;

function unrefHandleIfSupported(handle: unknown): void {
  if (typeof handle === "object" && handle !== null) {
    const unref = Reflect.get(handle, "unref");
    if (typeof unref === "function") {
      unref.call(handle);
    }
  }
}

function registerRuntimeLeaseSocketExitCleanup(): void {
  if (runtimeLeaseExitCleanupRegistered) {
    return;
  }
  runtimeLeaseExitCleanupRegistered = true;
  if (typeof process !== "undefined" && typeof process.once === "function") {
    process.once("exit", () => {
      for (const server of activeRuntimeLeaseSockets.values()) {
        try {
          server.stop(true);
        } catch {}
      }
      activeRuntimeLeaseSockets.clear();
    });
  }
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function hashLeaseSuffix(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < seed.length; index += 1) {
    const code = seed.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (code + index) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const part1 = h1.toString(16).padStart(8, "0");
  const part2 = (h2 >>> 16).toString(16).padStart(4, "0");
  return `${part1}${part2}`;
}

function extractErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

function normalizeAbsolutePath(rawPath: string): string | null {
  const parts = rawPath.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part.length === 0 || part === ".") {
      continue;
    }
    if (part === "..") {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join("/")}`;
}

function normalizeDirPath(dir: string | null | undefined): string | null {
  if (dir === null || dir === undefined) {
    return null;
  }
  const trimmed = dir.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("/")) {
    return normalizeAbsolutePath(trimmed);
  }
  if (typeof process === "undefined" || typeof process.cwd !== "function") {
    return null;
  }
  const cwd = process.cwd();
  if (!cwd.startsWith("/")) {
    return null;
  }
  return normalizeAbsolutePath(`${cwd}/${trimmed}`);
}

function directoryOfFilePath(filePath: string): string | null {
  const slashIndex = filePath.lastIndexOf("/");
  if (slashIndex <= 0) {
    return slashIndex === 0 ? "/" : null;
  }
  return filePath.slice(0, slashIndex);
}

function resolveCandidateSocketDirs(
  primaryDir: string | null,
): readonly string[] {
  const envTmpDir =
    typeof process !== "undefined" &&
    typeof process.env === "object" &&
    process.env !== null
      ? process.env.TMPDIR
      : undefined;
  const raw = [
    normalizeDirPath(primaryDir),
    normalizeDirPath(envTmpDir),
    "/tmp",
  ];
  const unique: string[] = [];
  for (const dir of raw) {
    if (dir !== null && !unique.includes(dir)) {
      unique.push(dir);
    }
  }
  return unique;
}

function resolveExpoMainDatabaseFile(db: ExpoSqliteLike): string | null {
  try {
    const rows = db.getAllSync("pragma database_list");
    for (const row of rows) {
      if (row.name !== "main") continue;
      if (typeof row.file !== "string" || row.file.length === 0) {
        return null;
      }
      if (row.file === ":memory:") {
        return null;
      }
      return normalizeDirPath(row.file);
    }
  } catch {}
  return null;
}

interface LockSqliteHandle {
  readonly exec: (sqlText: string) => void;
  readonly close: () => void;
}

export function createSqliteMediaSweepLock(params: {
  readonly lockPath: string;
  readonly openLockDb: (lockPath: string) => LockSqliteHandle;
  readonly fileExistsSync: (path: string) => boolean;
}): SqliteMediaSweepLock {
  let lockDb: LockSqliteHandle | null = null;
  let initialized = false;
  let held = false;

  const ensureOpen = (createIfMissing: boolean): LockSqliteHandle | null => {
    if (lockDb !== null) {
      return lockDb;
    }
    if (!createIfMissing && !params.fileExistsSync(params.lockPath)) {
      return null;
    }
    const opened = params.openLockDb(params.lockPath);
    opened.exec("pragma busy_timeout = 0;");
    lockDb = opened;
    return opened;
  };

  return {
    acquireExclusive() {
      const db = ensureOpen(true);
      if (db === null) {
        throw new Error("SQLITE_BUSY: failed to open media sweep lock");
      }
      if (!initialized) {
        db.exec(
          "pragma journal_mode = DELETE; create table if not exists lock_state (id integer primary key);",
        );
        initialized = true;
      }
      db.exec("BEGIN IMMEDIATE");
      held = true;
    },
    releaseExclusive() {
      if (!held || lockDb === null) {
        return;
      }
      held = false;
      try {
        lockDb.exec("ROLLBACK");
      } catch {}
    },
    assertNotHeld() {
      if (held) {
        throw new Error(
          "SQLITE_BUSY: database is locked by an active media sweep lock",
        );
      }
      const db = ensureOpen(false);
      if (db === null) {
        return;
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("ROLLBACK");
      } catch {}
    },
    close() {
      if (held && lockDb !== null) {
        try {
          lockDb.exec("ROLLBACK");
        } catch {}
      }
      held = false;
      if (lockDb !== null) {
        const closing = lockDb;
        lockDb = null;
        initialized = false;
        try {
          closing.close();
        } catch {}
      }
    },
  };
}

function createRuntimeMediaSweepLock(
  dbFilePath: string | null,
): SqliteMediaSweepLock | undefined {
  if (dbFilePath === null || dbFilePath.length === 0) {
    return undefined;
  }
  const fsModule = getNodeBuiltinModule("fs");
  if (fsModule === null || typeof fsModule.existsSync !== "function") {
    return undefined;
  }
  const existsSyncFn = fsModule.existsSync;
  const fileExistsSync = (path: string): boolean => {
    try {
      return Reflect.apply(existsSyncFn, fsModule, [path]) === true;
    } catch {
      return false;
    }
  };

  const bunSqliteMod = getNodeBuiltinModule(["bun", "sqlite"].join(":"));
  const bunDbCtor =
    bunSqliteMod !== null && typeof bunSqliteMod.Database === "function"
      ? bunSqliteMod.Database
      : null;
  if (bunDbCtor !== null) {
    return createSqliteMediaSweepLock({
      lockPath: `${dbFilePath}.medialock`,
      fileExistsSync,
      openLockDb(lockPath) {
        const raw: unknown = Reflect.construct(bunDbCtor, [lockPath]);
        return {
          exec(sqlText) {
            callObjectMethod(raw, "exec", [sqlText]);
          },
          close() {
            callObjectMethod(raw, "close", []);
          },
        };
      },
    });
  }

  const nodeSqliteMod = getNodeBuiltinModule(["node", "sqlite"].join(":"));
  const nodeDbCtor =
    nodeSqliteMod !== null && typeof nodeSqliteMod.DatabaseSync === "function"
      ? nodeSqliteMod.DatabaseSync
      : null;
  if (nodeDbCtor !== null) {
    return createSqliteMediaSweepLock({
      lockPath: `${dbFilePath}.medialock`,
      fileExistsSync,
      openLockDb(lockPath) {
        const raw: unknown = Reflect.construct(nodeDbCtor, [lockPath]);
        return {
          exec(sqlText) {
            callObjectMethod(raw, "exec", [sqlText]);
          },
          close() {
            callObjectMethod(raw, "close", []);
          },
        };
      },
    });
  }

  return undefined;
}

function probeBunUnixSocketOnce(
  socketPath: string,
): Promise<"alive" | "enoent" | "econnrefused" | "inconclusive"> {
  return new Promise((resolve) => {
    let settled = false;
    let activeSocket: { terminate?: () => void; end?: () => void } | null =
      null;
    const destroyActiveSocket = () => {
      if (activeSocket === null) return;
      try {
        if (typeof activeSocket.terminate === "function") {
          activeSocket.terminate();
        } else {
          activeSocket.end?.();
        }
      } catch {}
      activeSocket = null;
    };
    const finish = (
      result: "alive" | "enoent" | "econnrefused" | "inconclusive",
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve(result);
    };
    const timeoutId = setTimeout(() => {
      destroyActiveSocket();
      finish("inconclusive");
    }, LEASE_PROBE_TIMEOUT_MS);
    unrefHandleIfSupported(timeoutId);

    const handleError = (error: unknown) => {
      destroyActiveSocket();
      const code = extractErrorCode(error);
      if (code === "ENOENT") {
        finish("enoent");
        return;
      }
      if (code === "ECONNREFUSED") {
        finish("econnrefused");
        return;
      }
      finish("inconclusive");
    };

    try {
      void Bun.connect({
        unix: socketPath,
        socket: {
          open(socket) {
            activeSocket = socket;
            destroyActiveSocket();
            finish("alive");
          },
          data() {},
          connectError(_socket, error) {
            handleError(error);
          },
          error(_socket, error) {
            handleError(error);
          },
        },
      }).catch(handleError);
    } catch (error) {
      handleError(error);
    }
  });
}

export function createBunRuntimeLeaseLiveness(
  primaryDir: string | null,
): SqliteLeaseLiveness | undefined {
  if (
    typeof Bun === "undefined" ||
    typeof Bun.listen !== "function" ||
    typeof Bun.connect !== "function" ||
    typeof Bun.file !== "function"
  ) {
    return undefined;
  }

  return {
    acquire(leaseId) {
      runtimeLeaseSocketCounter += 1;
      const pid =
        typeof process !== "undefined" && typeof process.pid === "number"
          ? process.pid
          : 0;
      const suffix = hashLeaseSuffix(
        `${pid}:${runtimeLeaseSocketCounter}:${Date.now()}:${Math.random()}:${leaseId}`,
      );
      const fileName = `l-${suffix}.s`;
      const candidateDirs = resolveCandidateSocketDirs(primaryDir);

      for (const dir of candidateDirs) {
        const socketPath = dir === "/" ? `/${fileName}` : `${dir}/${fileName}`;
        if (
          !socketPath.startsWith("/") ||
          utf8ByteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES
        ) {
          continue;
        }
        try {
          const acceptedTimers = new WeakMap<
            object,
            ReturnType<typeof setTimeout>
          >();
          const server = Bun.listen({
            unix: socketPath,
            socket: {
              open(socket) {
                unrefHandleIfSupported(socket);
                const closeTimer = setTimeout(() => {
                  try {
                    socket.terminate();
                  } catch {}
                }, LEASE_SERVER_IDLE_CLOSE_MS);
                unrefHandleIfSupported(closeTimer);
                acceptedTimers.set(socket, closeTimer);
              },
              data() {},
              close(socket) {
                const closeTimer = acceptedTimers.get(socket);
                if (closeTimer !== undefined) {
                  clearTimeout(closeTimer);
                  acceptedTimers.delete(socket);
                }
              },
            },
          });
          server.unref();
          activeRuntimeLeaseSockets.set(socketPath, server);
          registerRuntimeLeaseSocketExitCleanup();
          return socketPath;
        } catch {
          void Bun.file(socketPath)
            .delete()
            .catch(() => {});
        }
      }
      return null;
    },
    release(socketPath) {
      const server = activeRuntimeLeaseSockets.get(socketPath);
      if (server === undefined) {
        return;
      }
      activeRuntimeLeaseSockets.delete(socketPath);
      try {
        server.stop(true);
      } catch {}
      void Bun.file(socketPath)
        .delete()
        .catch(() => {});
    },
    async isAlive(socketPath) {
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return true;
      }
      const first = await probeBunUnixSocketOnce(socketPath);
      if (first === "alive" || first === "inconclusive") {
        return true;
      }
      if (first === "enoent") {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, LEASE_REFUSED_RECHECK_DELAY_MS);
      });
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return true;
      }
      const second = await probeBunUnixSocketOnce(socketPath);
      return second === "alive" || second === "inconclusive";
    },
    async cleanupDeadSocket(socketPath) {
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return;
      }
      try {
        await Bun.file(socketPath).delete();
      } catch {}
    },
  };
}

function getNodeBuiltinModule(name: string): Record<string, unknown> | null {
  if (typeof process === "undefined") {
    return null;
  }
  const getBuiltin = Reflect.get(process, "getBuiltinModule");
  if (typeof getBuiltin !== "function") {
    return null;
  }
  try {
    const mod: unknown = Reflect.apply(getBuiltin, process, [name]);
    if (typeof mod === "object" && mod !== null) {
      return Object.fromEntries(
        Object.entries(mod).filter(([key]) => key.length > 0),
      );
    }
  } catch {}
  return null;
}

function callObjectMethod(
  target: unknown,
  methodName: string,
  args: readonly unknown[] = [],
): unknown {
  if (typeof target !== "object" || target === null) {
    return undefined;
  }
  const method = Reflect.get(target, methodName);
  if (typeof method !== "function") {
    return undefined;
  }
  return Reflect.apply(method, target, args);
}

function probeNodeUnixSocketOnce(
  netModule: Record<string, unknown>,
  socketPath: string,
): Promise<"alive" | "enoent" | "econnrefused" | "inconclusive"> {
  return new Promise((resolve) => {
    let settled = false;
    let client: unknown = null;
    const finish = (
      result: "alive" | "enoent" | "econnrefused" | "inconclusive",
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve(result);
    };
    const timeoutId = setTimeout(() => {
      try {
        callObjectMethod(client, "destroy");
      } catch {}
      finish("inconclusive");
    }, LEASE_PROBE_TIMEOUT_MS);
    unrefHandleIfSupported(timeoutId);

    const handleError = (error: unknown) => {
      try {
        callObjectMethod(client, "destroy");
      } catch {}
      const code = extractErrorCode(error);
      if (code === "ENOENT") {
        finish("enoent");
        return;
      }
      if (code === "ECONNREFUSED") {
        finish("econnrefused");
        return;
      }
      finish("inconclusive");
    };

    try {
      const createConnection = netModule.createConnection;
      if (typeof createConnection !== "function") {
        finish("inconclusive");
        return;
      }
      client = Reflect.apply(createConnection, netModule, [socketPath]);
      callObjectMethod(client, "once", [
        "connect",
        () => {
          try {
            callObjectMethod(client, "destroy");
          } catch {}
          finish("alive");
        },
      ]);
      callObjectMethod(client, "once", ["error", handleError]);
    } catch (error) {
      handleError(error);
    }
  });
}

export function createNodeRuntimeLeaseLiveness(
  primaryDir: string | null,
): SqliteLeaseLiveness | undefined {
  const netModule = getNodeBuiltinModule("net");
  const fsModule = getNodeBuiltinModule("fs");
  if (
    netModule === null ||
    fsModule === null ||
    typeof netModule.createServer !== "function" ||
    typeof netModule.createConnection !== "function" ||
    typeof fsModule.unlinkSync !== "function"
  ) {
    return undefined;
  }
  const createServer = netModule.createServer;
  const unlinkSync = fsModule.unlinkSync;

  const tryUnlink = (socketPath: string): void => {
    try {
      Reflect.apply(unlinkSync, fsModule, [socketPath]);
    } catch {}
  };

  return {
    acquire(leaseId) {
      runtimeLeaseSocketCounter += 1;
      const pid =
        typeof process !== "undefined" && typeof process.pid === "number"
          ? process.pid
          : 0;
      const suffix = hashLeaseSuffix(
        `${pid}:${runtimeLeaseSocketCounter}:${Date.now()}:${Math.random()}:${leaseId}`,
      );
      const fileName = `l-${suffix}.s`;
      const candidateDirs = resolveCandidateSocketDirs(primaryDir);

      for (const dir of candidateDirs) {
        const socketPath = dir === "/" ? `/${fileName}` : `${dir}/${fileName}`;
        if (
          !socketPath.startsWith("/") ||
          utf8ByteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES
        ) {
          continue;
        }
        try {
          const acceptedSockets = new Set<unknown>();
          const acceptedTimers = new Map<
            unknown,
            ReturnType<typeof setTimeout>
          >();
          const server: unknown = Reflect.apply(createServer, netModule, [
            (socket: unknown) => {
              unrefHandleIfSupported(socket);
              acceptedSockets.add(socket);
              const closeTimer = setTimeout(() => {
                try {
                  callObjectMethod(socket, "destroy");
                } catch {}
              }, LEASE_SERVER_IDLE_CLOSE_MS);
              unrefHandleIfSupported(closeTimer);
              acceptedTimers.set(socket, closeTimer);
              callObjectMethod(socket, "once", [
                "close",
                () => {
                  acceptedSockets.delete(socket);
                  const timer = acceptedTimers.get(socket);
                  if (timer !== undefined) {
                    clearTimeout(timer);
                    acceptedTimers.delete(socket);
                  }
                },
              ]);
              callObjectMethod(socket, "on", ["error", () => {}]);
            },
          ]);
          callObjectMethod(server, "on", ["error", () => {}]);
          callObjectMethod(server, "listen", [socketPath]);
          if (
            typeof server === "object" &&
            server !== null &&
            Reflect.get(server, "listening") === true
          ) {
            unrefHandleIfSupported(server);
            activeRuntimeLeaseSockets.set(socketPath, {
              stop() {
                for (const timer of acceptedTimers.values()) {
                  clearTimeout(timer);
                }
                acceptedTimers.clear();
                for (const socket of acceptedSockets) {
                  try {
                    callObjectMethod(socket, "destroy");
                  } catch {}
                }
                acceptedSockets.clear();
                try {
                  callObjectMethod(server, "close");
                } catch {}
                tryUnlink(socketPath);
              },
            });
            registerRuntimeLeaseSocketExitCleanup();
            return socketPath;
          }
          try {
            callObjectMethod(server, "close");
          } catch {}
          tryUnlink(socketPath);
        } catch {
          tryUnlink(socketPath);
        }
      }
      return null;
    },
    release(socketPath) {
      const server = activeRuntimeLeaseSockets.get(socketPath);
      if (server === undefined) {
        return;
      }
      activeRuntimeLeaseSockets.delete(socketPath);
      try {
        server.stop(true);
      } catch {}
      tryUnlink(socketPath);
    },
    async isAlive(socketPath) {
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return true;
      }
      const first = await probeNodeUnixSocketOnce(netModule, socketPath);
      if (first === "alive" || first === "inconclusive") {
        return true;
      }
      if (first === "enoent") {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, LEASE_REFUSED_RECHECK_DELAY_MS);
      });
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return true;
      }
      const second = await probeNodeUnixSocketOnce(netModule, socketPath);
      return second === "alive" || second === "inconclusive";
    },
    cleanupDeadSocket(socketPath) {
      if (activeRuntimeLeaseSockets.has(socketPath)) {
        return;
      }
      tryUnlink(socketPath);
    },
  };
}

export function createRuntimeLeaseLiveness(
  primaryDir: string | null,
): SqliteLeaseLiveness | undefined {
  return (
    createBunRuntimeLeaseLiveness(primaryDir) ??
    createNodeRuntimeLeaseLiveness(primaryDir)
  );
}

export function wrapExpoSqlite(db: ExpoSqliteLike): SqliteDriver {
  db.execSync("pragma journal_mode = WAL;");
  const dbFilePath = resolveExpoMainDatabaseFile(db);
  const dbDir = dbFilePath !== null ? directoryOfFilePath(dbFilePath) : null;
  const leaseLiveness =
    dbDir !== null ? createRuntimeLeaseLiveness(dbDir) : undefined;
  const mediaSweepLock = createRuntimeMediaSweepLock(dbFilePath);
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
      db.execSync("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.execSync("COMMIT");
        return result;
      } catch (error) {
        try {
          db.execSync("ROLLBACK");
        } catch {}
        throw error;
      }
    },
    close() {
      mediaSweepLock?.close();
      db.closeSync?.();
    },
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
    ...(mediaSweepLock !== undefined ? { mediaSweepLock } : {}),
  };
}
