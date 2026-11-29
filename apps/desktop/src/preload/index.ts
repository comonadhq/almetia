import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("almetiaDesktop", {
  openKindleSync: () => ipcRenderer.invoke("almetia:open-kindle-sync"),
  getCompanionConnection: () =>
    ipcRenderer.invoke("almetia:get-companion-connection"),
});
