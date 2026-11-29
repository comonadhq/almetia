import { BrowserWindow } from "electron";

export const KINDLE_PARTITION = "persist:kindle";
export const KINDLE_NOTEBOOK_URL = "https://read.amazon.com/notebook";

export function openKindleNotebookWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1080,
    height: 780,
    title: "Almetia — Kindle Cloud Sync (On-Device Session)",
    webPreferences: {
      partition: KINDLE_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  void win.loadURL(KINDLE_NOTEBOOK_URL);
  return win;
}
