import type { ExtensionBrowser } from "@almetia/schemas";

export const EXTENSION_BROWSERS: readonly ExtensionBrowser[] = [
  "chrome",
  "edge",
  "firefox",
];

export const EXTENSION_REDIRECT_PATH = "almetia" as const;
export const FIREFOX_GECKO_ID = "clipper@almetia.com" as const;
export const FIREFOX_STRICT_MIN_VERSION = "140.0" as const;
export const FIREFOX_DATA_COLLECTION_PERMISSIONS = {
  required: ["websiteContent", "browsingActivity"] as const,
} as const;

export const COMMON_PERMISSIONS = [
  "activeTab",
  "alarms",
  "contextMenus",
  "identity",
  "scripting",
  "storage",
] as const;

export const CHROMIUM_PERMISSIONS = [
  ...COMMON_PERMISSIONS,
  "sidePanel",
] as const;

export const HOST_PERMISSIONS = ["https://api.almetia.com/*"] as const;
export const OPTIONAL_HOST_PERMISSIONS = [
  "http://127.0.0.1/*",
  "http://localhost/*",
] as const;

const EXTENSION_ICONS = {
  "16": "icons/icon-16.png",
  "32": "icons/icon-32.png",
  "48": "icons/icon-48.png",
  "128": "icons/icon-128.png",
} as const;

const ACTION_ICONS = {
  "16": "icons/icon-16.png",
  "32": "icons/icon-32.png",
  "48": "icons/icon-48.png",
} as const;

export const FIREFOX_ACTION_THEME_ICONS = [
  {
    size: 16,
    dark: "icons/icon-dark-16.png",
    light: "icons/icon-light-16.png",
  },
  {
    size: 32,
    dark: "icons/icon-dark-32.png",
    light: "icons/icon-light-32.png",
  },
  {
    size: 48,
    dark: "icons/icon-dark-48.png",
    light: "icons/icon-light-48.png",
  },
] as const;

export interface ChromiumExtensionManifest {
  readonly manifest_version: 3;
  readonly name: string;
  readonly short_name: string;
  readonly version: string;
  readonly description: string;
  readonly icons: typeof EXTENSION_ICONS;
  readonly permissions: readonly string[];
  readonly host_permissions: readonly string[];
  readonly optional_host_permissions: readonly string[];
  readonly background: {
    readonly service_worker: "background.js";
    readonly type: "module";
  };
  readonly action: {
    readonly default_title: string;
    readonly default_popup: "popup.html";
    readonly default_icon: typeof ACTION_ICONS;
  };
  readonly side_panel: {
    readonly default_path: "sidepanel.html";
  };
  readonly commands: Readonly<
    Record<
      string,
      {
        readonly suggested_key: {
          readonly default: string;
          readonly mac: string;
        };
        readonly description: string;
      }
    >
  >;
}

export interface FirefoxExtensionManifest {
  readonly manifest_version: 3;
  readonly name: string;
  readonly short_name: string;
  readonly version: string;
  readonly description: string;
  readonly icons: typeof EXTENSION_ICONS;
  readonly permissions: readonly string[];
  readonly host_permissions: readonly string[];
  readonly optional_permissions: readonly string[];
  readonly background: {
    readonly scripts: readonly ["background.js"];
    readonly type: "module";
  };
  readonly action: {
    readonly default_title: string;
    readonly default_popup: "popup.html";
    readonly default_icon: typeof ACTION_ICONS;
    readonly theme_icons: typeof FIREFOX_ACTION_THEME_ICONS;
  };
  readonly sidebar_action: {
    readonly default_panel: "sidepanel.html";
    readonly default_title: string;
    readonly default_icon: typeof ACTION_ICONS;
  };
  readonly browser_specific_settings: {
    readonly gecko: {
      readonly id: typeof FIREFOX_GECKO_ID;
      readonly strict_min_version: typeof FIREFOX_STRICT_MIN_VERSION;
      readonly data_collection_permissions: {
        readonly required: readonly ["websiteContent", "browsingActivity"];
      };
    };
  };
  readonly commands: Readonly<
    Record<
      string,
      {
        readonly suggested_key: {
          readonly default: string;
          readonly mac: string;
        };
        readonly description: string;
      }
    >
  >;
}

export type ExtensionManifest =
  ChromiumExtensionManifest | FirefoxExtensionManifest;

const COMMON_COMMANDS = {
  _execute_action: {
    suggested_key: {
      default: "Alt+Shift+A",
      mac: "Command+Shift+A",
    },
    description: "Open Almetia Web Clipper",
  },
  "clip-selection": {
    suggested_key: {
      default: "Alt+Shift+H",
      mac: "Command+Shift+H",
    },
    description: "Save active page and selected text to Almetia",
  },
  "open-sidepanel": {
    suggested_key: {
      default: "Alt+Shift+S",
      mac: "Command+Shift+S",
    },
    description: "Open Almetia Sidepanel",
  },
} as const;

/** Builds a browser-specific MV3 manifest from one shared definition. */
export function buildExtensionManifest(
  target: ExtensionBrowser,
  options?: { readonly version?: string },
): ExtensionManifest {
  const version = options?.version ?? "0.1.0";
  const base = {
    manifest_version: 3 as const,
    name: "Almetia Web Clipper",
    short_name: "Almetia",
    version,
    description:
      "Save web pages, images, and highlights directly to your Almetia Triage Inbox, Projects, and Second Brain.",
    icons: EXTENSION_ICONS,
    host_permissions: [...HOST_PERMISSIONS],
    action: {
      default_title: "Save to Almetia",
      default_popup: "popup.html" as const,
      default_icon: ACTION_ICONS,
    },
    commands: COMMON_COMMANDS,
  };

  if (target === "firefox") {
    return {
      ...base,
      permissions: [...COMMON_PERMISSIONS],
      optional_permissions: [...OPTIONAL_HOST_PERMISSIONS],
      action: {
        ...base.action,
        theme_icons: FIREFOX_ACTION_THEME_ICONS,
      },
      background: {
        scripts: ["background.js"],
        type: "module",
      },
      sidebar_action: {
        default_panel: "sidepanel.html",
        default_title: "Almetia",
        default_icon: ACTION_ICONS,
      },
      browser_specific_settings: {
        gecko: {
          id: FIREFOX_GECKO_ID,
          strict_min_version: FIREFOX_STRICT_MIN_VERSION,
          data_collection_permissions: {
            required: [...FIREFOX_DATA_COLLECTION_PERMISSIONS.required],
          },
        },
      },
    };
  }

  return {
    ...base,
    permissions: [...CHROMIUM_PERMISSIONS],
    optional_host_permissions: [...OPTIONAL_HOST_PERMISSIONS],
    background: {
      service_worker: "background.js",
      type: "module",
    },
    side_panel: {
      default_path: "sidepanel.html",
    },
  };
}

function isWebExtApi(value: unknown): value is WebExtApi {
  if (typeof value !== "object" || value === null) return false;
  const storage = Reflect.get(value, "storage");
  const tabs = Reflect.get(value, "tabs");
  const runtime = Reflect.get(value, "runtime");
  return (
    typeof storage === "object" &&
    storage !== null &&
    typeof tabs === "object" &&
    tabs !== null &&
    typeof runtime === "object" &&
    runtime !== null
  );
}

function readGlobalWebExtApi(): WebExtApi | null {
  const maybeBrowser: unknown = Reflect.get(globalThis, "browser");
  if (isWebExtApi(maybeBrowser)) {
    return maybeBrowser;
  }
  const maybeChrome: unknown = Reflect.get(globalThis, "chrome");
  if (isWebExtApi(maybeChrome)) {
    return maybeChrome;
  }
  return null;
}

/** Returns the active WebExtension runtime API (Firefox `browser` or Chromium `chrome`). */
export function getWebExtApi(): WebExtApi {
  const api = readGlobalWebExtApi();
  if (api === null) {
    throw new Error("WebExtension runtime API is unavailable");
  }
  return api;
}

function isContentWebExtApi(value: unknown): value is WebExtContentApi {
  if (typeof value !== "object" || value === null) return false;
  const runtime = Reflect.get(value, "runtime");
  return typeof runtime === "object" && runtime !== null;
}

function readGlobalContentWebExtApi(): WebExtContentApi | null {
  const maybeBrowser: unknown = Reflect.get(globalThis, "browser");
  if (isContentWebExtApi(maybeBrowser)) {
    return maybeBrowser;
  }
  const maybeChrome: unknown = Reflect.get(globalThis, "chrome");
  if (isContentWebExtApi(maybeChrome)) {
    return maybeChrome;
  }
  return null;
}

/** Returns the active WebExtension API when running inside an extension context, or null. */
export function tryGetWebExtApi(): WebExtApi | null {
  return readGlobalWebExtApi();
}

/** Returns the content-script-safe WebExtension runtime API without requiring `tabs`. */
export function tryGetContentWebExtApi(): WebExtContentApi | null {
  return readGlobalContentWebExtApi();
}

/** Detects the active browser family for `/extension/connect` metadata. */
export function detectExtensionBrowser(options?: {
  readonly buildTarget?: ExtensionBrowser | undefined;
  readonly userAgent?: string | undefined;
}): ExtensionBrowser {
  const compiledTarget =
    typeof __ALMETIA_BROWSER_TARGET__ !== "undefined"
      ? __ALMETIA_BROWSER_TARGET__
      : undefined;
  const target = options?.buildTarget ?? compiledTarget;
  if (target === "firefox" || target === "edge" || target === "chrome") {
    return target;
  }
  const ua =
    options?.userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (/\bFirefox\//i.test(ua)) {
    return "firefox";
  }
  if (/\bEdg\//i.test(ua)) {
    return "edge";
  }
  return "chrome";
}

/** Returns the exact canonical HTTPS PKCE redirect URI bound to `/almetia`. */
export function getExactExtensionRedirectUri(
  api: WebExtApi = getWebExtApi(),
): string {
  const identity = api.identity;
  if (identity === undefined) {
    throw new Error("WebExtension identity API is unavailable");
  }
  const raw = identity.getRedirectURL(EXTENSION_REDIRECT_PATH);
  const parsed = new URL(raw);
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/** Runs `identity.launchWebAuthFlow` and returns the callback URL. */
export async function launchExtensionAuthFlow(
  url: string,
  options?: {
    readonly interactive?: boolean;
    readonly api?: WebExtApi;
  },
): Promise<string> {
  const api = options?.api ?? getWebExtApi();
  const identity = api.identity;
  if (identity === undefined) {
    throw new Error("WebExtension identity API is unavailable");
  }
  const result = await identity.launchWebAuthFlow({
    url,
    interactive: options?.interactive ?? true,
  });
  if (typeof result !== "string" || result.trim().length === 0) {
    throw new Error("Authorization was cancelled or returned no redirect URL");
  }
  return result;
}

/** Opens the browser sidepanel (Chrome/Edge `sidePanel`) or sidebar (Firefox `sidebarAction`). */
export async function openExtensionSidePanel(options?: {
  readonly windowId?: number | undefined;
  readonly tabId?: number | undefined;
  readonly api?: WebExtApi;
}): Promise<boolean> {
  const api = options?.api ?? tryGetWebExtApi();
  if (api === null) return false;
  if (api.sidebarAction !== undefined) {
    await api.sidebarAction.open();
    return true;
  }
  if (api.sidePanel !== undefined) {
    if (options?.windowId !== undefined) {
      await api.sidePanel.open({ windowId: options.windowId });
      return true;
    }
    if (options?.tabId !== undefined) {
      await api.sidePanel.open({ tabId: options.tabId });
      return true;
    }
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    const active = tabs[0];
    if (active?.windowId !== undefined) {
      await api.sidePanel.open({ windowId: active.windowId });
      return true;
    }
    if (active?.id !== undefined) {
      await api.sidePanel.open({ tabId: active.id });
      return true;
    }
  }
  return false;
}

/** Requests optional host permission for localhost / 127.0.0.1 API origins when needed. */
export async function ensureOptionalOriginPermission(
  originUrl: string,
  api: WebExtApi = getWebExtApi(),
): Promise<boolean> {
  let originPattern: string;
  try {
    const parsed = new URL(originUrl);
    if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
      return true;
    }
    originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return false;
  }
  if (api.permissions === undefined) {
    return true;
  }
  const alreadyGranted = await api.permissions.contains({
    origins: [originPattern],
  });
  if (alreadyGranted) return true;
  return api.permissions.request({ origins: [originPattern] });
}
