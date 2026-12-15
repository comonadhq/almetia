import type { MediaStorageRoot } from "@almetia/sqlite-sync";
import { Directory, File, Paths } from "expo-file-system";
import {
  acquireActiveMediaWritePath,
  MOBILE_MEDIA_CACHE_DIR_NAME,
  type MobileMediaFileBackend,
} from "./mobile-media";
import { sha256BytesHex } from "./share-intent-guard";
import {
  MobileSyncAbortedError,
  raceMobileSyncWithAbort,
} from "./sync-lifecycle";

const PENDING_MEDIA_PURGE_MARKER = "almetia-media-wipe.pending";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function extractSha256Stem(fileName: string): string | null {
  const dotIndex = fileName.lastIndexOf(".");
  const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
  return SHA256_HEX_RE.test(stem) ? stem.toLowerCase() : null;
}

function sanitizePathSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getRootMediaDirectory(root: MediaStorageRoot = "cache"): Directory {
  const base = root === "document" ? Paths.document : Paths.cache;
  return new Directory(base, MOBILE_MEDIA_CACHE_DIR_NAME);
}

function getSpaceMediaDirectory(
  spaceId: string,
  root: MediaStorageRoot = "cache",
): Directory {
  return new Directory(
    getRootMediaDirectory(root),
    sanitizePathSegment(spaceId.toLowerCase()),
  );
}

function getPendingPurgeMarkerFile(): File {
  return new File(Paths.document, PENDING_MEDIA_PURGE_MARKER);
}

function deleteFileQuietly(file: File): void {
  try {
    if (file.exists) {
      file.delete();
    }
  } catch {
    return;
  }
}

function sweepDirectoryRecursive(
  dir: Directory,
  livePaths: ReadonlySet<string>,
  swept: string[],
): void {
  if (!dir.exists) {
    return;
  }
  for (const entry of dir.list()) {
    if (entry instanceof Directory) {
      sweepDirectoryRecursive(entry, livePaths, swept);
    } else if (entry instanceof File) {
      const uri = entry.uri;
      if (livePaths.has(uri)) {
        continue;
      }
      try {
        entry.delete();
        swept.push(uri);
      } catch {}
    }
  }
}

function purgeUnreferencedDirectoryRecursive(
  dir: Directory,
  livePaths: ReadonlySet<string>,
  swept: string[],
  isRoot: boolean,
): { readonly hasLiveFiles: boolean; readonly firstError: unknown } {
  if (!dir.exists) {
    return { hasLiveFiles: false, firstError: null };
  }
  let hasLiveFiles = false;
  let firstError: unknown = null;
  for (const entry of dir.list()) {
    if (entry instanceof Directory) {
      const child = purgeUnreferencedDirectoryRecursive(
        entry,
        livePaths,
        swept,
        false,
      );
      if (child.hasLiveFiles) {
        hasLiveFiles = true;
      }
      firstError ??= child.firstError;
    } else if (entry instanceof File) {
      const uri = entry.uri;
      if (livePaths.has(uri)) {
        hasLiveFiles = true;
        continue;
      }
      try {
        entry.delete();
        swept.push(uri);
      } catch (error) {
        firstError ??= error;
      }
    }
  }
  if (!isRoot && !hasLiveFiles && firstError === null) {
    try {
      if (dir.exists && dir.list().length === 0) {
        dir.delete();
      }
    } catch (error) {
      firstError ??= error;
    }
  }
  return { hasLiveFiles, firstError };
}

function purgeBothMediaRoots(): void {
  const roots: readonly MediaStorageRoot[] = ["cache", "document"];
  let firstError: unknown = null;
  for (const root of roots) {
    try {
      const dir = getRootMediaDirectory(root);
      if (dir.exists) {
        dir.delete();
      }
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== null) {
    throw firstError;
  }
}

const EXPO_MEDIA_FILE_BACKEND: MobileMediaFileBackend = {
  mediaFilePath(spaceId, contentHash, extension, root = "cache") {
    const dir = getSpaceMediaDirectory(spaceId, root);
    const safeName = `${sanitizePathSegment(contentHash.toLowerCase())}.${sanitizePathSegment(extension.toLowerCase())}`;
    return new File(dir, safeName).uri;
  },
  async ensureSpaceMediaDir(spaceId, root = "cache") {
    const dir = getSpaceMediaDirectory(spaceId, root);
    if (!dir.exists) {
      dir.create({ idempotent: true, intermediates: true });
    }
  },
  async fileExists(path) {
    return new File(path).exists;
  },
  async getFileSize(path) {
    try {
      const file = new File(path);
      if (!file.exists) {
        return null;
      }
      return typeof file.size === "number" && Number.isFinite(file.size)
        ? file.size
        : null;
    } catch {
      return null;
    }
  },
  async readFileBytes(path) {
    const file = new File(path);
    if (!file.exists) {
      return null;
    }
    try {
      return await file.bytes();
    } catch (error) {
      try {
        if (!new File(path).exists) {
          return null;
        }
      } catch {}
      throw error;
    }
  },
  atomicDownloadStaging: true,
  async downloadToPath(url, targetPath, options) {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new MobileSyncAbortedError();
    }
    const target = new File(targetPath);
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const staging = new File(
      target.parentDirectory,
      `${target.name}.tmp-${suffix}`,
    );
    const acquireWrite =
      options?.acquireWritePath ?? acquireActiveMediaWritePath;
    const stagingPath = staging.uri;
    const releaseStaging = acquireWrite(stagingPath);
    let releaseTarget: (() => void) | null = null;
    try {
      releaseTarget = acquireWrite(target.uri);
      let downloadSettled = false;
      const downloadPromise = File.downloadFileAsync(url, staging, {
        idempotent: true,
        ...(signal !== undefined ? { signal } : {}),
      }).finally(() => {
        downloadSettled = true;
      });
      if (signal !== undefined) {
        try {
          await raceMobileSyncWithAbort(downloadPromise, signal);
        } catch (error) {
          if (
            !downloadSettled &&
            (signal.aborted || error instanceof MobileSyncAbortedError)
          ) {
            void downloadPromise.then(
              () => {
                deleteFileQuietly(new File(stagingPath));
              },
              () => {
                deleteFileQuietly(new File(stagingPath));
              },
            );
          }
          throw error;
        }
      } else {
        await downloadPromise;
      }
      if (signal?.aborted) {
        throw new MobileSyncAbortedError();
      }
      if (options?.verifyBytes !== undefined) {
        const stagedBytes =
          signal !== undefined
            ? await raceMobileSyncWithAbort(staging.bytes(), signal)
            : await staging.bytes();
        if (signal?.aborted) {
          throw new MobileSyncAbortedError();
        }
        if (!options.verifyBytes(stagedBytes)) {
          throw new Error("Downloaded media content hash did not match.");
        }
      }
      if (signal?.aborted) {
        throw new MobileSyncAbortedError();
      }
      await staging.move(target, { overwrite: true });
    } catch (error) {
      deleteFileQuietly(new File(stagingPath));
      throw error;
    } finally {
      releaseTarget?.();
      releaseStaging();
    }
  },
  atomicCopyStaging: true,
  async copyFileVerified(sourcePath, targetPath, options) {
    const source = new File(sourcePath);
    if (!source.exists) {
      throw new Error("Source media file is missing.");
    }
    const sourceSize = source.size;
    if (typeof sourceSize !== "number" || sourceSize <= 0) {
      throw new Error("Source media file is empty.");
    }
    const sourceBytes = await source.bytes();
    if (sourceBytes.byteLength !== sourceSize) {
      throw new Error("Source media size changed during read.");
    }
    const target = new File(targetPath);
    const expectedHash = extractSha256Stem(target.name);
    const verifyBytes =
      options?.verifyBytes ??
      (expectedHash !== null
        ? (bytes: Uint8Array) => sha256BytesHex(bytes) === expectedHash
        : undefined);
    if (verifyBytes !== undefined && !verifyBytes(sourceBytes)) {
      throw new Error("Source media content hash did not match.");
    }
    if (!target.parentDirectory.exists) {
      target.parentDirectory.create({ idempotent: true, intermediates: true });
    }
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const staging = new File(
      target.parentDirectory,
      `${target.name}.tmp-${suffix}`,
    );
    const acquireWrite =
      options?.acquireWritePath ?? acquireActiveMediaWritePath;
    const stagingPath = staging.uri;
    const releaseStaging = acquireWrite(stagingPath);
    let releaseTarget: (() => void) | null = null;
    try {
      releaseTarget = acquireWrite(target.uri);
      await source.copy(staging);
      const copiedBytes = await staging.bytes();
      if (copiedBytes.byteLength !== sourceBytes.byteLength) {
        throw new Error("Copied media size did not match source.");
      }
      for (let i = 0; i < sourceBytes.byteLength; i += 1) {
        if (copiedBytes[i] !== sourceBytes[i]) {
          throw new Error("Copied media contents did not match source.");
        }
      }
      if (verifyBytes !== undefined && !verifyBytes(copiedBytes)) {
        throw new Error("Copied media content hash did not match.");
      }
      await staging.move(target, { overwrite: true });
      return { byteSize: copiedBytes.byteLength };
    } catch (error) {
      deleteFileQuietly(new File(stagingPath));
      throw error;
    } finally {
      releaseTarget?.();
      releaseStaging();
    }
  },
  async deleteFileIfExists(path) {
    const file = new File(path);
    if (file.exists) {
      file.delete();
    }
  },
  async sweepLeftoverMedia(livePaths) {
    const swept: string[] = [];
    for (const root of ["cache", "document"] as const) {
      try {
        sweepDirectoryRecursive(getRootMediaDirectory(root), livePaths, swept);
      } catch {}
    }
    return swept;
  },
  async purgeUnreferencedMedia(livePaths) {
    const swept: string[] = [];
    let firstError: unknown = null;
    for (const root of ["cache", "document"] as const) {
      try {
        const result = purgeUnreferencedDirectoryRecursive(
          getRootMediaDirectory(root),
          livePaths,
          swept,
          true,
        );
        firstError ??= result.firstError;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== null) {
      throw firstError;
    }
    return swept;
  },
  async markPendingMediaPurge() {
    const marker = getPendingPurgeMarkerFile();
    await marker.write(new Date().toISOString());
  },
  clearPendingMediaPurge() {
    deleteFileQuietly(getPendingPurgeMarkerFile());
  },
  hasPendingMediaPurge() {
    try {
      return getPendingPurgeMarkerFile().exists;
    } catch {
      return false;
    }
  },
  async purgeAllMedia() {
    purgeBothMediaRoots();
  },
};

export function createExpoMediaFileBackend(): MobileMediaFileBackend {
  return EXPO_MEDIA_FILE_BACKEND;
}

export function createExpoMediaPurgeOptions(): {
  readonly purgeLocalMedia: () => Promise<void>;
  readonly markPendingMediaPurge: () => Promise<void> | void;
  readonly clearPendingMediaPurge: () => Promise<void> | void;
} {
  return {
    purgeLocalMedia: () => EXPO_MEDIA_FILE_BACKEND.purgeAllMedia(),
    markPendingMediaPurge: () =>
      EXPO_MEDIA_FILE_BACKEND.markPendingMediaPurge?.(),
    clearPendingMediaPurge: () =>
      EXPO_MEDIA_FILE_BACKEND.clearPendingMediaPurge?.(),
  };
}
