import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { packager } from "@electron/packager";

const rootDir = path.resolve(import.meta.dir, "..");
const distDir = path.join(rootDir, "dist");
const assetsDir = path.join(rootDir, "assets");
const stageDir = path.join(rootDir, ".stage-app");
const releaseDir = path.join(rootDir, "release");
const arch = process.arch === "x64" ? "x64" : "arm64";

const buildProc = Bun.spawnSync(["bun", "scripts/build.ts"], {
  cwd: rootDir,
  stdio: ["inherit", "inherit", "inherit"],
});
if (buildProc.exitCode !== 0) {
  process.exit(buildProc.exitCode ?? 1);
}

await rm(stageDir, { recursive: true, force: true });
await rm(releaseDir, { recursive: true, force: true });
await mkdir(path.join(stageDir, "dist"), { recursive: true });
await mkdir(path.join(stageDir, "assets"), { recursive: true });

try {
  await writeFile(
    path.join(stageDir, "package.json"),
    JSON.stringify(
      {
        name: "almetia",
        productName: "Almetia",
        version: "0.1.0",
        main: "./dist/main/index.cjs",
      },
      null,
      2,
    ),
    "utf8",
  );
  await cp(distDir, path.join(stageDir, "dist"), { recursive: true });
  await cp(assetsDir, path.join(stageDir, "assets"), { recursive: true });

  const signIdentity = process.env.ALMETIA_MAC_SIGN_IDENTITY?.trim();
  const appPaths = await packager({
    dir: stageDir,
    name: "Almetia",
    appBundleId: "com.almetia.desktop",
    appCategoryType: "public.app-category.productivity",
    appVersion: "0.1.0",
    electronVersion: "35.2.0",
    platform: "darwin",
    arch,
    icon: path.join(stageDir, "assets/icon.icns"),
    out: releaseDir,
    overwrite: true,
    asar: true,
    ...(signIdentity && signIdentity.length > 0
      ? { osxSign: { identity: signIdentity } }
      : {}),
  });

  const outDir = appPaths[0];
  if (outDir === undefined) {
    throw new Error("Electron packager returned no output directory");
  }
  const appBundle = path.join(outDir, "Almetia.app");
  const zipPath = path.join(releaseDir, `Almetia-macOS-${arch}.zip`);
  const zipProc = Bun.spawnSync(
    [
      "ditto",
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      appBundle,
      zipPath,
    ],
    { stdio: ["inherit", "inherit", "inherit"] },
  );
  if (zipProc.exitCode !== 0) {
    throw new Error(`ditto archive failed with exit ${zipProc.exitCode}`);
  }
  console.log(`Packaged macOS bundle: ${appBundle}`);
  console.log(`Packaged macOS archive: ${zipPath}`);
} finally {
  await rm(stageDir, { recursive: true, force: true });
}
