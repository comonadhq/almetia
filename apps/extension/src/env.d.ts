interface WebExtStorageChange {
  readonly oldValue?: unknown;
  readonly newValue?: unknown;
}

interface WebExtStorageArea {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

interface WebExtTab {
  readonly id?: number;
  readonly windowId?: number;
  readonly url?: string;
  readonly title?: string;
}

interface WebExtTabQueryInfo {
  readonly active?: boolean;
  readonly currentWindow?: boolean;
}

interface WebExtContextMenuCreateProperties {
  readonly id: string;
  readonly title: string;
  readonly contexts: readonly string[];
}

interface WebExtContextMenuClickData {
  readonly menuItemId: string | number;
  readonly selectionText?: string;
  readonly pageUrl?: string;
}

interface WebExtInjectionResult<T> {
  readonly result?: T;
}

interface WebExtFuncScriptInjection<T, A extends readonly unknown[] = []> {
  readonly target: { readonly tabId: number };
  readonly func: (...args: A) => T | Promise<T>;
  readonly args?: A;
}

interface WebExtFilesScriptInjection {
  readonly target: { readonly tabId: number };
  readonly files: readonly string[];
}

type WebExtScriptInjection<T, A extends readonly unknown[] = []> =
  WebExtFuncScriptInjection<T, A> | WebExtFilesScriptInjection;

interface WebExtEvent<T extends (...args: never[]) => unknown> {
  addListener(callback: T): void;
  removeListener?(callback: T): void;
}

interface WebExtAlarm {
  readonly name: string;
  readonly scheduledTime?: number;
  readonly periodInMinutes?: number;
}

interface WebExtAlarmCreateInfo {
  readonly delayInMinutes?: number;
  readonly periodInMinutes?: number;
  readonly when?: number;
}

interface WebExtMessageSender {
  readonly tab?: WebExtTab;
  readonly url?: string;
  readonly id?: string;
}

interface WebExtIdentityApi {
  getRedirectURL(path?: string): string;
  launchWebAuthFlow(details: {
    readonly url: string;
    readonly interactive?: boolean;
  }): Promise<string | undefined>;
}

interface WebExtAlarmsApi {
  create(name: string, alarmInfo: WebExtAlarmCreateInfo): void | Promise<void>;
  clear(name?: string): Promise<boolean>;
  readonly onAlarm: WebExtEvent<(alarm: WebExtAlarm) => void>;
}

interface WebExtSidePanelApi {
  open(options: {
    readonly windowId?: number;
    readonly tabId?: number;
  }): Promise<void>;
  setPanelBehavior?(behavior: {
    readonly openPanelOnActionClick?: boolean;
  }): Promise<void>;
}

interface WebExtSidebarActionApi {
  open(): Promise<void>;
  close?(): Promise<void>;
}

interface WebExtPermissionsApi {
  contains(permissions: {
    readonly origins?: readonly string[];
    readonly permissions?: readonly string[];
  }): Promise<boolean>;
  request(permissions: {
    readonly origins?: readonly string[];
    readonly permissions?: readonly string[];
  }): Promise<boolean>;
}

interface WebExtContentApi {
  readonly runtime: WebExtApi["runtime"];
  readonly storage?: WebExtApi["storage"];
}

interface WebExtApi {
  readonly storage: {
    readonly local: WebExtStorageArea;
    readonly onChanged?: WebExtEvent<
      (changes: Record<string, WebExtStorageChange>, areaName: string) => void
    >;
  };
  readonly tabs: {
    query(queryInfo: WebExtTabQueryInfo): Promise<WebExtTab[]>;
    get?(tabId: number): Promise<WebExtTab>;
    create?(createProperties: {
      readonly url: string;
      readonly active?: boolean;
    }): Promise<WebExtTab>;
    sendMessage?(tabId: number, message: unknown): Promise<unknown>;
    readonly onActivated?: WebExtEvent<
      (activeInfo: {
        readonly tabId: number;
        readonly windowId: number;
      }) => void
    >;
    readonly onUpdated?: WebExtEvent<
      (
        tabId: number,
        changeInfo: { readonly status?: string; readonly url?: string },
        tab: WebExtTab,
      ) => void
    >;
  };
  readonly scripting: {
    executeScript<T = unknown, A extends readonly unknown[] = []>(
      injection: WebExtScriptInjection<T, A>,
    ): Promise<WebExtInjectionResult<unknown>[]>;
  };
  readonly contextMenus: {
    removeAll(): Promise<void>;
    create(createProperties: WebExtContextMenuCreateProperties): void;
    readonly onClicked: WebExtEvent<
      (info: WebExtContextMenuClickData, tab?: WebExtTab) => void
    >;
  };
  readonly commands: {
    readonly onCommand: WebExtEvent<(command: string, tab?: WebExtTab) => void>;
  };
  readonly action: {
    setBadgeText(details: {
      readonly text: string;
      readonly tabId?: number;
    }): Promise<void>;
    setBadgeBackgroundColor(details: {
      readonly color: string;
      readonly tabId?: number;
    }): Promise<void>;
  };
  readonly identity?: WebExtIdentityApi;
  readonly alarms?: WebExtAlarmsApi;
  readonly sidePanel?: WebExtSidePanelApi;
  readonly sidebarAction?: WebExtSidebarActionApi;
  readonly permissions?: WebExtPermissionsApi;
  readonly runtime: {
    readonly id?: string;
    readonly lastError?: { readonly message?: string };
    readonly onInstalled: WebExtEvent<() => void>;
    readonly onStartup?: WebExtEvent<() => void>;
    readonly onMessage?: WebExtEvent<
      (
        message: unknown,
        sender: WebExtMessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | Promise<unknown> | void
    >;
    sendMessage?(message: unknown): Promise<unknown>;
    getURL?(path: string): string;
    getManifest?(): { readonly version?: string; readonly name?: string };
  };
}

declare const chrome: WebExtApi;
declare const browser: WebExtApi | undefined;
declare const __ALMETIA_BROWSER_TARGET__:
  "chrome" | "edge" | "firefox" | undefined;
