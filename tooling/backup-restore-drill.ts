import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

const SEEDED_TABLES = [
  { schema: "auth", table: "users", orderBy: "id" },
  { schema: "public", table: "users", orderBy: "id" },
  { schema: "public", table: "spaces", orderBy: "id" },
  { schema: "public", table: "sources", orderBy: "id" },
  { schema: "public", table: "projects", orderBy: "id" },
  { schema: "public", table: "documents", orderBy: "id" },
  { schema: "public", table: "document_snapshots", orderBy: "id" },
  { schema: "public", table: "highlights", orderBy: "id" },
  { schema: "public", table: "notes", orderBy: "id" },
  { schema: "public", table: "tags", orderBy: "id" },
  { schema: "public", table: "project_items", orderBy: "id" },
  { schema: "public", table: "knowledge_links", orderBy: "id" },
  { schema: "public", table: "learning_enrolments", orderBy: "id" },
  { schema: "public", table: "recall_cards", orderBy: "id" },
  { schema: "public", table: "review_events", orderBy: "id" },
  { schema: "public", table: "capture_events", orderBy: "id" },
  { schema: "private", table: "stripe_webhook_events", orderBy: "event_id" },
] as const;

const FORCED_RLS_TABLES = [
  "spaces",
  "sources",
  "projects",
  "documents",
  "document_snapshots",
  "highlights",
  "notes",
  "tags",
  "project_items",
  "knowledge_links",
  "learning_enrolments",
  "recall_cards",
  "review_events",
  "capture_events",
] as const;

export interface BackupDrillSummary {
  readonly sourceDatabase: string;
  readonly restoredDatabase: string;
  readonly dumpBytes: number;
  readonly verifiedTables: readonly {
    readonly qualifiedName: string;
    readonly rowCount: number;
    readonly sha256: string;
  }[];
  readonly forcedRlsTablesChecked: number;
  readonly authenticatedAccessVerified: boolean;
}

function withDatabaseName(baseUrl: string, databaseName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function runCommandOrThrow(
  cmd: readonly string[],
  label: string,
): { readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync([...cmd], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  if (result.exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${String(result.exitCode)}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return { stdout, stderr };
}

function resolvePgToolMajorVersion(binary: string): number | null {
  const probe = Bun.spawnSync([binary, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (probe.exitCode !== 0) return null;
  const match = probe.stdout.toString().match(/(\d+)\.\d+/);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

function findSupabasePostgresContainer(port: string): string | null {
  const byPort = Bun.spawnSync(
    ["docker", "ps", "--filter", `publish=${port}`, "--format", "{{.Names}}"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (byPort.exitCode === 0) {
    const matched = byPort.stdout
      .toString()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (matched[0] !== undefined) {
      return matched[0];
    }
  }
  const probe = Bun.spawnSync(
    ["docker", "ps", "--filter", "name=supabase_db_", "--format", "{{.Names}}"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (probe.exitCode !== 0) return null;
  const names = probe.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return names[0] ?? null;
}

interface DumpRunner {
  readonly dumpSchema: (dbUrl: string, outFile: string) => void;
  readonly dumpFull: (dbUrl: string, outFile: string) => void;
  readonly restore: (dbUrl: string, inFile: string) => void;
}

function filterSupabaseInternalDefaultAcls(tocList: string): string {
  return tocList
    .split(/\r?\n/)
    .filter(
      (line) =>
        !(
          line.includes(" DEFAULT ACL ") &&
          /\bsupabase_(?:admin|auth_admin|storage_admin)\s*$/.test(line)
        ),
    )
    .join("\n");
}

function createDumpRunner(
  serverMajorVersion: number,
  port: string,
): DumpRunner {
  const localDumpMajor = resolvePgToolMajorVersion("pg_dump");
  const localRestoreMajor = resolvePgToolMajorVersion("pg_restore");
  if (
    localDumpMajor !== null &&
    localRestoreMajor !== null &&
    localDumpMajor >= serverMajorVersion &&
    localRestoreMajor >= serverMajorVersion
  ) {
    return {
      dumpSchema(dbUrl, outFile) {
        runCommandOrThrow(
          [
            "pg_dump",
            "--format=custom",
            "--schema-only",
            "--schema=auth",
            "--schema=util",
            "--schema=public",
            "--schema=private",
            "--no-owner",
            `--file=${outFile}`,
            dbUrl,
          ],
          "pg_dump (schema-only)",
        );
      },
      dumpFull(dbUrl, outFile) {
        runCommandOrThrow(
          [
            "pg_dump",
            "--format=custom",
            "--schema=auth",
            "--schema=util",
            "--schema=public",
            "--schema=private",
            "--no-owner",
            `--file=${outFile}`,
            dbUrl,
          ],
          "pg_dump (full custom)",
        );
      },
      restore(dbUrl, inFile) {
        const toc = runCommandOrThrow(
          ["pg_restore", "--list", inFile],
          "pg_restore --list",
        );
        const tocPath = `${inFile}.toc`;
        writeFileSync(
          tocPath,
          `${filterSupabaseInternalDefaultAcls(toc.stdout)}\n`,
          "utf8",
        );
        runCommandOrThrow(
          [
            "pg_restore",
            "--no-owner",
            "--exit-on-error",
            `--use-list=${tocPath}`,
            `--dbname=${dbUrl}`,
            inFile,
          ],
          "pg_restore",
        );
      },
    };
  }

  const container = findSupabasePostgresContainer(port);
  if (container === null) {
    throw new Error(
      `PostgreSQL ${String(serverMajorVersion)} pg_dump/pg_restore tools not found on PATH and no running supabase_db_* Docker container found.`,
    );
  }

  const toContainerDbUrl = (dbUrl: string): string => {
    const parsed = new URL(dbUrl);
    parsed.hostname = "127.0.0.1";
    parsed.port = "5432";
    return parsed.toString();
  };

  return {
    dumpSchema(dbUrl, outFile) {
      const containerPath = `/tmp/almetia-schema-${randomBytes(4).toString("hex")}.dump`;
      runCommandOrThrow(
        [
          "docker",
          "exec",
          container,
          "pg_dump",
          "--format=custom",
          "--schema-only",
          "--schema=auth",
          "--schema=util",
          "--schema=public",
          "--schema=private",
          "--no-owner",
          `--file=${containerPath}`,
          toContainerDbUrl(dbUrl),
        ],
        "docker pg_dump (schema-only)",
      );
      runCommandOrThrow(
        ["docker", "cp", `${container}:${containerPath}`, outFile],
        "docker cp schema dump",
      );
      Bun.spawnSync(["docker", "exec", container, "rm", "-f", containerPath]);
    },
    dumpFull(dbUrl, outFile) {
      const containerPath = `/tmp/almetia-full-${randomBytes(4).toString("hex")}.dump`;
      runCommandOrThrow(
        [
          "docker",
          "exec",
          container,
          "pg_dump",
          "--format=custom",
          "--schema=auth",
          "--schema=util",
          "--schema=public",
          "--schema=private",
          "--no-owner",
          `--file=${containerPath}`,
          toContainerDbUrl(dbUrl),
        ],
        "docker pg_dump (full custom)",
      );
      runCommandOrThrow(
        ["docker", "cp", `${container}:${containerPath}`, outFile],
        "docker cp full dump",
      );
      Bun.spawnSync(["docker", "exec", container, "rm", "-f", containerPath]);
    },
    restore(dbUrl, inFile) {
      const containerPath = `/tmp/almetia-restore-${randomBytes(4).toString("hex")}.dump`;
      const containerTocPath = `${containerPath}.toc`;
      const hostTocPath = `${inFile}.toc`;
      runCommandOrThrow(
        ["docker", "cp", inFile, `${container}:${containerPath}`],
        "docker cp into container",
      );
      try {
        const toc = runCommandOrThrow(
          ["docker", "exec", container, "pg_restore", "--list", containerPath],
          "docker pg_restore --list",
        );
        writeFileSync(
          hostTocPath,
          `${filterSupabaseInternalDefaultAcls(toc.stdout)}\n`,
          "utf8",
        );
        runCommandOrThrow(
          ["docker", "cp", hostTocPath, `${container}:${containerTocPath}`],
          "docker cp toc into container",
        );
        runCommandOrThrow(
          [
            "docker",
            "exec",
            container,
            "pg_restore",
            "--no-owner",
            "--exit-on-error",
            `--use-list=${containerTocPath}`,
            `--dbname=${toContainerDbUrl(dbUrl)}`,
            containerPath,
          ],
          "docker pg_restore",
        );
      } finally {
        Bun.spawnSync([
          "docker",
          "exec",
          container,
          "rm",
          "-f",
          containerPath,
          containerTocPath,
        ]);
      }
    },
  };
}

async function installExtensionsFromBase(
  baseSql: postgres.Sql,
  targetSql: postgres.Sql,
): Promise<void> {
  const extensions = await baseSql<{ extname: string; nspname: string }[]>`
    select e.extname, n.nspname
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    where e.extname in ('uuid-ossp', 'pgcrypto', 'vector', 'pg_trgm', 'citext')
    order by e.extname
  `;
  await targetSql.unsafe("create schema if not exists extensions;");
  for (const ext of extensions) {
    const schemaIdent = `"${ext.nspname.replace(/"/g, '""')}"`;
    const extIdent = `"${ext.extname.replace(/"/g, '""')}"`;
    if (ext.nspname !== "public" && ext.nspname !== "pg_catalog") {
      await targetSql.unsafe(`create schema if not exists ${schemaIdent};`);
    }
    await targetSql.unsafe(
      `create extension if not exists ${extIdent} with schema ${schemaIdent};`,
    );
  }
}

interface SeededDrillIds {
  readonly userId: string;
  readonly spaceId: string;
  readonly docId: string;
}

async function seedDrillSpace(sql: postgres.Sql): Promise<SeededDrillIds> {
  const userId = randomUUID();
  const sourceId = randomUUID();
  const projectId = randomUUID();
  const docId = randomUUID();
  const snapshotId = randomUUID();
  const highlightId = randomUUID();
  const noteId = randomUUID();
  const tagId = randomUUID();
  const projectItemId = randomUUID();
  const linkId = randomUUID();
  const enrolmentId = randomUUID();
  const cardId = randomUUID();
  const reviewEventId = randomUUID();
  const captureEventId = randomUUID();

  await sql`
    insert into auth.users (id, email)
    values (${userId}, 'backup-drill@almetia.test')
  `;

  const [spaceRow] = await sql<{ id: string }[]>`
    select id from public.spaces where owner_id = ${userId} limit 1
  `;
  if (spaceRow === undefined) {
    throw new Error("Expected trigger to create Space for drill user");
  }
  const spaceId = spaceRow.id;

  await sql`
    update public.spaces
    set
      plan = 'pro',
      stripe_customer_id = 'cus_drill_001',
      stripe_subscription_id = 'sub_drill_001',
      stripe_subscription_status = 'active',
      current_period_end = now() + interval '30 days',
      settings = '{"onboardingDismissed": true, "dailyRecallLimit": 20}'::jsonb
    where id = ${spaceId}
  `;

  await sql`
    insert into public.sources (id, space_id, kind, name, external_id)
    values (${sourceId}, ${spaceId}, 'readwise_import', 'Drill Readwise Source', 'rw-drill-1')
  `;

  await sql`
    insert into public.projects (id, space_id, name, description_markdown, status)
    values (${projectId}, ${spaceId}, 'Backup Verification Project', 'Verifies logical dump fidelity.', 'active')
  `;

  await sql`
    insert into public.documents (
      id, space_id, source_id, kind, title, author, canonical_url,
      reading_status, brain_status, fetch_status, reading_progress, last_read_at, word_count
    )
    values (
      ${docId}, ${spaceId}, ${sourceId}, 'web', 'Backup Drill Document', 'Comonad',
      'https://almetia.com/drill/backup-doc', 'archived', 'evergreen', 'ready',
      0.85, now(), 420
    )
  `;

  await sql`
    insert into public.document_snapshots (
      id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
    )
    values (
      ${snapshotId}, ${spaceId}, ${docId},
      '# Backup Drill\n\nDurable reading knowledge.',
      '<h1>Backup Drill</h1><p>Durable reading knowledge.</p>',
      'defuddle', 'drill-snapshot-sha256'
    )
  `;

  await sql`
    insert into public.highlights (id, space_id, document_id, text, note, content_hash)
    values (
      ${highlightId}, ${spaceId}, ${docId},
      'Durable reading knowledge survives backups.',
      'Verified during local pg_dump/pg_restore drill.',
      'drill-highlight-sha256'
    )
  `;

  await sql`
    insert into public.notes (id, space_id, title, slug, body_markdown)
    values (
      ${noteId}, ${spaceId}, 'Backup Note', 'backup-note',
      'Synthesized note referencing [[highlight]] fidelity.'
    )
  `;

  await sql`
    insert into public.tags (id, space_id, name, slug)
    values (${tagId}, ${spaceId}, 'backups', 'backups')
  `;

  await sql`
    insert into public.project_items (id, space_id, project_id, document_id)
    values (${projectItemId}, ${spaceId}, ${projectId}, ${docId})
  `;

  await sql`
    insert into public.knowledge_links (id, space_id, from_type, from_id, to_type, to_id, relation)
    values (${linkId}, ${spaceId}, 'note', ${noteId}, 'highlight', ${highlightId}, 'supports')
  `;

  await sql`
    insert into public.learning_enrolments (id, space_id, highlight_id, status)
    values (${enrolmentId}, ${spaceId}, ${highlightId}, 'active')
  `;

  await sql`
    insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at)
    values (
      ${cardId}, ${spaceId}, ${highlightId}, 'qa',
      'What proves backup integrity?', 'Byte-equal pg_dump and pg_restore verification.',
      now()
    )
  `;

  await sql`
    insert into public.review_events (id, space_id, client_event_id, card_id, highlight_id, mode, rating, reviewed_at)
    values (${reviewEventId}, ${spaceId}, ${randomUUID()}, ${cardId}, ${highlightId}, 'recall', 3, now())
  `;

  await sql`
    insert into public.capture_events (
      id, space_id, provider, idempotency_key, payload_digest, payload, state, result_document_id, completed_at
    )
    values (
      ${captureEventId}, ${spaceId}, 'web_clip', 'drill-capture-1',
      'drill-payload-digest', '{"url":"https://almetia.com/drill/backup-doc"}'::jsonb,
      'completed', ${docId}, now()
    )
  `;

  await sql`
    insert into private.stripe_webhook_events (event_id, event_type, space_id, stripe_created_at, outcome)
    values ('evt_drill_001', 'checkout.session.completed', ${spaceId}, now(), 'applied')
  `;

  return { userId, spaceId, docId };
}

async function runAsAuthenticated(
  sql: postgres.Sql,
  userId: string,
  fn: (tx: postgres.TransactionSql) => Promise<void>,
): Promise<void> {
  await sql.begin(async (tx) => {
    const claims = JSON.stringify({
      sub: userId,
      role: "authenticated",
    });
    await tx.unsafe("set local role authenticated");
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    await tx`select set_config('request.jwt.claim.sub', ${userId}, true)`;
    await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
    await fn(tx);
  });
}

async function expectPermissionDenied(
  action: () => Promise<unknown>,
  label: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "";
    if (code === "42501") {
      return;
    }
    throw error;
  }
  throw new Error(`Expected 42501 permission denied for ${label}`);
}

async function verifyAuthenticatedApplicationAccess(
  restoredSql: postgres.Sql,
  seeded: SeededDrillIds,
): Promise<void> {
  await runAsAuthenticated(restoredSql, seeded.userId, async (tx) => {
    const ownSpaces = await tx<{ id: string }[]>`
      select id from public.spaces where id = ${seeded.spaceId}
    `;
    if (ownSpaces.length !== 1) {
      throw new Error(
        `Authenticated role could not read its restored Space (${String(ownSpaces.length)} rows)`,
      );
    }

    const updatedDocs = await tx<{ id: string }[]>`
      update public.documents
      set reading_progress = 0.9
      where id = ${seeded.docId}
      returning id
    `;
    if (updatedDocs.length !== 1) {
      throw new Error(
        "Authenticated role could not update its restored Document (checking public + util grants)",
      );
    }
  });

  await expectPermissionDenied(
    () =>
      runAsAuthenticated(restoredSql, seeded.userId, async (tx) => {
        await tx`
          update public.spaces
          set plan = 'comp'
          where id = ${seeded.spaceId}
        `;
      }),
    "authenticated update of public.spaces.plan after restore",
  );

  await expectPermissionDenied(
    () =>
      runAsAuthenticated(restoredSql, seeded.userId, async (tx) => {
        await tx`select event_id from private.stripe_webhook_events limit 1`;
      }),
    "authenticated read of private.stripe_webhook_events after restore",
  );

  await runAsAuthenticated(restoredSql, randomUUID(), async (tx) => {
    const leakedSpaces = await tx<{ id: string }[]>`
      select id from public.spaces
    `;
    if (leakedSpaces.length !== 0) {
      throw new Error(
        `RLS failure after restore: foreign user saw ${String(leakedSpaces.length)} Spaces`,
      );
    }
  });
}

async function digestTable(
  sql: postgres.Sql,
  schema: string,
  table: string,
  orderBy: string,
): Promise<{ readonly rowCount: number; readonly sha256: string }> {
  const rows = await sql.unsafe<{ row_json: string }[]>(
    `select row_to_json(t)::text as row_json from "${schema}"."${table}" t order by t."${orderBy}" asc`,
  );
  const hash = createHash("sha256");
  for (const row of rows) {
    hash.update(row.row_json, "utf8");
    hash.update("\n", "utf8");
  }
  return {
    rowCount: rows.length,
    sha256: hash.digest("hex"),
  };
}

export async function runBackupRestoreDrill(
  baseDatabaseUrl: string = process.env.ALMETIA_TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
): Promise<BackupDrillSummary> {
  const nonce = randomBytes(4).toString("hex");
  const sourceDbName = `almetia_drill_src_${nonce}`;
  const restoredDbName = `almetia_drill_dst_${nonce}`;
  const adminUrl = withDatabaseName(baseDatabaseUrl, "postgres");
  const sourceUrl = withDatabaseName(baseDatabaseUrl, sourceDbName);
  const restoredUrl = withDatabaseName(baseDatabaseUrl, restoredDbName);
  const tempDir = mkdtempSync(join(tmpdir(), "almetia-backup-drill-"));
  const schemaDumpPath = join(tempDir, "schema.dump");
  const fullDumpPath = join(tempDir, "full.dump");

  const adminSql = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const baseSql = postgres(baseDatabaseUrl, { max: 1, onnotice: () => {} });

  try {
    const [verRow] = await baseSql<{ server_version_num: string }[]>`
      show server_version_num
    `;
    const serverMajor = Math.floor(
      Number.parseInt(verRow?.server_version_num ?? "170000", 10) / 10_000,
    );
    const dbPort = new URL(baseDatabaseUrl).port || "5432";
    const runner = createDumpRunner(serverMajor, dbPort);

    await adminSql.unsafe(
      `create database "${sourceDbName}" template template0;`,
    );
    await adminSql.unsafe(
      `create database "${restoredDbName}" template template0;`,
    );

    const sourceSql = postgres(sourceUrl, { max: 2, onnotice: () => {} });
    const restoredSql = postgres(restoredUrl, { max: 2, onnotice: () => {} });

    try {
      await installExtensionsFromBase(baseSql, sourceSql);
      await installExtensionsFromBase(baseSql, restoredSql);
      await sourceSql.unsafe("drop schema if exists public cascade;");
      await restoredSql.unsafe("drop schema if exists public cascade;");

      runner.dumpSchema(baseDatabaseUrl, schemaDumpPath);
      runner.restore(sourceUrl, schemaDumpPath);

      const seeded = await seedDrillSpace(sourceSql);

      runner.dumpFull(sourceUrl, fullDumpPath);
      const dumpBytes = Bun.file(fullDumpPath).size;
      if (dumpBytes <= 0) {
        throw new Error("Expected non-empty pg_dump custom archive");
      }

      runner.restore(restoredUrl, fullDumpPath);

      const verifiedTables: {
        readonly qualifiedName: string;
        readonly rowCount: number;
        readonly sha256: string;
      }[] = [];

      for (const spec of SEEDED_TABLES) {
        const srcDigest = await digestTable(
          sourceSql,
          spec.schema,
          spec.table,
          spec.orderBy,
        );
        const dstDigest = await digestTable(
          restoredSql,
          spec.schema,
          spec.table,
          spec.orderBy,
        );
        const qualifiedName = `${spec.schema}.${spec.table}`;
        if (srcDigest.rowCount === 0) {
          throw new Error(
            `Positive-control failure: ${qualifiedName} had 0 rows in source drill DB`,
          );
        }
        if (srcDigest.rowCount !== dstDigest.rowCount) {
          throw new Error(
            `Row count mismatch on ${qualifiedName}: src=${String(srcDigest.rowCount)}, dst=${String(dstDigest.rowCount)}`,
          );
        }
        if (srcDigest.sha256 !== dstDigest.sha256) {
          throw new Error(
            `Content checksum mismatch on ${qualifiedName}: src=${srcDigest.sha256}, dst=${dstDigest.sha256}`,
          );
        }
        verifiedTables.push({
          qualifiedName,
          rowCount: dstDigest.rowCount,
          sha256: dstDigest.sha256,
        });
      }

      const rlsRows = await restoredSql<
        {
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }[]
      >`
        select c.relname, c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname in ${restoredSql([...FORCED_RLS_TABLES])}
      `;
      if (rlsRows.length !== FORCED_RLS_TABLES.length) {
        throw new Error(
          `Expected ${String(FORCED_RLS_TABLES.length)} tenant tables in restored DB, got ${String(rlsRows.length)}`,
        );
      }
      for (const row of rlsRows) {
        if (!row.relrowsecurity || !row.relforcerowsecurity) {
          throw new Error(
            `FORCE ROW LEVEL SECURITY missing after restore on public.${row.relname}`,
          );
        }
      }

      await verifyAuthenticatedApplicationAccess(restoredSql, seeded);

      return {
        sourceDatabase: sourceDbName,
        restoredDatabase: restoredDbName,
        dumpBytes,
        verifiedTables,
        forcedRlsTablesChecked: rlsRows.length,
        authenticatedAccessVerified: true,
      };
    } finally {
      await sourceSql.end({ timeout: 5 });
      await restoredSql.end({ timeout: 5 });
    }
  } finally {
    await baseSql.end({ timeout: 5 });
    await adminSql.unsafe(
      `drop database if exists "${sourceDbName}" with (force);`,
    );
    await adminSql.unsafe(
      `drop database if exists "${restoredDbName}" with (force);`,
    );
    await adminSql.end({ timeout: 5 });
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const summary = await runBackupRestoreDrill();
  console.log(
    `backup-restore-drill PASS: verified ${String(summary.verifiedTables.length)} tables (${String(summary.dumpBytes)} byte custom dump), ${String(summary.forcedRlsTablesChecked)} FORCE RLS tables, and authenticated role ACLs.`,
  );
}
