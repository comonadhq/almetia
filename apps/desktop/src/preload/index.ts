import { contextBridge, ipcRenderer } from "electron";
import { createDesktopBridge } from "./bridge";

const bridge = createDesktopBridge({
  origin: window.location.origin,
  isMainFrame: process.isMainFrame,
  argv: process.argv,
  ipcRenderer,
});
if (bridge) contextBridge.exposeInMainWorld("almetiaDesktop", bridge);
