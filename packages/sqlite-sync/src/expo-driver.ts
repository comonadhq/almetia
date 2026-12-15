export type SqliteParam = string | number | null;

export interface SqliteLeaseLiveness {
  readonly acquire: (leaseId: string) => string | null;
  readonly release: (socketPath: string) => void;
  readonly isAlive: (socketPath: string) => Promise<boolean>;
  readonly cleanupDeadSocket: (socketPath: string) => Promise<void> | void;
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

function normalizeDirPath(dir: string | null | undefined): string | null {
  if (dir === null || dir === undefined) {
    return null;
  }
  const trimmed = dir.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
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

function resolveExpoMainDatabaseDir(db: ExpoSqliteLike): string | null {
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
      return directoryOfFilePath(row.file);
    }
  } catch {}
  return null;
}

function probeBunUnixSocketOnce(
  socketPath: string,
): Promise<"alive" | "enoent" | "econnrefused" | "inconclusive"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result: "alive" | "enoent" | "econnrefused" | "inconclusive",
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve(result);
    };
    const timeoutId = setTimeout(() => {
      finish("inconclusive");
    }, LEASE_PROBE_TIMEOUT_MS);
    unrefHandleIfSupported(timeoutId);

    const handleError = (error: unknown) => {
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
            try {
              socket.end();
            } catch {}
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
        const socketPath = `${dir}/${fileName}`;
        if (utf8ByteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES) {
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
                const closeTimer = setTimeout(() => {
                  try {
                    socket.end();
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
        const timer = setTimeout(resolve, LEASE_REFUSED_RECHECK_DELAY_MS);
        unrefHandleIfSupported(timer);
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

export function wrapExpoSqlite(db: ExpoSqliteLike): SqliteDriver {
  db.execSync("pragma journal_mode = WAL;");
  const dbDir = resolveExpoMainDatabaseDir(db);
  const leaseLiveness =
    dbDir !== null ? createBunRuntimeLeaseLiveness(dbDir) : undefined;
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
    ...(leaseLiveness !== undefined ? { leaseLiveness } : {}),
  };
}
