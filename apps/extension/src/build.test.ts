import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildExtensionManifest,
  detectExtensionBrowser,
  EXTENSION_BROWSERS,
  EXTENSION_REDIRECT_PATH,
  FIREFOX_GECKO_ID,
  FIREFOX_STRICT_MIN_VERSION,
  getExactExtensionRedirectUri,
  openExtensionSidePanel,
} from "./lib/webext";

const EXTENSION_ROOT = path.resolve(import.meta.dir, "..");
const DIST_DIR = path.join(EXTENSION_ROOT, "dist");

const ManifestShapeSchema = z.object({
  manifest_version: z.literal(3),
  name: z.string().min(1),
  permissions: z.array(z.string()),
  host_permissions: z.array(z.string()),
  optional_host_permissions: z.array(z.string()).optional(),
  optional_permissions: z.array(z.string()).optional(),
  background: z.record(z.string(), z.unknown()),
  action: z.object({
    default_popup: z.literal("popup.html"),
  }),
  side_panel: z
    .object({ default_path: z.literal("sidepanel.html") })
    .optional(),
  sidebar_action: z
    .object({
      default_panel: z.literal("sidepanel.html"),
      default_title: z.string().min(1),
    })
    .optional(),
  browser_specific_settings: z
    .object({
      gecko: z.object({
        id: z.string(),
        strict_min_version: z.string(),
      }),
    })
    .optional(),
});

function extractFontFaceUrls(css: string): string[] {
  const urls: string[] = [];
  for (const block of css.matchAll(/@font-face\s*\{[^}]*\}/g)) {
    for (const urlMatch of block[0].matchAll(
      /url\(\s*["']?([^"')]+)["']?\s*\)/g,
    )) {
      const target = urlMatch[1];
      if (target !== undefined) {
        urls.push(target);
      }
    }
  }
  return urls;
}

describe("extension multi-browser build and manifest contract [control:b10-multi-browser-build] [criterion:B10-BUILD-1] [criterion:B10-BUILD-2] [criterion:B10-DOCS-1]", () => {
  test("builds Chrome, Edge, and Firefox MV3 bundles with distinct manifests, narrow permissions, and bundled Geist fonts", () => {
    const build = Bun.spawnSync(["bun", "scripts/build.ts"], {
      cwd: EXTENSION_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);

    for (const target of EXTENSION_BROWSERS) {
      const targetDir = path.join(DIST_DIR, target);
      const manifestPath = path.join(targetDir, "manifest.json");
      expect(existsSync(manifestPath)).toBe(true);
      const manifest = ManifestShapeSchema.parse(
        JSON.parse(readFileSync(manifestPath, "utf8")),
      );

      expect(manifest.permissions).toContain("activeTab");
      expect(manifest.permissions).toContain("alarms");
      expect(manifest.permissions).toContain("identity");
      expect(manifest.permissions).toContain("scripting");
      expect(manifest.permissions).toContain("storage");
      expect(manifest.permissions).not.toContain("<all_urls>");
      expect(manifest.host_permissions).toEqual(["https://api.almetia.com/*"]);
      expect(manifest.host_permissions.join(" ")).not.toContain("<all_urls>");
      expect(manifest.host_permissions.join(" ")).not.toContain("https://*/*");

      if (target === "firefox") {
        expect(manifest.permissions).not.toContain("sidePanel");
        expect(manifest.optional_host_permissions).toBeUndefined();
        expect(manifest.optional_permissions).toEqual([
          "http://127.0.0.1/*",
          "http://localhost/*",
        ]);
        expect(manifest.background).toEqual({
          scripts: ["background.js"],
          type: "module",
        });
        expect(manifest.side_panel).toBeUndefined();
        expect(manifest.sidebar_action?.default_panel).toBe("sidepanel.html");
        expect(manifest.browser_specific_settings?.gecko).toEqual({
          id: FIREFOX_GECKO_ID,
          strict_min_version: FIREFOX_STRICT_MIN_VERSION,
        });
      } else {
        expect(manifest.permissions).toContain("sidePanel");
        expect(manifest.optional_host_permissions).toEqual([
          "http://127.0.0.1/*",
          "http://localhost/*",
        ]);
        expect(manifest.optional_permissions).toBeUndefined();
        expect(manifest.background).toEqual({
          service_worker: "background.js",
          type: "module",
        });
        expect(manifest.side_panel?.default_path).toBe("sidepanel.html");
        expect(manifest.sidebar_action).toBeUndefined();
        expect(manifest.browser_specific_settings).toBeUndefined();
      }

      const cssPath = path.join(targetDir, "extension.css");
      expect(existsSync(cssPath)).toBe(true);
      expect(existsSync(path.join(targetDir, "popup.html"))).toBe(true);
      const popupJsPath = path.join(targetDir, "popup.js");
      const sidepanelJsPath = path.join(targetDir, "sidepanel.js");
      const backgroundJsPath = path.join(targetDir, "background.js");
      const contentHighlightsPath = path.join(
        targetDir,
        "content-highlights.js",
      );
      expect(existsSync(popupJsPath)).toBe(true);
      expect(existsSync(path.join(targetDir, "sidepanel.html"))).toBe(true);
      expect(existsSync(sidepanelJsPath)).toBe(true);
      expect(existsSync(backgroundJsPath)).toBe(true);
      expect(existsSync(contentHighlightsPath)).toBe(true);
      const maxAmoBytes = 4 * 1024 * 1024;
      for (const jsFile of [
        popupJsPath,
        sidepanelJsPath,
        backgroundJsPath,
        contentHighlightsPath,
      ]) {
        expect(statSync(jsFile).size).toBeLessThan(maxAmoBytes);
      }
      const contentScriptText = readFileSync(
        contentHighlightsPath,
        "utf8",
      ).trim();
      expect(contentScriptText.startsWith("(()=>{")).toBe(true);
      expect(contentScriptText.endsWith("})();")).toBe(true);
      const css = readFileSync(cssPath, "utf8");
      expect(css).toContain("@font-face");
      expect(css).toContain("--font-geist-sans");
      expect(css).toContain("--font-geist-mono");

      const fontUrls = extractFontFaceUrls(css);
      expect(fontUrls).toEqual([
        "./fonts/Geist-Variable.woff2",
        "./fonts/GeistMono-Variable.woff2",
      ]);
      for (const relUrl of fontUrls) {
        const assetPath = path.resolve(targetDir, relUrl);
        expect(existsSync(assetPath)).toBe(true);
        expect(statSync(assetPath).size).toBeGreaterThan(0);
      }
    }

    const docsPath = path.resolve(
      EXTENSION_ROOT,
      "../docs/content/docs/web-clipper.mdx",
    );
    expect(existsSync(docsPath)).toBe(true);
    const docsContent = readFileSync(docsPath, "utf8");
    expect(docsContent).toContain("Chrome");
    expect(docsContent).toContain("Edge");
    expect(docsContent).toContain("Firefox");
    expect(docsContent).toContain("/extension/connect");
    expect(docsContent).toContain("Capture page as seen");
    expect(docsContent).toContain("Sidepanel");
  });

  test("normalizes exact /almetia redirect URI and detects browser targets cleanly", () => {
    const chromeManifest = buildExtensionManifest("chrome");
    const firefoxManifest = buildExtensionManifest("firefox");
    expect("side_panel" in chromeManifest).toBe(true);
    expect("sidebar_action" in firefoxManifest).toBe(true);

    let capturedPath: string | undefined;
    const fakeApi = {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      tabs: { query: async () => [] },
      scripting: { executeScript: async () => [] },
      contextMenus: {
        removeAll: async () => {},
        create: () => {},
        onClicked: { addListener: () => {} },
      },
      commands: { onCommand: { addListener: () => {} } },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      runtime: { onInstalled: { addListener: () => {} } },
      identity: {
        getRedirectURL: (suffix?: string) => {
          capturedPath = suffix;
          return `https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/${suffix ?? ""}`;
        },
        launchWebAuthFlow: async () => undefined,
      },
    } satisfies WebExtApi;

    expect(getExactExtensionRedirectUri(fakeApi)).toBe(
      "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/almetia",
    );
    expect(capturedPath).toBe(EXTENSION_REDIRECT_PATH);
    expect(
      detectExtensionBrowser({
        userAgent: "Mozilla/5.0 Gecko/20100101 Firefox/130.0",
      }),
    ).toBe("firefox");
    expect(
      detectExtensionBrowser({
        userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      }),
    ).toBe("edge");
    expect(
      detectExtensionBrowser({
        userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
      }),
    ).toBe("chrome");
  });

  test("prefers windowId over tabId when opening Chromium sidePanel", async () => {
    const openCalls: Array<{
      readonly windowId?: number;
      readonly tabId?: number;
    }> = [];
    const fakeApi = {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      tabs: { query: async () => [] },
      scripting: { executeScript: async () => [] },
      contextMenus: {
        removeAll: async () => {},
        create: () => {},
        onClicked: { addListener: () => {} },
      },
      commands: { onCommand: { addListener: () => {} } },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      runtime: { onInstalled: { addListener: () => {} } },
      sidePanel: {
        open: async (opts) => {
          openCalls.push(opts);
        },
      },
    } satisfies WebExtApi;

    expect(
      await openExtensionSidePanel({ windowId: 12, tabId: 42, api: fakeApi }),
    ).toBe(true);
    expect(openCalls).toEqual([{ windowId: 12 }]);
  });
});
