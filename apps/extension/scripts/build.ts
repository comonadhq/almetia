import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";

const rootDir = path.resolve(import.meta.dir, "..");
const srcDir = path.join(rootDir, "src");
const publicDir = path.join(rootDir, "public");
const distDir = path.join(rootDir, "dist");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const buildResult = await Bun.build({
  entrypoints: [
    path.join(srcDir, "background.ts"),
    path.join(srcDir, "popup.ts"),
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
console.log(
  `Built @almetia/extension (${buildResult.outputs.length} bundles) into ${distDir}`,
);
