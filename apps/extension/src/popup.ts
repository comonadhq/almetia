import {
  clipPageAndOptionalHighlight,
  DEFAULT_API_BASE_URL,
  type ExtensionConfig,
  ExtensionConfigSchema,
  formatSpaceDisplayName,
  normalizeBaseUrl,
  STORAGE_KEY_CONFIG,
  testApiConnection,
  validateClippableUrl,
} from "./lib/clipper";

function requireElement<T extends HTMLElement>(
  id: string,
  ctor: new () => T,
): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`Expected #${id} to be ${ctor.name}`);
  }
  return el;
}

const toggleSettingsBtn = requireElement(
  "toggle-settings-btn",
  HTMLButtonElement,
);
const statusBanner = requireElement("status-banner", HTMLDivElement);
const setupView = requireElement("setup-view", HTMLElement);
const clipView = requireElement("clip-view", HTMLElement);
const setupForm = requireElement("setup-form", HTMLFormElement);
const tokenInput = requireElement("token-input", HTMLInputElement);
const apiUrlInput = requireElement("api-url-input", HTMLInputElement);
const connectBtn = requireElement("connect-btn", HTMLButtonElement);
const disconnectBtn = requireElement("disconnect-btn", HTMLButtonElement);
const pageTitleEl = requireElement("page-title", HTMLParagraphElement);
const pageUrlEl = requireElement("page-url", HTMLParagraphElement);
const clipForm = requireElement("clip-form", HTMLFormElement);
const selectionInput = requireElement("selection-input", HTMLTextAreaElement);
const noteInput = requireElement("note-input", HTMLInputElement);
const saveBtn = requireElement("save-btn", HTMLButtonElement);
const resultRow = requireElement("result-row", HTMLDivElement);
const resultText = requireElement("result-text", HTMLSpanElement);
const openPortalLink = requireElement("open-portal-link", HTMLAnchorElement);

let activeConfig: ExtensionConfig | null = null;
let activeTabUrl: string | undefined;
let activeTabTitle: string | undefined;

type BannerTone = "info" | "success" | "error";

function showBanner(message: string, tone: BannerTone): void {
  statusBanner.textContent = message;
  statusBanner.className = `banner banner-${tone}`;
  statusBanner.hidden = false;
}

function clearBanner(): void {
  statusBanner.textContent = "";
  statusBanner.hidden = true;
}

function updateSaveButtonLabel(): void {
  const hasSelection = selectionInput.value.trim().length > 0;
  saveBtn.textContent = hasSelection
    ? "Save page & highlight"
    : "Save page to Almetia";
}

function showSetupView(): void {
  setupView.hidden = false;
  clipView.hidden = true;
  disconnectBtn.hidden = activeConfig === null;
  toggleSettingsBtn.hidden = activeConfig === null;
  toggleSettingsBtn.textContent = "Back";
  if (activeConfig !== null) {
    tokenInput.value = activeConfig.token;
    apiUrlInput.value = activeConfig.apiBaseUrl;
  } else {
    apiUrlInput.value = DEFAULT_API_BASE_URL;
  }
}

function showClipView(): void {
  setupView.hidden = true;
  clipView.hidden = false;
  toggleSettingsBtn.hidden = false;
  toggleSettingsBtn.textContent = "Settings";
}

async function readStoredConfig(): Promise<ExtensionConfig | null> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_CONFIG);
  const parsed = ExtensionConfigSchema.safeParse(stored[STORAGE_KEY_CONFIG]);
  return parsed.success ? parsed.data : null;
}

async function loadActiveTab(): Promise<void> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  activeTabUrl = tab?.url;
  activeTabTitle = tab?.title;

  const validated = validateClippableUrl(activeTabUrl);
  if (!validated.ok) {
    pageTitleEl.textContent = tab?.title ?? "Unsupported page";
    pageUrlEl.textContent = activeTabUrl ?? "";
    saveBtn.disabled = true;
    showBanner(validated.reason, "info");
    return;
  }

  pageTitleEl.textContent = tab?.title ?? validated.url;
  pageUrlEl.textContent = validated.url;
  saveBtn.disabled = false;

  if (tab?.id !== undefined) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => window.getSelection()?.toString() ?? "",
      });
      const selected = results[0]?.result;
      if (typeof selected === "string" && selected.trim().length > 0) {
        selectionInput.value = selected.trim();
      }
    } catch {
      selectionInput.value = "";
    }
  }

  updateSaveButtonLabel();
}

toggleSettingsBtn.addEventListener("click", () => {
  clearBanner();
  if (setupView.hidden) {
    showSetupView();
  } else if (activeConfig !== null) {
    showClipView();
  }
});

selectionInput.addEventListener("input", () => {
  updateSaveButtonLabel();
});

setupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    clearBanner();
    connectBtn.disabled = true;
    connectBtn.textContent = "Connecting...";
    try {
      const candidate: ExtensionConfig = {
        apiBaseUrl: normalizeBaseUrl(apiUrlInput.value),
        token: tokenInput.value.trim(),
      };
      const space = await testApiConnection(candidate);
      await chrome.storage.local.set({ [STORAGE_KEY_CONFIG]: candidate });
      activeConfig = candidate;
      showClipView();
      await loadActiveTab();
      showBanner(
        `Connected to ${formatSpaceDisplayName(space.name)}.`,
        "success",
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to connect Space.";
      showBanner(message, "error");
    } finally {
      connectBtn.disabled = false;
      connectBtn.textContent = "Connect Space";
    }
  })();
});

disconnectBtn.addEventListener("click", () => {
  void (async () => {
    await chrome.storage.local.remove(STORAGE_KEY_CONFIG);
    activeConfig = null;
    tokenInput.value = "";
    resultRow.hidden = true;
    showSetupView();
    showBanner("Disconnected from Almetia.", "info");
  })();
});

clipForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (activeConfig === null || activeTabUrl === undefined) return;
  const config = activeConfig;
  const targetUrl = activeTabUrl;

  void (async () => {
    clearBanner();
    resultRow.hidden = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      const result = await clipPageAndOptionalHighlight(config, {
        url: targetUrl,
        title: activeTabTitle,
        selectionText: selectionInput.value,
        note: noteInput.value,
      });
      resultText.textContent =
        result.highlightId !== null
          ? result.highlightDeduplicated
            ? "Page saved (highlight already exists)."
            : "Page and highlight saved."
          : "Saved to Triage Inbox.";
      openPortalLink.href = result.portalUrl;
      resultRow.hidden = false;
      selectionInput.value = "";
      noteInput.value = "";
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clip page.";
      showBanner(message, "error");
    } finally {
      saveBtn.disabled = false;
      updateSaveButtonLabel();
    }
  })();
});

void (async () => {
  activeConfig = await readStoredConfig();
  if (activeConfig === null) {
    showSetupView();
    return;
  }
  showClipView();
  await loadActiveTab();
})();
