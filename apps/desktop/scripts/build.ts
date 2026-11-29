import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

const rootDir = path.resolve(import.meta.dir, "..");
const srcDir = path.join(rootDir, "src");
const distDir = path.join(rootDir, "dist");

await rm(distDir, { recursive: true, force: true });
await mkdir(path.join(distDir, "main"), { recursive: true });
await mkdir(path.join(distDir, "preload"), { recursive: true });

const mainBuild = await Bun.build({
  entrypoints: [path.join(srcDir, "main/index.ts")],
  outdir: path.join(distDir, "main"),
  naming: "[name].cjs",
  target: "node",
  format: "cjs",
  external: ["electron", "node:sqlite", "bun:sqlite"],
  splitting: false,
  minify: false,
});

if (!mainBuild.success) {
  for (const log of mainBuild.logs) {
    console.error(log);
  }
  process.exit(1);
}

const preloadBuild = await Bun.build({
  entrypoints: [path.join(srcDir, "preload/index.ts")],
  outdir: path.join(distDir, "preload"),
  naming: "[name].cjs",
  target: "node",
  format: "cjs",
  external: ["electron"],
  splitting: false,
  minify: false,
});

if (!preloadBuild.success) {
  for (const log of preloadBuild.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Built @almetia/desktop (main.cjs + preload.cjs) into ${distDir}`);
