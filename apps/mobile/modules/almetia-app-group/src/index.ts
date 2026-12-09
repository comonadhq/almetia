export const ALMETIA_APP_GROUP_ID = "group.com.almetia.shared";

export interface AppGroupFileBackend {
  readonly writeFileAtomic: (
    relativePath: string,
    contents: string,
  ) => Promise<boolean>;
  readonly readFile: (relativePath: string) => Promise<string | null>;
  readonly readFileBase64: (relativePath: string) => Promise<string | null>;
  readonly listFiles: (relativeDir: string) => Promise<readonly string[]>;
  readonly deleteFile: (relativePath: string) => Promise<boolean>;
  readonly moveFileAtomic: (
    fromRelativePath: string,
    toRelativePath: string,
  ) => Promise<boolean>;
  readonly wipeQueue: () => Promise<boolean>;
}

interface NativeAlmetiaAppGroupModule {
  readonly getContainerPath: (appGroupId?: string) => Promise<string | null>;
  readonly writeFileAtomic: (
    appGroupId: string,
    relativePath: string,
    contents: string,
  ) => Promise<boolean>;
  readonly readFile: (
    appGroupId: string,
    relativePath: string,
  ) => Promise<string | null>;
  readonly readFileBase64: (
    appGroupId: string,
    relativePath: string,
  ) => Promise<string | null>;
  readonly listFiles: (
    appGroupId: string,
    relativeDir: string,
  ) => Promise<string[]>;
  readonly deleteFile: (
    appGroupId: string,
    relativePath: string,
  ) => Promise<boolean>;
  readonly moveFileAtomic: (
    appGroupId: string,
    fromRelativePath: string,
    toRelativePath: string,
  ) => Promise<boolean>;
  readonly wipeQueue: (appGroupId: string) => Promise<boolean>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNativeAppGroupModule(
  value: unknown,
): value is NativeAlmetiaAppGroupModule {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.getContainerPath === "function" &&
    typeof value.writeFileAtomic === "function" &&
    typeof value.readFile === "function" &&
    typeof value.readFileBase64 === "function" &&
    typeof value.listFiles === "function" &&
    typeof value.deleteFile === "function" &&
    typeof value.moveFileAtomic === "function" &&
    typeof value.wipeQueue === "function"
  );
}

function getNativeModule(): NativeAlmetiaAppGroupModule | null {
  const root: unknown = globalThis;
  if (!isRecord(root)) {
    return null;
  }
  const expoGlobal = root.expo;
  if (!isRecord(expoGlobal)) {
    return null;
  }
  const modules = expoGlobal.modules;
  if (!isRecord(modules)) {
    return null;
  }
  const candidate = modules.AlmetiaAppGroup;
  return isNativeAppGroupModule(candidate) ? candidate : null;
}

export function isNativeAppGroupAvailable(): boolean {
  return getNativeModule() !== null;
}

export async function getAppGroupContainerPath(
  appGroupId: string = ALMETIA_APP_GROUP_ID,
): Promise<string | null> {
  const nativeModule = getNativeModule();
  if (nativeModule === null) {
    return null;
  }
  return nativeModule.getContainerPath(appGroupId);
}

export function createNativeAppGroupBackend(
  appGroupId: string = ALMETIA_APP_GROUP_ID,
): AppGroupFileBackend | null {
  const nativeModule = getNativeModule();
  if (nativeModule === null) {
    return null;
  }
  return {
    writeFileAtomic: (relativePath, contents) =>
      nativeModule.writeFileAtomic(appGroupId, relativePath, contents),
    readFile: (relativePath) => nativeModule.readFile(appGroupId, relativePath),
    readFileBase64: (relativePath) =>
      nativeModule.readFileBase64(appGroupId, relativePath),
    listFiles: (relativeDir) => nativeModule.listFiles(appGroupId, relativeDir),
    deleteFile: (relativePath) =>
      nativeModule.deleteFile(appGroupId, relativePath),
    moveFileAtomic: (fromRelativePath, toRelativePath) =>
      nativeModule.moveFileAtomic(appGroupId, fromRelativePath, toRelativePath),
    wipeQueue: () => nativeModule.wipeQueue(appGroupId),
  };
}
