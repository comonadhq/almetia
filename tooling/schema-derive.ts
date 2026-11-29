import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export interface DerivedColumn {
  name: string;
  sqlType: string;
  notNull: boolean;
  hasDefault: boolean;
  isPrimaryKey: boolean;
}

export interface DerivedTable {
  name: string;
  columns: DerivedColumn[];
}

const ROOT = resolve(import.meta.dir, "..");
export const SCHEMAS_DIR = join(ROOT, "packages/supabase/supabase/schemas");
export const GENERATED_SCHEMA_PATH = join(
  ROOT,
  "packages/db/src/schema/index.generated.ts",
);

function toCamelCase(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingleQuote = false;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "'" && body[i - 1] !== "\\") {
      inSingleQuote = !inSingleQuote;
    } else if (!inSingleQuote) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "," && depth === 0) {
        parts.push(body.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

export function parsePublicTables(sqlText: string): DerivedTable[] {
  const tables: DerivedTable[] = [];
  const headerRe = /create\s+table\s+public\.([a-z_][a-z0-9_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(sqlText)) !== null) {
    const tableName = match[1];
    if (tableName === undefined) continue;
    let depth = 1;
    let idx = headerRe.lastIndex;
    let inSingleQuote = false;
    while (idx < sqlText.length && depth > 0) {
      const ch = sqlText[idx];
      if (ch === "'" && sqlText[idx - 1] !== "\\") {
        inSingleQuote = !inSingleQuote;
      } else if (!inSingleQuote) {
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
      }
      idx += 1;
    }
    const body = sqlText.slice(headerRe.lastIndex, idx - 1);
    const items = splitTopLevelCommas(body);
    const pkCols = new Set<string>();
    const rawColumns: { name: string; rest: string }[] = [];

    for (const item of items) {
      const normalized = item.replace(/\s+/g, " ").trim();
      const pkMatch = /primary\s+key\s*\(([^)]+)\)/i.exec(normalized);
      if (/^(constraint|primary|unique|check|foreign)\b/i.test(normalized)) {
        if (pkMatch?.[1] !== undefined) {
          for (const col of pkMatch[1].split(",")) {
            pkCols.add(col.trim().replace(/^"|"$/g, ""));
          }
        }
        continue;
      }
      const colMatch = /^([a-z_][a-z0-9_]*)\s+(.+)$/i.exec(normalized);
      if (colMatch?.[1] !== undefined && colMatch[2] !== undefined) {
        rawColumns.push({ name: colMatch[1], rest: colMatch[2] });
      }
    }

    const columns: DerivedColumn[] = rawColumns.map(({ name, rest }) => {
      const typeMatch = /^([a-z0-9_.]+(?:\([^)]*\))?(?:\[\])?)/i.exec(rest);
      const sqlType = (typeMatch?.[1] ?? "text").toLowerCase();
      return {
        name,
        sqlType,
        notNull: /\bnot\s+null\b/i.test(rest),
        hasDefault:
          /\bdefault\b/i.test(rest) || /\bgenerated\s+always\b/i.test(rest),
        isPrimaryKey: pkCols.has(name) || /\bprimary\s+key\b/i.test(rest),
      };
    });

    tables.push({ name: tableName, columns });
  }
  return tables;
}

function drizzleColumnExpr(col: DerivedColumn): {
  expr: string;
  imports: string[];
} {
  const imports: string[] = [];
  let base: string;
  if (col.sqlType === "uuid") {
    imports.push("uuid");
    base = `uuid("${col.name}")`;
  } else if (col.sqlType === "text") {
    imports.push("text");
    base = `text("${col.name}")`;
  } else if (col.sqlType === "text[]") {
    imports.push("text");
    base = `text("${col.name}").array()`;
  } else if (col.sqlType === "timestamptz") {
    imports.push("timestamp");
    base = `timestamp("${col.name}", { withTimezone: true })`;
  } else if (col.sqlType === "jsonb") {
    imports.push("jsonb");
    base = `jsonb("${col.name}").$type<Record<string, unknown>>()`;
  } else if (col.sqlType === "bigint") {
    imports.push("bigint");
    base = `bigint("${col.name}", { mode: "number" })`;
  } else if (col.sqlType === "integer") {
    imports.push("integer");
    base = `integer("${col.name}")`;
  } else if (col.sqlType === "smallint") {
    imports.push("smallint");
    base = `smallint("${col.name}")`;
  } else if (col.sqlType === "real") {
    imports.push("real");
    base = `real("${col.name}")`;
  } else if (col.sqlType === "boolean") {
    imports.push("boolean");
    base = `boolean("${col.name}")`;
  } else if (col.sqlType.startsWith("extensions.vector(")) {
    const dim = Number(col.sqlType.slice("extensions.vector(".length, -1));
    imports.push("vector");
    base = `vector("${col.name}", { dimensions: ${dim} })`;
  } else {
    imports.push("customType");
    base = `tsvectorCol("${col.name}")`;
  }

  let expr = base;
  if (col.isPrimaryKey) expr += ".primaryKey()";
  if (col.notNull) expr += ".notNull()";
  if (col.hasDefault) expr += ".default(sql`default`)";
  return { expr, imports };
}

export function deriveSchemaSource(
  sqlFiles: readonly { filename: string; content: string }[],
): string {
  const hash = createHash("sha256");
  const combined: string[] = [];
  for (const file of sqlFiles) {
    hash.update(file.filename);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
    combined.push(file.content);
  }
  const digest = hash.digest("hex");
  const tables = parsePublicTables(combined.join("\n"));

  const pgImports = new Set<string>(["pgTable"]);
  const tableBlocks: string[] = [];
  let needsTsvector = false;

  for (const table of tables) {
    const fieldLines: string[] = [];
    for (const col of table.columns) {
      const { expr, imports } = drizzleColumnExpr(col);
      for (const imp of imports) pgImports.add(imp);
      if (impHasCustom(imports)) needsTsvector = true;
      fieldLines.push(`  ${toCamelCase(col.name)}: ${expr},`);
    }
    const varName = toCamelCase(table.name);
    tableBlocks.push(
      `export const ${varName} = pgTable("${table.name}", {\n${fieldLines.join("\n")}\n});`,
    );
  }

  const sortedImports = Array.from(pgImports).sort().join(", ");
  const header = [
    "// Auto-generated by tooling/schema-derive.ts from packages/supabase/supabase/schemas/*.sql.",
    `// Source SHA-256: ${digest}`,
    'import { sql } from "drizzle-orm";',
    `import { ${sortedImports} } from "drizzle-orm/pg-core";`,
  ];

  if (needsTsvector) {
    header.push(
      "",
      'const tsvectorCol = customType<{ data: string }>({ dataType: () => "tsvector" });',
    );
  }

  const rowTypes = tables.map((t) => {
    const varName = toCamelCase(t.name);
    const pascal = varName.slice(0, 1).toUpperCase() + varName.slice(1);
    return `export type ${pascal}Row = typeof ${varName}.$inferSelect;`;
  });

  return `${header.join("\n")}\n\n${tableBlocks.join("\n\n")}\n\n${rowTypes.join("\n")}\n`;
}

function impHasCustom(imports: readonly string[]): boolean {
  return imports.includes("customType");
}

export function loadSchemaSqlFiles(
  schemasDir: string = SCHEMAS_DIR,
): { filename: string; content: string }[] {
  const filenames = readdirSync(schemasDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  return filenames.map((filename) => ({
    filename,
    content: readFileSync(join(schemasDir, filename), "utf8"),
  }));
}

if (import.meta.main) {
  const source = deriveSchemaSource(loadSchemaSqlFiles());
  mkdirSync(resolve(GENERATED_SCHEMA_PATH, ".."), { recursive: true });
  writeFileSync(GENERATED_SCHEMA_PATH, source, "utf8");
  process.stdout.write(`Derived ${GENERATED_SCHEMA_PATH}\n`);
}
