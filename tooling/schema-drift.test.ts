import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

  test("keeps B06 forward migration aligned verbatim with 17_document_media.sql and document_snapshots unique keys", () => {
    const root = resolve(import.meta.dir, "..");
    const snapshotsSchema = readFileSync(
      join(root, "packages/supabase/supabase/schemas/04_sources_documents.sql"),
      "utf8",
    );
    const mediaSchema = readFileSync(
      join(root, "packages/supabase/supabase/schemas/17_document_media.sql"),
      "utf8",
    );
    const b06Migration = readFileSync(
      join(
        root,
        "packages/supabase/supabase/migrations/20261213000000_b06_document_media.sql",
      ),
      "utf8",
    );

    expect(snapshotsSchema).toContain("unique (space_id, id)");
    expect(snapshotsSchema).toContain("unique (space_id, document_id, id)");
    expect(b06Migration).toContain(
      "add constraint document_snapshots_space_id_id_key unique (space_id, id)",
    );
    expect(b06Migration).toContain(
      "add constraint document_snapshots_space_doc_id_key unique (space_id, document_id, id)",
    );
    expect(b06Migration.endsWith(mediaSchema)).toBe(true);
  });

  test("keeps B09 forward migration aligned verbatim with 18_extension_auth.sql and web_clip capture_uploads check [criterion:B09-SCHEMA-3]", () => {
    const root = resolve(import.meta.dir, "..");
    const captureEventsSchema = readFileSync(
      join(root, "packages/supabase/supabase/schemas/08_capture_events.sql"),
      "utf8",
    );
    const extensionAuthSchema = readFileSync(
      join(root, "packages/supabase/supabase/schemas/18_extension_auth.sql"),
      "utf8",
    );
    const b09Migration = readFileSync(
      join(
        root,
        "packages/supabase/supabase/migrations/20261214000000_b09_extension_auth_and_page_capture.sql",
      ),
      "utf8",
    );

    expect(captureEventsSchema).toContain("'web_clip'");
    expect(b09Migration).toContain(
      "drop constraint capture_uploads_provider_check",
    );
    expect(b09Migration).toContain("'web_clip'");
    expect(b09Migration.endsWith(extensionAuthSchema)).toBe(true);
  });
});
