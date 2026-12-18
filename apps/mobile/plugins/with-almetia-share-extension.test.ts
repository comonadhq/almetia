import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import orientationPlugin from "./with-almetia-orientation.cjs";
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
      deploymentTarget: z.literal("27.0"),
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
      deploymentTarget: "27.0",
    });

    const inherited = plugin.resolveShareExtensionOptions(
      {
        ios: {
          bundleIdentifier: "com.almetia.app",
          appleTeamId: "2NXKTJVY86",
          deploymentTarget: "27.2",
        },
      },
      {},
    );
    expect(inherited.deploymentTarget).toBe("27.2");

    const overridden = plugin.resolveShareExtensionOptions(
      {
        ios: {
          bundleIdentifier: "com.almetia.app",
          appleTeamId: "2NXKTJVY86",
          deploymentTarget: "27.2",
        },
      },
      { deploymentTarget: "27.4" },
    );
    expect(overridden.deploymentTarget).toBe("27.4");

    const appGroupPodspec = fs.readFileSync(
      path.join(
        MOBILE_ROOT,
        "modules",
        "almetia-app-group",
        "ios",
        "AlmetiaAppGroup.podspec",
      ),
      "utf8",
    );
    const readerTextPodspec = fs.readFileSync(
      path.join(
        MOBILE_ROOT,
        "modules",
        "almetia-reader-text",
        "ios",
        "AlmetiaReaderText.podspec",
      ),
      "utf8",
    );
    expect(appGroupPodspec).toContain(":ios => '27.0'");
    expect(readerTextPodspec).toContain(":ios => '27.0'");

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

  test("binds ShareExtension DevelopmentTeam to target.uuid with zero TargetAttributes[undefined] and stays idempotent [control:b14-xcode-plugin] [criterion:B14-XCODE-1]", () => {
    const mobileReq = createRequire(path.join(MOBILE_ROOT, "package.json"));
    const expoConfigPluginsPath = mobileReq.resolve("expo/config-plugins");
    const innerConfigPluginsPath = createRequire(expoConfigPluginsPath).resolve(
      "@expo/config-plugins",
    );
    const xcodeMod = createRequire(innerConfigPluginsPath)("xcode") as {
      readonly project: (filePath: string) => {
        hash: Record<string, unknown>;
        writeSync: () => string;
      };
    };

    const makeProjectFixture = () => {
      const proj = xcodeMod.project("/tmp/fixture.pbxproj");
      proj.hash = {
        project: {
          objects: {
            PBXBuildFile: {},
            PBXFileReference: {},
            PBXFrameworksBuildPhase: {},
            PBXGroup: {
              ROOT1: {
                isa: "PBXGroup",
                children: [],
                sourceTree: '"<group>"',
              },
            },
            PBXNativeTarget: {
              APP1: {
                isa: "PBXNativeTarget",
                name: "Almetia",
                productName: "Almetia",
                buildConfigurationList: "CFG1",
                buildPhases: [],
                buildRules: [],
                dependencies: [],
                productType: '"com.apple.product-type.application"',
              },
              APP1_comment: "Almetia",
            },
            PBXProject: {
              PROJ1: {
                isa: "PBXProject",
                attributes: { TargetAttributes: {} },
                buildConfigurationList: "PCFG1",
                mainGroup: "ROOT1",
                targets: [{ value: "APP1", comment: "Almetia" }],
              },
            },
            PBXResourcesBuildPhase: {},
            PBXSourcesBuildPhase: {},
            XCBuildConfiguration: {
              BC1: {
                isa: "XCBuildConfiguration",
                buildSettings: { PRODUCT_NAME: '"Almetia"' },
                name: "Debug",
              },
            },
            XCConfigurationList: {
              CFG1: {
                isa: "XCConfigurationList",
                buildConfigurations: [{ value: "BC1", comment: "Debug" }],
              },
              PCFG1: {
                isa: "XCConfigurationList",
                buildConfigurations: [{ value: "BC1", comment: "Debug" }],
              },
            },
          },
          rootObject: "PROJ1",
        },
      };
      return proj;
    };

    const proj = makeProjectFixture();
    const resolved = plugin.resolveShareExtensionOptions(
      {
        ios: {
          bundleIdentifier: "com.almetia.app",
          appleTeamId: "2NXKTJVY86",
        },
      },
      {},
    );
    plugin.applyShareExtensionXcodeTarget(
      proj,
      { version: "1.0.0", ios: { buildNumber: "1" } },
      resolved,
    );
    plugin.applyShareExtensionXcodeTarget(
      proj,
      { version: "1.0.0", ios: { buildNumber: "1" } },
      resolved,
    );

    const parsedHash = z
      .object({
        project: z.object({
          objects: z.object({
            PBXNativeTarget: z.record(z.string(), z.unknown()),
            PBXProject: z.object({
              PROJ1: z.object({
                attributes: z.object({
                  TargetAttributes: z.record(
                    z.string(),
                    z.record(z.string(), z.unknown()),
                  ),
                }),
              }),
            }),
          }),
        }),
      })
      .parse(proj.hash);

    const shareTargets = Object.entries(
      parsedHash.project.objects.PBXNativeTarget,
    ).filter(([key, value]) => {
      if (key.endsWith("_comment") || typeof value !== "object" || !value) {
        return false;
      }
      const name = Reflect.get(value, "name");
      return (
        typeof name === "string" &&
        name.replace(/^"|"$/g, "") === "ShareExtension"
      );
    });
    expect(shareTargets.length).toBe(1);
    const shareTargetUuid = shareTargets[0]?.[0];
    expect(shareTargetUuid).toBeDefined();

    const targetAttrs =
      parsedHash.project.objects.PBXProject.PROJ1.attributes.TargetAttributes;
    expect(targetAttrs.undefined).toBeUndefined();
    expect(targetAttrs.APP1?.DevelopmentTeam).toBe("2NXKTJVY86");
    if (shareTargetUuid !== undefined) {
      expect(targetAttrs[shareTargetUuid]?.DevelopmentTeam).toBe("2NXKTJVY86");
    }
    expect(proj.writeSync()).not.toContain("undefined = {");
  });

  test("validates eas.json profiles and expo config --json extension metadata [criterion:B14-XCODE-1]", () => {
    const easRaw = fs.readFileSync(path.join(MOBILE_ROOT, "eas.json"), "utf8");
    const easJson = z
      .object({
        cli: z.object({
          version: z.string().min(1),
          appVersionSource: z.literal("remote"),
        }),
        build: z.object({
          development: z.object({ developmentClient: z.literal(true) }),
          "development-simulator": z.object({
            developmentClient: z.literal(true),
            ios: z.object({ simulator: z.literal(true) }),
          }),
          preview: z.object({ distribution: z.literal("internal") }),
          production: z.object({
            autoIncrement: z.literal(true),
            channel: z.literal("production"),
            env: z.object({
              EXPO_PUBLIC_API_URL: z.literal("https://api.almetia.com"),
            }),
          }),
        }),
        submit: z.object({
          production: z.object({
            ios: z.object({
              ascAppId: z.string().regex(/^\d+$/),
            }),
          }),
        }),
      })
      .parse(JSON.parse(easRaw));
    expect(easJson.submit.production.ios.ascAppId).toBe("6840770858");

    const proc = spawnSync(
      "bunx",
      ["--no-install", "expo", "config", "--json"],
      {
        cwd: MOBILE_ROOT,
        env: { ...process.env, EXPO_NO_TELEMETRY: "1" },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(proc.status).toBe(0);
    const evaluated = z
      .object({
        ios: z.object({
          deploymentTarget: z.literal("27.0"),
          bundleIdentifier: z.literal("com.almetia.app"),
          appleTeamId: z.literal("2NXKTJVY86"),
          usesAppleSignIn: z.literal(true),
        }),
        android: z.object({
          intentFilters: z.array(
            z.object({
              action: z.string(),
            }),
          ),
        }),
        extra: z.object({
          eas: z.object({
            projectId: z.uuid(),
            build: z.object({
              experimental: z.object({
                ios: z.object({
                  appExtensions: z.array(
                    z.object({
                      targetName: z.string(),
                      bundleIdentifier: z.string(),
                    }),
                  ),
                }),
              }),
            }),
          }),
        }),
      })
      .parse(JSON.parse(proc.stdout));
    const extNames = evaluated.extra.eas.build.experimental.ios.appExtensions
      .map((entry) => entry.targetName)
      .sort();
    expect(extNames).toEqual(["ExpoWidgetsTarget", "ShareExtension"]);
    expect(
      evaluated.android.intentFilters.filter(
        (entry) => entry.action === "SEND",
      ),
    ).toEqual([]);
    expect(
      evaluated.android.intentFilters.some((entry) => entry.action === "VIEW"),
    ).toBe(true);
  });

  test("[criterion:NAV-1] [criterion:IOS-TARGET-1] [control:reading-s3-orientation-introspect] [control:ios-deployment-target-27] unlocks tablet orientation, enforces iOS 27.0 deployment target, and preserves iPhone portrait lock in expo config --type introspect --json", () => {
    const directPlist = orientationPlugin.applyAlmetiaOrientationPlist({
      UIBackgroundModes: ["processing"],
    });
    expect(directPlist.UISupportedInterfaceOrientations).toEqual([
      "UIInterfaceOrientationPortrait",
    ]);
    expect(directPlist["UISupportedInterfaceOrientations~ipad"]).toEqual([
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ]);

    const proc = spawnSync(
      "bunx",
      ["--no-install", "expo", "config", "--type", "introspect", "--json"],
      {
        cwd: MOBILE_ROOT,
        env: { ...process.env, EXPO_NO_TELEMETRY: "1" },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(proc.status).toBe(0);

    const introspected = z
      .object({
        orientation: z.literal("default"),
        ios: z.object({
          deploymentTarget: z.literal("27.0"),
          supportsTablet: z.literal(true),
        }),
        _internal: z.object({
          modResults: z.object({
            ios: z.object({
              podfileProperties: z.object({
                "ios.deploymentTarget": z.literal("27.0"),
              }),
              infoPlist: z.object({
                UISupportedInterfaceOrientations: z.array(z.string()),
                "UISupportedInterfaceOrientations~ipad": z.array(z.string()),
                UIRequiresFullScreen: z.boolean().optional(),
              }),
            }),
            android: z.object({
              manifest: z.object({
                manifest: z.object({
                  application: z.array(
                    z.object({
                      activity: z.array(
                        z.object({
                          $: z.object({
                            "android:name": z.string(),
                            "android:screenOrientation": z.string().optional(),
                          }),
                        }),
                      ),
                    }),
                  ),
                }),
              }),
            }),
          }),
        }),
      })
      .parse(JSON.parse(proc.stdout));

    const iosPlist = introspected._internal.modResults.ios.infoPlist;
    expect(iosPlist.UISupportedInterfaceOrientations).toEqual([
      "UIInterfaceOrientationPortrait",
    ]);
    expect(iosPlist["UISupportedInterfaceOrientations~ipad"]).toEqual([
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ]);
    expect(iosPlist.UIRequiresFullScreen).toBe(false);

    const mainActivity =
      introspected._internal.modResults.android.manifest.manifest.application[0]?.activity.find(
        (entry) => entry.$["android:name"] === ".MainActivity",
      );
    expect(mainActivity?.$["android:screenOrientation"]).toBe("unspecified");
  });
});
