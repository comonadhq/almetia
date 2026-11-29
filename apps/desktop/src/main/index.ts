import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { logInfo } from "@almetia/logger";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { app, BrowserWindow, globalShortcut, ipcMain } from "electron";
import { startKindleUsbWatcher } from "../companion/kindle-usb";
import { createCompanionApp, generateLaunchToken } from "../companion/server";
import { openKindleNotebookWindow } from "./kindle-window";

const DEFAULT_WEB_URL = process.env.ALMETIA_WEB_URL ?? "http://127.0.0.1:3601";
const DEFAULT_CLOUD_API_URL =
  process.env.ALMETIA_API_URL ?? "http://127.0.0.1:3602";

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
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function bootDesktop() {
  const launchToken = generateLaunchToken();
  const dbPath = join(app.getPath("userData"), "almetia-local.sqlite");
  const driver = await openAutoSqlite(dbPath);
  const store = createLocalSpaceStore(driver);
  store.initSchema();

  const companion = createCompanionApp({
    launchToken,
    store,
    cloudApiBaseUrl: DEFAULT_CLOUD_API_URL,
    cloudAuthToken: process.env.ALMETIA_API_TOKEN ?? "",
  });

  const loopback = await startLoopbackServer(companion);
  logInfo("desktop.companion.started", { url: loopback.url });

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

  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "Almetia",
    icon: join(__dirname, "../../assets/icon.png"),
    webPreferences: {
      preload: join(__dirname, "../preload/index.ts"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await mainWindow.loadURL(DEFAULT_WEB_URL);

  globalShortcut.register("CommandOrControl+Shift+K", () => {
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
