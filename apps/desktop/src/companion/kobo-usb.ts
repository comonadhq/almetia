import {
  extractKoboRowsFromSqlite,
  type KoboBookmarkRow,
} from "@almetia/connectors";
import {
  type CloseableSqliteReadableDatabase,
  hashSqliteFilesWithWal,
  type OpenReadOnlySqliteFn,
  openReadOnlySqlite,
  resolveSqliteFilePath,
} from "./apple-books-local";

export const DEFAULT_KOBO_USB_SQLITE_PATH =
  "/Volumes/KOBOeReader/.kobo/KoboReader.sqlite";

export type KoboUsbScanResult =
  | { readonly status: "missing"; readonly sha256: null }
  | { readonly status: "unchanged"; readonly sha256: string }
  | {
      readonly status: "changed";
      readonly sha256: string;
      readonly bookmarks: readonly KoboBookmarkRow[];
    }
  | { readonly status: "permission_denied"; readonly message: string }
  | { readonly status: "corrupt"; readonly message: string };

export interface ScanKoboUsbOptions {
  readonly sqlitePath?: string;
  readonly previousSha256: string | null;
  readonly openReadOnlySqliteFn?: OpenReadOnlySqliteFn;
}

function getErrnoCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null) {
    const code = Reflect.get(err, "code");
    if (typeof code === "string") return code;
  }
  return null;
}

export async function scanKoboUsb(
  options: ScanKoboUsbOptions,
): Promise<KoboUsbScanResult> {
  const resolved = await resolveSqliteFilePath(
    options.sqlitePath ?? DEFAULT_KOBO_USB_SQLITE_PATH,
  );
  if (resolved.status !== "found") {
    return resolved.status === "missing"
      ? { status: "missing", sha256: null }
      : resolved;
  }

  const hashed = await hashSqliteFilesWithWal([resolved.filePath]);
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
  let koboDb: CloseableSqliteReadableDatabase | null = null;
  try {
    koboDb = await opener(resolved.filePath);
    const bookmarks = extractKoboRowsFromSqlite(koboDb);
    return {
      status: "changed",
      sha256: hashed.sha256,
      bookmarks,
    };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === "EACCES" || code === "EPERM") {
      return {
        status: "permission_denied",
        message:
          err instanceof Error
            ? err.message
            : "Permission denied opening KoboReader.sqlite",
      };
    }
    return {
      status: "corrupt",
      message:
        err instanceof Error
          ? err.message
          : "Failed to read KoboReader.sqlite database",
    };
  } finally {
    koboDb?.close();
  }
}
