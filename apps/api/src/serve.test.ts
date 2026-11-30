import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const SERVE_PATH = resolve(import.meta.dir, "serve.ts");

describe("apps/api production boot transport check", () => {
  test("exits with code 1 when NODE_ENV is production and TRIGGER_SECRET_KEY is missing", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (key === "TRIGGER_SECRET_KEY" || key === "TRIGGER_API_URL") continue;
      env[key] = value;
    }
    env.NODE_ENV = "production";
    env.ALMETIA_API_PORT = "0";
    env.DATABASE_URL = "postgresql://invalid:invalid@127.0.0.1:1/unused";

    const proc = Bun.spawn(["bun", SERVE_PATH], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeout = setTimeout(() => {
      proc.kill();
    }, 3_000);

    const exitCode = await proc.exited;
    clearTimeout(timeout);
    const stderr = await new Response(proc.stderr).text();
    const stdout = await new Response(proc.stdout).text();
    const combined = `${stdout}\n${stderr}`;

    expect(exitCode).toBe(1);
    expect(combined).toContain("TRIGGER_SECRET_KEY");
  });
});
