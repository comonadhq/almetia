import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  buildCiSupabaseConfig,
  buildReservedPortRange,
  CI_NON_EPHEMERAL_PORT_OFFSET,
  DB_ONLY_EXCLUDES,
  isInsideLinuxEphemeralRange,
  parseSupabaseCliArgs,
  STORAGE_AND_UI_EXCLUDES,
} from "./ci-supabase";

const CONFIG_TOML_PATH = resolve(
  import.meta.dir,
  "../packages/supabase/supabase/config.toml",
);
const CHECK_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/check.yml",
);
const PRODUCTION_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/production.yml",
);

const WorkflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      env: z.record(z.string(), z.string()).optional(),
      steps: z.array(
        z.object({
          uses: z.string().optional(),
          run: z.string().optional(),
        }),
      ),
    }),
  ),
});

describe("tooling/ci-supabase", () => {
  test("[control:ci-supabase-non-ephemeral] shifts CI throwaway Supabase ports strictly below Linux ephemeral range 32768-60999 while keeping local config at 54920", () => {
    const rawToml = readFileSync(CONFIG_TOML_PATH, "utf8");
    const localParsed = z
      .object({
        api: z.object({ port: z.number() }),
        db: z.object({ port: z.number(), shadow_port: z.number() }),
      })
      .parse(Bun.TOML.parse(rawToml));
    expect(localParsed.api.port).toBe(54921);
    expect(localParsed.db.port).toBe(54922);
    expect(localParsed.db.shadow_port).toBe(54920);

    expect(CI_NON_EPHEMERAL_PORT_OFFSET).toBe(-30_000);
    expect(buildReservedPortRange(CI_NON_EPHEMERAL_PORT_OFFSET)).toBe(
      "24920-24929",
    );
    expect(isInsideLinuxEphemeralRange(24_920, 24_929)).toBe(false);
    expect(isInsideLinuxEphemeralRange(54_920, 54_929)).toBe(true);

    const rendered = buildCiSupabaseConfig(rawToml, {
      portOffset: CI_NON_EPHEMERAL_PORT_OFFSET,
    });
    const ciParsed = z
      .object({
        api: z.object({ port: z.number() }),
        db: z.object({
          port: z.number(),
          shadow_port: z.number(),
          pooler: z.object({ port: z.number() }),
        }),
        studio: z.object({ port: z.number() }),
        local_smtp: z.object({ port: z.number(), smtp_port: z.number() }),
        analytics: z.object({ port: z.number() }),
      })
      .parse(Bun.TOML.parse(rendered));

    const allPorts = [
      ciParsed.api.port,
      ciParsed.db.port,
      ciParsed.db.shadow_port,
      ciParsed.db.pooler.port,
      ciParsed.studio.port,
      ciParsed.local_smtp.port,
      ciParsed.local_smtp.smtp_port,
      ciParsed.analytics.port,
    ];
    for (const port of allPorts) {
      expect(port).toBeGreaterThanOrEqual(1024);
      expect(port).toBeLessThan(32_768);
    }
    expect(ciParsed.api.port).toBe(24_921);
    expect(ciParsed.db.port).toBe(24_922);

    expect(
      parseSupabaseCliArgs(["start-db", "--port-offset", "-30000"]),
    ).toEqual({
      ok: true,
      args: {
        command: "start-db",
        workdir: "/tmp/almetia-supabase-ci",
        portOffset: -30_000,
        projectId: undefined,
      },
    });
    expect(
      parseSupabaseCliArgs(["start-storage", "--port-offset", "-30000"]),
    ).toEqual({
      ok: true,
      args: {
        command: "start-storage",
        workdir: "/tmp/almetia-supabase-ci",
        portOffset: -30_000,
        projectId: undefined,
      },
    });

    const storageParsed = z
      .object({
        realtime: z.object({ enabled: z.boolean() }),
        storage: z.object({ enabled: z.boolean() }),
        auth: z.object({ enabled: z.boolean() }),
      })
      .parse(Bun.TOML.parse(rendered));
    expect(storageParsed.realtime.enabled).toBe(false);
    expect(storageParsed.storage.enabled).toBe(true);
    expect(storageParsed.auth.enabled).toBe(true);
    expect(DB_ONLY_EXCLUDES.split(",")).toContain("kong");
    expect(DB_ONLY_EXCLUDES.split(",")).toContain("storage-api");
    expect(DB_ONLY_EXCLUDES.split(",")).toContain("gotrue");
    expect(STORAGE_AND_UI_EXCLUDES.split(",")).not.toContain("kong");
    expect(STORAGE_AND_UI_EXCLUDES.split(",")).not.toContain("storage-api");
    expect(STORAGE_AND_UI_EXCLUDES.split(",")).not.toContain("gotrue");
    expect(
      parseSupabaseCliArgs(["start-db", "--port-offset", "-54000"]).ok,
    ).toBe(false);
    expect(
      parseSupabaseCliArgs(["start-db", "--port-offset", "20000"]).ok,
    ).toBe(false);
  });

  test("[control:ci-supabase-workflows] DB shards fetch migration images during setup and keep the same isolated ports as production checks", () => {
    const checkWf = WorkflowSchema.parse(
      Bun.YAML.parse(readFileSync(CHECK_WORKFLOW_PATH, "utf8")),
    );
    const prodWf = WorkflowSchema.parse(
      Bun.YAML.parse(readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8")),
    );

    const steps = checkWf.jobs["test-db-shard"]?.steps ?? [];
    const cli = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-supabase-cli",
    );
    const pull = steps.findIndex((step) => step.run?.includes("docker pull"));
    const workspace = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-workspace",
    );
    const start = steps.findIndex((step) => step.run?.includes("start-db"));
    expect(cli).toBeGreaterThanOrEqual(0);
    expect(pull).toBeGreaterThan(cli);
    expect(workspace).toBeGreaterThan(pull);
    expect(start).toBeGreaterThan(workspace);
    const download = steps[pull]?.run ?? "";
    expect(download).toContain("supabase services");
    for (const service of ["postgres", "storage-api", "gotrue"]) {
      expect(download).toContain(`supabase/${service}`);
    }
    expect(download.trimEnd()).toEndWith("&");
    expect(steps[start]?.run).toMatch(/flock .*test -f .*start-db/s);

    const targets = [
      {
        wf: checkWf,
        job: "test-db-shard",
        cmd: "start-db --port-offset -30000",
      },
      {
        wf: checkWf,
        job: "test-storage",
        cmd: "start-storage --port-offset -30000",
      },
      {
        wf: checkWf,
        job: "test-ui-shard",
        cmd: "start-ui --port-offset -30000",
      },
      { wf: prodWf, job: "test", cmd: "start-db --port-offset -30000" },
    ] as const;

    for (const target of targets) {
      const job = target.wf.jobs[target.job];
      expect(job).toBeDefined();
      expect(job?.env?.ALMETIA_TEST_DATABASE_URL).toBe(
        "postgresql://postgres:postgres@127.0.0.1:24922/postgres",
      );
      expect(job?.env?.DATABASE_URL).toBe(
        "postgresql://postgres:postgres@127.0.0.1:24922/postgres",
      );
      expect(job?.env?.SUPABASE_URL).toBe("http://127.0.0.1:24921");
      expect(job?.env?.SUPABASE_JWKS_URL).toBe(
        "http://127.0.0.1:24921/auth/v1/.well-known/jwks.json",
      );
      const hasStartCmd = (job?.steps ?? []).some(
        (step) => step.run !== undefined && step.run.includes(target.cmd),
      );
      expect(hasStartCmd).toBe(true);
    }
  });
});
