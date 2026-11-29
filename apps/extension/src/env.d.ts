interface ChromeStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

interface ChromeTab {
  readonly id?: number;
  readonly url?: string;
  readonly title?: string;
}

interface ChromeTabQueryInfo {
  readonly active?: boolean;
  readonly currentWindow?: boolean;
}

interface ChromeContextMenuCreateProperties {
  readonly id: string;
  readonly title: string;
  readonly contexts: readonly string[];
}

interface ChromeContextMenuClickData {
  readonly menuItemId: string | number;
  readonly selectionText?: string;
  readonly pageUrl?: string;
}

interface ChromeInjectionResult<T> {
  readonly result?: T;
}

interface ChromeScriptInjection<T> {
  readonly target: { readonly tabId: number };
  readonly func: () => T;
}

interface ChromeEvent<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
}

interface ChromeApi {
  readonly storage: {
    readonly local: ChromeStorageArea;
  };
  readonly tabs: {
    query(queryInfo: ChromeTabQueryInfo): Promise<ChromeTab[]>;
  };
  readonly scripting: {
    executeScript<T>(
      injection: ChromeScriptInjection<T>,
    ): Promise<ChromeInjectionResult<T>[]>;
  };
  readonly contextMenus: {
    removeAll(): Promise<void>;
    create(createProperties: ChromeContextMenuCreateProperties): void;
    readonly onClicked: ChromeEvent<
      (info: ChromeContextMenuClickData, tab?: ChromeTab) => void
    >;
  };
  readonly commands: {
    readonly onCommand: ChromeEvent<(command: string) => void>;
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
  readonly runtime: {
    readonly onInstalled: ChromeEvent<() => void>;
  };
}

declare const chrome: ChromeApi;
