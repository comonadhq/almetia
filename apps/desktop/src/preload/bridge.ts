export const QUICK_CAPTURE = "almetia:quick-capture";

export function portalOriginArgument(origin: string) {
  return `--almetia-portal-origin=${origin}`;
}

interface PreloadOptions {
  readonly origin: string;
  readonly isMainFrame: boolean;
  readonly argv: readonly string[];
  readonly ipcRenderer: {
    on(channel: string, listener: () => void): void;
    invoke(channel: string): Promise<unknown>;
  };
}

export function createDesktopBridge({
  origin,
  isMainFrame,
  argv,
  ipcRenderer,
}: PreloadOptions) {
  if (
    !isMainFrame ||
    origin === "null" ||
    !argv.includes(portalOriginArgument(origin))
  ) {
    return undefined;
  }

  let capture: "idle" | "pending" | (() => void) = "idle";
  ipcRenderer.on(QUICK_CAPTURE, () => {
    if (typeof capture === "function") capture();
    else capture = "pending";
  });

  return {
    onQuickCapture(listener: () => void) {
      if (typeof listener !== "function")
        throw new TypeError("Expected a Save listener");
      const pending = capture === "pending";
      const notify = () => listener();
      capture = notify;
      if (pending) notify();
      return () => {
        if (capture === notify) capture = "idle";
      };
    },
    openKindleSync: () => ipcRenderer.invoke("almetia:open-kindle-sync"),
    getCompanionConnection: () =>
      ipcRenderer.invoke("almetia:get-companion-connection"),
  };
}
