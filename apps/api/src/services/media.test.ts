import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";

const DATABASE_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

describe("Document Media DB locking, concurrency, and privilege invariants", () => {
  let spaceDb: SpaceDb;
  const createdUserIds: string[] = [];
  const createdStorageKeys: string[] = [];

  beforeAll(() => {
    spaceDb = bootSpaceDb({ connectionString: DATABASE_URL, max: 6 });
  });

  afterAll(async () => {
    if (createdStorageKeys.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where storage_key = any(${createdStorageKeys}::text[])
      `;
    }
    for (const userId of createdUserIds) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.close();
  });

  async function seedSpaceDocSnapshot(): Promise<{
    readonly userId: string;
    readonly spaceId: string;
    readonly documentId: string;
    readonly snapshotId: string;
  }> {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`b06-media-svc-${userId}@almetia.test`})
    `;
    const spaceRows = await spaceDb.client<{ readonly id: string }[]>`
      select id from public.spaces where owner_id = ${userId}::uuid limit 1
    `;
    const spaceId = spaceRows[0]?.id;
    if (spaceId === undefined) {
      throw new Error("Expected trigger-created Space");
    }
    const docRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title)
      values (${spaceId}::uuid, 'web', 'B06 Concurrency Doc')
      returning id
    `;
    const documentId = docRows[0]?.id;
    if (documentId === undefined) {
      throw new Error("Expected Document row");
    }
    const snapRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      ) values (
        ${spaceId}::uuid, ${documentId}::uuid, 'hello', '<p>hello</p>', 'defuddle', ${randomUUID().replaceAll("-", "")}
      )
      returning id
    `;
    const snapshotId = snapRows[0]?.id;
    if (snapshotId === undefined) {
      throw new Error("Expected Snapshot row");
    }
    return { userId, spaceId, documentId, snapshotId };
  }

  test("serializes Snapshot soft-delete against concurrent document_media_links insert so zero links survive deletion", async () => {
    const { spaceId, documentId, snapshotId } = await seedSpaceDocSnapshot();
    const mediaId = randomUUID();
    const storageKey = `${spaceId}/${mediaId}`;
    createdStorageKeys.push(storageKey);

    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status
      ) values (
        ${mediaId}::uuid, ${spaceId}::uuid, ${storageKey},
        ${"b".repeat(64)}, 'image/png', 1024, 64, 64, 'upload', 'ready'
      )
    `;

    let markInsertReady: (() => void) | null = null;
    const insertReady = new Promise<void>((resolve) => {
      markInsertReady = resolve;
    });
    let releaseInsertTx: (() => void) | null = null;
    const allowInsertCommit = new Promise<void>((resolve) => {
      releaseInsertTx = resolve;
    });

    const txInsert = spaceDb.client.begin(async (tx) => {
      await tx`
        insert into public.document_media_links (space_id, media_id, document_id, snapshot_id)
        values (${spaceId}::uuid, ${mediaId}::uuid, ${documentId}::uuid, ${snapshotId}::uuid)
      `;
      if (markInsertReady !== null) {
        markInsertReady();
      }
      await allowInsertCommit;
    });

    await insertReady;

    let softDeleteFinishedBeforeCommit = false;
    const txSoftDelete = spaceDb.client.begin(async (tx) => {
      await tx`
        update public.document_snapshots
           set deleted_at = now()
         where space_id = ${spaceId}::uuid
           and id = ${snapshotId}::uuid
      `;
      softDeleteFinishedBeforeCommit = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    const finishedEarly = softDeleteFinishedBeforeCommit;
    if (releaseInsertTx !== null) {
      releaseInsertTx();
    }

    await Promise.all([txInsert, txSoftDelete]);

    expect(finishedEarly).toBe(false);

    const remainingLinks = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::int as count
      from public.document_media_links
      where space_id = ${spaceId}::uuid
        and snapshot_id = ${snapshotId}::uuid
    `;
    expect(remainingLinks[0]?.count).toBe(0);

    const mediaRow = await spaceDb.client<
      { readonly deleted_at: Date | null }[]
    >`
      select deleted_at
      from public.document_media
      where space_id = ${spaceId}::uuid
        and id = ${mediaId}::uuid
    `;
    expect(mediaRow[0]?.deleted_at).not.toBeNull();
  });
});
