import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  GlobalShortcut,
  WebContents,
  WebFrameMain,
} from "electron";
import { portalOriginArgument, QUICK_CAPTURE } from "../preload/bridge";

interface PortalWindow extends Pick<
  BrowserWindow,
  "show" | "focus" | "isDestroyed" | "loadURL"
> {
  readonly webContents: Pick<WebContents, "isLoadingMainFrame"> & {
    readonly mainFrame: Pick<WebFrameMain, "origin" | "send">;
    on(event: "did-finish-load", listener: () => void): void;
  };
}

interface PortalOptions {
  readonly createWindow: (
    options: BrowserWindowConstructorOptions,
  ) => PortalWindow;
  readonly shortcutUnavailable: () => void;
  readonly registerShortcut: GlobalShortcut["register"];
  readonly webUrl: string;
  readonly preloadPath: string;
  readonly iconPath?: string;
}

export function startPortal(options: PortalOptions) {
  const { origin, protocol } = new URL(options.webUrl);
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("The desktop portal needs an HTTP or HTTPS URL");
  }

  function createMainWindow() {
    const win = options.createWindow({
      width: 1280,
      height: 860,
      title: "Almetia",
      ...(options.iconPath ? { icon: options.iconPath } : {}),
      webPreferences: {
        preload: options.preloadPath,
        additionalArguments: [portalOriginArgument(origin)],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const { webContents } = win;
    let state: "loading" | "pending" | "ready" = "loading";
    function notify() {
      const frame = webContents.mainFrame;
      if (frame.origin === origin) frame.send(QUICK_CAPTURE);
    }
    webContents.on("did-finish-load", () => {
      if (state === "pending") notify();
      state = "ready";
    });
    void win.loadURL(options.webUrl);
    return {
      win,
      requestSave() {
        if (state === "ready" && !webContents.isLoadingMainFrame()) notify();
        else state = "pending";
      },
    };
  }

  let portal = createMainWindow();
  function activate() {
    if (portal.win.isDestroyed()) portal = createMainWindow();
    portal.win.show();
  }

  const registered = options.registerShortcut(
    "CommandOrControl+Shift+K",
    () => {
      activate();
      portal.win.focus();
      portal.requestSave();
    },
  );
  if (!registered) options.shortcutUnavailable();
  return activate;
}
