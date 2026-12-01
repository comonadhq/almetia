import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

const WorkspaceManifestSchema = z.object({
  name: z.string(),
  scripts: z.record(z.string(), z.string()).optional(),
});

const TsconfigSchema = z.object({
  compilerOptions: z
    .object({
      types: z.array(z.string()).optional(),
    })
    .optional(),
});

export interface TypecheckScriptAudit {
  readonly packagesChecked: number;
  readonly usesBunCheck: boolean;
  readonly usesLegacyTsc: readonly string[];
  readonly missingBunTypes: readonly string[];
}

export function auditWorkspaceTypecheckConfig(
  rootDir: string = ROOT,
): TypecheckScriptAudit {
  const dirs: string[] = [];
  for (const parent of ["apps", "packages"]) {
    for (const entry of readdirSync(join(rootDir, parent)).sort()) {
      dirs.push(join(parent, entry));
    }
  }
  dirs.push("tooling");

  const usesLegacyTsc: string[] = [];
  const missingBunTypes: string[] = [];
  let packagesChecked = 0;

  for (const relDir of dirs) {
    const manifestPath = join(rootDir, relDir, "package.json");
    let manifest: z.infer<typeof WorkspaceManifestSchema>;
    try {
      manifest = WorkspaceManifestSchema.parse(
        JSON.parse(readFileSync(manifestPath, "utf8")),
      );
    } catch {
      continue;
    }
    const script = manifest.scripts?.typecheck;
    if (script === undefined) {
      continue;
    }
    packagesChecked += 1;
    if (!script.includes("bun check --no-script") || script.includes("tsc")) {
      usesLegacyTsc.push(relDir);
    }
    const tsconfig = TsconfigSchema.parse(
      JSON.parse(readFileSync(join(rootDir, relDir, "tsconfig.json"), "utf8")),
    );
    if (!(tsconfig.compilerOptions?.types ?? []).includes("bun")) {
      missingBunTypes.push(relDir);
    }
  }

  return {
    packagesChecked,
    usesBunCheck: usesLegacyTsc.length === 0,
    usesLegacyTsc,
    missingBunTypes,
  };
}

describe("tooling/ci-typecheck-parity", () => {
  test("[control:ci-bun-check-config] every workspace typecheck script uses bun check --no-script with explicit bun types", () => {
    const audit = auditWorkspaceTypecheckConfig();
    expect(audit.packagesChecked).toBe(21);
    expect(audit.usesBunCheck).toBe(true);
    expect(audit.usesLegacyTsc).toEqual([]);
    expect(audit.missingBunTypes).toEqual([]);
  });

  test("[control:ci-bun-check-positive-control] bun check rejects real type errors identically to tsc", () => {
    const tmpFile = join(ROOT, "tooling/.tmp-type-control.ts");
    const tmpCfg = join(ROOT, "tooling/.tmp-type-control.tsconfig.json");
    try {
      writeFileSync(
        tmpFile,
        "const arr: string[] = [];\nexport const broken: string = arr[0];\n",
        "utf8",
      );
      writeFileSync(
        tmpCfg,
        JSON.stringify({
          extends: "./tsconfig.json",
          include: [".tmp-type-control.ts"],
        }),
        "utf8",
      );
      const bunRun = Bun.spawnSync(
        ["bun", "check", "--no-script", "-p", tmpCfg],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      const bunText =
        new TextDecoder().decode(bunRun.stdout) +
        new TextDecoder().decode(bunRun.stderr);
      expect(bunRun.exitCode).not.toBe(0);
      expect(bunText).toContain("TS2322");
    } finally {
      rmSync(tmpFile, { force: true });
      rmSync(tmpCfg, { force: true });
    }
  });
});
