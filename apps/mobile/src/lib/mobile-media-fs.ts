import { Directory, File, Paths } from "expo-file-system";
import {
  MOBILE_MEDIA_CACHE_DIR_NAME,
  type MobileMediaFileBackend,
} from "./mobile-media";

function sanitizePathSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getRootMediaDirectory(): Directory {
  return new Directory(Paths.cache, MOBILE_MEDIA_CACHE_DIR_NAME);
}

function getSpaceMediaDirectory(spaceId: string): Directory {
  return new Directory(
    getRootMediaDirectory(),
    sanitizePathSegment(spaceId.toLowerCase()),
  );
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

const EXPO_MEDIA_FILE_BACKEND: MobileMediaFileBackend = {
  mediaFilePath(spaceId, contentHash, extension) {
    const dir = getSpaceMediaDirectory(spaceId);
    const safeName = `${sanitizePathSegment(contentHash.toLowerCase())}.${sanitizePathSegment(extension.toLowerCase())}`;
    return new File(dir, safeName).uri;
  },
  async ensureSpaceMediaDir(spaceId) {
    const dir = getSpaceMediaDirectory(spaceId);
    if (!dir.exists) {
      dir.create({ idempotent: true, intermediates: true });
    }
  },
  async fileExists(path) {
    try {
      return new File(path).exists;
    } catch {
      return false;
    }
  },
  async downloadToPath(url, targetPath) {
    const target = new File(targetPath);
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const staging = new File(
      target.parentDirectory,
      `${target.name}.tmp-${suffix}`,
    );
    const stagingPath = staging.uri;
    try {
      await File.downloadFileAsync(url, staging, { idempotent: true });
      await staging.move(target, { overwrite: true });
    } catch (error) {
      deleteFileQuietly(new File(stagingPath));
      throw error;
    }
  },
  async deleteFileIfExists(path) {
    const file = new File(path);
    if (file.exists) {
      file.delete();
    }
  },
  async purgeAllMedia() {
    try {
      const root = getRootMediaDirectory();
      if (root.exists) {
        root.delete();
      }
    } catch {
      return;
    }
  },
};

export function createExpoMediaFileBackend(): MobileMediaFileBackend {
  return EXPO_MEDIA_FILE_BACKEND;
}

export function purgeExpoMediaCacheSync(): void {
  try {
    const root = getRootMediaDirectory();
    if (root.exists) {
      root.delete();
    }
  } catch {
    return;
  }
}
