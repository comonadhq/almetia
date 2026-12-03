import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AppleBooksAnnotationRow,
  extractAppleBooksRowsFromSqlite,
  type SqliteReadableDatabase,
} from "@almetia/connectors";

export const DEFAULT_APPLE_BOOKS_LIBRARY_DIR = join(
  homedir(),
  "Library/Containers/com.apple.iBooksX/Data/Documents/BKLibrary",
);
export const DEFAULT_APPLE_BOOKS_ANNOTATION_DIR = join(
  homedir(),
  "Library/Containers/com.apple.iBooksX/Data/Documents/AEAnnotation",
);

export interface CloseableSqliteReadableDatabase extends SqliteReadableDatabase {
  readonly close: () => void;
}

export type OpenReadOnlySqliteFn = (
  filePath: string,
) => Promise<CloseableSqliteReadableDatabase>;

interface BunSqliteStmt {
  all(): Record<string, unknown>[];
}

interface BunSqliteDb {
  query(sql: string): BunSqliteStmt;
  close(): void;
}

interface NodeSqliteStmt {
  all(): Record<string, unknown>[];
}

interface NodeSqliteDb {
  prepare(sql: string): NodeSqliteStmt;
  close(): void;
}

export async function openReadOnlySqlite(
  filePath: string,
): Promise<CloseableSqliteReadableDatabase> {
  if (typeof globalThis.Bun !== "undefined") {
    const mod = (await import("bun:sqlite")) as {
      readonly Database: new (
        filename: string,
        options?: { readonly readonly?: boolean },
      ) => BunSqliteDb;
    };
    const db = new mod.Database(filePath, { readonly: true });
    return {
      queryAll(sql: string) {
        return db.query(sql).all();
      },
      close() {
        db.close();
      },
    };
  }
  const nodeSqliteSpecifier = "node:sqlite";
  const mod = (await import(/* @vite-ignore */ nodeSqliteSpecifier)) as {
    readonly DatabaseSync: new (
      filename: string,
      options?: { readonly readOnly?: boolean },
    ) => NodeSqliteDb;
  };
  const db = new mod.DatabaseSync(filePath, { readOnly: true });
  return {
    queryAll(sql: string) {
      return db.prepare(sql).all();
    },
    close() {
      db.close();
    },
  };
}

function getErrnoCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null) {
    const code = Reflect.get(err, "code");
    if (typeof code === "string") return code;
  }
  return null;
}

export type SqliteHashOutcome =
  | { readonly status: "ready"; readonly sha256: string }
  | { readonly status: "missing" }
  | { readonly status: "permission_denied"; readonly message: string };

export async function hashSqliteFilesWithWal(
  sqlitePaths: readonly string[],
): Promise<SqliteHashOutcome> {
  const hash = createHash("sha256");
  for (const sqlitePath of sqlitePaths) {
    let mainBytes: Buffer;
    try {
      mainBytes = await readFile(sqlitePath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "EACCES" || code === "EPERM") {
        return {
          status: "permission_denied",
          message: `Permission denied reading ${sqlitePath}; grant Full Disk Access to read local books`,
        };
      }
      return { status: "missing" };
    }
    hash.update(sqlitePath, "utf8");
    hash.update("\0", "utf8");
    hash.update(mainBytes);

    try {
      const walBytes = await readFile(`${sqlitePath}-wal`);
      hash.update("\0wal\0", "utf8");
      hash.update(walBytes);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "EACCES" || code === "EPERM") {
        return {
          status: "permission_denied",
          message: `Permission denied reading ${sqlitePath}-wal; grant Full Disk Access to read local books`,
        };
      }
    }
  }
  return { status: "ready", sha256: hash.digest("hex") };
}

export async function resolveSqliteFilePath(
  pathOrDir: string,
): Promise<
  | { readonly status: "found"; readonly filePath: string }
  | { readonly status: "missing" }
  | { readonly status: "permission_denied"; readonly message: string }
> {
  let info;
  try {
    info = await stat(pathOrDir);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === "EACCES" || code === "EPERM") {
      return {
        status: "permission_denied",
        message: `Permission denied accessing ${pathOrDir}`,
      };
    }
    return { status: "missing" };
  }

  if (info.isFile()) {
    return { status: "found", filePath: pathOrDir };
  }
  if (!info.isDirectory()) {
    return { status: "missing" };
  }

  let entries: string[];
  try {
    entries = await readdir(pathOrDir);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === "EACCES" || code === "EPERM") {
      return {
        status: "permission_denied",
        message: `Permission denied listing ${pathOrDir}`,
      };
    }
    return { status: "missing" };
  }

  const sqliteCandidates = entries
    .filter((name) => name.toLowerCase().endsWith(".sqlite"))
    .sort();
  let newestPath: string | null = null;
  let newestMtime = -1;
  for (const name of sqliteCandidates) {
    const full = join(pathOrDir, name);
    try {
      const fileStat = await stat(full);
      if (fileStat.isFile() && fileStat.mtimeMs >= newestMtime) {
        newestMtime = fileStat.mtimeMs;
        newestPath = full;
      }
    } catch {
      continue;
    }
  }
  if (newestPath === null) {
    return { status: "missing" };
  }
  return { status: "found", filePath: newestPath };
}

export type AppleBooksLocalScanResult =
  | { readonly status: "missing"; readonly sha256: null }
  | { readonly status: "unchanged"; readonly sha256: string }
  | {
      readonly status: "changed";
      readonly sha256: string;
      readonly annotations: readonly AppleBooksAnnotationRow[];
    }
  | { readonly status: "permission_denied"; readonly message: string }
  | { readonly status: "corrupt"; readonly message: string };

export interface ScanAppleBooksLocalOptions {
  readonly libraryPath?: string;
  readonly annotationPath?: string;
  readonly previousSha256: string | null;
  readonly openReadOnlySqliteFn?: OpenReadOnlySqliteFn;
}

export async function scanAppleBooksLocal(
  options: ScanAppleBooksLocalOptions,
): Promise<AppleBooksLocalScanResult> {
  const libResolved = await resolveSqliteFilePath(
    options.libraryPath ?? DEFAULT_APPLE_BOOKS_LIBRARY_DIR,
  );
  if (libResolved.status !== "found") {
    return libResolved.status === "missing"
      ? { status: "missing", sha256: null }
      : libResolved;
  }

  const annResolved = await resolveSqliteFilePath(
    options.annotationPath ?? DEFAULT_APPLE_BOOKS_ANNOTATION_DIR,
  );
  if (annResolved.status !== "found") {
    return annResolved.status === "missing"
      ? { status: "missing", sha256: null }
      : annResolved;
  }

  const hashed = await hashSqliteFilesWithWal([
    libResolved.filePath,
    annResolved.filePath,
  ]);
  if (hashed.status !== "ready") {
    return hashed.status === "missing"
      ? { status: "missing", sha256: null }
      : hashed;
  }

  if (
    options.previousSha256 !== null &&
    hashed.sha256 === options.previousSha256
  ) {
    return { status: "unchanged", sha256: hashed.sha256 };
  }

  const opener = options.openReadOnlySqliteFn ?? openReadOnlySqlite;
  let libDb: CloseableSqliteReadableDatabase | null = null;
  let annDb: CloseableSqliteReadableDatabase | null = null;
  try {
    libDb = await opener(libResolved.filePath);
    annDb = await opener(annResolved.filePath);
    const annotations = extractAppleBooksRowsFromSqlite(annDb, libDb);
    return {
      status: "changed",
      sha256: hashed.sha256,
      annotations,
    };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === "EACCES" || code === "EPERM") {
      return {
        status: "permission_denied",
        message:
          err instanceof Error
            ? err.message
            : "Permission denied opening Apple Books SQLite database",
      };
    }
    return {
      status: "corrupt",
      message:
        err instanceof Error
          ? err.message
          : "Failed to read Apple Books SQLite database",
    };
  } finally {
    annDb?.close();
    libDb?.close();
  }
}

export const extractLocalSqlite = scanAppleBooksLocal;
