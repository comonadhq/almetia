import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { logError, logInfo } from "@almetia/logger";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { app, BrowserWindow, globalShortcut, ipcMain } from "electron";
import { startKindleUsbWatcher } from "../companion/kindle-usb";
import {
  createCompanionApp,
  generateLaunchToken,
  pullDelta,
} from "../companion/server";
import { openKindleNotebookWindow } from "./kindle-window";

const DEFAULT_WEB_URL =
  process.env.ALMETIA_WEB_URL ?? "https://app.almetia.com";
const DEFAULT_CLOUD_API_URL =
  process.env.ALMETIA_API_URL ?? "https://api.almetia.com";

function resolveAssetPaths(): {
  readonly preloadPath: string;
  readonly iconPath: string;
} {
  const appRoot = app.getAppPath();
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
  preloadPath: string,
  iconPath: string,
): BrowserWindow {
  const win = new BrowserWindow({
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
  const { preloadPath, iconPath } = resolveAssetPaths();
  if (process.platform === "darwin" && existsSync(iconPath)) {
    app.dock?.setIcon(iconPath);
  }

  const launchToken = generateLaunchToken();
  const cloudAuthToken = process.env.ALMETIA_API_TOKEN?.trim() ?? "";
  const dbPath = join(app.getPath("userData"), "almetia-local.sqlite");
  const driver = await openAutoSqlite(dbPath);
  const store = createLocalSpaceStore(driver);
  store.initSchema();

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

  if (cloudAuthToken.length > 0) {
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

  let mainWindow = createMainWindow(preloadPath, iconPath);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow(preloadPath, iconPath);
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
      mainWindow = createMainWindow(preloadPath, iconPath);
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

void app.whenReady().then(() => bootDesktop());
