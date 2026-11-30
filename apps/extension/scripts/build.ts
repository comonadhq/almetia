import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";

const rootDir = path.resolve(import.meta.dir, "..");
const srcDir = path.join(rootDir, "src");
const publicDir = path.join(rootDir, "public");
const distDir = path.join(rootDir, "dist");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const buildResult = await Bun.build({
  entrypoints: [
    path.join(srcDir, "background.ts"),
    path.join(srcDir, "popup.tsx"),
  ],
  outdir: distDir,
  target: "browser",
  format: "esm",
  splitting: false,
  minify: false,
});

if (!buildResult.success) {
  for (const log of buildResult.logs) {
    console.error(log);
  }
  process.exit(1);
}

await cp(publicDir, distDir, { recursive: true });

const cssSourcePath = path.join(srcDir, "popup.css");
const cssOutputPath = path.join(distDir, "popup.css");
const cssSource = await readFile(cssSourcePath, "utf8");
const processedCss = await postcss([
  tailwindcss({ base: rootDir, optimize: true }),
]).process(cssSource, {
  from: cssSourcePath,
  to: cssOutputPath,
});
await writeFile(cssOutputPath, processedCss.css, "utf8");

console.log(
  `Built @almetia/extension (${buildResult.outputs.length} bundles + popup.css) into ${distDir}`,
);
