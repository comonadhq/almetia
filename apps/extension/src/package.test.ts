import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  packageExtensionBundles,
  readDeflateZipEntries,
} from "../scripts/package";

const EXTENSION_ROOT = path.resolve(import.meta.dir, "..");

describe("extension deterministic store zip packaging [control:b11-store-packages] [prop:b11-store-packages] [criterion:B11-PKG-1] [criterion:B11-PKG-2]", () => {
  test("packages byte-identical DEFLATE store zips for chrome, edge, firefox, and firefox-source with root manifest, narrow permissions, and zero forbidden files", async () => {
    const build = Bun.spawnSync(["bun", "scripts/build.ts"], {
      cwd: EXTENSION_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);

    const runA = await packageExtensionBundles({ write: true });
    const runB = await packageExtensionBundles({ write: false });

    expect(runA.archives.map((a) => a.target)).toEqual([
      "chrome",
      "edge",
      "firefox",
      "firefox-source",
    ]);
    expect(runA.archives.map((a) => a.sha256)).toEqual(
      runB.archives.map((a) => a.sha256),
    );

    const maxAmoBytes = 4 * 1024 * 1024;
    for (const archive of runA.archives) {
      expect(existsSync(archive.fullPath)).toBe(true);
      const diskBytes = new Uint8Array(readFileSync(archive.fullPath));
      expect(diskBytes.byteLength).toBe(archive.byteSize);
      const entries = readDeflateZipEntries(diskBytes);
      expect(entries.length).toBe(archive.entryCount);

      if (archive.target === "firefox-source") {
        const paths = entries.map((e) => e.path);
        expect(paths).toContain("BUILD_INSTRUCTIONS.md");
        expect(paths).toContain("package.json");
        expect(paths).toContain("bun.lock");
        const instructionsEntry = entries.find(
          (e) => e.path === "BUILD_INSTRUCTIONS.md",
        );
        const instructionsText = new TextDecoder().decode(
          instructionsEntry?.bytes ?? new Uint8Array(),
        );
        expect(instructionsText).toContain("bun install --frozen-lockfile");
        expect(instructionsText).toContain("bun run build");
        const sourcePkgEntry = entries.find((e) => e.path === "package.json");
        const sourcePkg = z
          .object({
            workspaces: z.object({
              packages: z.array(z.string()),
              catalog: z.record(z.string(), z.string()),
            }),
            scripts: z.record(z.string(), z.string()),
          })
          .parse(
            JSON.parse(
              new TextDecoder().decode(
                sourcePkgEntry?.bytes ?? new Uint8Array(),
              ),
            ),
          );
        expect(sourcePkg.workspaces.packages).toEqual([
          "apps/extension",
          "packages/schemas",
          "packages/ui",
          "packages/tsconfig",
        ]);
        expect(sourcePkg.scripts.prepare).toBeUndefined();
        expect(sourcePkg.scripts.build).toBe(
          "bun run --cwd apps/extension build",
        );
        expect(paths).toContain("apps/extension/scripts/build.ts");
        expect(paths).toContain("apps/extension/scripts/generate-icons.ts");
        expect(paths).toContain("packages/schemas/package.json");
        expect(paths).toContain("packages/ui/package.json");
        expect(paths).toContain("packages/tsconfig/package.json");

        const verifyDir = mkdtempSync(
          path.join(tmpdir(), "almetia-amo-frozen-"),
        );
        const emptyCache = mkdtempSync(
          path.join(tmpdir(), "almetia-amo-cache-"),
        );
        try {
          const manifestPaths = new Set([
            "package.json",
            "bun.lock",
            "apps/extension/package.json",
            "packages/schemas/package.json",
            "packages/ui/package.json",
            "packages/tsconfig/package.json",
          ]);
          for (const entry of entries) {
            if (!manifestPaths.has(entry.path)) continue;
            const outPath = path.join(verifyDir, entry.path);
            mkdirSync(path.dirname(outPath), { recursive: true });
            writeFileSync(outPath, entry.bytes);
          }
          const frozenCheck = Bun.spawnSync(
            [
              "bun",
              "install",
              "--lockfile-only",
              "--frozen-lockfile",
              "--offline",
              "--no-cache",
            ],
            {
              cwd: verifyDir,
              env: { ...process.env, BUN_INSTALL_CACHE_DIR: emptyCache },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          expect(frozenCheck.exitCode).toBe(0);
        } finally {
          rmSync(verifyDir, { recursive: true, force: true });
          rmSync(emptyCache, { recursive: true, force: true });
        }

        for (const p of paths) {
          expect(p).not.toContain("node_modules/");
          expect(p).not.toContain("/dist/");
          expect(p.startsWith("dist/")).toBe(false);
          expect(path.basename(p).startsWith(".env")).toBe(false);
        }
        continue;
      }

      const byPath = new Map(entries.map((e) => [e.path, e]));
      const manifestEntry = byPath.get("manifest.json");
      expect(manifestEntry).toBeDefined();
      const manifest = z
        .object({
          manifest_version: z.literal(3),
          permissions: z.array(z.string()),
          host_permissions: z.array(z.string()),
          action: z.object({
            theme_icons: z.array(z.unknown()).optional(),
          }),
          browser_specific_settings: z
            .object({
              gecko: z.object({
                strict_min_version: z.string(),
                data_collection_permissions: z.object({
                  required: z.array(z.string()),
                }),
              }),
            })
            .optional(),
        })
        .parse(
          JSON.parse(
            new TextDecoder().decode(manifestEntry?.bytes ?? new Uint8Array()),
          ),
        );

      expect(manifest.permissions).not.toContain("tabs");
      expect(manifest.permissions).not.toContain("offscreen");
      expect(manifest.permissions).not.toContain("<all_urls>");
      expect(manifest.host_permissions).toEqual(["https://api.almetia.com/*"]);
      expect(archive.byteSize).toBeLessThan(1_500_000);

      if (archive.target === "firefox") {
        expect(manifest.action.theme_icons?.length).toBe(3);
        expect(
          manifest.browser_specific_settings?.gecko.strict_min_version,
        ).toBe("140.0");
        expect(
          manifest.browser_specific_settings?.gecko.data_collection_permissions
            .required,
        ).toEqual(["websiteContent", "browsingActivity"]);
      } else {
        expect(manifest.action.theme_icons).toBeUndefined();
        for (const entry of entries) {
          expect(entry.path).not.toContain("icon-dark-");
          expect(entry.path).not.toContain("icon-light-");
        }
      }

      for (const entry of entries) {
        if (entry.path.endsWith(".js")) {
          expect(entry.uncompressedSize).toBeLessThan(maxAmoBytes);
          expect(
            new TextDecoder().decode(entry.bytes).toLowerCase(),
          ).not.toContain("timedtext");
        }
      }
    }
  });
});
