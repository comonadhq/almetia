import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import zlib from "node:zlib";
import { bootSpaceDb, documentSnapshots, type SpaceDb } from "@almetia/db";
import { claimSnapshotMediaRehost } from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { eq } from "drizzle-orm";
import {
  createStorageDeleteFn,
  executeMediaPurgeSweep,
  executeRehostSnapshotMedia,
} from "./media";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

describe("media purge scheduled task [control:b06-media-purge-queue]", () => {
  let spaceDb: SpaceDb;
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];
  const createdStorageKeys: string[] = [];

  beforeAll(() => {
    spaceDb = bootSpaceDb({ connectionString: DATABASE_URL, max: 4 });
  });

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    if (createdSpaceIds.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where space_id = any(${createdSpaceIds}::uuid[])
      `;
    }
    if (createdStorageKeys.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where storage_key = any(${createdStorageKeys}::text[])
      `;
    }
    await spaceDb.close();
  });

  async function seedSpace(): Promise<{
    readonly userId: string;
    readonly spaceId: string;
  }> {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`b06-task-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.client<{ readonly id: string }[]>`
      select id from public.spaces where owner_id = ${userId}::uuid limit 1
    `;
    const spaceId = rows[0]?.id;
    if (spaceId === undefined) {
      throw new Error("Expected trigger-created Space");
    }
    createdSpaceIds.push(spaceId);
    return { userId, spaceId };
  }

  test("createStorageDeleteFn treats 200 and 404/400-not_found as idempotent success and 503 as failure", async () => {
    const calls: string[] = [];
    const responses = [
      new Response(JSON.stringify({ message: "Successfully deleted" }), {
        status: 200,
      }),
      new Response(JSON.stringify({ statusCode: "404", error: "not_found" }), {
        status: 400,
      }),
      new Response(
        JSON.stringify({
          statusCode: "404",
          error: "Bucket not found",
          message: "Bucket not found",
        }),
        { status: 400 },
      ),
      new Response(
        JSON.stringify({
          statusCode: "404",
          error: "Bucket not found",
          message: "Bucket not found",
        }),
        { status: 404 },
      ),
      new Response("Service Unavailable", { status: 503 }),
    ];
    let idx = 0;

    const mockFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        calls.push(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        const res = responses[idx] ?? new Response("ok", { status: 200 });
        idx += 1;
        return res;
      },
      { preconnect: fetch.preconnect },
    );

    const del = createStorageDeleteFn({
      supabaseUrl: "http://127.0.0.1:54921",
      supabaseServiceRoleKey: "service-role-test",
      fetchFn: mockFetch,
    });

    expect(await del("space-1/media-1")).toEqual({
      ok: true,
      alreadyAbsent: false,
    });
    expect(await del("space-1/media-2")).toEqual({
      ok: true,
      alreadyAbsent: true,
    });
    expect(await del("space-1/media-bucket-400")).toMatchObject({
      ok: false,
    });
    expect(await del("space-1/media-bucket-404")).toMatchObject({
      ok: false,
    });
    expect(await del("space-1/media-3")).toMatchObject({
      ok: false,
    });
    expect(calls[0]).toBe(
      "http://127.0.0.1:54921/storage/v1/object/document-media/space-1/media-1",
    );
  });

  test("expires stale pending and unattached media, retries transient errors with backoff, and retains terminal failed rows", async () => {
    const { spaceId } = await seedSpace();
    const pendingId = randomUUID();
    const unattachedId = randomUUID();
    const pendingKey = `${spaceId}/${pendingId}`;
    const unattachedKey = `${spaceId}/${unattachedId}`;
    createdStorageKeys.push(pendingKey, unattachedKey);

    const baseMs = Date.now();
    const pastPendingIso = new Date(baseMs - 20 * 60_000).toISOString();
    const futureUnattachedIso = new Date(baseMs + 24 * 3_600_000).toISOString();

    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, mime_type, byte_size, origin, status, expires_at, upload_url_expires_at
      ) values (
        ${pendingId}::uuid, ${spaceId}::uuid, ${pendingKey},
        'image/png', 1024, 'upload', 'pending', ${pastPendingIso}::timestamptz, ${pastPendingIso}::timestamptz
      )
    `;
    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status, expires_at
      ) values (
        ${unattachedId}::uuid, ${spaceId}::uuid, ${unattachedKey},
        ${"a".repeat(64)}, 'image/png', 1024, 32, 32, 'clip', 'ready', ${futureUnattachedIso}::timestamptz
      )
    `;

    const deletedKeys: string[] = [];
    const firstPass = await executeMediaPurgeSweep({
      spaceDb,
      nowMs: () => baseMs,
      deleteObject: async (key) => {
        deletedKeys.push(key);
        if (key === pendingKey) {
          return { ok: true, alreadyAbsent: false };
        }
        return { ok: false, message: "unexpected key" };
      },
    });

    expect(firstPass.expiredCount).toBeGreaterThanOrEqual(1);
    expect(deletedKeys).toContain(pendingKey);
    expect(deletedKeys).not.toContain(unattachedKey);

    const pendingRow = await spaceDb.client<{ readonly status: string }[]>`
      select status from private.document_media_purge_queue where storage_key = ${pendingKey}
    `;
    expect(pendingRow[0]?.status).toBe("done");

    const after25hMs = baseMs + 25 * 3_600_000;
    const failAttempt1 = await executeMediaPurgeSweep({
      spaceDb,
      nowMs: () => after25hMs,
      maxAttempts: 2,
      deleteObject: async (key) => {
        if (key === unattachedKey) {
          return { ok: false, message: "storage 503" };
        }
        return { ok: true, alreadyAbsent: true };
      },
    });
    expect(failAttempt1.retriedCount).toBeGreaterThanOrEqual(1);

    const afterBackoffMs = after25hMs + 5 * 60_000;
    const failAttempt2 = await executeMediaPurgeSweep({
      spaceDb,
      nowMs: () => afterBackoffMs,
      maxAttempts: 2,
      deleteObject: async (key) => {
        if (key === unattachedKey) {
          return { ok: false, message: "storage permanent 500" };
        }
        return { ok: true, alreadyAbsent: true };
      },
    });
    expect(failAttempt2.failedCount).toBeGreaterThanOrEqual(1);

    const terminalRow = await spaceDb.client<
      {
        readonly status: string;
        readonly attempts: number;
        readonly last_error: string;
      }[]
    >`
      select status, attempts, last_error
      from private.document_media_purge_queue
      where storage_key = ${unattachedKey}
    `;
    expect(terminalRow[0]).toEqual({
      status: "failed",
      attempts: 2,
      last_error: "storage permanent 500",
    });
  });

  test("overlapping purge workers never double-claim the same storage key", async () => {
    const { spaceId } = await seedSpace();
    const keys: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const mediaId = randomUUID();
      const key = `${spaceId}/${mediaId}`;
      keys.push(key);
      createdStorageKeys.push(key);
      await spaceDb.client`
        select private.enqueue_media_purge(
          ${spaceId}::uuid,
          ${mediaId}::uuid,
          ${key},
          'rejected',
          now()
        )
      `;
    }

    const seenByWorker = new Map<string, number>();
    const [resA, resB] = await Promise.all([
      executeMediaPurgeSweep({
        spaceDb,
        purgeBatchLimit: 2,
        maxBatches: 4,
        deleteObject: async (key) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          seenByWorker.set(key, (seenByWorker.get(key) ?? 0) + 1);
          return { ok: true, alreadyAbsent: false };
        },
      }),
      executeMediaPurgeSweep({
        spaceDb,
        purgeBatchLimit: 2,
        maxBatches: 4,
        deleteObject: async (key) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          seenByWorker.set(key, (seenByWorker.get(key) ?? 0) + 1);
          return { ok: true, alreadyAbsent: false };
        },
      }),
    ]);

    expect(resA.purgedCount + resB.purgedCount).toBeGreaterThanOrEqual(4);
    for (const key of keys) {
      expect(seenByWorker.get(key)).toBe(1);
    }
  });

  test("stale worker whose lease expired cannot clobber a newer worker reclaim", async () => {
    const { spaceId } = await seedSpace();
    const mediaId = randomUUID();
    const key = `${spaceId}/${mediaId}`;
    createdStorageKeys.push(key);
    const t0 = Date.now();
    await spaceDb.client`
      select private.enqueue_media_purge(
        ${spaceId}::uuid,
        ${mediaId}::uuid,
        ${key},
        'rejected',
        ${new Date(t0).toISOString()}::timestamptz
      )
    `;

    const workerAStarted = Promise.withResolvers<void>();
    const allowWorkerAFinish = Promise.withResolvers<void>();

    const workerAPromise = executeMediaPurgeSweep({
      spaceDb,
      leaseSeconds: 30,
      nowMs: () => t0,
      deleteObject: async (storageKey) => {
        if (storageKey === key) {
          workerAStarted.resolve();
          await allowWorkerAFinish.promise;
          return { ok: false, message: "stale worker A failure" };
        }
        return { ok: true, alreadyAbsent: true };
      },
    });

    await workerAStarted.promise;

    const workerBStarted = Promise.withResolvers<void>();
    const allowWorkerBFinish = Promise.withResolvers<void>();

    const workerBPromise = executeMediaPurgeSweep({
      spaceDb,
      leaseSeconds: 60,
      nowMs: () => t0 + 60_000,
      deleteObject: async (storageKey) => {
        if (storageKey === key) {
          workerBStarted.resolve();
          await allowWorkerBFinish.promise;
          return { ok: true, alreadyAbsent: false };
        }
        return { ok: true, alreadyAbsent: true };
      },
    });

    await workerBStarted.promise;
    allowWorkerAFinish.resolve();
    const resA = await workerAPromise;

    allowWorkerBFinish.resolve();
    const resB = await workerBPromise;

    expect(resA.retriedCount).toBe(0);
    expect(resA.failedCount).toBe(0);
    expect(resB.purgedCount).toBeGreaterThanOrEqual(1);

    const finalRow = await spaceDb.client<
      {
        readonly status: string;
        readonly attempts: number;
        readonly last_error: string | null;
      }[]
    >`
      select status, attempts, last_error
      from private.document_media_purge_queue
      where storage_key = ${key}
    `;
    expect(finalRow[0]).toEqual({
      status: "done",
      attempts: 0,
      last_error: null,
    });
  });

  test("schedules a post-URL-expiry recheck for expired pending uploads so late uploads inside the 2h Supabase window are purged", async () => {
    const { spaceId } = await seedSpace();
    const pendingId = randomUUID();
    const pendingKey = `${spaceId}/${pendingId}`;
    createdStorageKeys.push(pendingKey);

    const t0 = Date.now();
    const expiredAtIso = new Date(t0 - 5 * 60_000).toISOString();
    await spaceDb.client`
      insert into public.document_media (
        id, space_id, storage_key, mime_type, byte_size, origin, status, expires_at
      ) values (
        ${pendingId}::uuid, ${spaceId}::uuid, ${pendingKey},
        'image/png', 1024, 'upload', 'pending', ${expiredAtIso}::timestamptz
      )
    `;

    const firstDeleted: string[] = [];
    await executeMediaPurgeSweep({
      spaceDb,
      nowMs: () => t0,
      deleteObject: async (storageKey) => {
        firstDeleted.push(storageKey);
        return { ok: true, alreadyAbsent: true };
      },
    });
    expect(firstDeleted).toContain(pendingKey);

    const midRow = await spaceDb.client<
      { readonly status: string; readonly available_at: string | Date }[]
    >`
      select status, available_at
      from private.document_media_purge_queue
      where storage_key = ${pendingKey}
    `;
    expect(midRow[0]?.status).toBe("pending");
    const scheduledMs =
      midRow[0] !== undefined ? new Date(midRow[0].available_at).getTime() : 0;
    expect(scheduledMs - t0).toBeGreaterThan(115 * 60_000);

    const afterUrlExpiryMs = t0 + 130 * 60_000;
    const secondDeleted: string[] = [];
    await executeMediaPurgeSweep({
      spaceDb,
      nowMs: () => afterUrlExpiryMs,
      deleteObject: async (storageKey) => {
        secondDeleted.push(storageKey);
        return { ok: true, alreadyAbsent: false };
      },
    });
    expect(secondDeleted).toContain(pendingKey);

    const doneRow = await spaceDb.client<{ readonly status: string }[]>`
      select status from private.document_media_purge_queue where storage_key = ${pendingKey}
    `;
    expect(doneRow[0]?.status).toBe("done");
  });

  test("executeRehostSnapshotMedia rehosts Snapshot images via document.rehost_media worker seam [criterion:B07-REHOST-1]", async () => {
    const { spaceId } = await seedSpace();
    const docRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title, fetch_status)
      values (${spaceId}::uuid, 'web', 'Task Rehost Doc', 'ready')
      returning id
    `;
    const documentId = docRows[0]?.id;
    if (documentId === undefined) throw new Error("Expected document");
    const snapRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      ) values (
        ${spaceId}::uuid,
        ${documentId}::uuid,
        'Lead text.\n\n![Diagram](https://cdn.example/task-img.png)\n\nTail text.',
        '<p>Lead text.</p><img src="https://cdn.example/task-img.png"><p>Tail text.</p>',
        'defuddle',
        'task-snap-hash'
      )
      returning id
    `;
    const snapshotId = snapRows[0]?.id;
    if (snapshotId === undefined) throw new Error("Expected snapshot");

    const raw = Buffer.alloc(16 * (1 + 16 * 3), 0x77);
    for (let y = 0; y < 16; y += 1) raw[y * (1 + 16 * 3)] = 0;
    const idat = zlib.deflateSync(raw);
    const u32 = (n: number) => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const pngBytes = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...u32(13),
      ...asc("IHDR"),
      ...u32(16),
      ...u32(16),
      8,
      2,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...u32(idat.byteLength),
      ...asc("IDAT"),
      ...idat,
      0,
      0,
      0,
      0,
      ...u32(0),
      ...asc("IEND"),
      0,
      0,
      0,
      0,
    ]);

    const uploadedKeys: string[] = [];
    const outcome = await executeRehostSnapshotMedia(
      { spaceId, documentId, snapshotId },
      {
        spaceDb,
        storage: {
          uploadObject: async (key) => {
            uploadedKeys.push(key);
            return { ok: true };
          },
          deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
        },
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: pngBytes,
        }),
      },
    );

    expect(outcome.status).toBe("done");
    expect(uploadedKeys).toHaveLength(1);
    const updatedSnap = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapshotId));
    expect(updatedSnap[0]?.markdownContent).toContain("almetia-media:");
    expect(updatedSnap[0]?.sanitizedHtml).not.toContain(
      "https://cdn.example/task-img.png",
    );
  });

  test("executeRehostSnapshotMedia chains a fenced follow-up job when a batch ends partial with deferred images", async () => {
    const { spaceId } = await seedSpace();
    const documentId = randomUUID();
    const snapshotId = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${documentId}::uuid, ${spaceId}::uuid, 'web', 'Deferred Chain Test', 'inbox', 'none')
    `;
    await spaceDb.client`
      insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
      values (
        ${snapshotId}::uuid,
        ${spaceId}::uuid,
        ${documentId}::uuid,
        '![One](https://cdn.example/chain-1.png)\n\n![Two](https://cdn.example/chain-2.png)\n\n![Three](https://cdn.example/chain-3.png)',
        null,
        'defuddle',
        'chain-hash-1'
      )
    `;

    const makePng = (fill: number) => {
      const raw = new Uint8Array(16 * (1 + 16 * 3));
      raw.fill(fill);
      for (let y = 0; y < 16; y += 1) raw[y * (1 + 16 * 3)] = 0;
      const idat = zlib.deflateSync(raw);
      const u32 = (n: number) => [
        (n >>> 24) & 0xff,
        (n >>> 16) & 0xff,
        (n >>> 8) & 0xff,
        n & 0xff,
      ];
      const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
      return new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...u32(13),
        ...asc("IHDR"),
        ...u32(16),
        ...u32(16),
        8,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        ...u32(idat.byteLength),
        ...asc("IDAT"),
        ...idat,
        0,
        0,
        0,
        0,
        ...u32(0),
        ...asc("IEND"),
        0,
        0,
        0,
        0,
      ]);
    };

    const transport = createInMemoryJobTransport();
    const storage = {
      uploadObject: async () => ({ ok: true as const }),
      deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
    };
    const fetchBinary = async (url: string) => ({
      statusCode: 200,
      finalUrl: url,
      contentType: "image/png",
      bytes: makePng(
        url.includes("chain-1") ? 0x11 : url.includes("chain-2") ? 0x22 : 0x33,
      ),
    });

    const pass1 = await executeRehostSnapshotMedia(
      { spaceId, documentId, snapshotId },
      {
        spaceDb,
        storage,
        fetchBinary,
        maxCandidates: 2,
        jobTransport: transport,
      },
    );
    expect(pass1.status).toBe("partial");
    expect(transport.runs).toHaveLength(1);
    const queued = transport.runs[0];
    expect(queued?.taskId).toBe("document.rehost_media");
    const nextClaimToken = queued?.payload.claimToken;
    expect(typeof nextClaimToken).toBe("string");

    const pass2 = await executeRehostSnapshotMedia(
      {
        spaceId,
        documentId,
        snapshotId,
        ...(typeof nextClaimToken === "string"
          ? { claimToken: nextClaimToken }
          : {}),
      },
      {
        spaceDb,
        storage,
        fetchBinary,
        maxCandidates: 2,
        jobTransport: transport,
      },
    );
    expect(pass2.status).toBe("done");
    expect(transport.runs).toHaveLength(1);
  });

  test("follow-up claim from an older Snapshot never steals a newer Snapshot claim", async () => {
    const { spaceId } = await seedSpace();
    const documentId = randomUUID();
    const snapAId = randomUUID();
    const snapBId = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${documentId}::uuid, ${spaceId}::uuid, 'web', 'Snap Steal Guard', 'inbox', 'none')
    `;
    await spaceDb.client`
      insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at)
      values (${snapAId}::uuid, ${spaceId}::uuid, ${documentId}::uuid, '![A1](https://cdn.example/a1.png)\n\n![A2](https://cdn.example/a2.png)', null, 'defuddle', 'snap-a-hash', now() - interval '1 minute')
    `;

    const raw = new Uint8Array(16 * (1 + 16 * 3));
    raw.fill(0x55);
    for (let y = 0; y < 16; y += 1) raw[y * (1 + 16 * 3)] = 0;
    const idat = zlib.deflateSync(raw);
    const u32 = (n: number) => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const makePng = (fill: number) => {
      const r = new Uint8Array(16 * (1 + 16 * 3));
      r.fill(fill);
      for (let y = 0; y < 16; y += 1) r[y * (1 + 16 * 3)] = 0;
      const d = zlib.deflateSync(r);
      return new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...u32(13),
        ...asc("IHDR"),
        ...u32(16),
        ...u32(16),
        8,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        ...u32(d.byteLength),
        ...asc("IDAT"),
        ...d,
        0,
        0,
        0,
        0,
        ...u32(0),
        ...asc("IEND"),
        0,
        0,
        0,
        0,
      ]);
    };
    expect(idat.byteLength).toBeGreaterThan(0);

    const claimA = await claimSnapshotMediaRehost(spaceDb, {
      spaceId,
      documentId,
      snapshotId: snapAId,
    });
    expect(claimA.claimed).toBe(true);
    if (!claimA.claimed) return;

    let claimBToken = "";
    let txCount = 0;
    const interceptingDb = new Proxy(spaceDb.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            txCount += 1;
            if (txCount === 4) {
              await spaceDb.client`
                insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at)
                values (${snapBId}::uuid, ${spaceId}::uuid, ${documentId}::uuid, '![B1](https://cdn.example/b1.png)', null, 'defuddle', 'snap-b-hash', now())
              `;
              const claimB = await claimSnapshotMediaRehost(spaceDb, {
                spaceId,
                documentId,
                snapshotId: snapBId,
              });
              if (claimB.claimed) claimBToken = claimB.claimToken;
            }
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const interceptedSpaceDb: SpaceDb = { ...spaceDb, db: interceptingDb };

    const transport = createInMemoryJobTransport();
    const storage = {
      uploadObject: async () => ({ ok: true as const }),
      deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
    };

    const outA = await executeRehostSnapshotMedia(
      {
        spaceId,
        documentId,
        snapshotId: snapAId,
        claimToken: claimA.claimToken,
      },
      {
        spaceDb: interceptedSpaceDb,
        storage,
        maxCandidates: 1,
        jobTransport: transport,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: makePng(0x41),
        }),
      },
    );
    expect(outA.status).toBe("partial");
    expect(claimBToken.length).toBeGreaterThan(0);
    expect(transport.runs).toHaveLength(0);

    const outB = await executeRehostSnapshotMedia(
      { spaceId, documentId, snapshotId: snapBId, claimToken: claimBToken },
      {
        spaceDb,
        storage,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: makePng(0x42),
        }),
      },
    );
    expect(outB.status).toBe("done");
  });

  test("reverts unconfirmed follow-up claim and throws when follow-up enqueue fails so redelivery finishes remaining images", async () => {
    const { spaceId } = await seedSpace();
    const documentId = randomUUID();
    const snapshotId = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${documentId}::uuid, ${spaceId}::uuid, 'web', 'Queue Recovery Test', 'inbox', 'none')
    `;
    await spaceDb.client`
      insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
      values (
        ${snapshotId}::uuid,
        ${spaceId}::uuid,
        ${documentId}::uuid,
        '![Q1](https://cdn.example/q1.png)\n\n![Q2](https://cdn.example/q2.png)\n\n![Q3](https://cdn.example/q3.png)',
        null,
        'defuddle',
        'queue-recovery-hash'
      )
    `;

    const u32 = (n: number) => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const makePng = (fill: number) => {
      const r = new Uint8Array(16 * (1 + 16 * 3));
      r.fill(fill);
      for (let y = 0; y < 16; y += 1) r[y * (1 + 16 * 3)] = 0;
      const d = zlib.deflateSync(r);
      return new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...u32(13),
        ...asc("IHDR"),
        ...u32(16),
        ...u32(16),
        8,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        ...u32(d.byteLength),
        ...asc("IDAT"),
        ...d,
        0,
        0,
        0,
        0,
        ...u32(0),
        ...asc("IEND"),
        0,
        0,
        0,
        0,
      ]);
    };

    const claim1 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId,
      documentId,
      snapshotId,
    });
    expect(claim1.claimed).toBe(true);
    if (!claim1.claimed) return;

    const storage = {
      uploadObject: async () => ({ ok: true as const }),
      deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
    };
    const fetchBinary = async (url: string) => ({
      statusCode: 200,
      finalUrl: url,
      contentType: "image/png",
      bytes: makePng(
        url.includes("q1") ? 0x61 : url.includes("q2") ? 0x62 : 0x63,
      ),
    });

    await expect(
      executeRehostSnapshotMedia(
        { spaceId, documentId, snapshotId, claimToken: claim1.claimToken },
        {
          spaceDb,
          storage,
          fetchBinary,
          maxCandidates: 2,
          jobTransport: {
            trigger: async () => {
              throw new Error("Queue outage");
            },
          },
        },
      ),
    ).rejects.toThrow(/follow-up/i);

    const recoveredTransport = createInMemoryJobTransport();
    const retryOut = await executeRehostSnapshotMedia(
      { spaceId, documentId, snapshotId, claimToken: claim1.claimToken },
      {
        spaceDb,
        storage,
        fetchBinary,
        maxCandidates: 2,
        jobTransport: recoveredTransport,
      },
    );
    expect(retryOut.status).toBe("done");
    if (retryOut.status === "done") {
      expect(retryOut.rehostedCount).toBe(1);
    }
    expect(recoveredTransport.runs).toHaveLength(0);
  });

  test("recovers remaining images after follow-up claim DB failure and after dual enqueue+rollback failure", async () => {
    const u32 = (n: number) => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const asc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const makePng = (fill: number) => {
      const r = new Uint8Array(16 * (1 + 16 * 3));
      r.fill(fill);
      for (let y = 0; y < 16; y += 1) r[y * (1 + 16 * 3)] = 0;
      const d = zlib.deflateSync(r);
      return new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...u32(13),
        ...asc("IHDR"),
        ...u32(16),
        ...u32(16),
        8,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        ...u32(d.byteLength),
        ...asc("IDAT"),
        ...d,
        0,
        0,
        0,
        0,
        ...u32(0),
        ...asc("IEND"),
        0,
        0,
        0,
        0,
      ]);
    };
    const storage = {
      uploadObject: async () => ({ ok: true as const }),
      deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
    };

    const { spaceId: spaceId1 } = await seedSpace();
    const docId1 = randomUUID();
    const snapId1 = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${docId1}::uuid, ${spaceId1}::uuid, 'web', 'Follow-Up Claim Fail', 'inbox', 'none')
    `;
    await spaceDb.client`
      insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
      values (${snapId1}::uuid, ${spaceId1}::uuid, ${docId1}::uuid, '![R1](https://cdn.example/r1.png)\n\n![R2](https://cdn.example/r2.png)', null, 'defuddle', 'hash-r1')
    `;
    const claim1 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: spaceId1,
      documentId: docId1,
      snapshotId: snapId1,
    });
    expect(claim1.claimed).toBe(true);
    if (!claim1.claimed) return;

    let txCount1 = 0;
    const failClaimDb: SpaceDb = {
      ...spaceDb,
      db: new Proxy(spaceDb.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof target.transaction>) => {
              txCount1 += 1;
              if (txCount1 === 4) {
                throw new Error("Transient DB error during follow-up claim");
              }
              return target.transaction(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
    const fetch1 = async (url: string) => ({
      statusCode: 200,
      finalUrl: url,
      contentType: "image/png",
      bytes: makePng(url.includes("r1") ? 0x71 : 0x72),
    });

    await expect(
      executeRehostSnapshotMedia(
        {
          spaceId: spaceId1,
          documentId: docId1,
          snapshotId: snapId1,
          claimToken: claim1.claimToken,
        },
        {
          spaceDb: failClaimDb,
          storage,
          fetchBinary: fetch1,
          maxCandidates: 1,
          jobTransport: createInMemoryJobTransport(),
        },
      ),
    ).rejects.toThrow(/Transient DB error/i);

    const redeliver1 = await executeRehostSnapshotMedia(
      {
        spaceId: spaceId1,
        documentId: docId1,
        snapshotId: snapId1,
        claimToken: claim1.claimToken,
      },
      {
        spaceDb,
        storage,
        fetchBinary: fetch1,
        maxCandidates: 1,
        jobTransport: createInMemoryJobTransport(),
      },
    );
    expect(redeliver1.status).toBe("done");

    const { spaceId: spaceId2 } = await seedSpace();
    const docId2 = randomUUID();
    const snapId2 = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${docId2}::uuid, ${spaceId2}::uuid, 'web', 'Dual Outage', 'inbox', 'none')
    `;
    await spaceDb.client`
      insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
      values (${snapId2}::uuid, ${spaceId2}::uuid, ${docId2}::uuid, '![D1](https://cdn.example/d1.png)\n\n![D2](https://cdn.example/d2.png)', null, 'defuddle', 'hash-d1')
    `;
    const claim2 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: spaceId2,
      documentId: docId2,
      snapshotId: snapId2,
    });
    expect(claim2.claimed).toBe(true);
    if (!claim2.claimed) return;

    let txCount2 = 0;
    const failRollbackDb: SpaceDb = {
      ...spaceDb,
      db: new Proxy(spaceDb.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof target.transaction>) => {
              txCount2 += 1;
              if (txCount2 === 5) {
                throw new Error("Transient DB error during rollback");
              }
              return target.transaction(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
    const fetch2 = async (url: string) => ({
      statusCode: 200,
      finalUrl: url,
      contentType: "image/png",
      bytes: makePng(url.includes("d1") ? 0x73 : 0x74),
    });

    await expect(
      executeRehostSnapshotMedia(
        {
          spaceId: spaceId2,
          documentId: docId2,
          snapshotId: snapId2,
          claimToken: claim2.claimToken,
        },
        {
          spaceDb: failRollbackDb,
          storage,
          fetchBinary: fetch2,
          maxCandidates: 1,
          jobTransport: {
            trigger: async () => {
              throw new Error("Queue down");
            },
          },
        },
      ),
    ).rejects.toThrow(/follow-up/i);
    expect(txCount2).toBeGreaterThanOrEqual(5);

    const redeliver2 = await executeRehostSnapshotMedia(
      {
        spaceId: spaceId2,
        documentId: docId2,
        snapshotId: snapId2,
        claimToken: claim2.claimToken,
      },
      {
        spaceDb,
        storage,
        fetchBinary: fetch2,
        maxCandidates: 1,
        jobTransport: createInMemoryJobTransport(),
      },
    );
    expect(redeliver2.status).toBe("done");
    if (redeliver2.status === "done") {
      expect(redeliver2.rehostedCount).toBe(1);
    }
  });
});
