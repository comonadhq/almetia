import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { logError, logInfo } from "@almetia/logger";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
  wipe,
} from "@almetia/sqlite-sync";
import type {
  App as ElectronApp,
  BrowserWindow as ElectronBrowserWindow,
  BrowserWindowConstructorOptions,
} from "electron";
import { z } from "zod";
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
      readonly previousSpaceId: string;
      readonly wiped: true;
      readonly warned: boolean;
      readonly discardedPendingCount: number;
      readonly store: LocalSpaceStore;
    }
  | {
      readonly status: "cancelled";
      readonly spaceId: string;
      readonly previousSpaceId: string;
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
  const previousSpaceId = options.store.getActiveSpaceId();

  if (previousSpaceId === null || previousSpaceId === nextSpaceId) {
    options.store.setActiveSpaceId(nextSpaceId);
    return {
      status: "kept",
      spaceId: nextSpaceId,
      previousSpaceId,
      wiped: false,
      warned: false,
      discardedPendingCount: 0,
      store: options.store,
    };
  }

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
  let store = createLocalSpaceStore(driver);
  store.initSchema();

  let spaceAllowed = true;
  if (cloudAuthToken.length > 0) {
    try {
      const guardResult = await spaceGuard({
        store,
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
      });
      store = guardResult.store;
      spaceAllowed = guardResult.status !== "cancelled";
    } catch (error) {
      logError("desktop.space_guard.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const companion = createCompanionApp({
    launchToken,
    store,
    cloudApiBaseUrl: DEFAULT_CLOUD_API_URL,
    cloudAuthToken,
  });

  const loopback = await startLoopbackServer(companion);
  logInfo("desktop.companion.started", {
    url: loopback.url,
    webUrl: DEFAULT_WEB_URL,
    cloudApiUrl: DEFAULT_CLOUD_API_URL,
    hasCloudToken: cloudAuthToken.length > 0,
  });

  if (cloudAuthToken.length > 0 && spaceAllowed) {
    try {
      const synced = await pullDelta({
        store,
        cloudApiBaseUrl: DEFAULT_CLOUD_API_URL,
        cloudAuthToken,
        fetchFn: (input, init) => fetch(input, init),
      });
      logInfo("desktop.sync.ready", {
        cursorSeq: synced.cursorSeq,
        documentsCount: synced.documentsCount,
        highlightsCount: synced.highlightsCount,
      });
    } catch (error) {
      logError("desktop.sync.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const usbWatcher = startKindleUsbWatcher({
    onClippings: async (clippingsText) => {
      await companion.fetch(
        new Request(`${loopback.url}/kindle/import-clippings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${launchToken}`,
          },
          body: JSON.stringify({ clippingsText }),
        }),
      );
    },
  });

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
    usbWatcher.stop();
    store.close();
    void loopback.close();
  });
}

if (typeof process.versions.electron === "string") {
  void bootDesktop();
}
