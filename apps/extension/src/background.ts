import { GEIST_TOKENS } from "@almetia/ui/tokens";
import {
  clipPageAndOptionalHighlight,
  type ExtensionConfig,
  ExtensionConfigSchema,
  STORAGE_KEY_CONFIG,
} from "./lib/clipper";

const MENU_SAVE_PAGE = "almetia-save-page";
const MENU_SAVE_HIGHLIGHT = "almetia-save-highlight";

async function readStoredConfig(): Promise<ExtensionConfig | null> {
  const data = await chrome.storage.local.get(STORAGE_KEY_CONFIG);
  const parsed = ExtensionConfigSchema.safeParse(data[STORAGE_KEY_CONFIG]);
  return parsed.success ? parsed.data : null;
}

async function flashBadge(
  tabId: number | undefined,
  text: string,
  color: string,
): Promise<void> {
  const details = tabId === undefined ? { text } : { text, tabId };
  const colorDetails = tabId === undefined ? { color } : { color, tabId };
  await chrome.action.setBadgeBackgroundColor(colorDetails);
  await chrome.action.setBadgeText(details);
  setTimeout(() => {
    const clearDetails =
      tabId === undefined ? { text: "" } : { text: "", tabId };
    void chrome.action.setBadgeText(clearDetails);
  }, 2500);
}

async function captureSelectionFromTab(tabId: number): Promise<string> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => window.getSelection()?.toString() ?? "",
    });
    const first = results[0]?.result;
    return typeof first === "string" ? first.trim() : "";
  } catch {
    return "";
  }
}

async function clipFromBackground(
  tab: {
    readonly id?: number | undefined;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
  },
  selectionText?: string,
): Promise<void> {
  const config = await readStoredConfig();
  if (config === null) {
    await flashBadge(tab.id, "KEY", GEIST_TOKENS.badgeColors.warn);
    return;
  }
  if (tab.url === undefined) {
    await flashBadge(tab.id, "ERR", GEIST_TOKENS.badgeColors.error);
    return;
  }

  try {
    await clipPageAndOptionalHighlight(config, {
      url: tab.url,
      title: tab.title,
      selectionText,
    });
    await flashBadge(tab.id, "OK", GEIST_TOKENS.badgeColors.ok);
  } catch {
    await flashBadge(tab.id, "ERR", GEIST_TOKENS.badgeColors.error);
  }
}

async function registerContextMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_SAVE_PAGE,
    title: "Save page to Almetia",
    contexts: ["page"],
  });
  chrome.contextMenus.create({
    id: MENU_SAVE_HIGHLIGHT,
    title: "Save highlight to Almetia",
    contexts: ["selection"],
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void registerContextMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const targetUrl = tab?.url ?? info.pageUrl;
  if (info.menuItemId === MENU_SAVE_PAGE) {
    void clipFromBackground({
      id: tab?.id,
      url: targetUrl,
      title: tab?.title,
    });
    return;
  }
  if (info.menuItemId === MENU_SAVE_HIGHLIGHT) {
    void clipFromBackground(
      {
        id: tab?.id,
        url: targetUrl,
        title: tab?.title,
      },
      info.selectionText,
    );
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== "clip-selection") return;
  void (async () => {
    const tabs = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const activeTab = tabs[0];
    if (activeTab === undefined) return;
    const selectionText =
      activeTab.id === undefined
        ? ""
        : await captureSelectionFromTab(activeTab.id);
    await clipFromBackground(activeTab, selectionText);
  })();
});
