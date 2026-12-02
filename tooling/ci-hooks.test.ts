import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  buildReactDoctorArgs,
  buildTypecheckTurboArgs,
  parseReactDoctorCliArgs,
  selectAffectedReactPackages,
  selectAffectedTypecheckPackages,
  shouldInstallHooks,
} from "./ci-hooks";

const LEFTHOOK_PATH = resolve(import.meta.dir, "../lefthook.yml");
const ROOT_PACKAGE_JSON_PATH = resolve(import.meta.dir, "../package.json");

const HookJobSchema = z.object({
  name: z.string(),
  glob: z.string().optional(),
  run: z.string(),
  stage_fixed: z.boolean().optional(),
});

const LefthookConfigSchema = z.object({
  "pre-commit": z.object({
    jobs: z.array(HookJobSchema),
  }),
  "pre-push": z.object({
    jobs: z.array(HookJobSchema),
  }),
});

describe("tooling/ci-hooks", () => {
  test("[control:ci-hooks-selection] maps changed files to affected React packages, typecheck packages, and safe prepare install gating", () => {
    expect(
      selectAffectedReactPackages([
        "apps/app/src/app/page.tsx",
        "packages/ui/src/tokens.ts",
        "apps/api/src/app.ts",
      ]),
    ).toEqual(["apps/app", "packages/ui"]);

    expect(selectAffectedReactPackages(["apps/api/src/app.ts"])).toEqual([]);

    expect(
      selectAffectedTypecheckPackages([
        "tooling/ci-hooks.ts",
        "packages/logger/src/index.ts",
      ]),
    ).toEqual({
      runAll: false,
      packages: ["@almetia/logger", "@almetia/tooling"],
    });

    expect(selectAffectedTypecheckPackages(["bun.lock"])).toEqual({
      runAll: true,
      packages: [],
    });

    expect(buildTypecheckTurboArgs(["packages/logger/src/index.ts"])).toEqual([
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "typecheck",
      "--filter=...@almetia/logger",
    ]);
    expect(buildTypecheckTurboArgs(["bun.lock"])).toEqual([
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "typecheck",
    ]);
    expect(buildTypecheckTurboArgs(["README.md"])).toEqual([]);

    expect(buildReactDoctorArgs("staged")).toContain("--staged");
    expect(buildReactDoctorArgs("staged")).not.toContain("--scope");
    expect(buildReactDoctorArgs("changed")).toEqual([
      "bunx",
      "--no-install",
      "react-doctor",
      ".",
      "--scope",
      "changed",
      "--blocking",
      "error",
      "--no-score",
      "--no-supply-chain",
      "--yes",
      "--no-respect-inline-disables",
    ]);
    expect(
      parseReactDoctorCliArgs(["--staged", "apps/app/src/app/page.tsx"]),
    ).toEqual({
      mode: "staged",
      files: ["apps/app/src/app/page.tsx"],
    });
    expect(
      parseReactDoctorCliArgs(["--scope-changed", "packages/ui/src/tokens.ts"]),
    ).toEqual({
      mode: "changed",
      files: ["packages/ui/src/tokens.ts"],
    });

    expect(shouldInstallHooks({ ciEnv: "true", hasGitDir: true })).toBe(false);
    expect(shouldInstallHooks({ ciEnv: undefined, hasGitDir: false })).toBe(
      false,
    );
    expect(shouldInstallHooks({ ciEnv: undefined, hasGitDir: true })).toBe(
      true,
    );
  });

  test("[control:ci-hooks-config] lefthook enforces pre-commit format/oxlint/react-doctor, pre-push CI parity checks, and root prepare hook install", () => {
    const config = LefthookConfigSchema.parse(
      Bun.YAML.parse(readFileSync(LEFTHOOK_PATH, "utf8")),
    );

    const preCommitNames = config["pre-commit"].jobs.map((j) => j.name);
    expect(preCommitNames).toEqual(["format", "oxlint", "react-doctor"]);
    expect(config["pre-commit"].jobs[0]?.stage_fixed).toBe(true);
    expect(config["pre-commit"].jobs[1]?.run).toContain("--deny-warnings");
    expect(config["pre-commit"].jobs[2]?.run).toContain(
      "react-doctor --staged",
    );

    const prePushNames = config["pre-push"].jobs.map((j) => j.name);
    expect(prePushNames).toEqual([
      "format-check",
      "oxlint",
      "react-doctor",
      "boundaries",
      "typecheck",
    ]);
    expect(config["pre-push"].jobs[2]?.run).toContain(
      "react-doctor --scope-changed",
    );
    const typecheckJob = config["pre-push"].jobs.find(
      (j) => j.name === "typecheck",
    );
    expect(typecheckJob?.glob).toContain("bun.lock");

    const pkg = z
      .object({
        scripts: z.record(z.string(), z.string()),
      })
      .parse(JSON.parse(readFileSync(ROOT_PACKAGE_JSON_PATH, "utf8")));
    expect(pkg.scripts.prepare).toBe("bun tooling/ci-hooks.ts install-hooks");
  });
});
