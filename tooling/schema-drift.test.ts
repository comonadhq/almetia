import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveSchemaSource } from "./schema-derive";
import { checkSchemaDrift } from "./schema-drift";

describe("schema:drift [control:schema-drift-zero]", () => {
  test("passes on the real repository schema", () => {
    expect(checkSchemaDrift()).toEqual({ ok: true });
  });

  test("fails when a SQL schema changes without re-deriving Drizzle (positive control)", () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-drift-"));
    try {
      const sqlPath = join(dir, "01_test.sql");
      const outPath = join(dir, "index.generated.ts");
      const v1 =
        "create table public.items (id uuid not null, title text not null, primary key (id));";
      writeFileSync(sqlPath, v1, "utf8");
      writeFileSync(
        outPath,
        deriveSchemaSource([{ filename: "01_test.sql", content: v1 }]),
        "utf8",
      );
      expect(checkSchemaDrift(dir, outPath)).toEqual({ ok: true });

      const v2 =
        "create table public.items (id uuid not null, title text not null, extra text, primary key (id));";
      writeFileSync(sqlPath, v2, "utf8");
      const drifted = checkSchemaDrift(dir, outPath);
      expect(drifted.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
