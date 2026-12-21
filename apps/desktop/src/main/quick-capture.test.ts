import { EventEmitter } from "node:events";
import { expect, mock, test } from "bun:test";
import type { BrowserWindowConstructorOptions } from "electron";
import { createDesktopBridge } from "../preload/bridge";
import { startPortal } from "./portal";

const portalUrl = "http://127.0.0.1:3601/library";
const portalOrigin = new URL(portalUrl).origin;

function desktop(available = true) {
  const effects: unknown[] = [];
  const shortcuts = new EventEmitter();
  const createWindow = mock((options: BrowserWindowConstructorOptions) => {
    const renderer = new EventEmitter();
    const bridge = createDesktopBridge({
      origin: portalOrigin,
      isMainFrame: true,
      argv: options.webPreferences?.additionalArguments ?? [],
      ipcRenderer: {
        on: (channel, listener) => renderer.on(channel, listener),
        invoke: async (channel) => effects.push(["invoke", channel]),
      },
    });
    const frame = {
      origin: portalOrigin,
      send(channel: string, ...args: unknown[]) {
        effects.push(["send", channel, ...args]);
        renderer.emit(channel, { sender: renderer }, ...args);
      },
    };
    const events = new EventEmitter();
    let destroyed = false;
    let loading = true;
    return {
      bridge,
      show: () => effects.push("show"),
      focus: () => effects.push("focus"),
      isDestroyed: () => destroyed,
      close() {
        destroyed = true;
      },
      loadURL: async (url: string) => {
        effects.push(["load", url]);
      },
      finishLoad() {
        loading = false;
        events.emit("did-finish-load");
      },
      webContents: {
        mainFrame: frame,
        isLoadingMainFrame: () => loading,
        on: events.on.bind(events),
      },
    };
  });
  const activate = startPortal({
    createWindow,
    webUrl: portalUrl,
    preloadPath: "/preload.cjs",
    shortcutUnavailable: () => effects.push("shortcut unavailable"),
    registerShortcut: (key, callback) => {
      if (!available) return false;
      shortcuts.on(key, callback);
      return true;
    },
  });
  function current() {
    const result = createWindow.mock.results.at(-1);
    if (result?.type !== "return" || !result.value.bridge) {
      throw new Error("Expected the portal bridge");
    }
    return { win: result.value, bridge: result.value.bridge };
  }
  return {
    activate,
    createWindow,
    current,
    effects,
    press: () => shortcuts.emit("CommandOrControl+Shift+K"),
  };
}

test("A live window gets a Save signal only on the portal origin [control:desktop-save-live]", () => {
  const { createWindow, current, effects, press } = desktop();
  const { win, bridge } = current();
  const receive = mock(() => {});
  win.finishLoad();
  bridge.onQuickCapture(receive);
  expect(createWindow.mock.calls[0]?.[0].webPreferences).toMatchObject({
    preload: "/preload.cjs",
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  });
  press();
  expect(effects).toEqual([
    ["load", portalUrl],
    "show",
    "focus",
    ["send", "almetia:quick-capture"],
  ]);
  expect(receive.mock.calls).toEqual([[]]);
  win.webContents.mainFrame.origin = "https://read.amazon.com";
  press();
  expect(receive.mock.calls).toEqual([[]]);
  expect(effects.slice(4)).toEqual(["show", "focus"]);
});

test("Two presses recreate one portal and reach one listener after load [control:desktop-save-startup]", () => {
  const { current, createWindow, press, activate, effects } = desktop();
  const initial = current();
  initial.win.close();
  press();
  press();
  const { win, bridge } = current();
  expect(createWindow.mock.calls).toHaveLength(2);
  expect(effects).toEqual([
    ["load", portalUrl],
    ["load", portalUrl],
    "show",
    "focus",
    "show",
    "focus",
  ]);
  win.finishLoad();
  expect(effects.slice(6)).toEqual([["send", "almetia:quick-capture"]]);
  press();
  const first = mock(() => {});
  const unsubscribe = bridge.onQuickCapture(first);
  expect(first.mock.calls).toEqual([[]]);
  unsubscribe();
  const second = mock(() => {});
  const unmount = bridge.onQuickCapture(second);
  activate();
  expect(second.mock.calls).toEqual([]);
  press();
  expect(second.mock.calls).toEqual([[]]);
  unmount();
  press();
  press();
  const third = mock(() => {});
  bridge.onQuickCapture(third);
  expect(third.mock.calls).toEqual([[]]);
  expect(second.mock.calls).toEqual([[]]);
  expect(first.mock.calls).toEqual([[]]);
});

test("Only the configured portal in the main frame has a desktop bridge [control:desktop-save-origin]", () => {
  const { createWindow } = desktop();
  const argv =
    createWindow.mock.calls[0]?.[0].webPreferences?.additionalArguments ?? [];
  const ipcRenderer = { on: mock(() => {}), invoke: mock(async () => {}) };
  for (const frame of [
    { origin: portalOrigin, isMainFrame: false },
    { origin: "http://127.0.0.1:3602", isMainFrame: true },
    { origin: "https://read.amazon.com", isMainFrame: true },
  ]) {
    expect(
      createDesktopBridge({ ...frame, argv, ipcRenderer }),
    ).toBeUndefined();
  }
  expect(ipcRenderer.on.mock.calls).toEqual([]);
  const bridge = createDesktopBridge({
    origin: portalOrigin,
    isMainFrame: true,
    argv,
    ipcRenderer,
  });
  expect(Object.keys(bridge ?? {}).sort()).toEqual([
    "getCompanionConnection",
    "onQuickCapture",
    "openKindleSync",
  ]);
  expect(ipcRenderer.on.mock.calls).toHaveLength(1);
});

test("A stale cleanup cannot remove a remounted Save listener [control:desktop-save-remount]", () => {
  const { current, press } = desktop();
  const { win, bridge } = current();
  win.finishLoad();
  const receive = mock(() => {});
  const previous = bridge.onQuickCapture(receive);
  bridge.onQuickCapture(receive);
  previous();
  press();
  expect(receive.mock.calls).toEqual([[]]);
});

test("a shortcut conflict leaves the portal available and tells the reader [control:desktop-save-taken]", () => {
  const { effects, press, activate } = desktop(false);
  activate();
  expect(press()).toBe(false);
  expect(effects).toEqual([
    ["load", portalUrl],
    "shortcut unavailable",
    "show",
  ]);
});
