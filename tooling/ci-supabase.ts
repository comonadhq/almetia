import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");
const SOURCE_SUPABASE_DIR = join(ROOT, "packages/supabase/supabase");
const DEFAULT_CI_WORKDIR = "/tmp/almetia-supabase-ci";

const DB_ONLY_EXCLUDES =
  "gotrue,realtime,storage-api,imgproxy,kong,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor";

const UI_EXCLUDES =
  "realtime,storage-api,imgproxy,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor";

const ParsedCiConfigSchema = z.object({
  project_id: z.string().min(1),
  api: z.object({ port: z.number().int().positive() }),
  db: z.object({
    port: z.number().int().positive(),
    shadow_port: z.number().int().positive(),
    major_version: z.number().int().positive(),
  }),
  realtime: z.object({ enabled: z.boolean() }),
  storage: z.object({ enabled: z.boolean() }),
  auth: z.object({ enabled: z.boolean() }),
});

export const CI_NON_EPHEMERAL_PORT_OFFSET = -30_000;
const BASE_SUPABASE_PORT_START = 54_920;
const BASE_SUPABASE_PORT_END = 54_929;
const LINUX_EPHEMERAL_PORT_MIN = 32_768;
const LINUX_EPHEMERAL_PORT_MAX = 60_999;

export interface CiSupabaseOptions {
  readonly portOffset?: number | undefined;
  readonly projectId?: string | undefined;
}

export function isInsideLinuxEphemeralRange(
  startPort: number,
  endPort: number,
): boolean {
  return (
    endPort >= LINUX_EPHEMERAL_PORT_MIN && startPort <= LINUX_EPHEMERAL_PORT_MAX
  );
}

const DISABLED_SECTIONS = new Set(["realtime", "storage"]);
const SHIFTED_PORT_KEYS = new Set(["port", "shadow_port", "smtp_port"]);
const SHIFTED_PORT_SECTIONS = new Set([
  "api",
  "db",
  "db.pooler",
  "studio",
  "local_smtp",
  "analytics",
]);

export function buildCiSupabaseConfig(
  rawToml: string,
  options: CiSupabaseOptions = {},
): string {
  const portOffset = options.portOffset ?? 0;
  const projectId = options.projectId;
  let currentSection = "";
  const outputLines: string[] = [];

  for (const line of rawToml.split("\n")) {
    const trimmed = line.trim();
    const sectionMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sectionMatch !== null) {
      currentSection = sectionMatch[1]?.trim() ?? "";
      outputLines.push(line);
      continue;
    }

    if (
      currentSection === "" &&
      projectId !== undefined &&
      /^project_id\s*=/.test(trimmed)
    ) {
      outputLines.push(`project_id = "${projectId}"`);
      continue;
    }

    if (
      DISABLED_SECTIONS.has(currentSection) &&
      /^enabled\s*=\s*true\b/.test(trimmed)
    ) {
      outputLines.push(line.replace(/enabled\s*=\s*true\b/, "enabled = false"));
      continue;
    }

    if (portOffset !== 0 && SHIFTED_PORT_SECTIONS.has(currentSection)) {
      const portMatch = /^(\s*)([a-z_]+)(\s*=\s*)(\d+)(.*)$/.exec(line);
      const key = portMatch?.[2];
      const rawPort = portMatch?.[4];
      if (
        portMatch !== null &&
        key !== undefined &&
        rawPort !== undefined &&
        SHIFTED_PORT_KEYS.has(key)
      ) {
        const shifted = Number(rawPort) + portOffset;
        if (!Number.isInteger(shifted) || shifted < 1024 || shifted > 65_535) {
          throw new Error(
            `Shifted port ${String(shifted)} for ${currentSection}.${key} is out of valid range 1024..65535`,
          );
        }
        outputLines.push(
          `${portMatch[1]}${key}${portMatch[3]}${String(shifted)}${portMatch[5]}`,
        );
        continue;
      }
    }

    outputLines.push(line);
  }

  const rendered = outputLines.join("\n");
  const parsed = ParsedCiConfigSchema.parse(Bun.TOML.parse(rendered));
  if (parsed.realtime.enabled || parsed.storage.enabled) {
    throw new Error(
      "CI Supabase config must disable unused realtime and storage services",
    );
  }
  if (!parsed.auth.enabled) {
    throw new Error(
      "CI Supabase config must keep auth enabled for schema parity",
    );
  }
  return rendered;
}

export function prepareCiSupabaseWorkdir(
  sourceSupabaseDir: string = SOURCE_SUPABASE_DIR,
  workdir: string = DEFAULT_CI_WORKDIR,
  options: CiSupabaseOptions = {},
): string {
  const targetSupabaseDir = join(workdir, "supabase");
  mkdirSync(targetSupabaseDir, { recursive: true });

  const rawToml = readFileSync(join(sourceSupabaseDir, "config.toml"), "utf8");
  const ciToml = buildCiSupabaseConfig(rawToml, options);
  writeFileSync(join(targetSupabaseDir, "config.toml"), ciToml, "utf8");

  for (const subdir of ["migrations", "schemas", "tests", "templates"]) {
    const src = join(sourceSupabaseDir, subdir);
    if (!existsSync(src)) continue;
    const dst = join(targetSupabaseDir, subdir);
    rmSync(dst, { recursive: true, force: true });
    cpSync(src, dst, { recursive: true });
  }

  return workdir;
}

type SupabaseCliCommand = "start-db" | "start-ui" | "test-pgtap" | "stop";

interface ParsedCliArgs {
  readonly command: SupabaseCliCommand;
  readonly workdir: string;
  readonly portOffset: number;
  readonly projectId: string | undefined;
}

export function parseSupabaseCliArgs(
  argv: readonly string[],
):
  | { readonly ok: true; readonly args: ParsedCliArgs }
  | { readonly ok: false; readonly reason: string } {
  const command = argv[0];
  if (
    command !== "start-db" &&
    command !== "start-ui" &&
    command !== "test-pgtap" &&
    command !== "stop"
  ) {
    return {
      ok: false,
      reason:
        "usage: bun tooling/ci-supabase.ts <start-db|start-ui|test-pgtap|stop> [--workdir <dir>] [--port-offset <n>] [--project-id <id>]",
    };
  }
  let workdir = DEFAULT_CI_WORKDIR;
  let portOffset = 0;
  let projectId: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--workdir" && value !== undefined) {
      workdir = value;
      i += 1;
    } else if (flag === "--port-offset" && value !== undefined) {
      const parsed = Number(value);
      const minPort = BASE_SUPABASE_PORT_START + parsed;
      const maxPort = BASE_SUPABASE_PORT_END + parsed;
      if (!Number.isInteger(parsed) || minPort < 1024 || maxPort > 65_535) {
        return { ok: false, reason: `Invalid --port-offset: ${value}` };
      }
      portOffset = parsed;
      i += 1;
    } else if (flag === "--project-id" && value !== undefined) {
      projectId = value;
      i += 1;
    } else {
      return { ok: false, reason: `Unknown argument: ${flag ?? ""}` };
    }
  }

  return {
    ok: true,
    args: { command, workdir, portOffset, projectId },
  };
}

export function buildReservedPortRange(portOffset = 0): string {
  const start = BASE_SUPABASE_PORT_START + portOffset;
  const end = BASE_SUPABASE_PORT_END + portOffset;
  return `${String(start)}-${String(end)}`;
}

async function reserveLinuxSupabasePorts(portOffset: number): Promise<void> {
  if (process.platform !== "linux" || process.env.CI !== "true") {
    return;
  }
  const start = BASE_SUPABASE_PORT_START + portOffset;
  const end = BASE_SUPABASE_PORT_END + portOffset;
  if (!isInsideLinuxEphemeralRange(start, end)) {
    return;
  }
  const sysctlPath = "/proc/sys/net/ipv4/ip_local_reserved_ports";
  if (!existsSync(sysctlPath)) {
    return;
  }
  const range = buildReservedPortRange(portOffset);
  const existing = readFileSync(sysctlPath, "utf8").trim();
  const nextValue =
    existing.length === 0
      ? range
      : existing.includes(range)
        ? existing
        : `${existing},${range}`;
  const proc = Bun.spawn(
    [
      "sudo",
      "-n",
      "sysctl",
      "-w",
      `net.ipv4.ip_local_reserved_ports=${nextValue}`,
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  await proc.exited;
}

async function runSupabase(args: readonly string[]): Promise<number> {
  const proc = Bun.spawn(["supabase", ...args], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exited;
}

if (import.meta.main) {
  const parsed = parseSupabaseCliArgs(Bun.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write(`${parsed.reason}\n`);
    process.exit(2);
  }
  const { command, workdir, portOffset, projectId } = parsed.args;
  switch (command) {
    case "start-db": {
      await reserveLinuxSupabasePorts(portOffset);
      prepareCiSupabaseWorkdir(SOURCE_SUPABASE_DIR, workdir, {
        portOffset,
        projectId,
      });
      process.exit(
        await runSupabase([
          "start",
          "--workdir",
          workdir,
          "-x",
          DB_ONLY_EXCLUDES,
        ]),
      );
    }
    case "start-ui": {
      await reserveLinuxSupabasePorts(portOffset);
      prepareCiSupabaseWorkdir(SOURCE_SUPABASE_DIR, workdir, {
        portOffset,
        projectId,
      });
      process.exit(
        await runSupabase(["start", "--workdir", workdir, "-x", UI_EXCLUDES]),
      );
    }
    case "test-pgtap": {
      process.exit(await runSupabase(["test", "db", "--workdir", workdir]));
    }
    case "stop": {
      process.exit(
        await runSupabase(["stop", "--no-backup", "--workdir", workdir]),
      );
    }
    default: {
      const exhaustive: never = command;
      throw new Error(`Unhandled command: ${String(exhaustive)}`);
    }
  }
}
