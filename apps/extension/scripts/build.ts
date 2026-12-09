import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";
import { buildExtensionManifest, EXTENSION_BROWSERS } from "../src/lib/webext";

const rootDir = path.resolve(import.meta.dir, "..");
const srcDir = path.join(rootDir, "src");
const publicDir = path.join(rootDir, "public");
const distDir = path.join(rootDir, "dist");
const pkgJsonRaw = await readFile(path.join(rootDir, "package.json"), "utf8");
const pkgJson: unknown = JSON.parse(pkgJsonRaw);
const extensionVersion =
  typeof pkgJson === "object" &&
  pkgJson !== null &&
  "version" in pkgJson &&
  typeof pkgJson.version === "string"
    ? pkgJson.version
    : "0.1.0";

const geistRootDir = path.dirname(
  Bun.resolveSync("geist/package.json", rootDir),
);
const GEIST_FONT_ASSETS = [
  {
    source: path.join(
      geistRootDir,
      "dist",
      "fonts",
      "geist-sans",
      "Geist-Variable.woff2",
    ),
    filename: "Geist-Variable.woff2",
  },
  {
    source: path.join(
      geistRootDir,
      "dist",
      "fonts",
      "geist-mono",
      "GeistMono-Variable.woff2",
    ),
    filename: "GeistMono-Variable.woff2",
  },
] as const;

await rm(distDir, { recursive: true, force: true });

const cssSourcePath = path.join(srcDir, "styles", "extension.css");
const cssSource = await readFile(cssSourcePath, "utf8");
const processedCss = await postcss([
  tailwindcss({ base: rootDir, optimize: true }),
]).process(cssSource, {
  from: cssSourcePath,
  to: path.join(distDir, "extension.css"),
});

for (const browserTarget of EXTENSION_BROWSERS) {
  const targetDir = path.join(distDir, browserTarget);
  const targetFontsDir = path.join(targetDir, "fonts");
  await mkdir(targetFontsDir, { recursive: true });

  const moduleBuildResult = await Bun.build({
    entrypoints: [
      path.join(srcDir, "background.ts"),
      path.join(srcDir, "popup.tsx"),
      path.join(srcDir, "sidepanel.tsx"),
    ],
    outdir: targetDir,
    target: "browser",
    format: "esm",
    splitting: false,
    minify: true,
    define: {
      __ALMETIA_BROWSER_TARGET__: JSON.stringify(browserTarget),
    },
  });

  const contentBuildResult = await Bun.build({
    entrypoints: [path.join(srcDir, "content-highlights.ts")],
    outdir: targetDir,
    target: "browser",
    format: "iife",
    splitting: false,
    minify: true,
    define: {
      __ALMETIA_BROWSER_TARGET__: JSON.stringify(browserTarget),
    },
  });

  if (!moduleBuildResult.success || !contentBuildResult.success) {
    for (const log of [...moduleBuildResult.logs, ...contentBuildResult.logs]) {
      console.error(`[${browserTarget}]`, log);
    }
    process.exit(1);
  }

  await cp(publicDir, targetDir, {
    recursive: true,
    filter: (sourcePath) => {
      if (browserTarget === "firefox") return true;
      const base = path.basename(sourcePath);
      return !base.startsWith("icon-dark-") && !base.startsWith("icon-light-");
    },
  });
  for (const asset of GEIST_FONT_ASSETS) {
    await copyFile(asset.source, path.join(targetFontsDir, asset.filename));
  }
  await writeFile(
    path.join(targetDir, "extension.css"),
    processedCss.css,
    "utf8",
  );
  const manifest = buildExtensionManifest(browserTarget, {
    version: extensionVersion,
  });
  await writeFile(
    path.join(targetDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
}

console.log(
  `Built @almetia/extension for ${EXTENSION_BROWSERS.join(", ")} into ${distDir}`,
);
