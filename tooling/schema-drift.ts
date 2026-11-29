import { existsSync, readFileSync } from "node:fs";
import {
  deriveSchemaSource,
  GENERATED_SCHEMA_PATH,
  loadSchemaSqlFiles,
  SCHEMAS_DIR,
} from "./schema-derive";

export function checkSchemaDrift(
  schemasDir: string = SCHEMAS_DIR,
  generatedPath: string = GENERATED_SCHEMA_PATH,
): { ok: true } | { ok: false; reason: string } {
  const expected = deriveSchemaSource(loadSchemaSqlFiles(schemasDir));
  if (!existsSync(generatedPath)) {
    return {
      ok: false,
      reason: `missing generated schema at ${generatedPath}`,
    };
  }
  const actual = readFileSync(generatedPath, "utf8");
  if (actual !== expected) {
    return {
      ok: false,
      reason:
        "packages/db/src/schema/index.generated.ts drifted from packages/supabase/supabase/schemas/*.sql; run `bun run schema:derive`",
    };
  }
  return { ok: true };
}

if (import.meta.main) {
  const verdict = checkSchemaDrift();
  if (!verdict.ok) {
    process.stderr.write(`schema:drift FAIL: ${verdict.reason}\n`);
    process.exit(1);
  }
  process.stdout.write(
    "schema:drift PASS: derived Drizzle schema matches declarative SQL.\n",
  );
}
