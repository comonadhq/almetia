const fs = require("node:fs");
const path = require("node:path");
const {
  createRunOncePlugin,
  withEntitlementsPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const DEFAULT_EXTENSION_NAME = "ShareExtension";
const DEFAULT_BUNDLE_IDENTIFIER = "com.almetia.app.share-extension";
const DEFAULT_APP_GROUP_IDENTIFIER = "group.com.almetia.shared";
const DEFAULT_DEPLOYMENT_TARGET = "27.0";
const DEFAULT_APPLE_TEAM_ID = "2NXKTJVY86";

const SOURCE_FILES = [
  "GeistTokens.generated.swift",
  "ShareTextClassifier.swift",
  "ShareViewController.swift",
  "ShareExtensionView.swift",
];
const RESOURCE_FILES = ["PrivacyInfo.xcprivacy"];
const CONFIG_FILES = ["Info.plist", "ShareExtension.entitlements"];

function resolveShareExtensionOptions(config, options = {}) {
  const extensionName =
    typeof options.extensionName === "string" &&
    options.extensionName.length > 0
      ? options.extensionName
      : DEFAULT_EXTENSION_NAME;
  const bundleIdentifier =
    typeof options.bundleIdentifier === "string" &&
    options.bundleIdentifier.length > 0
      ? options.bundleIdentifier
      : config.ios && typeof config.ios.bundleIdentifier === "string"
        ? `${config.ios.bundleIdentifier}.share-extension`
        : DEFAULT_BUNDLE_IDENTIFIER;
  const appGroupIdentifier =
    typeof options.appGroupIdentifier === "string" &&
    options.appGroupIdentifier.length > 0
      ? options.appGroupIdentifier
      : DEFAULT_APP_GROUP_IDENTIFIER;
  const appleTeamId =
    typeof options.appleTeamId === "string" && options.appleTeamId.length > 0
      ? options.appleTeamId
      : config.ios && typeof config.ios.appleTeamId === "string"
        ? config.ios.appleTeamId
        : DEFAULT_APPLE_TEAM_ID;
  const deploymentTarget =
    typeof options.deploymentTarget === "string" &&
    options.deploymentTarget.length > 0
      ? options.deploymentTarget
      : config.ios &&
          typeof config.ios.deploymentTarget === "string" &&
          config.ios.deploymentTarget.length > 0
        ? config.ios.deploymentTarget
        : DEFAULT_DEPLOYMENT_TARGET;

  return {
    extensionName,
    bundleIdentifier,
    appGroupIdentifier,
    appleTeamId,
    deploymentTarget,
  };
}

function listShareExtensionFiles() {
  return [...SOURCE_FILES, ...RESOURCE_FILES, ...CONFIG_FILES];
}

function ensureShareExtensionEasEntry(config, resolved) {
  const extra = config.extra ? { ...config.extra } : {};
  const eas = extra.eas ? { ...extra.eas } : {};
  const build = eas.build ? { ...eas.build } : {};
  const experimental = build.experimental ? { ...build.experimental } : {};
  const ios = experimental.ios ? { ...experimental.ios } : {};
  const existing = Array.isArray(ios.appExtensions)
    ? [...ios.appExtensions]
    : [];

  const nextEntry = {
    targetName: resolved.extensionName,
    bundleIdentifier: resolved.bundleIdentifier,
    entitlements: {
      "com.apple.security.application-groups": [resolved.appGroupIdentifier],
    },
  };

  const index = existing.findIndex(
    (entry) => entry && entry.targetName === resolved.extensionName,
  );
  if (index >= 0) {
    existing[index] = nextEntry;
  } else {
    existing.push(nextEntry);
  }

  return {
    ...config,
    extra: {
      ...extra,
      eas: {
        ...eas,
        build: {
          ...build,
          experimental: {
            ...experimental,
            ios: {
              ...ios,
              appExtensions: existing,
            },
          },
        },
      },
    },
  };
}

function copyShareExtensionSources(projectRoot, platformProjectRoot, resolved) {
  const sourceDir = path.join(
    projectRoot,
    "ios-extensions",
    resolved.extensionName,
  );
  const targetDir = path.join(platformProjectRoot, resolved.extensionName);
  fs.mkdirSync(targetDir, { recursive: true });

  for (const fileName of listShareExtensionFiles()) {
    const srcPath = path.join(sourceDir, fileName);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing native Share Extension source file: ${srcPath}`);
    }
    let content = fs.readFileSync(srcPath, "utf8");
    if (fileName === "ShareExtension.entitlements") {
      content = content.replaceAll(
        DEFAULT_APP_GROUP_IDENTIFIER,
        resolved.appGroupIdentifier,
      );
    }
    fs.writeFileSync(path.join(targetDir, fileName), content, "utf8");
  }
}

function getMainAppDevelopmentTeam(pbxProject) {
  const configs = pbxProject.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configs)) {
    const entry = configs[key];
    const bs = entry && entry.buildSettings;
    if (!bs || !bs.PRODUCT_NAME) continue;
    const productName = String(bs.PRODUCT_NAME).replace(/"/g, "");
    if (productName.includes("Extension") || productName.includes("Widget")) {
      continue;
    }
    if (bs.DEVELOPMENT_TEAM) {
      return String(bs.DEVELOPMENT_TEAM).replace(/"/g, "");
    }
  }
  return null;
}

function getFileType(fileName) {
  if (fileName.endsWith(".swift")) return "sourcecode.swift";
  if (fileName.endsWith(".plist")) return "text.plist.xml";
  if (fileName.endsWith(".entitlements")) return "text.plist.entitlements";
  if (fileName.endsWith(".xcprivacy")) return "text.xml";
  return "text";
}

function addExtensionFileReference(pbxProject, extGroup, fileName) {
  const fileRefUuid = pbxProject.generateUuid();
  const fileRefs = pbxProject.pbxFileReferenceSection();
  fileRefs[fileRefUuid] = {
    isa: "PBXFileReference",
    fileEncoding: 4,
    lastKnownFileType: getFileType(fileName),
    name: fileName,
    path: fileName,
    sourceTree: '"<group>"',
  };
  fileRefs[`${fileRefUuid}_comment`] = fileName;
  extGroup.pbxGroup.children.push({
    value: fileRefUuid,
    comment: fileName,
  });
  return fileRefUuid;
}

function attachBuildFileToPhase(
  pbxProject,
  phaseUuid,
  fileRefUuid,
  fileName,
  phaseLabel,
) {
  const buildFileUuid = pbxProject.generateUuid();
  const buildFiles = pbxProject.pbxBuildFileSection();
  const comment = `${fileName} in ${phaseLabel}`;
  buildFiles[buildFileUuid] = {
    isa: "PBXBuildFile",
    fileRef: fileRefUuid,
    fileRef_comment: fileName,
  };
  buildFiles[`${buildFileUuid}_comment`] = comment;
  const phaseSection =
    phaseLabel === "Sources"
      ? pbxProject.hash.project.objects.PBXSourcesBuildPhase
      : pbxProject.hash.project.objects.PBXResourcesBuildPhase;
  phaseSection[phaseUuid].files.push({
    value: buildFileUuid,
    comment,
  });
}

function findNativeTargetByName(pbxProject, targetName) {
  const nativeTargets =
    typeof pbxProject.pbxNativeTargetSection === "function"
      ? pbxProject.pbxNativeTargetSection()
      : pbxProject.hash.project.objects.PBXNativeTarget || {};
  for (const key of Object.keys(nativeTargets)) {
    if (key.endsWith("_comment")) continue;
    const entry = nativeTargets[key];
    if (!entry || typeof entry !== "object" || typeof entry.name !== "string") {
      continue;
    }
    if (entry.name.replace(/^"|"$/g, "") === targetName) {
      return { uuid: key, pbxNativeTarget: entry };
    }
  }
  return null;
}

function applyShareExtensionXcodeTarget(pbxProject, config, resolved) {
  const extensionName = resolved.extensionName;
  const devTeam =
    resolved.appleTeamId || getMainAppDevelopmentTeam(pbxProject) || undefined;
  const existingTarget = findNativeTargetByName(pbxProject, extensionName);
  if (existingTarget) {
    if (devTeam) {
      pbxProject.addTargetAttribute("DevelopmentTeam", devTeam);
      pbxProject.addTargetAttribute("DevelopmentTeam", devTeam, existingTarget);
    }
    return pbxProject;
  }

  const extGroup = pbxProject.addPbxGroup([], extensionName, extensionName);
  const fileRefByName = new Map();
  for (const fileName of listShareExtensionFiles()) {
    fileRefByName.set(
      fileName,
      addExtensionFileReference(pbxProject, extGroup, fileName),
    );
  }

  const groups = pbxProject.hash.project.objects.PBXGroup;
  for (const key of Object.keys(groups)) {
    const group = groups[key];
    if (
      typeof group === "object" &&
      group !== null &&
      group.name === undefined &&
      group.path === undefined
    ) {
      pbxProject.addToPbxGroup(extGroup.uuid, key);
    }
  }

  const projObjects = pbxProject.hash.project.objects;
  projObjects.PBXTargetDependency = projObjects.PBXTargetDependency || {};
  projObjects.PBXContainerItemProxy = projObjects.PBXContainerItemProxy || {};

  const target = pbxProject.addTarget(
    extensionName,
    "app_extension",
    extensionName,
  );

  const sourcesPhase = pbxProject.addBuildPhase(
    [],
    "PBXSourcesBuildPhase",
    "Sources",
    target.uuid,
  );
  for (const sourceFile of SOURCE_FILES) {
    attachBuildFileToPhase(
      pbxProject,
      sourcesPhase.uuid,
      fileRefByName.get(sourceFile),
      sourceFile,
      "Sources",
    );
  }

  const resourcesPhase = pbxProject.addBuildPhase(
    [],
    "PBXResourcesBuildPhase",
    "Resources",
    target.uuid,
  );
  for (const resourceFile of RESOURCE_FILES) {
    attachBuildFileToPhase(
      pbxProject,
      resourcesPhase.uuid,
      fileRefByName.get(resourceFile),
      resourceFile,
      "Resources",
    );
  }

  pbxProject.addBuildPhase(
    [],
    "PBXFrameworksBuildPhase",
    "Frameworks",
    target.uuid,
  );

  const currentProjectVersion = (config.ios && config.ios.buildNumber) || "1";
  const marketingVersion = config.version || "0.1.0";

  const configurations = pbxProject.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const entry = configurations[key];
    const bs = entry && entry.buildSettings;
    if (!bs || bs.PRODUCT_NAME !== `"${extensionName}"`) {
      continue;
    }
    bs.APPLICATION_EXTENSION_API_ONLY = "YES";
    bs.CLANG_ENABLE_MODULES = "YES";
    bs.CODE_SIGN_ENTITLEMENTS = `"${extensionName}/ShareExtension.entitlements"`;
    bs.CODE_SIGN_STYLE = "Automatic";
    bs.CURRENT_PROJECT_VERSION = `"${currentProjectVersion}"`;
    bs.GENERATE_INFOPLIST_FILE = "NO";
    bs.INFOPLIST_FILE = `"${extensionName}/Info.plist"`;
    bs.IPHONEOS_DEPLOYMENT_TARGET = resolved.deploymentTarget;
    bs.MARKETING_VERSION = `"${marketingVersion}"`;
    bs.PRODUCT_BUNDLE_IDENTIFIER = `"${resolved.bundleIdentifier}"`;
    bs.SKIP_INSTALL = "YES";
    bs.SWIFT_EMIT_LOC_STRINGS = "YES";
    bs.SWIFT_VERSION = "5.0";
    bs.TARGETED_DEVICE_FAMILY = `"1,2"`;
    if (devTeam) {
      bs.DEVELOPMENT_TEAM = devTeam;
    }
  }

  if (devTeam) {
    pbxProject.addTargetAttribute("DevelopmentTeam", devTeam);
    if (target && typeof target.uuid === "string" && target.uuid.length > 0) {
      pbxProject.addTargetAttribute("DevelopmentTeam", devTeam, target);
    }
  }

  return pbxProject;
}

function withAlmetiaShareExtension(config, options = {}) {
  const resolved = resolveShareExtensionOptions(config, options);
  let nextConfig = ensureShareExtensionEasEntry(config, resolved);

  nextConfig = withEntitlementsPlist(nextConfig, (modConfig) => {
    const existing =
      modConfig.modResults["com.apple.security.application-groups"];
    const groups = Array.isArray(existing) ? existing : [];
    modConfig.modResults["com.apple.security.application-groups"] = [
      ...new Set([...groups, resolved.appGroupIdentifier]),
    ];
    return modConfig;
  });

  nextConfig = withXcodeProject(nextConfig, (modConfig) => {
    copyShareExtensionSources(
      modConfig.modRequest.projectRoot,
      modConfig.modRequest.platformProjectRoot,
      resolved,
    );
    applyShareExtensionXcodeTarget(modConfig.modResults, modConfig, resolved);
    return modConfig;
  });

  return nextConfig;
}

const plugin = createRunOncePlugin(
  withAlmetiaShareExtension,
  "with-almetia-share-extension",
  "0.1.0",
);

plugin.resolveShareExtensionOptions = resolveShareExtensionOptions;
plugin.ensureShareExtensionEasEntry = ensureShareExtensionEasEntry;
plugin.listShareExtensionFiles = listShareExtensionFiles;
plugin.copyShareExtensionSources = copyShareExtensionSources;
plugin.applyShareExtensionXcodeTarget = applyShareExtensionXcodeTarget;

module.exports = plugin;
