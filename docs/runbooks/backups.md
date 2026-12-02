# Almetia Postgres Backup & Restore Runbook

This runbook documents production backup posture (Supabase Pro PITR), recovery objectives, and the repeatable local `pg_dump` / `pg_restore` verification drill.

## 1. Production Backup Posture (Owner Gate)

Production PostgreSQL runs on Supabase project `aagjyhdhupzruadpoaaq` (`eu-west-2`).

- **Daily backups**: Included on Supabase Pro; retained automatically for 7 days.
- **Point-in-Time Recovery (PITR)**: Enable the Supabase Pro PITR add-on in the Supabase Dashboard (`Settings -> Add-ons -> Point in Time Recovery`) before onboarding paid pilot users. Enabling paid infrastructure is an owner gate.
- **Recovery objectives (with PITR enabled)**:
  - **RPO**: <= 2 minutes (continuous WAL archiving).
  - **RTO**: <= 30 minutes (restore to timestamp or new Supabase branch + verify RLS and row counts).

## 2. Logical Backup & Restore Commands (`pg_dump` / `pg_restore`)

Use PostgreSQL 17 client tools matching the Supabase Postgres 17 server version:

```bash
# Capture a compressed custom-format logical dump of all Almetia schemas and ACL grants
pg_dump \
  --format=custom \
  --schema=auth \
  --schema=util \
  --schema=public \
  --schema=private \
  --no-owner \
  --file=almetia-backup.dump \
  "$DATABASE_URL"

# Filter out Supabase-internal DEFAULT ACL entries that require supabase_admin/supabase_auth_admin,
# while preserving all application schema, table, column, and function GRANT/REVOKE ACLs
pg_restore --list almetia-backup.dump \
  | grep -Ev ' DEFAULT ACL .* supabase_(admin|auth_admin|storage_admin)[[:space:]]*$' \
  > almetia-backup.toc

# Restore into a freshly created isolated verification database, preserving application ACLs
pg_restore \
  --no-owner \
  --exit-on-error \
  --use-list=almetia-backup.toc \
  --dbname="$RESTORE_DATABASE_URL" \
  almetia-backup.dump
```

Do not pass `--no-privileges` when restoring to a Supabase instance with the standard `anon`, `authenticated`, and `service_role` roles. Preserving ACLs keeps schema `USAGE`, table `SELECT`/`UPDATE` grants, column-level `spaces` protections, and `private.*` revocations intact for `withSpaceTransaction`.

Never run `pg_restore --clean` against the live production database. Always restore into a separate verification database or Supabase branch first, verify row counts and tenant isolation, and promote intentionally.

## 3. Repeatable Local Backup/Restore Drill

Run the automated local drill against any local Supabase Postgres instance (it creates and drops two ephemeral databases and never modifies the base database):

```bash
ALMETIA_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54922/postgres" \
  bun tooling/backup-restore-drill.ts
```

What the drill proves:

1. Clones the current migrated schema into an ephemeral source database.
2. Seeds a realistic populated Space across `auth.users`, `public.spaces`, `public.sources`, `public.projects`, `public.documents`, `public.document_snapshots`, `public.highlights`, `public.notes`, `public.project_items`, `public.knowledge_links`, `public.learning_enrolments`, `public.recall_cards`, `public.review_events`, `public.capture_events`, and `private.stripe_webhook_events`.
3. Executes real `pg_dump --format=custom` to a temporary dump file.
4. Executes real `pg_restore` into a second fresh empty database.
5. Verifies exact row counts and deterministic content SHA-256 checksums match byte-for-byte between the source and restored databases across every table, verifies `FORCE ROW LEVEL SECURITY` remains active on tenant tables, and executes an `authenticated` role transaction confirming own-Space read/update, `util` trigger access, `42501` billing-column and `private.*` denials, and zero cross-tenant leakage.
6. Drops both ephemeral databases and deletes the temporary dump file on exit.

## 4. Quarterly Restore Verification Cadence

- Run `bun tooling/backup-restore-drill.ts` before every schema release milestone.
- Run a quarterly PITR restore check against a disposable Supabase branch using a timestamp from the past 24 hours, confirm Space counts and pgTAP checks pass, then delete the branch.
