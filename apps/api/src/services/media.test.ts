import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { bootSpaceDb, type SpaceDb, withSpaceTransaction } from "@almetia/db";
import { sql } from "drizzle-orm";
import type { SpacePrincipal } from "../auth/jwks";
import { createSpaceExport } from "./export";
import { finalizeMediaUpload, reserveMediaUpload } from "./media";

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function pngChunk(type: string, data: readonly number[]): number[] {
  const typeAndData = [...ascii(type), ...data];
  return [
    ...u32BE(data.length),
    ...typeAndData,
    ...u32BE(crc32(Uint8Array.from(typeAndData)) >>> 0),
  ];
}

function makeValidPng(width: number, height: number, tag: number): Uint8Array {
  const ihdr = [...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0];
  const idat = [0x78, 0x9c, 0x63, tag & 0xff, 0x00, 0x00, 0x02, 0x00, 0x01];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", ihdr),
    ...pngChunk("IDAT", idat),
    ...pngChunk("IEND", []),
  ]);
}

function makeOwnerPrincipal(userId: string, spaceId: string): SpacePrincipal {
  return {
    kind: "jwt",
    userId,
    spaceId,
    scopes: [],
    plan: "trial",
    trialEndsAt: new Date(Date.now() + 7 * 86_400_000),
  };
}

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

    const insertReady = Promise.withResolvers<void>();
    const allowInsertCommit = Promise.withResolvers<void>();

    const txInsert = spaceDb.client.begin(async (tx) => {
      await tx`
        insert into public.document_media_links (space_id, media_id, document_id, snapshot_id)
        values (${spaceId}::uuid, ${mediaId}::uuid, ${documentId}::uuid, ${snapshotId}::uuid)
      `;
      insertReady.resolve();
      await allowInsertCommit.promise;
    });

    await insertReady.promise;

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
    allowInsertCommit.resolve();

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

  test("concurrent rejected finalize cannot retire or purge a media row already published as ready", async () => {
    const { userId, spaceId, documentId, snapshotId } =
      await seedSpaceDocSnapshot();
    const principal = makeOwnerPrincipal(userId, spaceId);
    const pngBytes = makeValidPng(120, 80, 7);
    const actualSha = createHash("sha256").update(pngBytes).digest("hex");

    const reserveRes = await reserveMediaUpload(
      spaceDb,
      principal,
      {
        mimeType: "image/png",
        byteSize: pngBytes.byteLength,
        origin: "upload",
        documentId,
        snapshotId,
      },
      {
        supabaseUrl: "http://storage.local",
        supabaseServiceRoleKey: "service-key",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              url: "/object/upload/sign/document-media/key?token=tok1",
              token: "tok1",
            }),
            { status: 200 },
          ),
      },
    );
    expect(reserveRes.kind).toBe("ok");
    if (reserveRes.kind !== "ok") return;
    const { mediaId, storageKey } = reserveRes.value;
    createdStorageKeys.push(storageKey);

    const badDownloadStarted = Promise.withResolvers<void>();
    const allowBadDownloadFinish = Promise.withResolvers<void>();

    const badFinalizePromise = finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId, expectedSha256: "f".repeat(64) },
      {
        supabaseUrl: "http://storage.local",
        supabaseServiceRoleKey: "service-key",
        fetchFn: async () => {
          badDownloadStarted.resolve();
          await allowBadDownloadFinish.promise;
          return new Response(new Uint8Array(pngBytes), { status: 200 });
        },
      },
    );

    await badDownloadStarted.promise;

    const goodFinalize = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId, expectedSha256: actualSha },
      {
        supabaseUrl: "http://storage.local",
        supabaseServiceRoleKey: "service-key",
        fetchFn: async () =>
          new Response(new Uint8Array(pngBytes), { status: 200 }),
      },
    );
    expect(goodFinalize.kind).toBe("ok");

    allowBadDownloadFinish.resolve();
    const badFinalize = await badFinalizePromise;
    expect(badFinalize.kind).toBe("bad_request");

    const rowAfter = await spaceDb.client<
      { readonly status: string; readonly deleted_at: Date | null }[]
    >`
      select status, deleted_at
      from public.document_media
      where space_id = ${spaceId}::uuid and id = ${mediaId}::uuid
    `;
    expect(rowAfter[0]).toEqual({ status: "ready", deleted_at: null });

    const purgeRows = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::int as count
      from private.document_media_purge_queue
      where storage_key = ${storageKey}
    `;
    expect(purgeRows[0]?.count).toBe(0);
  });

  test("authenticated role cannot forge ready rows or mutate public.document_media directly", async () => {
    const { userId, spaceId } = await seedSpaceDocSnapshot();
    const forgedId = randomUUID();
    const forgedKey = `${spaceId}/${forgedId}`;

    let insertErrCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId, role: "authenticated" },
        async (tx) => {
          await tx.execute(sql`
            insert into public.document_media (
              id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status
            ) values (
              ${forgedId}::uuid, ${spaceId}::uuid, ${forgedKey},
              ${"c".repeat(64)}, 'image/png', 256, 64, 64, 'upload', 'ready'
            )
          `);
        },
      );
    } catch (err) {
      insertErrCode =
        err !== null &&
        typeof err === "object" &&
        "cause" in err &&
        err.cause !== null &&
        typeof err.cause === "object" &&
        "code" in err.cause &&
        typeof err.cause.code === "string"
          ? err.cause.code
          : err !== null &&
              typeof err === "object" &&
              "code" in err &&
              typeof err.code === "string"
            ? err.code
            : "unknown";
    }
    expect(insertErrCode).toBe("42501");

    const pendingId = randomUUID();
    const pendingKey = `${spaceId}/${pendingId}`;
    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, mime_type, byte_size, origin, status, expires_at
      ) values (
        ${pendingId}::uuid, ${spaceId}::uuid, ${pendingKey},
        'image/png', 256, 'upload', 'pending', now() + interval '15 minutes'
      )
    `;

    let updateErrCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId, role: "authenticated" },
        async (tx) => {
          await tx.execute(sql`
            update public.document_media
               set status = 'ready',
                   content_hash = ${"d".repeat(64)},
                   width = 32,
                   height = 32,
                   expires_at = null
             where space_id = ${spaceId}::uuid and id = ${pendingId}::uuid
          `);
        },
      );
    } catch (err) {
      updateErrCode =
        err !== null &&
        typeof err === "object" &&
        "cause" in err &&
        err.cause !== null &&
        typeof err.cause === "object" &&
        "code" in err.cause &&
        typeof err.cause.code === "string"
          ? err.cause.code
          : err !== null &&
              typeof err === "object" &&
              "code" in err &&
              typeof err.code === "string"
            ? err.code
            : "unknown";
    }
    expect(updateErrCode).toBe("42501");
  });

  test("concurrent dedup finalize does not retire a canonical unattached media row that another transaction just attached", async () => {
    const { userId, spaceId, documentId: doc1 } = await seedSpaceDocSnapshot();
    const doc2Rows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title)
      values (${spaceId}::uuid, 'web', 'B06 Dedup Doc 2')
      returning id
    `;
    const doc2 = doc2Rows[0]?.id;
    if (doc2 === undefined) {
      throw new Error("Expected second Document row");
    }

    const principal = makeOwnerPrincipal(userId, spaceId);
    const pngBytes = makeValidPng(96, 64, 33);
    const contentHash = createHash("sha256").update(pngBytes).digest("hex");
    const m1Id = randomUUID();
    const m1Key = `${spaceId}/${m1Id}`;
    createdStorageKeys.push(m1Key);

    const nowMs = Date.now();
    const m1ExpiresIso = new Date(nowMs + 30_000).toISOString();
    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status, expires_at
      ) values (
        ${m1Id}::uuid, ${spaceId}::uuid, ${m1Key}, ${contentHash},
        'image/png', ${pngBytes.byteLength}, 96, 64, 'upload', 'ready', ${m1ExpiresIso}::timestamptz
      )
    `;

    const reserve2 = await reserveMediaUpload(
      spaceDb,
      principal,
      {
        mimeType: "image/png",
        byteSize: pngBytes.byteLength,
        origin: "upload",
        documentId: doc2,
      },
      {
        supabaseUrl: "http://storage.local",
        supabaseServiceRoleKey: "service-key",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              url: "/object/upload/sign/document-media/key2?token=tok2",
              token: "tok2",
            }),
            { status: 200 },
          ),
      },
    );
    expect(reserve2.kind).toBe("ok");
    if (reserve2.kind !== "ok") return;
    createdStorageKeys.push(reserve2.value.storageKey);

    const attachLocked = Promise.withResolvers<void>();
    const allowAttachCommit = Promise.withResolvers<void>();

    const attachTx = spaceDb.client.begin(async (tx) => {
      await tx`
        insert into public.document_media_links (space_id, media_id, document_id)
        values (${spaceId}::uuid, ${m1Id}::uuid, ${doc1}::uuid)
      `;
      attachLocked.resolve();
      await allowAttachCommit.promise;
    });

    await attachLocked.promise;

    const finalizePromise = finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: reserve2.value.mediaId },
      {
        supabaseUrl: "http://storage.local",
        supabaseServiceRoleKey: "service-key",
        nowMs: () => nowMs + 60_000,
        fetchFn: async () =>
          new Response(new Uint8Array(pngBytes), { status: 200 }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 100));
    allowAttachCommit.resolve();

    const [, finalizeRes] = await Promise.all([attachTx, finalizePromise]);
    expect(finalizeRes.kind).toBe("ok");
    if (finalizeRes.kind !== "ok") return;
    expect(finalizeRes.value.deduplicated).toBe(true);
    expect(finalizeRes.value.media.id).toBe(m1Id);

    const m1Row = await spaceDb.client<
      { readonly deleted_at: Date | null; readonly expires_at: Date | null }[]
    >`
      select deleted_at, expires_at
      from public.document_media
      where space_id = ${spaceId}::uuid and id = ${m1Id}::uuid
    `;
    expect(m1Row[0]).toEqual({ deleted_at: null, expires_at: null });

    const m1Purges = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::int as count
      from private.document_media_purge_queue
      where storage_key = ${m1Key}
    `;
    expect(m1Purges[0]?.count).toBe(0);
  });

  test("re-finalizing a dedup loser with documentId attaches the canonical winner and clears unattached expiry", async () => {
    const { userId, spaceId, documentId, snapshotId } =
      await seedSpaceDocSnapshot();
    const principal = makeOwnerPrincipal(userId, spaceId);
    const pngBytes = makeValidPng(88, 66, 77);
    const baseMs = Date.now();
    const storageDeps = {
      supabaseUrl: "http://storage.local",
      supabaseServiceRoleKey: "service-key",
      nowMs: () => baseMs,
      fetchFn: async (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/object/upload/sign/")) {
          return new Response(
            JSON.stringify({
              url: "/object/upload/sign/document-media/key?token=tok",
              token: "tok",
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(pngBytes), { status: 200 });
      },
    };

    const res1 = await reserveMediaUpload(
      spaceDb,
      principal,
      { mimeType: "image/png", byteSize: pngBytes.byteLength, origin: "clip" },
      storageDeps,
    );
    expect(res1.kind).toBe("ok");
    if (res1.kind !== "ok") return;
    createdStorageKeys.push(res1.value.storageKey);

    const fin1 = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: res1.value.mediaId },
      storageDeps,
    );
    expect(fin1.kind).toBe("ok");
    if (fin1.kind !== "ok") return;
    expect(fin1.value.media.expiresAt).not.toBeNull();

    const res2 = await reserveMediaUpload(
      spaceDb,
      principal,
      { mimeType: "image/png", byteSize: pngBytes.byteLength, origin: "clip" },
      storageDeps,
    );
    expect(res2.kind).toBe("ok");
    if (res2.kind !== "ok") return;
    createdStorageKeys.push(res2.value.storageKey);

    const fin2 = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: res2.value.mediaId },
      storageDeps,
    );
    expect(fin2.kind).toBe("ok");
    if (fin2.kind !== "ok") return;
    expect(fin2.value.deduplicated).toBe(true);
    expect(fin2.value.media.id).toBe(res1.value.mediaId);

    const expiredAttach = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: res2.value.mediaId, documentId, snapshotId },
      { ...storageDeps, nowMs: () => baseMs + 25 * 3_600_000 },
    );
    expect(expiredAttach.kind).toBe("bad_request");

    const attachViaLoser = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: res2.value.mediaId, documentId, snapshotId },
      storageDeps,
    );
    expect(attachViaLoser.kind).toBe("ok");
    if (attachViaLoser.kind !== "ok") return;
    expect(attachViaLoser.value.deduplicated).toBe(true);
    expect(attachViaLoser.value.media.id).toBe(res1.value.mediaId);
    expect(attachViaLoser.value.media.expiresAt).toBeNull();

    const links = await spaceDb.client<
      {
        readonly media_id: string;
        readonly document_id: string;
        readonly snapshot_id: string | null;
      }[]
    >`
      select media_id, document_id, snapshot_id
      from public.document_media_links
      where space_id = ${spaceId}::uuid
        and media_id = ${res1.value.mediaId}::uuid
    `;
    expect(Array.from(links)).toEqual([
      {
        media_id: res1.value.mediaId,
        document_id: documentId,
        snapshot_id: snapshotId,
      },
    ]);
  });

  test("Space and Project exports include Document-wide media on Documents that have no active Snapshot", async () => {
    const { userId, spaceId } = await seedSpaceDocSnapshot();
    const projRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.projects (space_id, name)
      values (${spaceId}::uuid, 'Snapshot-less Media Project')
      returning id
    `;
    const projectId = projRows[0]?.id;
    if (projectId === undefined) {
      throw new Error("Expected Project row");
    }

    const inDocRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title, fetch_status)
      values (${spaceId}::uuid, 'web', 'Pending Project Doc', 'pending')
      returning id
    `;
    const inDocId = inDocRows[0]?.id;
    const outDocRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title, fetch_status)
      values (${spaceId}::uuid, 'web', 'Pending Outside Doc', 'failed')
      returning id
    `;
    const outDocId = outDocRows[0]?.id;
    if (inDocId === undefined || outDocId === undefined) {
      throw new Error("Expected Document rows");
    }

    await spaceDb.client`
      insert into public.project_items (space_id, project_id, document_id)
      values (${spaceId}::uuid, ${projectId}::uuid, ${inDocId}::uuid)
    `;

    const inMediaId = randomUUID();
    const outMediaId = randomUUID();
    createdStorageKeys.push(
      `${spaceId}/${inMediaId}`,
      `${spaceId}/${outMediaId}`,
    );
    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status
      ) values
        (${inMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${inMediaId}`}, ${"1".repeat(64)}, 'image/png', 256, 32, 32, 'upload', 'ready'),
        (${outMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${outMediaId}`}, ${"2".repeat(64)}, 'image/png', 256, 32, 32, 'upload', 'ready')
    `;
    await spaceDb.client`
      insert into public.document_media_links (space_id, media_id, document_id)
      values
        (${spaceId}::uuid, ${inMediaId}::uuid, ${inDocId}::uuid),
        (${spaceId}::uuid, ${outMediaId}::uuid, ${outDocId}::uuid)
    `;

    const spaceExport = await withSpaceTransaction(
      spaceDb,
      { userId, role: "authenticated" },
      (tx) => createSpaceExport(tx, spaceId, {}),
    );
    expect(spaceExport.kind).toBe("ok");
    if (spaceExport.kind !== "ok") return;
    expect(spaceExport.value.manifest.media.map((m) => m.id).sort()).toEqual(
      [inMediaId, outMediaId].sort(),
    );
    expect(
      spaceExport.value.manifest.documents.find((d) => d.id === inDocId)
        ?.mediaIds,
    ).toEqual([inMediaId]);
    expect(
      spaceExport.value.manifest.documents.find((d) => d.id === outDocId)
        ?.mediaIds,
    ).toEqual([outMediaId]);

    const projectExport = await withSpaceTransaction(
      spaceDb,
      { userId, role: "authenticated" },
      (tx) => createSpaceExport(tx, spaceId, { projectId }),
    );
    expect(projectExport.kind).toBe("ok");
    if (projectExport.kind !== "ok") return;
    expect(projectExport.value.manifest.media.map((m) => m.id)).toEqual([
      inMediaId,
    ]);
    expect(
      projectExport.value.manifest.documents.find((d) => d.id === inDocId)
        ?.mediaIds,
    ).toEqual([inMediaId]);
  });
});
