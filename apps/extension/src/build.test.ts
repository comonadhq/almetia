import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { generateExtensionIcons } from "../scripts/generate-icons";
import {
  buildExtensionManifest,
  detectExtensionBrowser,
  EXTENSION_BROWSERS,
  EXTENSION_REDIRECT_PATH,
  FIREFOX_ACTION_THEME_ICONS,
  FIREFOX_DATA_COLLECTION_PERMISSIONS,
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
  icons: z.record(z.string(), z.string()),
  permissions: z.array(z.string()),
  host_permissions: z.array(z.string()),
  optional_host_permissions: z.array(z.string()).optional(),
  optional_permissions: z.array(z.string()).optional(),
  background: z.record(z.string(), z.unknown()),
  action: z.object({
    default_popup: z.literal("popup.html"),
    default_icon: z.record(z.string(), z.string()),
    theme_icons: z
      .array(
        z.object({
          size: z.number().int().positive(),
          dark: z.string().min(1),
          light: z.string().min(1),
        }),
      )
      .optional(),
  }),
  side_panel: z
    .object({ default_path: z.literal("sidepanel.html") })
    .optional(),
  sidebar_action: z
    .object({
      default_panel: z.literal("sidepanel.html"),
      default_title: z.string().min(1),
      default_icon: z.record(z.string(), z.string()),
    })
    .optional(),
  browser_specific_settings: z
    .object({
      gecko: z.object({
        id: z.string(),
        strict_min_version: z.string(),
        data_collection_permissions: z
          .object({
            required: z.array(z.string()),
          })
          .optional(),
      }),
    })
    .optional(),
});

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
} {
  const view = new DataView(
    pngBytes.buffer,
    pngBytes.byteOffset,
    pngBytes.byteLength,
  );
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatChunks: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= pngBytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      pngBytes[offset + 4] ?? 0,
      pngBytes[offset + 5] ?? 0,
      pngBytes[offset + 6] ?? 0,
      pngBytes[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      colorType = pngBytes[dataStart + 9] ?? 6;
    } else if (type === "IDAT") {
      idatChunks.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const totalIdat = idatChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(totalIdat);
  let cursor = 0;
  for (const chunk of idatChunks) {
    merged.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  const raw = new Uint8Array(inflateSync(merged));
  const stride = width * bpp;
  const unfilt = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[srcRow + x] ?? 0;
      const a = x >= bpp ? (unfilt[dstRow + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (unfilt[dstRow - stride + x] ?? 0) : 0;
      const c =
        x >= bpp && y > 0 ? (unfilt[dstRow - stride + x - bpp] ?? 0) : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 255;
      else if (filter === 2) val = (byte + b) & 255;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 255;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 255;
      unfilt[dstRow + x] = val;
    }
  }
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    if (bpp === 4) {
      pixels[i * 4] = unfilt[i * 4] ?? 0;
      pixels[i * 4 + 1] = unfilt[i * 4 + 1] ?? 0;
      pixels[i * 4 + 2] = unfilt[i * 4 + 2] ?? 0;
      pixels[i * 4 + 3] = unfilt[i * 4 + 3] ?? 255;
    } else {
      pixels[i * 4] = unfilt[i * 3] ?? 0;
      pixels[i * 4 + 1] = unfilt[i * 3 + 1] ?? 0;
      pixels[i * 4 + 2] = unfilt[i * 3 + 2] ?? 0;
      pixels[i * 4 + 3] = 255;
    }
  }
  return { width, height, pixels };
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  const linear = rgb.map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * (linear[0] ?? 0) +
    0.7152 * (linear[1] ?? 0) +
    0.0722 * (linear[2] ?? 0)
  );
}

function contrastRatio(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function measureContrastOverBackdrop(
  pngBytes: Uint8Array,
  backdrop: readonly [number, number, number],
): { readonly maxContrast: number; readonly highContrastPixelRatio: number } {
  const decoded = decodeRgbaPng(pngBytes);
  let visiblePixels = 0;
  let strongPixels = 0;
  let maxContrast = 1;
  for (let i = 0; i < decoded.width * decoded.height; i += 1) {
    const alpha = (decoded.pixels[i * 4 + 3] ?? 0) / 255;
    if (alpha < 0.5) continue;
    visiblePixels += 1;
    const blended: readonly [number, number, number] = [
      Math.round(
        (decoded.pixels[i * 4] ?? 0) * alpha + backdrop[0] * (1 - alpha),
      ),
      Math.round(
        (decoded.pixels[i * 4 + 1] ?? 0) * alpha + backdrop[1] * (1 - alpha),
      ),
      Math.round(
        (decoded.pixels[i * 4 + 2] ?? 0) * alpha + backdrop[2] * (1 - alpha),
      ),
    ];
    const ratio = contrastRatio(blended, backdrop);
    if (ratio > maxContrast) maxContrast = ratio;
    if (ratio >= 3) strongPixels += 1;
  }
  return {
    maxContrast,
    highContrastPixelRatio:
      visiblePixels > 0 ? strongPixels / visiblePixels : 0,
  };
}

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
      expect(manifest.permissions).not.toContain("tabs");
      expect(manifest.permissions).not.toContain("offscreen");
      expect(manifest.permissions).not.toContain("<all_urls>");
      expect(manifest.host_permissions).toEqual(["https://api.almetia.com/*"]);
      expect(manifest.host_permissions.join(" ")).not.toContain("<all_urls>");
      expect(manifest.host_permissions.join(" ")).not.toContain("https://*/*");

      const iconFiles = readdirSync(path.join(targetDir, "icons")).sort();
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
        expect(manifest.action.theme_icons).toEqual([
          ...FIREFOX_ACTION_THEME_ICONS,
        ]);
        expect(manifest.side_panel).toBeUndefined();
        expect(manifest.sidebar_action?.default_panel).toBe("sidepanel.html");
        expect(manifest.sidebar_action?.default_icon).toEqual({
          "16": "icons/icon-16.png",
          "32": "icons/icon-32.png",
          "48": "icons/icon-48.png",
        });
        expect(manifest.browser_specific_settings?.gecko).toEqual({
          id: FIREFOX_GECKO_ID,
          strict_min_version: FIREFOX_STRICT_MIN_VERSION,
          data_collection_permissions: {
            required: [...FIREFOX_DATA_COLLECTION_PERMISSIONS.required],
          },
        });
        expect(iconFiles).toEqual([
          "icon-128.png",
          "icon-16.png",
          "icon-32.png",
          "icon-48.png",
          "icon-dark-16.png",
          "icon-dark-32.png",
          "icon-dark-48.png",
          "icon-light-16.png",
          "icon-light-32.png",
          "icon-light-48.png",
        ]);
      } else {
        expect(manifest.permissions).toContain("sidePanel");
        expect(manifest.optional_host_permissions).toEqual([
          "http://127.0.0.1/*",
          "http://localhost/*",
        ]);
        expect(manifest.optional_permissions).toBeUndefined();
        expect(manifest.action.theme_icons).toBeUndefined();
        expect(manifest.background).toEqual({
          service_worker: "background.js",
          type: "module",
        });
        expect(manifest.side_panel?.default_path).toBe("sidepanel.html");
        expect(manifest.sidebar_action).toBeUndefined();
        expect(manifest.browser_specific_settings).toBeUndefined();
        expect(iconFiles).toEqual([
          "icon-128.png",
          "icon-16.png",
          "icon-32.png",
          "icon-48.png",
        ]);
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
    expect(docsContent).toContain("Privacy and store disclosures");
    expect(docsContent).toContain(
      "https://almetia.com/privacy#browser-extensions",
    );
    expect(docsContent).toContain("support@comonad.co.uk");
    expect(docsContent).toContain("Permission justifications");
    expect(docsContent).toContain("activeTab");
    expect(docsContent).toContain("data_collection_permissions");
    expect(docsContent).toContain("websiteContent");
    expect(docsContent).toContain("browsingActivity");

    const docsIndexPath = path.resolve(
      EXTENSION_ROOT,
      "../docs/content/docs/index.mdx",
    );
    const docsIndexContent = readFileSync(docsIndexPath, "utf8");
    expect(docsIndexContent).toContain("Chrome, Edge & Firefox Web Clipper");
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

  test("[control:b11-extension-icons] [prop:b11-extension-icons] [criterion:B11-ICONS-1] [criterion:B11-ICONS-2] [criterion:B11-ICONS-3] verifies dark and light toolbar contrast, Firefox theme_icons polarity, and deterministic PNG bytes", async () => {
    const lightToolbar: readonly [number, number, number] = [255, 255, 255];
    const darkChromiumToolbar: readonly [number, number, number] = [32, 33, 36];
    const darkFirefoxToolbar: readonly [number, number, number] = [43, 42, 51];
    const iconsDir = path.join(EXTENSION_ROOT, "public", "icons");

    const runA = await generateExtensionIcons({ write: false });
    const runB = await generateExtensionIcons({ write: false });
    expect(runA.assets.length).toBe(10);
    expect(runA.assets.map((a) => a.sha256)).toEqual(
      runB.assets.map((a) => a.sha256),
    );

    for (const asset of runA.assets) {
      const committedPath = path.join(iconsDir, asset.filename);
      expect(existsSync(committedPath)).toBe(true);
      const committedBytes = new Uint8Array(readFileSync(committedPath));
      const committedHash = createHash("sha256")
        .update(committedBytes)
        .digest("hex");
      expect(committedHash).toBe(asset.sha256);

      const decoded = decodeRgbaPng(committedBytes);
      expect(decoded.width).toBe(asset.size);
      expect(decoded.height).toBe(asset.size);

      if (asset.variant === "adaptive") {
        const onLight = measureContrastOverBackdrop(
          committedBytes,
          lightToolbar,
        );
        const onDark = measureContrastOverBackdrop(
          committedBytes,
          darkChromiumToolbar,
        );
        expect(onLight.maxContrast).toBeGreaterThanOrEqual(3);
        expect(onLight.highContrastPixelRatio).toBeGreaterThanOrEqual(0.3);
        expect(onDark.maxContrast).toBeGreaterThanOrEqual(3);
        expect(onDark.highContrastPixelRatio).toBeGreaterThanOrEqual(0.18);
      } else if (asset.variant === "dark") {
        const onLight = measureContrastOverBackdrop(
          committedBytes,
          lightToolbar,
        );
        expect(onLight.maxContrast).toBeGreaterThanOrEqual(3);
        expect(onLight.highContrastPixelRatio).toBeGreaterThanOrEqual(0.75);
      } else {
        const onDark = measureContrastOverBackdrop(
          committedBytes,
          darkFirefoxToolbar,
        );
        expect(onDark.maxContrast).toBeGreaterThanOrEqual(3);
        expect(onDark.highContrastPixelRatio).toBeGreaterThanOrEqual(0.75);
      }
    }
  });
});
