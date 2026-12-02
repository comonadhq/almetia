import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

export const REACT_DOCTOR_PACKAGES = [
  "packages/ui",
  "apps/app",
  "apps/web",
] as const;

const PackageManifestSchema = z.object({
  name: z.string().min(1),
  scripts: z.record(z.string(), z.string()).optional(),
});

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

export function selectAffectedReactPackages(
  changedFiles: readonly string[],
): readonly string[] {
  const matched = new Set<string>();
  for (const rawFile of changedFiles) {
    const file = toPosixPath(rawFile);
    for (const pkgDir of REACT_DOCTOR_PACKAGES) {
      if (file.startsWith(`${pkgDir}/`)) {
        matched.add(pkgDir);
      }
    }
  }
  return [...matched].sort();
}

export function selectAffectedTypecheckPackages(
  changedFiles: readonly string[],
  rootDir: string = ROOT,
): { readonly runAll: boolean; readonly packages: readonly string[] } {
  const normalized = changedFiles.map(toPosixPath);
  for (const file of normalized) {
    if (
      file === "package.json" ||
      file === "bun.lock" ||
      file === "turbo.json" ||
      file.startsWith("tsconfig") ||
      file.startsWith("packages/tsconfig/")
    ) {
      return { runAll: true, packages: [] };
    }
  }

  const pkgNames = new Set<string>();
  for (const file of normalized) {
    const parts = file.split("/");
    let pkgDir: string | undefined;
    if (
      (parts[0] === "apps" || parts[0] === "packages") &&
      parts[1] !== undefined
    ) {
      pkgDir = `${parts[0]}/${parts[1]}`;
    } else if (parts[0] === "tooling") {
      pkgDir = "tooling";
    }
    if (pkgDir === undefined) continue;
    const manifestPath = join(rootDir, pkgDir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = PackageManifestSchema.parse(
      JSON.parse(readFileSync(manifestPath, "utf8")),
    );
    if (manifest.scripts?.typecheck !== undefined) {
      pkgNames.add(manifest.name);
    }
  }
  return { runAll: false, packages: [...pkgNames].sort() };
}

export function shouldInstallHooks(options: {
  readonly ciEnv: string | undefined;
  readonly hasGitDir: boolean;
}): boolean {
  if (options.ciEnv === "true" || options.ciEnv === "1") {
    return false;
  }
  return options.hasGitDir;
}

export type ReactDoctorMode = "full" | "staged" | "changed";

export function buildReactDoctorArgs(
  mode: ReactDoctorMode = "full",
): readonly string[] {
  const modeArgs: readonly string[] = (() => {
    switch (mode) {
      case "staged":
        return ["--staged"];
      case "changed":
        return ["--scope", "changed"];
      case "full":
        return [];
      default: {
        const exhaustive: never = mode;
        return exhaustive;
      }
    }
  })();
  return [
    "bunx",
    "--no-install",
    "react-doctor",
    ".",
    ...modeArgs,
    "--blocking",
    "error",
    "--no-score",
    "--no-supply-chain",
    "--yes",
    "--no-respect-inline-disables",
  ];
}

export function parseReactDoctorCliArgs(argv: readonly string[]): {
  readonly mode: ReactDoctorMode;
  readonly files: readonly string[];
} {
  const [first, ...rest] = argv;
  if (first === "--staged") {
    return { mode: "staged", files: rest };
  }
  if (first === "--scope-changed") {
    return { mode: "changed", files: rest };
  }
  return { mode: "full", files: argv };
}

async function runReactDoctor(rawArgs: readonly string[]): Promise<number> {
  const { mode, files } = parseReactDoctorCliArgs(rawArgs);
  const targets = selectAffectedReactPackages(files);
  if (targets.length === 0) {
    return 0;
  }
  const cmd = [...buildReactDoctorArgs(mode)];
  const results = await Promise.all(
    targets.map(async (pkgDir) => {
      const proc = Bun.spawn(cmd, {
        cwd: join(ROOT, pkgDir),
        stdio: ["inherit", "inherit", "inherit"],
      });
      return proc.exited;
    }),
  );
  return results.find((code) => code !== 0) ?? 0;
}

export function buildTypecheckTurboArgs(
  changedFiles: readonly string[],
  rootDir: string = ROOT,
): readonly string[] {
  const selection = selectAffectedTypecheckPackages(changedFiles, rootDir);
  if (!selection.runAll && selection.packages.length === 0) {
    return [];
  }
  if (selection.runAll) {
    return ["bunx", "--no-install", "turbo", "run", "typecheck"];
  }
  return [
    "bunx",
    "--no-install",
    "turbo",
    "run",
    "typecheck",
    ...selection.packages.map((pkg) => `--filter=...${pkg}`),
  ];
}

async function runTypecheck(changedFiles: readonly string[]): Promise<number> {
  const args = buildTypecheckTurboArgs(changedFiles, ROOT);
  if (args.length === 0) {
    return 0;
  }
  const proc = Bun.spawn([...args], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exited;
}

async function runInstallHooks(): Promise<number> {
  if (
    !shouldInstallHooks({
      ciEnv: process.env.CI,
      hasGitDir: existsSync(join(ROOT, ".git")),
    })
  ) {
    return 0;
  }
  const proc = Bun.spawn(["bunx", "--no-install", "lefthook", "install"], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exited;
}

if (import.meta.main) {
  const [command, ...files] = Bun.argv.slice(2);
  switch (command) {
    case "install-hooks": {
      process.exit(await runInstallHooks());
    }
    case "react-doctor": {
      process.exit(await runReactDoctor(files));
    }
    case "typecheck": {
      process.exit(await runTypecheck(files));
    }
    default: {
      process.stderr.write(
        "usage: bun tooling/ci-hooks.ts <install-hooks|react-doctor|typecheck> [files...]\n",
      );
      process.exit(2);
    }
  }
}
