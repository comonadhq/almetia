import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { logError, logInfo } from "@almetia/logger";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
  type SyncCursorState,
  wipe,
} from "@almetia/sqlite-sync";
import type {
  App as ElectronApp,
  BrowserWindow as ElectronBrowserWindow,
  BrowserWindowConstructorOptions,
} from "electron";
import { z } from "zod";
import type { OpenReadOnlySqliteFn } from "../companion/apple-books-local";
import { startKindleUsbWatcher } from "../companion/kindle-usb";
import {
  type CompanionFetch,
  createCompanionApp,
  generateLaunchToken,
  pullDelta,
} from "../companion/server";

const DEFAULT_WEB_URL =
  process.env.ALMETIA_WEB_URL ?? "https://app.almetia.com";
const DEFAULT_CLOUD_API_URL =
  process.env.ALMETIA_API_URL ?? "https://api.almetia.com";

const SpaceMeResponseSchema = z.object({
  id: z.string().min(1),
});

export interface SpaceGuardOptions {
  readonly store: LocalSpaceStore;
  readonly dbPath?: string;
  readonly cloudApiBaseUrl: string;
  readonly cloudAuthToken: string;
  readonly fetchFn?: CompanionFetch;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly clearSessionKeys?: () => Promise<void> | void;
}

export type SpaceGuardResult =
  | {
      readonly status: "kept";
      readonly spaceId: string;
      readonly previousSpaceId: string | null;
      readonly wiped: false;
      readonly warned: false;
      readonly discardedPendingCount: 0;
      readonly store: LocalSpaceStore;
    }
  | {
      readonly status: "wiped";
      readonly spaceId: string;
      readonly previousSpaceId: string | null;
      readonly wiped: true;
      readonly warned: boolean;
      readonly discardedPendingCount: number;
      readonly store: LocalSpaceStore;
    }
  | {
      readonly status: "cancelled";
      readonly spaceId: string;
      readonly previousSpaceId: string | null;
      readonly wiped: false;
      readonly warned: true;
      readonly pendingCount: number;
      readonly store: LocalSpaceStore;
    };

async function removeSqliteFiles(dbPath: string): Promise<void> {
  await rm(dbPath, { force: true });
  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
}

export async function spaceGuard(
  options: SpaceGuardOptions,
): Promise<SpaceGuardResult> {
  const fetchFn: CompanionFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const cloudBase = options.cloudApiBaseUrl.replace(/\/$/, "");
  const resp = await fetchFn(`${cloudBase}/v1/space/me`, {
    headers: {
      authorization: `Bearer ${options.cloudAuthToken}`,
    },
  });
  if (!resp.ok) {
    throw new Error(`Desktop Space lookup failed with HTTP ${resp.status}`);
  }
  const { id: nextSpaceId } = SpaceMeResponseSchema.parse(await resp.json());
  const cachedSpace = options.store.resolveCachedSpace();

  switch (cachedSpace.kind) {
    case "empty":
      options.store.setActiveSpaceId(nextSpaceId);
      return {
        status: "kept",
        spaceId: nextSpaceId,
        previousSpaceId: null,
        wiped: false,
        warned: false,
        discardedPendingCount: 0,
        store: options.store,
      };
    case "assigned":
      if (cachedSpace.spaceId === nextSpaceId) {
        options.store.setActiveSpaceId(nextSpaceId);
        return {
          status: "kept",
          spaceId: nextSpaceId,
          previousSpaceId: cachedSpace.spaceId,
          wiped: false,
          warned: false,
          discardedPendingCount: 0,
          store: options.store,
        };
      }
      break;
    case "ambiguous":
    case "unowned_data":
      break;
    default: {
      const unhandled: never = cachedSpace;
      return unhandled;
    }
  }

  const previousSpaceId =
    cachedSpace.kind === "assigned" ? cachedSpace.spaceId : null;

  const pendingCount = options.store.countPendingOutbox();
  if (pendingCount > 0 && options.force !== true) {
    const confirmed =
      options.confirmDiscardPending !== undefined
        ? await options.confirmDiscardPending(pendingCount)
        : false;
    if (!confirmed) {
      return {
        status: "cancelled",
        spaceId: nextSpaceId,
        previousSpaceId,
        wiped: false,
        warned: true,
        pendingCount,
        store: options.store,
      };
    }
  }

  wipe(options.store);
  await options.clearSessionKeys?.();

  let activeStore = options.store;
  if (options.dbPath !== undefined && options.dbPath !== ":memory:") {
    options.store.close();
    await removeSqliteFiles(options.dbPath);
    const freshDriver = await openAutoSqlite(options.dbPath);
    activeStore = createLocalSpaceStore(freshDriver);
    activeStore.initSchema();
  }
  activeStore.setActiveSpaceId(nextSpaceId);

  return {
    status: "wiped",
    spaceId: nextSpaceId,
    previousSpaceId,
    wiped: true,
    warned: pendingCount > 0,
    discardedPendingCount: pendingCount,
    store: activeStore,
  };
}

export type DesktopCloudSyncState =
  | {
      readonly status: "enabled";
      readonly spaceId: string;
      readonly guardStatus: "kept" | "wiped";
    }
  | {
      readonly status: "disabled";
      readonly reason:
        "no_token" | "space_switch_cancelled" | "space_guard_failed";
      readonly message: string;
    };

export interface DesktopCompanionBootstrapOptions {
  readonly launchToken: string;
  readonly store: LocalSpaceStore;
  readonly dbPath?: string;
  readonly cloudApiBaseUrl: string;
  readonly cloudAuthToken: string;
  readonly kindleUsbPath?: string;
  readonly appleBooksLibraryPath?: string;
  readonly appleBooksAnnotationPath?: string;
  readonly koboUsbSqlitePath?: string;
  readonly openReadOnlySqliteFn?: OpenReadOnlySqliteFn;
  readonly fetchFn?: CompanionFetch;
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
  readonly clearSessionKeys?: () => Promise<void> | void;
  readonly startWatcher?: (
    onClippings: (clippingsText: string) => Promise<void>,
  ) => { readonly stop: () => void };
  readonly onGuardError?: (error: unknown) => void;
  readonly onStartupSyncError?: (error: unknown) => void;
}

export interface DesktopCompanionBootstrapResult {
  readonly store: LocalSpaceStore;
  readonly companion: ReturnType<typeof createCompanionApp>;
  readonly cloudSyncState: DesktopCloudSyncState;
  readonly startupSync: SyncCursorState | null;
  readonly usbWatcherStarted: boolean;
  readonly stopWatcher: () => void;
}

export async function initializeDesktopCompanion(
  options: DesktopCompanionBootstrapOptions,
): Promise<DesktopCompanionBootstrapResult> {
  const fetchFn: CompanionFetch =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  let store = options.store;
  let cloudSyncState: DesktopCloudSyncState = {
    status: "disabled",
    reason: "no_token",
    message: "Desktop cloud token is not configured.",
  };

  if (options.cloudAuthToken.length > 0) {
    try {
      const guardResult = await spaceGuard({
        store,
        ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
        cloudApiBaseUrl: options.cloudApiBaseUrl,
        cloudAuthToken: options.cloudAuthToken,
        fetchFn,
        ...(options.confirmDiscardPending !== undefined
          ? { confirmDiscardPending: options.confirmDiscardPending }
          : {}),
        ...(options.force !== undefined ? { force: options.force } : {}),
        ...(options.clearSessionKeys !== undefined
          ? { clearSessionKeys: options.clearSessionKeys }
          : {}),
      });
      store = guardResult.store;
      cloudSyncState =
        guardResult.status === "cancelled"
          ? {
              status: "disabled",
              reason: "space_switch_cancelled",
              message:
                "Space switch was cancelled; cloud sync is disabled until the Space guard succeeds.",
            }
          : {
              status: "enabled",
              spaceId: guardResult.spaceId,
              guardStatus: guardResult.status,
            };
    } catch (error) {
      options.onGuardError?.(error);
      cloudSyncState = {
        status: "disabled",
        reason: "space_guard_failed",
        message:
          "Space verification failed; cloud sync is disabled until the Space guard succeeds.",
      };
    }
  }

  const companion = createCompanionApp({
    launchToken: options.launchToken,
    store,
    cloudApiBaseUrl: options.cloudApiBaseUrl,
    cloudAuthToken:
      cloudSyncState.status === "enabled" ? options.cloudAuthToken : "",
    cloudSyncEnabled: cloudSyncState.status === "enabled",
    ...(cloudSyncState.status === "disabled"
      ? { cloudSyncDisabledReason: cloudSyncState.message }
      : {}),
    ...(options.kindleUsbPath !== undefined
      ? { kindleUsbPath: options.kindleUsbPath }
      : {}),
    ...(options.appleBooksLibraryPath !== undefined
      ? { appleBooksLibraryPath: options.appleBooksLibraryPath }
      : {}),
    ...(options.appleBooksAnnotationPath !== undefined
      ? { appleBooksAnnotationPath: options.appleBooksAnnotationPath }
      : {}),
    ...(options.koboUsbSqlitePath !== undefined
      ? { koboUsbSqlitePath: options.koboUsbSqlitePath }
      : {}),
    ...(options.openReadOnlySqliteFn !== undefined
      ? { openReadOnlySqliteFn: options.openReadOnlySqliteFn }
      : {}),
    fetchFn,
  });

  let startupSync: SyncCursorState | null = null;
  let usbWatcher: { readonly stop: () => void } | null = null;

  if (cloudSyncState.status === "enabled") {
    try {
      startupSync = await pullDelta({
        store,
        cloudApiBaseUrl: options.cloudApiBaseUrl,
        cloudAuthToken: options.cloudAuthToken,
        fetchFn,
      });
    } catch (error) {
      options.onStartupSyncError?.(error);
    }

    const startWatcher =
      options.startWatcher ??
      ((onClippings: (clippingsText: string) => Promise<void>) =>
        startKindleUsbWatcher({
          ...(options.kindleUsbPath !== undefined
            ? { filePath: options.kindleUsbPath }
            : {}),
          onClippings,
        }));
    usbWatcher = startWatcher(async (clippingsText) => {
      await companion.fetch(
        new Request("http://127.0.0.1/kindle/import-clippings", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.launchToken}`,
          },
          body: JSON.stringify({ clippingsText }),
        }),
      );
    });
  }

  return {
    store,
    companion,
    cloudSyncState,
    startupSync,
    usbWatcherStarted: usbWatcher !== null,
    stopWatcher: () => {
      usbWatcher?.stop();
    },
  };
}

function resolveAssetPaths(electronApp: ElectronApp): {
  readonly preloadPath: string;
  readonly iconPath: string;
} {
  const appRoot = electronApp.getAppPath();
  return {
    preloadPath: join(appRoot, "dist/preload/index.cjs"),
    iconPath: join(appRoot, "assets/icon.png"),
  };
}

function resolveBoundPort(
  address: string | { readonly port: number } | null,
): number {
  if (address === null || typeof address === "string") {
    throw new Error(
      "Loopback companion server failed to bind an ephemeral TCP port",
    );
  }
  return address.port;
}

async function startLoopbackServer(
  companion: ReturnType<typeof createCompanionApp>,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = `http://127.0.0.1${req.url ?? "/"}`;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }
    const method = req.method ?? "GET";
    const init: RequestInit = { method, headers };
    if (method !== "GET" && method !== "HEAD" && chunks.length > 0) {
      init.body = Buffer.concat(chunks);
    }
    const response = await companion.fetch(new Request(url, init));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const body = Buffer.from(await response.arrayBuffer());
    res.end(body);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = resolveBoundPort(server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createMainWindow(
  BrowserWindowCtor: new (
    options?: BrowserWindowConstructorOptions,
  ) => ElectronBrowserWindow,
  preloadPath: string,
  iconPath: string,
): ElectronBrowserWindow {
  const win = new BrowserWindowCtor({
    width: 1280,
    height: 860,
    title: "Almetia",
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  void win.loadURL(DEFAULT_WEB_URL);
  return win;
}

async function bootDesktop() {
  const electron = await import("electron");
  const { app, BrowserWindow, dialog, globalShortcut, ipcMain } = electron;
  const { openKindleNotebookWindow } = await import("./kindle-window");

  await app.whenReady();

  const { preloadPath, iconPath } = resolveAssetPaths(app);
  if (process.platform === "darwin" && existsSync(iconPath)) {
    app.dock?.setIcon(iconPath);
  }

  const launchToken = generateLaunchToken();
  const cloudAuthToken = process.env.ALMETIA_API_TOKEN?.trim() ?? "";
  const dbPath = join(app.getPath("userData"), "almetia-local.sqlite");
  const driver = await openAutoSqlite(dbPath);
  const initialStore = createLocalSpaceStore(driver);
  initialStore.initSchema();

  const bootstrapped = await initializeDesktopCompanion({
    launchToken,
    store: initialStore,
    dbPath,
    cloudApiBaseUrl: DEFAULT_CLOUD_API_URL,
    cloudAuthToken,
    fetchFn: (input, init) => fetch(input, init),
    confirmDiscardPending: async (pendingCount) => {
      const choice = await dialog.showMessageBox({
        type: "warning",
        buttons: ["Cancel", "Switch Space and wipe local data"],
        defaultId: 0,
        cancelId: 0,
        message: "Desktop token belongs to a different Space.",
        detail: `${String(pendingCount)} local change(s) wait to sync. Switching wipes local data.`,
      });
      return choice.response === 1;
    },
    onGuardError: (error) => {
      logError("desktop.space_guard.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    },
    onStartupSyncError: (error) => {
      logError("desktop.sync.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const store = bootstrapped.store;
  const loopback = await startLoopbackServer(bootstrapped.companion);
  logInfo("desktop.companion.started", {
    url: loopback.url,
    webUrl: DEFAULT_WEB_URL,
    cloudApiUrl: DEFAULT_CLOUD_API_URL,
    hasCloudToken: cloudAuthToken.length > 0,
    cloudSyncStatus: bootstrapped.cloudSyncState.status,
  });

  if (bootstrapped.startupSync !== null) {
    logInfo("desktop.sync.ready", {
      cursorSeq: bootstrapped.startupSync.cursorSeq,
      documentsCount: bootstrapped.startupSync.documentsCount,
      highlightsCount: bootstrapped.startupSync.highlightsCount,
    });
  }

  ipcMain.handle("almetia:open-kindle-sync", () => {
    openKindleNotebookWindow();
    return { opened: true };
  });

  ipcMain.handle("almetia:get-companion-connection", () => ({
    url: loopback.url,
    token: launchToken,
  }));

  let mainWindow = createMainWindow(BrowserWindow, preloadPath, iconPath);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow(BrowserWindow, preloadPath, iconPath);
    } else {
      mainWindow.show();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  globalShortcut.register("CommandOrControl+Shift+K", () => {
    if (mainWindow.isDestroyed()) {
      mainWindow = createMainWindow(BrowserWindow, preloadPath, iconPath);
      return;
    }
    mainWindow.show();
    mainWindow.focus();
  });

  app.on("before-quit", () => {
    globalShortcut.unregisterAll();
    bootstrapped.stopWatcher();
    store.close();
    void loopback.close();
  });
}

if (typeof process.versions.electron === "string") {
  void bootDesktop();
}
