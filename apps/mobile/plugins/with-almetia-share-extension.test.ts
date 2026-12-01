import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import plugin from "./with-almetia-share-extension.cjs";

const MOBILE_ROOT = path.resolve(import.meta.dir, "..");
const EXTENSION_DIR = path.join(
  MOBILE_ROOT,
  "ios-extensions",
  "ShareExtension",
);

const AppJsonSchema = z.object({
  expo: z.object({
    ios: z.object({
      bundleIdentifier: z.string(),
      appleTeamId: z.string(),
      entitlements: z.object({
        "com.apple.security.application-groups": z.array(z.string()),
      }),
    }),
    plugins: z.array(z.union([z.string(), z.tuple([z.string(), z.unknown()])])),
  }),
});

describe("@almetia/mobile native SwiftUI Share Extension plugin and sources", () => {
  test("[criterion:B12-BUILD-1] [control:b12-no-host-launch] disables expo-share-intent on iOS, registers native ShareExtension plugin, blocks saves when signed out, and has zero openURL calls", () => {
    const appJsonRaw = fs.readFileSync(
      path.join(MOBILE_ROOT, "app.json"),
      "utf8",
    );
    const appJson = AppJsonSchema.parse(JSON.parse(appJsonRaw));

    const shareIntentEntry = appJson.expo.plugins.find(
      (entry) => Array.isArray(entry) && entry[0] === "expo-share-intent",
    );
    expect(shareIntentEntry).toBeDefined();
    expect(
      z
        .object({ disableIOS: z.literal(true) })
        .safeParse(Array.isArray(shareIntentEntry) ? shareIntentEntry[1] : null)
        .success,
    ).toBe(true);

    const nativePluginEntry = appJson.expo.plugins.find(
      (entry) =>
        Array.isArray(entry) &&
        entry[0] === "./plugins/with-almetia-share-extension.cjs",
    );
    expect(nativePluginEntry).toBeDefined();

    const swiftFiles = [
      "ShareViewController.swift",
      "ShareExtensionView.swift",
    ];
    let combinedSwift = "";
    for (const fileName of swiftFiles) {
      const content = fs.readFileSync(
        path.join(EXTENSION_DIR, fileName),
        "utf8",
      );
      combinedSwift += `\n${content}`;
      expect(content).not.toMatch(/openURL/);
      expect(content).not.toMatch(/UIApplication\.shared/);
      expect(content).not.toMatch(/almetia:\/\//);
    }

    expect(combinedSwift).toContain("completeRequest(returningItems: nil");
    expect(combinedSwift).toContain("Sign in to Almetia first");
    expect(combinedSwift).toContain("group.com.almetia.shared");
    expect(combinedSwift).toContain("projects-snapshot.json");
    expect(combinedSwift).toContain("pending-captures");
    expect(combinedSwift).toContain(".tmp");
    expect(combinedSwift).toContain("Darwin.rename");

    const entitlements = fs.readFileSync(
      path.join(EXTENSION_DIR, "ShareExtension.entitlements"),
      "utf8",
    );
    expect(entitlements).toContain("group.com.almetia.shared");

    const infoPlist = fs.readFileSync(
      path.join(EXTENSION_DIR, "Info.plist"),
      "utf8",
    );
    expect(infoPlist).toContain("com.apple.share-services");
    expect(infoPlist).toContain("$(PRODUCT_MODULE_NAME).ShareViewController");
    expect(infoPlist).toContain(
      "NSExtensionActivationSupportsWebURLWithMaxCount",
    );
    expect(infoPlist).toContain("NSExtensionActivationSupportsText");
  });

  test("resolves ShareExtension options, writes EAS extension config idempotently, and copies native files into platform ios dir", () => {
    const resolved = plugin.resolveShareExtensionOptions(
      {
        ios: {
          bundleIdentifier: "com.almetia.app",
          appleTeamId: "2NXKTJVY86",
        },
      },
      {},
    );
    expect(resolved).toEqual({
      extensionName: "ShareExtension",
      bundleIdentifier: "com.almetia.app.share-extension",
      appGroupIdentifier: "group.com.almetia.shared",
      appleTeamId: "2NXKTJVY86",
      deploymentTarget: "16.0",
    });

    const once = plugin.ensureShareExtensionEasEntry({ extra: {} }, resolved);
    const twice = plugin.ensureShareExtensionEasEntry(once, resolved);
    expect(twice.extra.eas.build.experimental.ios.appExtensions).toEqual([
      {
        targetName: "ShareExtension",
        bundleIdentifier: "com.almetia.app.share-extension",
        entitlements: {
          "com.apple.security.application-groups": ["group.com.almetia.shared"],
        },
      },
    ]);

    const tmpIosDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "almetia-b12-ios-"),
    );
    try {
      plugin.copyShareExtensionSources(MOBILE_ROOT, tmpIosDir, resolved);
      for (const fileName of plugin.listShareExtensionFiles()) {
        expect(
          fs.existsSync(path.join(tmpIosDir, "ShareExtension", fileName)),
        ).toBe(true);
      }
    } finally {
      fs.rmSync(tmpIosDir, { recursive: true, force: true });
    }
  });

  test("truncates Swift Share Extension title, passage text, note, and sourceTitle by UTF-16 code units rather than grapheme clusters", () => {
    const swiftView = fs.readFileSync(
      path.join(EXTENSION_DIR, "ShareExtensionView.swift"),
      "utf8",
    );

    expect(swiftView).not.toContain(".prefix(20_000)");
    expect(swiftView).not.toContain(".prefix(maxLength)");
    expect(swiftView).toContain("func truncateUtf16(");
    expect(swiftView).toContain(".utf16.count");
    expect(swiftView).toContain("truncateUtf16(");
  });

  test("keeps ShareViewController Objective-C runtime class name module-qualified to match NSExtensionPrincipalClass", () => {
    const infoPlist = fs.readFileSync(
      path.join(EXTENSION_DIR, "Info.plist"),
      "utf8",
    );
    const swiftController = fs.readFileSync(
      path.join(EXTENSION_DIR, "ShareViewController.swift"),
      "utf8",
    );

    expect(infoPlist).toContain("$(PRODUCT_MODULE_NAME).ShareViewController");
    expect(swiftController).not.toContain("@objc(ShareViewController)");
    expect(swiftController).toContain(
      "final class ShareViewController: UIViewController",
    );
  });
});
