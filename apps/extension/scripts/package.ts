import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { z } from "zod";
import { EXTENSION_BROWSERS } from "../src/lib/webext";

const MAX_AMO_JS_BYTES = 4 * 1024 * 1024;
const DOS_FIXED_TIME = 0x0000;
const DOS_FIXED_DATE_1980_01_01 = 0x0021;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    const idx = (crc ^ (data[i] ?? 0)) & 0xff;
    crc = (CRC_TABLE[idx] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipInputEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface DecodedZipEntry {
  readonly path: string;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly bytes: Uint8Array;
}

/** Encodes entries into a byte-deterministic PKZIP archive using DEFLATE (method 8). */
export function encodeDeterministicDeflateZip(
  entries: readonly ZipInputEntry[],
): Uint8Array {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of sorted) {
    const normalizedPath = entry.path.replaceAll("\\", "/").replace(/^\/+/, "");
    if (
      normalizedPath.length === 0 ||
      normalizedPath.includes("..") ||
      normalizedPath.endsWith("/")
    ) {
      throw new Error(`Invalid archive entry path: ${entry.path}`);
    }
    const nameBytes = encoder.encode(normalizedPath);
    const checksum = crc32(entry.bytes);
    const deflated = new Uint8Array(deflateRawSync(entry.bytes, { level: 9 }));
    const useDeflate = deflated.byteLength < entry.bytes.byteLength;
    const method = useDeflate ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
    const payload = useDeflate ? deflated : entry.bytes;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, ZIP_FLAG_UTF8, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, DOS_FIXED_TIME, true);
    lv.setUint16(12, DOS_FIXED_DATE_1980_01_01, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, entry.bytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, ZIP_FLAG_UTF8, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, DOS_FIXED_TIME, true);
    cv.setUint16(14, DOS_FIXED_DATE_1980_01_01, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, entry.bytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, localOffset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    localOffset += localHeader.byteLength + payload.byteLength;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  const totalBytes = localOffset + centralSize + eocd.byteLength;
  const output = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

/** Reads and verifies CRC-32 plus DEFLATE/STORE payloads of every entry in a PKZIP archive. */
export function readDeflateZipEntries(zipBytes: Uint8Array): DecodedZipEntry[] {
  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );
  let eocdOffset = -1;
  for (
    let i = zipBytes.byteLength - 22;
    i >= Math.max(0, zipBytes.byteLength - 65_557);
    i -= 1
  ) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("ZIP archive is missing End of Central Directory record");
  }
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder();
  const decoded: DecodedZipEntry[] = [];
  let cursor = centralOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at offset ${cursor}`);
    }
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const entryPath = decoder.decode(
      zipBytes.subarray(cursor + 46, cursor + 46 + nameLength),
    );
    cursor += 46 + nameLength + extraLength + commentLength;

    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(
        `Invalid local header for ${entryPath} at offset ${localHeaderOffset}`,
      );
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = zipBytes.subarray(dataStart, dataStart + compressedSize);
    let bytes: Uint8Array;
    if (method === ZIP_METHOD_STORE) {
      bytes = new Uint8Array(rawSlice);
    } else if (method === ZIP_METHOD_DEFLATE) {
      bytes = new Uint8Array(inflateRawSync(rawSlice));
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${method} for ${entryPath}`,
      );
    }
    if (bytes.byteLength !== uncompressedSize) {
      throw new Error(
        `Size mismatch for ${entryPath}: expected ${uncompressedSize}, got ${bytes.byteLength}`,
      );
    }
    const actualCrc = crc32(bytes);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for ${entryPath}: expected ${expectedCrc}, got ${actualCrc}`,
      );
    }
    decoded.push({
      path: entryPath,
      compressionMethod: method,
      crc32: actualCrc,
      compressedSize,
      uncompressedSize,
      bytes,
    });
  }
  return decoded;
}

const BinaryManifestSchema = z.object({
  manifest_version: z.literal(3),
  name: z.string().min(1),
  version: z.string().min(1),
  icons: z.record(z.string(), z.string()),
  permissions: z.array(z.string()),
  host_permissions: z.array(z.string()),
  action: z.object({
    default_popup: z.string().min(1),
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
  sidebar_action: z
    .object({
      default_panel: z.string().min(1),
      default_icon: z.record(z.string(), z.string()),
    })
    .optional(),
  side_panel: z.object({ default_path: z.string().min(1) }).optional(),
  browser_specific_settings: z
    .object({
      gecko: z.object({
        id: z.string().min(1),
        strict_min_version: z.string().min(1),
        data_collection_permissions: z.object({
          required: z.array(z.string().min(1)).min(1),
        }),
      }),
    })
    .optional(),
});

function collectFilesRecursively(
  dir: string,
  prefix: string,
  shouldInclude: (relPath: string, fullPath: string) => boolean,
  out: ZipInputEntry[],
): void {
  const names = readdirSync(dir).sort();
  for (const name of names) {
    const fullPath = path.join(dir, name);
    const relPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    if (!shouldInclude(relPath, fullPath)) continue;
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      collectFilesRecursively(fullPath, relPath, shouldInclude, out);
    } else if (stats.isFile()) {
      out.push({
        path: relPath,
        bytes: new Uint8Array(readFileSync(fullPath)),
      });
    }
  }
}

const FORBIDDEN_SOURCE_DIR_SEGMENTS = new Set([
  "node_modules",
  "dist",
  ".turbo",
  ".next",
  ".git",
  "coverage",
]);

function isAllowedSourceEntry(relPath: string): boolean {
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (FORBIDDEN_SOURCE_DIR_SEGMENTS.has(segment)) return false;
    if (segment === ".DS_Store") return false;
    if (segment === ".env" || segment.startsWith(".env.")) return false;
    if (segment.endsWith(".log") || segment.endsWith(".pem")) return false;
  }
  return true;
}

function buildAmoInstructions(version: string): string {
  return [
    "# Almetia Web Clipper — Firefox AMO Source Build Instructions",
    "",
    `Version: ${version}`,
    "Runtime: Bun 1.4.4 (or compatible Bun 1.4.x) and Node >= 22.22.0.",
    "",
    "## Reproduce the exact Firefox MV3 bundle",
    "",
    "1. Install locked dependencies from the repository root inside this archive:",
    "",
    "```bash",
    "bun install --frozen-lockfile",
    "```",
    "",
    "2. Build the browser extension targets:",
    "",
    "```bash",
    "bun run build",
    "```",
    "",
    "3. The built Firefox MV3 extension matches `apps/extension/dist/firefox/`.",
    "4. Optional: regenerate PNG icons deterministically from SVG paths with `bun run --filter=@almetia/extension icons:generate`.",
    "",
  ].join("\n");
}

const BunLockfileSchema = z.looseObject({
  lockfileVersion: z.number().int(),
  workspaces: z.record(z.string(), z.unknown()),
  packages: z.record(z.string(), z.unknown()),
});

function buildFirefoxSourceLockfileBytes(
  repoRoot: string,
  rootPackageName: string,
  amoRootPackageJsonText: string,
  sourceRoots: readonly string[],
): Uint8Array {
  const rootLockPath = path.join(repoRoot, "bun.lock");
  const parsedLock = BunLockfileSchema.parse(
    Bun.JSONC.parse(readFileSync(rootLockPath, "utf8")),
  );

  const nextWorkspaces: Record<string, unknown> = {
    "": { name: rootPackageName },
  };
  const keptWorkspaceNames = new Set<string>();
  for (const ws of sourceRoots) {
    const entry = parsedLock.workspaces[ws];
    if (entry === undefined) {
      throw new Error(
        `[firefox-source] Workspace ${ws} missing from root bun.lock`,
      );
    }
    nextWorkspaces[ws] = entry;
    if (typeof entry === "object" && entry !== null) {
      const wsName = Reflect.get(entry, "name");
      if (typeof wsName === "string" && wsName.length > 0) {
        keptWorkspaceNames.add(wsName);
      }
    }
  }

  const nextPackages: Record<string, unknown> = {};
  for (const [pkgKey, pkgValue] of Object.entries(parsedLock.packages)) {
    if (
      Array.isArray(pkgValue) &&
      typeof pkgValue[0] === "string" &&
      pkgValue[0].includes("@workspace:") &&
      !keptWorkspaceNames.has(pkgKey)
    ) {
      continue;
    }
    nextPackages[pkgKey] = pkgValue;
  }

  const seedLock = {
    ...parsedLock,
    workspaces: nextWorkspaces,
    packages: nextPackages,
  };

  const stageDir = mkdtempSync(path.join(tmpdir(), "almetia-amo-lock-stage-"));
  const emptyCacheDir = mkdtempSync(
    path.join(tmpdir(), "almetia-amo-lock-cache-"),
  );
  try {
    writeFileSync(
      path.join(stageDir, "package.json"),
      amoRootPackageJsonText,
      "utf8",
    );
    writeFileSync(
      path.join(stageDir, "bun.lock"),
      `${JSON.stringify(seedLock, null, 2)}\n`,
      "utf8",
    );
    for (const relRoot of sourceRoots) {
      const dstDir = path.join(stageDir, relRoot);
      mkdirSync(dstDir, { recursive: true });
      writeFileSync(
        path.join(dstDir, "package.json"),
        readFileSync(path.join(repoRoot, relRoot, "package.json")),
      );
    }

    const pruned = Bun.spawnSync(
      ["bun", "install", "--lockfile-only", "--offline", "--no-cache"],
      {
        cwd: stageDir,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: emptyCacheDir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (pruned.exitCode !== 0) {
      throw new Error(
        `[firefox-source] Failed to prune locked bun.lock offline: ${pruned.stderr.toString().trim()}`,
      );
    }
    return new Uint8Array(readFileSync(path.join(stageDir, "bun.lock")));
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(emptyCacheDir, { recursive: true, force: true });
  }
}

function verifyBinaryPackageArchive(
  target: (typeof EXTENSION_BROWSERS)[number],
  zipBytes: Uint8Array,
): { readonly entryCount: number; readonly maxJsBytes: number } {
  const entries = readDeflateZipEntries(zipBytes);
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const manifestEntry = byPath.get("manifest.json");
  if (manifestEntry === undefined) {
    throw new Error(`[${target}] Archive must contain manifest.json at root`);
  }
  const manifest = BinaryManifestSchema.parse(
    JSON.parse(new TextDecoder().decode(manifestEntry.bytes)),
  );
  const forbiddenPerms = ["tabs", "offscreen", "<all_urls>"];
  for (const perm of forbiddenPerms) {
    if (manifest.permissions.includes(perm)) {
      throw new Error(`[${target}] Forbidden permission in manifest: ${perm}`);
    }
  }
  for (const host of manifest.host_permissions) {
    if (host.includes("<all_urls>") || host.includes("https://*/*")) {
      throw new Error(`[${target}] Overbroad host_permission: ${host}`);
    }
  }

  const requiredAssets = new Set<string>([
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    manifest.action.default_popup,
    "background.js",
    "content-highlights.js",
    "popup.js",
    "sidepanel.js",
    "sidepanel.html",
    "extension.css",
  ]);
  if (manifest.action.theme_icons !== undefined) {
    for (const item of manifest.action.theme_icons) {
      requiredAssets.add(item.dark);
      requiredAssets.add(item.light);
    }
  }
  if (manifest.sidebar_action !== undefined) {
    requiredAssets.add(manifest.sidebar_action.default_panel);
    for (const icon of Object.values(manifest.sidebar_action.default_icon)) {
      requiredAssets.add(icon);
    }
  }
  if (manifest.side_panel !== undefined) {
    requiredAssets.add(manifest.side_panel.default_path);
  }
  for (const rel of requiredAssets) {
    if (!byPath.has(rel)) {
      throw new Error(`[${target}] Referenced asset missing in zip: ${rel}`);
    }
  }

  if (target === "firefox") {
    if (
      manifest.action.theme_icons === undefined ||
      manifest.action.theme_icons.length === 0
    ) {
      throw new Error("[firefox] Missing action.theme_icons in manifest");
    }
    if (manifest.browser_specific_settings === undefined) {
      throw new Error(
        "[firefox] Missing browser_specific_settings.gecko in manifest",
      );
    }
  } else {
    for (const entry of entries) {
      if (
        entry.path.includes("icon-dark-") ||
        entry.path.includes("icon-light-")
      ) {
        throw new Error(
          `[${target}] Unexpected Firefox theme icon in Chromium zip: ${entry.path}`,
        );
      }
    }
  }

  let maxJsBytes = 0;
  const decoder = new TextDecoder();
  for (const entry of entries) {
    if (!isAllowedSourceEntry(entry.path)) {
      throw new Error(`[${target}] Forbidden file in zip: ${entry.path}`);
    }
    if (entry.path.endsWith(".js")) {
      if (entry.uncompressedSize > maxJsBytes) {
        maxJsBytes = entry.uncompressedSize;
      }
      if (entry.uncompressedSize >= MAX_AMO_JS_BYTES) {
        throw new Error(
          `[${target}] JS file exceeds 4 MB AMO limit: ${entry.path} (${entry.uncompressedSize} bytes)`,
        );
      }
      const text = decoder.decode(entry.bytes);
      if (text.toLowerCase().includes("timedtext")) {
        throw new Error(
          `[${target}] Forbidden timedtext string in bundle: ${entry.path}`,
        );
      }
    }
  }
  return { entryCount: entries.length, maxJsBytes };
}

function verifyFirefoxSourceArchive(zipBytes: Uint8Array): {
  readonly entryCount: number;
} {
  const entries = readDeflateZipEntries(zipBytes);
  const paths = new Set(entries.map((e) => e.path));
  const mustExist = [
    "BUILD_INSTRUCTIONS.md",
    "package.json",
    "bun.lock",
    "apps/extension/package.json",
    "apps/extension/scripts/build.ts",
    "apps/extension/scripts/generate-icons.ts",
    "packages/schemas/package.json",
    "packages/ui/package.json",
    "packages/tsconfig/package.json",
  ];
  for (const req of mustExist) {
    if (!paths.has(req)) {
      throw new Error(`[firefox-source] Missing required source file: ${req}`);
    }
  }
  const decoder = new TextDecoder();
  const lockEntry = entries.find((e) => e.path === "bun.lock");
  const lockParsed = BunLockfileSchema.parse(
    Bun.JSONC.parse(decoder.decode(lockEntry?.bytes ?? new Uint8Array())),
  );
  const lockWorkspaces = Object.keys(lockParsed.workspaces).sort();
  if (
    lockWorkspaces.join(",") !==
    ",apps/extension,packages/schemas,packages/tsconfig,packages/ui"
  ) {
    throw new Error(
      `[firefox-source] Unexpected bun.lock workspaces: ${lockWorkspaces.join(",")}`,
    );
  }
  if (Object.keys(lockParsed.packages).length === 0) {
    throw new Error("[firefox-source] bun.lock packages map must not be empty");
  }
  const instructionsEntry = entries.find(
    (e) => e.path === "BUILD_INSTRUCTIONS.md",
  );
  if (
    !decoder
      .decode(instructionsEntry?.bytes ?? new Uint8Array())
      .includes("bun install --frozen-lockfile")
  ) {
    throw new Error(
      "[firefox-source] BUILD_INSTRUCTIONS.md must instruct bun install --frozen-lockfile",
    );
  }
  for (const entry of entries) {
    if (!isAllowedSourceEntry(entry.path)) {
      throw new Error(
        `[firefox-source] Forbidden file in source zip: ${entry.path}`,
      );
    }
    if (
      entry.path.startsWith("apps/extension/src/") &&
      !entry.path.endsWith(".test.ts") &&
      !entry.path.endsWith(".test.tsx")
    ) {
      const text = decoder.decode(entry.bytes);
      if (text.toLowerCase().includes("timedtext")) {
        throw new Error(
          `[firefox-source] Forbidden timedtext string in source: ${entry.path}`,
        );
      }
    }
  }
  return { entryCount: entries.length };
}

export interface PackagedArchiveSummary {
  readonly target: "chrome" | "edge" | "firefox" | "firefox-source";
  readonly filename: string;
  readonly fullPath: string;
  readonly byteSize: number;
  readonly entryCount: number;
  readonly sha256: string;
}

export interface ExtensionPackageSummary {
  readonly version: string;
  readonly outputDir: string;
  readonly archives: readonly PackagedArchiveSummary[];
}

/** Packages and verifies deterministic store zips for Chrome, Edge, Firefox, and Firefox AMO source. */
export async function packageExtensionBundles(options?: {
  readonly outputDir?: string;
  readonly write?: boolean;
}): Promise<ExtensionPackageSummary> {
  const extensionRoot = path.resolve(import.meta.dir, "..");
  const repoRoot = path.resolve(extensionRoot, "..", "..");
  const distDir = path.join(extensionRoot, "dist");
  const outputDir = options?.outputDir ?? path.join(distDir, "packages");
  const shouldWrite = options?.write ?? true;

  const pkgParsed = z
    .object({ version: z.string().min(1) })
    .parse(
      JSON.parse(
        readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
      ),
    );
  const version = pkgParsed.version;

  if (shouldWrite) {
    await mkdir(outputDir, { recursive: true });
  }

  const archives: PackagedArchiveSummary[] = [];

  for (const target of EXTENSION_BROWSERS) {
    const targetDist = path.join(distDir, target);
    if (!existsSync(path.join(targetDist, "manifest.json"))) {
      throw new Error(
        `Missing built extension bundle at ${targetDist}. Run build before packaging.`,
      );
    }
    const entries: ZipInputEntry[] = [];
    collectFilesRecursively(
      targetDist,
      "",
      (relPath) => isAllowedSourceEntry(relPath),
      entries,
    );
    const zipBytes = encodeDeterministicDeflateZip(entries);
    const verified = verifyBinaryPackageArchive(target, zipBytes);
    const filename = `almetia-extension-${target}-v${version}.zip`;
    const fullPath = path.join(outputDir, filename);
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    if (shouldWrite) {
      await writeFile(fullPath, zipBytes);
    }
    archives.push({
      target,
      filename,
      fullPath,
      byteSize: zipBytes.byteLength,
      entryCount: verified.entryCount,
      sha256,
    });
  }

  const rootPkgParsed = z
    .object({
      name: z.string(),
      private: z.boolean().optional(),
      license: z.string().optional(),
      packageManager: z.string().optional(),
      engines: z.record(z.string(), z.string()).optional(),
      workspaces: z
        .object({
          catalog: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
    })
    .parse(
      JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")),
    );
  const amoRootPackageJson = {
    name: rootPkgParsed.name,
    private: true,
    ...(rootPkgParsed.license !== undefined
      ? { license: rootPkgParsed.license }
      : {}),
    ...(rootPkgParsed.packageManager !== undefined
      ? { packageManager: rootPkgParsed.packageManager }
      : {}),
    ...(rootPkgParsed.engines !== undefined
      ? { engines: rootPkgParsed.engines }
      : {}),
    workspaces: {
      packages: [
        "apps/extension",
        "packages/schemas",
        "packages/ui",
        "packages/tsconfig",
      ],
      ...(rootPkgParsed.workspaces?.catalog !== undefined
        ? { catalog: rootPkgParsed.workspaces.catalog }
        : {}),
    },
    scripts: {
      build: "bun run --cwd apps/extension build",
    },
  };
  const amoRootPackageJsonText = `${JSON.stringify(amoRootPackageJson, null, 2)}\n`;
  const sourceRoots = [
    "apps/extension",
    "packages/schemas",
    "packages/ui",
    "packages/tsconfig",
  ] as const;
  const firefoxSourceLockBytes = buildFirefoxSourceLockfileBytes(
    repoRoot,
    rootPkgParsed.name,
    amoRootPackageJsonText,
    sourceRoots,
  );

  const sourceEntries: ZipInputEntry[] = [
    {
      path: "BUILD_INSTRUCTIONS.md",
      bytes: new TextEncoder().encode(buildAmoInstructions(version)),
    },
    {
      path: "package.json",
      bytes: new TextEncoder().encode(amoRootPackageJsonText),
    },
    {
      path: "bun.lock",
      bytes: firefoxSourceLockBytes,
    },
  ];
  for (const relRoot of sourceRoots) {
    const absRoot = path.join(repoRoot, relRoot);
    collectFilesRecursively(
      absRoot,
      relRoot,
      (relPath) =>
        isAllowedSourceEntry(relPath) &&
        !relPath.endsWith(".test.ts") &&
        !relPath.endsWith(".test.tsx"),
      sourceEntries,
    );
  }
  const sourceZipBytes = encodeDeterministicDeflateZip(sourceEntries);
  const verifiedSource = verifyFirefoxSourceArchive(sourceZipBytes);
  const sourceFilename = `almetia-extension-firefox-source-v${version}.zip`;
  const sourceFullPath = path.join(outputDir, sourceFilename);
  const sourceSha256 = createHash("sha256")
    .update(sourceZipBytes)
    .digest("hex");
  if (shouldWrite) {
    await writeFile(sourceFullPath, sourceZipBytes);
  }
  archives.push({
    target: "firefox-source",
    filename: sourceFilename,
    fullPath: sourceFullPath,
    byteSize: sourceZipBytes.byteLength,
    entryCount: verifiedSource.entryCount,
    sha256: sourceSha256,
  });

  return { version, outputDir, archives };
}

if (import.meta.main) {
  const summary = await packageExtensionBundles({ write: true });
  for (const archive of summary.archives) {
    console.log(
      `Packaged ${archive.filename} (${archive.byteSize} bytes, ${archive.entryCount} files, sha256:${archive.sha256.slice(0, 12)})`,
    );
  }
}
