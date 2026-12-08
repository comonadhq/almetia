import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import zlib from "node:zlib";
import {
  bootSpaceDb,
  captureEvents,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  assertProjectionParity,
  formatMediaRef,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { and, eq, isNull, sql } from "drizzle-orm";
import { BlockedTarget, FetchFailed } from "./extract";
import {
  claimSnapshotMediaRehost,
  countExternalMediaCandidates,
  linkStagedEmbeddedMedia,
  markSnapshotMediaRehostDispatched,
  parseMediaRehostState,
  type RehostStorageClient,
  rehostEmbeddedAssets,
  rehostSnapshotMedia,
  rewriteMarkdownPreservingParity,
  stageEmbeddedMediaForBatch,
  verifyRehostImageBytes,
} from "./media-rehost";
import {
  type PersistedSnapshotMediaTarget,
  persistImportBatch,
} from "./persist";

const TEST_DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function makeRealPng(
  width: number,
  height: number,
  fillByte: number,
): Uint8Array {
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(height * rowBytes, fillByte);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0;
  }
  const idat = zlib.deflateSync(raw);
  const ihdr = Buffer.from([...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0]);
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(
      zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0,
      8 + data.length,
    );
    return out;
  };
  const buf = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function createInMemoryStorage(): {
  readonly client: RehostStorageClient;
  readonly objects: Map<
    string,
    { readonly bytes: Uint8Array; readonly mimeType: string }
  >;
  readonly deletedKeys: string[];
} {
  const objects = new Map<
    string,
    { readonly bytes: Uint8Array; readonly mimeType: string }
  >();
  const deletedKeys: string[] = [];
  return {
    objects,
    deletedKeys,
    client: {
      uploadObject: async (storageKey, bytes, mimeType) => {
        objects.set(storageKey, { bytes: new Uint8Array(bytes), mimeType });
        return { ok: true };
      },
      deleteObject: async (storageKey) => {
        deletedKeys.push(storageKey);
        const existed = objects.delete(storageKey);
        return { ok: true, alreadyAbsent: !existed };
      },
    },
  };
}

describe("B07 server-side Document Media rehost engine [criterion:B07-REHOST-1] [criterion:B07-PARITY-1] [criterion:B07-VALIDATE-1]", () => {
  let spaceDb: SpaceDb;
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];

  beforeAll(() => {
    spaceDb = bootSpaceDb({ connectionString: TEST_DB_URL, max: 4 });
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
    await spaceDb.close();
  });

  async function seedSpaceDocSnap(options?: {
    readonly markdown?: string;
    readonly sanitizedHtml?: string | null;
    readonly canonicalUrl?: string | null;
    readonly kind?: "web" | "video";
    readonly metadata?: Record<string, unknown>;
    readonly lapsed?: boolean;
  }) {
    const userId = randomUUID();
    createdUserIds.push(userId);
    const email = `b07-rehost-${userId.slice(0, 8)}@test.almetia.local`;
    await spaceDb.client`
      insert into auth.users (id, email, raw_user_meta_data, aud, role)
      values (${userId}::uuid, ${email}, '{}'::jsonb, 'authenticated', 'authenticated')
    `;
    const spaceRows = await spaceDb.client<{ readonly id: string }[]>`
      select id from public.spaces where owner_id = ${userId}::uuid limit 1
    `;
    const spaceId = spaceRows[0]?.id;
    if (spaceId === undefined) throw new Error("Expected Space");
    createdSpaceIds.push(spaceId);

    if (options?.lapsed === true) {
      await spaceDb.client`
        update public.spaces
        set plan = 'trial', trial_ends_at = now() - interval '2 days'
        where id = ${spaceId}::uuid
      `;
    }

    const docRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, fetch_status, metadata)
      values (
        ${spaceId}::uuid,
        ${options?.kind ?? "web"},
        'B07 Rehost Test Doc',
        ${options?.canonicalUrl ?? null},
        'ready',
        ${JSON.stringify(options?.metadata ?? {})}::jsonb
      )
      returning id
    `;
    const documentId = docRows[0]?.id;
    if (documentId === undefined) throw new Error("Expected Document");

    const markdown =
      options?.markdown ??
      "Intro paragraph.\n\n[![](https://cdn.example/hero.png)](https://cdn.example/full.png)\n\nClosing text.";
    const snapRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      )
      values (
        ${spaceId}::uuid,
        ${documentId}::uuid,
        ${markdown},
        ${options?.sanitizedHtml === undefined ? '<p>Intro</p><img src="https://cdn.example/hero.png" srcset="https://cdn.example/hero-2x.png 2x">' : options.sanitizedHtml},
        'defuddle',
        'initial-hash-1'
      )
      returning id
    `;
    const snapshotId = snapRows[0]?.id;
    if (snapshotId === undefined) throw new Error("Expected Snapshot");

    return { userId, spaceId, documentId, snapshotId };
  }

  test("verifyRehostImageBytes accepts real deflated PNG and rejects PNG with corrupt compressed IDAT stream", () => {
    const validPng = makeRealPng(4, 4, 0x42);
    expect(verifyRehostImageBytes(validPng)).toEqual({
      ok: true,
      mimeType: "image/png",
      width: 4,
      height: 4,
      byteSize: validPng.byteLength,
    });

    const corruptDeflateIdat = Buffer.from([
      0x78, 0x9c, 0x05, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01,
    ]);
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, 4, "ascii");
      data.copy(out, 8);
      out.writeUInt32BE(
        zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0,
        8 + data.length,
      );
      return out;
    };
    const corruptPng = new Uint8Array(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makeChunk(
          "IHDR",
          Buffer.from([...u32BE(2), ...u32BE(2), 8, 2, 0, 0, 0]),
        ),
        makeChunk("IDAT", corruptDeflateIdat),
        makeChunk("IEND", Buffer.alloc(0)),
      ]),
    );
    expect(verifyRehostImageBytes(corruptPng)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
  });

  test("rewriteMarkdownPreservingParity skips parenthesized URL that shifts UTF-16 offsets while rewriting safe sibling images [prop:b07-zero-drift-rewrite] [control:b07-parity-guard]", () => {
    const md = [
      "[![alt](https://a/(b))](https://x) tail",
      "[![](https://substackcdn.com/img.png)](https://substackcdn.com/full.png)",
    ].join("\n\n");
    const baseProj = projectMarkdownToReaderText(md);
    const tailOffsetBefore = baseProj.plainText.indexOf("tail");
    expect(tailOffsetBefore).toBeGreaterThan(0);

    const mediaA = formatMediaRef("11111111-1111-4111-8111-111111111111");
    const mediaB = formatMediaRef("22222222-2222-4222-8222-222222222222");
    const res = rewriteMarkdownPreservingParity(
      md,
      new Map([
        ["https://a/(b)", mediaA],
        ["https://substackcdn.com/img.png", mediaB],
      ]),
    );

    expect(res.paritySkipped).toEqual(["https://a/(b)"]);
    expect(res.applied.get("https://substackcdn.com/img.png")).toBe(mediaB);
    expect(res.markdown).toContain("[![alt](https://a/(b))](https://x) tail");
    expect(res.markdown).toContain(
      `[![](${mediaB})](https://substackcdn.com/full.png)`,
    );
    const nextProj = projectMarkdownToReaderText(res.markdown);
    expect(nextProj.plainText).toBe(baseProj.plainText);
    expect(nextProj.plainText.indexOf("tail")).toBe(tailOffsetBefore);
    expect(nextProj.blocks).toEqual(baseProj.blocks);
  });

  test("rewriteMarkdownPreservingParity batch fast-path records only rewritten URLs and preserves identical projection", () => {
    const md = [
      "![First](https://cdn.example.com/1.png)",
      "![Second](https://cdn.example.com/2.png)",
    ].join("\n\n");
    const media1 = formatMediaRef("11111111-1111-4111-8111-111111111111");
    const media2 = formatMediaRef("22222222-2222-4222-8222-222222222222");
    const mediaAbsent = formatMediaRef("33333333-3333-4333-8333-333333333333");

    const res = rewriteMarkdownPreservingParity(
      md,
      new Map([
        ["https://cdn.example.com/absent.png", mediaAbsent],
        ["https://cdn.example.com/1.png", media1],
        ["https://cdn.example.com/2.png", media2],
      ]),
    );

    expect(res.paritySkipped).toEqual([]);
    expect(Array.from(res.applied.entries())).toEqual([
      ["https://cdn.example.com/1.png", media1],
      ["https://cdn.example.com/2.png", media2],
    ]);
    expect(res.markdown).toBe(`![First](${media1})\n\n![Second](${media2})`);
    assertProjectionParity(
      projectMarkdownToReaderText(md),
      projectMarkdownToReaderText(res.markdown),
    );
  });

  test("rehosts images atomically, deduplicates Space-wide, scrubs sanitizedHtml hotlinks, rejects SVG/1px/404, and links YouTube thumbnails Document-wide [prop:b07-extract-rehost-safety] [control:b07-rehost-engine]", async () => {
    const pngHero = makeRealPng(40, 30, 0x11);
    const png1x1 = makeRealPng(1, 1, 0x22);
    const svgBytes = new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    );
    const storage = createInMemoryStorage();

    const md1 = [
      "Intro paragraph.",
      "[![](https://cdn.example/hero.png)](https://cdn.example/full.png)",
      "![pixel](https://cdn.example/pixel.png)",
      "![vector](https://cdn.example/logo.svg)",
      "![missing](https://cdn.example/404.png)",
      "Closing text.",
    ].join("\n\n");
    const doc1 = await seedSpaceDocSnap({
      markdown: md1,
      sanitizedHtml:
        '<p>Intro</p><img src="https://cdn.example/hero.png" srcset="https://cdn.example/hero-2x.png 2x"><img src="https://cdn.example/404.png">',
    });

    const fetchBinary = async (url: string) => {
      if (
        url === "https://cdn.example/hero.png" ||
        url === "https://cdn.example/hero-copy.png"
      ) {
        return {
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: pngHero,
        };
      }
      if (url === "https://cdn.example/pixel.png") {
        return {
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png1x1,
        };
      }
      if (url === "https://cdn.example/logo.svg") {
        return {
          statusCode: 200,
          finalUrl: url,
          contentType: "image/svg+xml",
          bytes: svgBytes,
        };
      }
      if (url === "https://cdn.example/404.png") {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      }
      throw new BlockedTarget({
        url,
        code: "blocked_target",
        reason: "Blocked",
      });
    };

    const claim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc1.spaceId,
      documentId: doc1.documentId,
      snapshotId: doc1.snapshotId,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    const reused = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc1.spaceId,
      documentId: doc1.documentId,
      snapshotId: doc1.snapshotId,
    });
    expect(reused).toMatchObject({
      claimed: true,
      reusedPendingDispatch: true,
      claimToken: claim.claimToken,
    });

    await markSnapshotMediaRehostDispatched(spaceDb, {
      spaceId: doc1.spaceId,
      documentId: doc1.documentId,
      claimToken: claim.claimToken,
    });

    const racing = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc1.spaceId,
      documentId: doc1.documentId,
      snapshotId: doc1.snapshotId,
    });
    expect(racing).toMatchObject({ claimed: false, reason: "in_flight" });

    const out1 = await rehostSnapshotMedia(
      {
        spaceId: doc1.spaceId,
        documentId: doc1.documentId,
        snapshotId: doc1.snapshotId,
        claimToken: claim.claimToken,
      },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(out1.status).toBe("done");
    if (out1.status !== "done") return;
    expect(out1.rehostedCount).toBe(1);
    expect(out1.skippedCount).toBe(3);

    const mediaRows = await spaceDb.db
      .select()
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, doc1.spaceId),
          isNull(documentMedia.deletedAt),
        ),
      );
    expect(mediaRows).toHaveLength(1);
    const canonicalId = mediaRows[0]?.id;
    if (canonicalId === undefined) throw new Error("Expected media row");
    expect(mediaRows[0]?.origin).toBe("rehost");
    expect(mediaRows[0]?.status).toBe("ready");
    expect(storage.objects.size).toBe(1);

    const snapAfter = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc1.snapshotId));
    const snap = snapAfter[0];
    if (snap === undefined) throw new Error("Expected updated snapshot");
    expect(snap.markdownContent).toContain(
      `[![](${formatMediaRef(canonicalId)})](https://cdn.example/full.png)`,
    );
    expect(projectMarkdownToReaderText(snap.markdownContent).plainText).toBe(
      projectMarkdownToReaderText(md1).plainText,
    );
    expect(snap.sanitizedHtml).toContain(`data-almetia-media="${canonicalId}"`);
    expect(snap.sanitizedHtml).not.toContain(
      'src="https://cdn.example/hero.png"',
    );
    expect(snap.sanitizedHtml).not.toContain(
      'src="https://cdn.example/404.png"',
    );
    expect(snap.sanitizedHtml).not.toContain("srcset=");

    const doc2Rows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title, fetch_status)
      values (${doc1.spaceId}::uuid, 'web', 'Second Dedup Doc', 'ready')
      returning id
    `;
    const doc2Id = doc2Rows[0]?.id;
    if (doc2Id === undefined) throw new Error("Expected second doc");
    const snap2Rows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
      values (${doc1.spaceId}::uuid, ${doc2Id}::uuid, '![dup](https://cdn.example/hero-copy.png)', 'defuddle', 'h2')
      returning id
    `;
    const snap2Id = snap2Rows[0]?.id;
    if (snap2Id === undefined) throw new Error("Expected second snap");

    const out2 = await rehostSnapshotMedia(
      { spaceId: doc1.spaceId, documentId: doc2Id, snapshotId: snap2Id },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(out2.status).toBe("done");
    if (out2.status !== "done") return;
    expect(out2.deduplicatedCount).toBe(1);
    expect(storage.objects.size).toBe(1);

    const links = await spaceDb.db
      .select()
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.mediaId, canonicalId));
    expect(links).toHaveLength(2);

    const ytDoc = await seedSpaceDocSnap({
      kind: "video",
      markdown: "YouTube video summary without Markdown image.",
      sanitizedHtml: "<p>YouTube video summary.</p>",
      metadata: {
        provider: "youtube",
        thumbnailUrl: "https://cdn.example/hero.png",
      },
    });
    const ytOut = await rehostSnapshotMedia(
      {
        spaceId: ytDoc.spaceId,
        documentId: ytDoc.documentId,
        snapshotId: ytDoc.snapshotId,
      },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(ytOut.status).toBe("done");
    const ytLinks = await spaceDb.db
      .select()
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.documentId, ytDoc.documentId));
    expect(ytLinks).toHaveLength(1);
    expect(ytLinks[0]?.snapshotId).toBeNull();
    const ytDocRow = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, ytDoc.documentId));
    expect(ytDocRow[0]?.metadata).toMatchObject({
      thumbnailMediaId: ytLinks[0]?.mediaId,
    });
  });

  test("rejects lapsed Spaces, fences stale claims, retires pending media on CAS loss, and enqueues purge on Space delete [prop:b07-media-storage-safety] [control:b07-rehost-safety]", async () => {
    const lapsed = await seedSpaceDocSnap({ lapsed: true });
    const lapsedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: lapsed.spaceId,
      documentId: lapsed.documentId,
      snapshotId: lapsed.snapshotId,
    });
    expect(lapsedClaim).toEqual({
      claimed: false,
      reason: "space_not_entitled",
    });

    const png = makeRealPng(24, 24, 0x33);
    const storage = createInMemoryStorage();
    const casDoc = await seedSpaceDocSnap();
    const claimA = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: casDoc.spaceId,
      documentId: casDoc.documentId,
      snapshotId: casDoc.snapshotId,
    });
    expect(claimA.claimed).toBe(true);
    if (!claimA.claimed) return;

    const casOutcome = await rehostSnapshotMedia(
      {
        spaceId: casDoc.spaceId,
        documentId: casDoc.documentId,
        snapshotId: casDoc.snapshotId,
        claimToken: claimA.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => {
          await spaceDb.client`
            update public.document_snapshots
            set content_hash = 'mutated-concurrently'
            where id = ${casDoc.snapshotId}::uuid
          `;
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );
    expect(casOutcome).toEqual({
      status: "cas_conflict",
      snapshotId: casDoc.snapshotId,
    });

    const retiredRows = await spaceDb.client<
      {
        readonly retirement_reason: string | null;
        readonly status: string;
      }[]
    >`
      select retirement_reason, status
      from public.document_media
      where space_id = ${casDoc.spaceId}::uuid
    `;
    expect(Array.from(retiredRows)).toEqual([
      { retirement_reason: "rejected", status: "pending" },
    ]);

    const purgeRows = await spaceDb.client<
      {
        readonly reason: string;
        readonly recheck_after: Date | null;
      }[]
    >`
      select reason, recheck_after
      from private.document_media_purge_queue
      where space_id = ${casDoc.spaceId}::uuid
    `;
    expect(purgeRows).toHaveLength(1);
    expect(purgeRows[0]?.reason).toBe("rejected");
    expect(purgeRows[0]?.recheck_after).not.toBeNull();

    const delDoc = await seedSpaceDocSnap();
    const delOutcome = await rehostSnapshotMedia(
      {
        spaceId: delDoc.spaceId,
        documentId: delDoc.documentId,
        snapshotId: delDoc.snapshotId,
      },
      {
        spaceDb,
        storage: {
          uploadObject: async (key, bytes, mime) => {
            const res = await storage.client.uploadObject(key, bytes, mime);
            await spaceDb.client`delete from auth.users where id = ${delDoc.userId}::uuid`;
            return res;
          },
          deleteObject: storage.client.deleteObject,
        },
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );
    expect(delOutcome).toEqual({
      status: "space_not_found",
      snapshotId: delDoc.snapshotId,
    });
    const spaceDelPurges = await spaceDb.client<{ readonly reason: string }[]>`
      select reason from private.document_media_purge_queue where space_id = ${delDoc.spaceId}::uuid
    `;
    expect(spaceDelPurges.length).toBeGreaterThanOrEqual(1);
    expect(storage.deletedKeys.length).toBeGreaterThanOrEqual(1);
  });

  test("enforces per-run candidate, byte, and deadline caps and stores embedded EPUB/CID assets cleanly", async () => {
    const png1 = makeRealPng(32, 32, 0x51);
    const png2 = makeRealPng(32, 32, 0x52);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown:
        "![a](https://cdn.example/1.png)\n\n![b](https://cdn.example/2.png)",
    });

    const capped = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        maxCandidates: 1,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.endsWith("1.png") ? png1 : png2,
        }),
      },
    );
    expect(capped.status).toBe("partial");
    if (capped.status !== "partial") return;
    expect(capped.rehostedCount).toBe(1);

    const docMetaRows = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    const rehostState = parseMediaRehostState(docMetaRows[0]?.metadata);
    expect(rehostState?.status).toBe("partial");
    expect(rehostState?.retryCount).toBe(0);

    const embedded = await rehostEmbeddedAssets(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        assets: [
          { placeholderUri: "almetia-epub-asset:Images/fig1.png", bytes: png2 },
          {
            placeholderUri: "almetia-epub-asset:Images/bad.svg",
            bytes: new TextEncoder().encode("<svg></svg>"),
          },
        ],
      },
      { spaceDb, storage: storage.client },
    );
    expect(embedded.skippedCount).toBe(1);
    expect(embedded.mediaIds).toHaveLength(1);
    expect(embedded.rewrites.get("almetia-epub-asset:Images/fig1.png")).toBe(
      formatMediaRef(embedded.mediaIds[0] ?? ""),
    );
  });

  test("rejects delayed Snapshot A jobs at both load and publish when Document claim slot holds Snapshot B", async () => {
    const png = makeRealPng(24, 24, 0x55);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "![a](https://cdn.example/a.png)",
    });

    const claimA = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claimA.claimed).toBe(true);
    if (!claimA.claimed) return;

    const [snapB] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        markdownContent: "![b](https://cdn.example/b.png)",
        sanitizedHtml: "<p>b</p>",
        contentHash: "hash-snap-b",
        extractedWith: "defuddle",
        capturedAt: new Date(Date.now() + 1_000),
      })
      .returning({ id: documentSnapshots.id });
    if (snapB === undefined) throw new Error("Expected snapB");

    const claimB = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: snapB.id,
    });
    expect(claimB.claimed).toBe(true);
    if (!claimB.claimed) return;

    const staleAtLoad = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claimA.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );
    expect(staleAtLoad).toEqual({
      status: "stale_claim",
      snapshotId: doc.snapshotId,
    });

    const [docAfterLoad] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(parseMediaRehostState(docAfterLoad?.metadata)?.snapshotId).toBe(
      snapB.id,
    );
    expect(parseMediaRehostState(docAfterLoad?.metadata)?.claimToken).toBe(
      claimB.claimToken,
    );

    const claimB2 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: snapB.id,
      force: true,
    });
    expect(claimB2.claimed).toBe(true);
    if (!claimB2.claimed) return;

    let snapCId = "";
    const staleAtPublish = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: snapB.id,
        claimToken: claimB2.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => {
          const [snapC] = await spaceDb.db
            .insert(documentSnapshots)
            .values({
              spaceId: doc.spaceId,
              documentId: doc.documentId,
              markdownContent: "![c](https://cdn.example/c.png)",
              sanitizedHtml: "<p>c</p>",
              contentHash: "hash-snap-c",
              extractedWith: "defuddle",
              capturedAt: new Date(Date.now() + 2_000),
            })
            .returning({ id: documentSnapshots.id });
          if (snapC === undefined) throw new Error("Expected snapC");
          snapCId = snapC.id;
          const midClaimC = await claimSnapshotMediaRehost(spaceDb, {
            spaceId: doc.spaceId,
            documentId: doc.documentId,
            snapshotId: snapC.id,
            force: true,
          });
          expect(midClaimC.claimed).toBe(true);
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );
    expect(staleAtPublish).toEqual({
      status: "stale_claim",
      snapshotId: snapB.id,
    });

    const [docAfterPublish] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(parseMediaRehostState(docAfterPublish?.metadata)?.snapshotId).toBe(
      snapCId,
    );
  });

  test("rejects PNG payloads with truncated scanlines or invalid filter bytes and validates Adam7 interlaced PNGs", () => {
    const buildPngWithRawIdat = (
      width: number,
      height: number,
      colorType: number,
      interlace: number,
      rawScanlines: Buffer,
    ): Uint8Array => {
      const u32 = (n: number) => [
        (n >>> 24) & 0xff,
        (n >>> 16) & 0xff,
        (n >>> 8) & 0xff,
        n & 0xff,
      ];
      const ihdr = Buffer.from([
        ...u32(width),
        ...u32(height),
        8,
        colorType,
        0,
        0,
        interlace,
      ]);
      const idat = zlib.deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const out = Buffer.alloc(12 + data.length);
        out.writeUInt32BE(data.length, 0);
        out.write(type, 4, 4, "ascii");
        data.copy(out, 8);
        out.writeUInt32BE(
          zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0,
          8 + data.length,
        );
        return out;
      };
      const buf = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    };

    const truncatedPng = buildPngWithRawIdat(2, 2, 2, 0, Buffer.from([0x00]));
    expect(verifyRehostImageBytes(truncatedPng).ok).toBe(false);

    const badFilter = Buffer.alloc(2 * (1 + 2 * 3), 0);
    badFilter[0] = 5;
    expect(
      verifyRehostImageBytes(buildPngWithRawIdat(2, 2, 2, 0, badFilter)).ok,
    ).toBe(false);

    const adam7Passes = [
      [0, 0, 8, 8],
      [4, 0, 8, 8],
      [0, 4, 4, 8],
      [2, 0, 4, 4],
      [0, 2, 2, 4],
      [1, 0, 2, 2],
      [0, 1, 1, 2],
    ] as const;
    let expectedAdam7Bytes = 0;
    for (const [x0, y0, xs, ys] of adam7Passes) {
      const pw = Math.floor((3 - x0 + xs - 1) / xs);
      const ph = Math.floor((3 - y0 + ys - 1) / ys);
      if (pw > 0 && ph > 0) {
        expectedAdam7Bytes += ph * (1 + pw * 4);
      }
    }
    const validAdam7 = buildPngWithRawIdat(
      3,
      3,
      6,
      1,
      Buffer.alloc(expectedAdam7Bytes, 0),
    );
    expect(verifyRehostImageBytes(validAdam7).ok).toBe(true);
    const shortAdam7 = buildPngWithRawIdat(
      3,
      3,
      6,
      1,
      Buffer.alloc(expectedAdam7Bytes - 1, 0),
    );
    expect(verifyRehostImageBytes(shortAdam7).ok).toBe(false);
  });

  test("persists over 50 terminal skips across runs and does not charge retryCount for clean deferred batches", async () => {
    const png = makeRealPng(16, 16, 0x77);
    const storage = createInMemoryStorage();

    const deadUrls = Array.from(
      { length: 55 },
      (_, i) => `https://cdn.example/dead-${String(i)}.png`,
    );
    const doc55 = await seedSpaceDocSnap({
      markdown: deadUrls.map((u, i) => `![d${String(i)}](${u})`).join("\n\n"),
      sanitizedHtml: null,
    });
    const fetchCalls: string[] = [];
    const fetchDead = async (url: string) => {
      fetchCalls.push(url);
      throw new FetchFailed({
        url,
        code: "http_error",
        reason: "HTTP 404",
        retryable: false,
      });
    };

    const run1 = await rehostSnapshotMedia(
      {
        spaceId: doc55.spaceId,
        documentId: doc55.documentId,
        snapshotId: doc55.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        maxCandidates: 55,
        fetchBinary: fetchDead,
      },
    );
    expect(run1.status).toBe("done");
    expect(fetchCalls).toHaveLength(55);

    fetchCalls.length = 0;
    const run2 = await rehostSnapshotMedia(
      {
        spaceId: doc55.spaceId,
        documentId: doc55.documentId,
        snapshotId: doc55.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        maxCandidates: 55,
        fetchBinary: fetchDead,
      },
    );
    expect(run2.status).toBe("noop");
    expect(fetchCalls).toHaveLength(0);

    const docDeferred = await seedSpaceDocSnap({
      markdown: [1, 2, 3, 4]
        .map(
          (n) =>
            `![img${String(n)}](https://cdn.example/batch-${String(n)}.png)`,
        )
        .join("\n\n"),
      sanitizedHtml: null,
    });
    for (let step = 0; step < 4; step += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: docDeferred.spaceId,
        documentId: docDeferred.documentId,
        snapshotId: docDeferred.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: docDeferred.spaceId,
          documentId: docDeferred.documentId,
          snapshotId: docDeferred.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          maxCandidates: 1,
          fetchBinary: async (url) => ({
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: makeRealPng(16, 16, 0x10 + step),
          }),
        },
      );
      expect(out.status).toBe(step < 3 ? "partial" : "done");
    }
    expect(png.byteLength).toBeGreaterThan(0);
  });

  test("enforces shared streaming byte budget before fetch and propagates remaining deadline to uploadObject", async () => {
    const png = makeRealPng(20, 20, 0x42);
    const seenMaxBytes: number[] = [];
    const seenUploadTimeouts: number[] = [];
    const doc = await seedSpaceDocSnap({
      markdown:
        "![a](https://cdn.example/first.png)\n\n![b](https://cdn.example/second.png)\n\n![c](https://cdn.example/third.png)",
    });

    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        maxTotalBytes: png.byteLength + 10,
        concurrency: 1,
        deadlineMs: 5_000,
        storage: {
          uploadObject: async (_key, _bytes, _mime, opts) => {
            if (opts?.timeoutMs !== undefined) {
              seenUploadTimeouts.push(opts.timeoutMs);
            }
            return { ok: true };
          },
          deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
        },
        fetchBinary: async (url, opts) => {
          seenMaxBytes.push(opts?.maxBytes ?? -1);
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );

    expect(out.status).toBe("partial");
    expect(seenMaxBytes).toEqual([png.byteLength + 10, 10]);
    expect(seenUploadTimeouts).toHaveLength(1);
    expect(seenUploadTimeouts[0]).toBeGreaterThan(0);
    expect(seenUploadTimeouts[0]).toBeLessThanOrEqual(5_000);
  });

  test("stages embedded media by content hash before Snapshot birth, clears placeholders in markdown and html, fences linking, and retires pending rows on storage failure", async () => {
    const pngA = makeRealPng(10, 10, 0x11);
    const pngB = makeRealPng(10, 10, 0x22);
    const seed = await seedSpaceDocSnap({ markdown: "Seed doc" });
    const failingStorage: RehostStorageClient = {
      uploadObject: async () => ({
        ok: false,
        message: "simulated storage 503",
      }),
      deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
    };

    const failedStage = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        {
          placeholderUri: "almetia-epub-asset:OEBPS/images/cover.png",
          bytes: pngA,
        },
      ],
      storage: failingStorage,
    });
    expect(failedStage.kind).toBe("storage_error");
    const remainingPending = await spaceDb.db
      .select({ id: documentMedia.id })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, seed.spaceId),
          eq(documentMedia.status, "pending"),
          isNull(documentMedia.deletedAt),
        ),
      );
    expect(remainingPending).toHaveLength(0);

    const storage = createInMemoryStorage();
    const stagedOutcome = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        {
          placeholderUri: "almetia-epub-asset:OEBPS/images/cover.png",
          bytes: pngA,
        },
        {
          placeholderUri: "almetia-epub-asset:OEBPS/images/cover.png",
          bytes: pngB,
        },
        {
          placeholderUri: "almetia-cid:bad@example",
          bytes: new Uint8Array([1, 2, 3]),
        },
      ],
      storage: storage.client,
    });
    expect(stagedOutcome.kind).toBe("ok");
    if (stagedOutcome.kind !== "ok") return;
    expect(stagedOutcome.staged.uploadedCount).toBe(2);
    expect(stagedOutcome.staged.skippedCount).toBe(1);

    const targets: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(
          tx,
          seed.spaceId,
          {
            sourceKind: "newsletter",
            sourceName: "Embedded Test",
            documents: [
              {
                kind: "book",
                title: "EPUB A",
                author: null,
                canonicalUrl: null,
                asin: null,
                externalId: "epub-a",
                readingStatus: "inbox",
                brainStatus: "none",
                contentFormat: "text",
                htmlContent:
                  "Intro ![Cover A](almetia-epub-asset:OEBPS/images/cover.png) ![Bad Alt](almetia-cid:bad@example)",
                embeddedMedia: [
                  {
                    placeholderUri: "almetia-epub-asset:OEBPS/images/cover.png",
                    bytes: pngA,
                  },
                  {
                    placeholderUri: "almetia-cid:bad@example",
                    bytes: new Uint8Array([1, 2, 3]),
                  },
                ],
                tags: [],
                highlights: [],
              },
              {
                kind: "book",
                title: "EPUB B",
                author: null,
                canonicalUrl: null,
                asin: null,
                externalId: "epub-b",
                readingStatus: "inbox",
                brainStatus: "none",
                contentFormat: "text",
                htmlContent:
                  "Second ![Cover B](almetia-epub-asset:OEBPS/images/cover.png)",
                embeddedMedia: [
                  {
                    placeholderUri: "almetia-epub-asset:OEBPS/images/cover.png",
                    bytes: pngB,
                  },
                ],
                tags: [],
                highlights: [],
              },
            ],
          },
          {
            stagedEmbeddedMedia: stagedOutcome.staged,
            onSnapshotCreated: (target) => {
              targets.push(target);
            },
          },
        ),
    );

    expect(targets).toHaveLength(2);
    const idA = targets[0]?.stagedMediaIds?.[0];
    const idB = targets[1]?.stagedMediaIds?.[0];
    expect(idA).toBeDefined();
    expect(idB).toBeDefined();
    expect(idA).not.toBe(idB);

    for (const target of targets) {
      const [snap] = await spaceDb.db
        .select({
          markdownContent: documentSnapshots.markdownContent,
          sanitizedHtml: documentSnapshots.sanitizedHtml,
        })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.id, target.snapshotId));
      expect(snap?.markdownContent).not.toContain("almetia-epub-asset:");
      expect(snap?.markdownContent).not.toContain("almetia-cid:");
      expect(snap?.sanitizedHtml ?? "").not.toContain("almetia-epub-asset:");
      expect(snap?.sanitizedHtml ?? "").not.toContain("almetia-cid:");
    }
    const [snapA] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, targets[0]?.snapshotId ?? ""));
    expect(snapA?.markdownContent).toContain("Bad Alt");

    const atomicLinks = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.spaceId, seed.spaceId));
    expect(atomicLinks).toHaveLength(2);
    const atomicMediaRows = await spaceDb.db
      .select({ id: documentMedia.id, expiresAt: documentMedia.expiresAt })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, seed.spaceId),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
        ),
      );
    expect(atomicMediaRows).toHaveLength(2);
    expect(atomicMediaRows.every((row) => row.expiresAt === null)).toBe(true);

    const pngExpired = makeRealPng(10, 10, 0x33);
    const expiredStage = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:gone@example", bytes: pngExpired },
      ],
      storage: storage.client,
    });
    expect(expiredStage.kind).toBe("ok");
    if (expiredStage.kind !== "ok") return;
    await spaceDb.client`
      select private.expire_stale_document_media(100, now() + interval '25 hours')
    `;
    let rollbackFailed = false;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: seed.userId, role: "authenticated" },
        (tx) =>
          persistImportBatch(
            tx,
            seed.spaceId,
            {
              sourceKind: "newsletter",
              sourceName: "Rollback Test",
              documents: [
                {
                  kind: "newsletter",
                  title: "Must Roll Back",
                  author: null,
                  canonicalUrl: null,
                  asin: null,
                  externalId: "rollback-expired-1",
                  readingStatus: "inbox",
                  brainStatus: "none",
                  contentFormat: "text",
                  htmlContent: "Body ![Gone](almetia-cid:gone@example)",
                  embeddedMedia: [
                    {
                      placeholderUri: "almetia-cid:gone@example",
                      bytes: pngExpired,
                    },
                  ],
                  tags: [],
                  highlights: [],
                },
              ],
            },
            { stagedEmbeddedMedia: expiredStage.staged },
          ),
      );
    } catch {
      rollbackFailed = true;
    }
    expect(rollbackFailed).toBe(true);
    const rolledBackDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, seed.spaceId),
          eq(documents.externalId, "rollback-expired-1"),
        ),
      );
    expect(rolledBackDocs).toHaveLength(0);

    const claimToken = randomUUID();
    const [capture] = await spaceDb.db
      .insert(captureEvents)
      .values({
        spaceId: seed.spaceId,
        provider: "email",
        idempotencyKey: `email:${randomUUID()}`,
        payloadDigest: `digest:${randomUUID()}`,
        payload: {},
        state: "processing",
        claimToken,
      })
      .returning({ id: captureEvents.id });
    if (capture === undefined) throw new Error("Expected capture row");

    const fenced = await linkStagedEmbeddedMedia(spaceDb, {
      spaceId: seed.spaceId,
      links: targets.map((t) => ({
        documentId: t.documentId,
        snapshotId: t.snapshotId,
        mediaIds: t.stagedMediaIds ?? [],
      })),
      captureFence: { eventId: capture.id, claimToken: randomUUID() },
    });
    expect(fenced.kind).toBe("fenced_out");

    const linked = await linkStagedEmbeddedMedia(spaceDb, {
      spaceId: seed.spaceId,
      links: targets.map((t) => ({
        documentId: t.documentId,
        snapshotId: t.snapshotId,
        mediaIds: t.stagedMediaIds ?? [],
      })),
      captureFence: { eventId: capture.id, claimToken },
    });
    expect(linked).toEqual({ kind: "ok", linkedCount: 2 });
  });

  test("rehosts legacy HTML-only Snapshots with raw img src tags even when markdownContent has no Markdown image syntax", async () => {
    const png = makeRealPng(12, 12, 0x55);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "Legacy article prose with no markdown image syntax.",
      sanitizedHtml:
        '<article><p>Legacy article prose.</p><p><img src="https://cdn.example/legacy-only.png" alt="Legacy Diagram"></p></article>',
    });

    expect(
      countExternalMediaCandidates({
        documentKind: "web",
        documentMetadata: {},
        markdownContent: "Legacy article prose with no markdown image syntax.",
        sanitizedHtml:
          '<article><p>Legacy article prose.</p><p><img src="https://cdn.example/legacy-only.png" alt="Legacy Diagram"></p></article>',
      }),
    ).toBe(1);

    const claim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    const result = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );
    expect(result.status).toBe("done");
    if (result.status !== "done") return;
    expect(result.rehostedCount).toBe(1);

    const [snapAfter] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapAfter?.markdownContent).toBe(
      "Legacy article prose with no markdown image syntax.",
    );
    expect(snapAfter?.sanitizedHtml).not.toContain("https://cdn.example/");
    expect(snapAfter?.sanitizedHtml).toMatch(/data-almetia-media="[0-9a-f-]+"/);

    const links = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.snapshotId, doc.snapshotId));
    expect(links).toHaveLength(1);
  });

  test("terminates rehosting as done when Document reaches MAX_MEDIA_PER_DOCUMENT so backfill does not loop", async () => {
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown:
        "![Over 1](https://cdn.example/over-cap-1.png)\n\n![Over 2](https://cdn.example/over-cap-2.png)",
      sanitizedHtml: null,
    });

    const mediaValues = Array.from({ length: 200 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: doc.spaceId,
        storageKey: `${doc.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 16,
        height: 16,
        contentHash: `${String(i + 1).padStart(64, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(mediaValues);
    await spaceDb.db.insert(documentMediaLinks).values(
      mediaValues.map((m) => ({
        spaceId: doc.spaceId,
        mediaId: m.id,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      })),
    );

    const overCapPng = makeRealPng(12, 12, 0xc9);
    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: overCapPng,
        }),
      },
    );
    expect(storage.objects.size).toBe(0);
    expect(out.status).toBe("done");
    if (out.status === "done") {
      expect(out.rehostedCount).toBe(0);
      expect(out.skippedCount).toBe(2);
    }

    const nextClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(nextClaim).toEqual({ claimed: false, reason: "already_done" });
  });

  test("retries body_too_large failures caused by reduced per-run byte budget instead of permanently skipping them", async () => {
    const png1 = makeRealPng(16, 16, 0x31);
    const png2 = makeRealPng(16, 16, 0x32);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown:
        "![One](https://cdn.example/budget-1.png)\n\n![Two](https://cdn.example/budget-2.png)",
      sanitizedHtml: null,
    });

    const run1 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        maxTotalBytes: png1.byteLength + 10,
        concurrency: 1,
        fetchBinary: async (url, opts) => {
          const bytes = url.endsWith("budget-1.png") ? png1 : png2;
          if ((opts?.maxBytes ?? Number.POSITIVE_INFINITY) < bytes.byteLength) {
            throw new FetchFailed({
              url,
              code: "body_too_large",
              reason: "Content-Length exceeds per-run remaining bytes",
              retryable: false,
            });
          }
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes,
          };
        },
      },
    );
    expect(run1.status).toBe("partial");
    if (run1.status !== "partial") return;
    expect(run1.rehostedCount).toBe(1);
    expect(run1.skippedCount).toBe(0);
    expect(run1.transientFailureCount).toBe(0);
    expect(run1.deferredCount).toBe(1);

    const claim2 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim2.claimed).toBe(true);
    if (!claim2.claimed) return;

    const run2 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim2.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png2,
        }),
      },
    );
    expect(run2.status).toBe("done");
    if (run2.status === "done") {
      expect(run2.rehostedCount).toBe(1);
    }
  });

  test("repairs expired unattached staged media refs on retry after 24h expiry without altering unrelated matched Snapshots", async () => {
    const pngA = makeRealPng(12, 12, 0x61);
    const pngOther = makeRealPng(12, 12, 0x62);
    const storage = createInMemoryStorage();
    const seed = await seedSpaceDocSnap({
      markdown: "Seed",
      sanitizedHtml: null,
    });

    const stage1 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        {
          placeholderUri: "almetia-cid:expired@example",
          bytes: pngA,
        },
      ],
      storage: storage.client,
    });
    expect(stage1.kind).toBe("ok");
    if (stage1.kind !== "ok") return;

    const batch = {
      sourceKind: "newsletter" as const,
      sourceName: "Retry Mail",
      documents: [
        {
          kind: "newsletter" as const,
          title: "Delayed Retry Issue",
          author: null,
          canonicalUrl: null,
          asin: null,
          externalId: "delayed-retry-cid-1",
          readingStatus: "inbox" as const,
          brainStatus: "none" as const,
          contentFormat: "text" as const,
          htmlContent:
            "Header paragraph.\n\n![Chart](almetia-cid:expired@example)\n\nFooter paragraph.",
          embeddedMedia: [
            {
              placeholderUri: "almetia-cid:expired@example",
              bytes: pngA,
            },
          ],
          tags: [],
          highlights: [],
        },
      ],
    };

    const targets1: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage1.staged,
          onSnapshotCreated: (t) => targets1.push(t),
        }),
    );
    expect(targets1).toHaveLength(1);
    const oldMediaId = targets1[0]?.stagedMediaIds?.[0];
    const snapId = targets1[0]?.snapshotId ?? "";
    expect(oldMediaId).toBeDefined();

    await spaceDb.db
      .delete(documentMediaLinks)
      .where(eq(documentMediaLinks.mediaId, oldMediaId ?? ""));
    await spaceDb.client`
      select private.expire_stale_document_media(100, now() + interval '25 hours')
    `;

    const stage2 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        {
          placeholderUri: "almetia-cid:expired@example",
          bytes: pngA,
        },
      ],
      storage: storage.client,
    });
    expect(stage2.kind).toBe("ok");
    if (stage2.kind !== "ok") return;
    const newMediaId = Array.from(
      stage2.staged.mediaIdByContentHash.values(),
    )[0];
    expect(newMediaId).toBeDefined();
    expect(newMediaId).not.toBe(oldMediaId);

    const targets2: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage2.staged,
          onSnapshotCreated: (t) => targets2.push(t),
        }),
    );
    expect(targets2).toHaveLength(1);
    expect(targets2[0]?.stagedMediaIds).toEqual([newMediaId ?? ""]);

    const [repairedSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapId));
    expect(repairedSnap?.markdownContent).toContain(
      formatMediaRef(newMediaId ?? ""),
    );
    expect(repairedSnap?.markdownContent).not.toContain(
      formatMediaRef(oldMediaId ?? ""),
    );
    expect(repairedSnap?.sanitizedHtml ?? "").toContain(
      formatMediaRef(newMediaId ?? ""),
    );

    const linked = await linkStagedEmbeddedMedia(spaceDb, {
      spaceId: seed.spaceId,
      links: targets2.map((t) => ({
        documentId: t.documentId,
        snapshotId: t.snapshotId,
        mediaIds: t.stagedMediaIds ?? [],
      })),
    });
    expect(linked).toEqual({ kind: "ok", linkedCount: 1 });

    const stageOther = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        {
          placeholderUri: "almetia-cid:other@example",
          bytes: pngOther,
        },
      ],
      storage: storage.client,
    });
    expect(stageOther.kind).toBe("ok");
    if (stageOther.kind !== "ok") return;
    const otherTargets: PersistedSnapshotMediaTarget[] = [];
    const baseDoc = batch.documents[0];
    if (baseDoc === undefined) return;
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(
          tx,
          seed.spaceId,
          {
            ...batch,
            documents: [
              {
                ...baseDoc,
                htmlContent:
                  "Completely different body ![Other](almetia-cid:other@example)",
                embeddedMedia: [
                  {
                    placeholderUri: "almetia-cid:other@example",
                    bytes: pngOther,
                  },
                ],
              },
            ],
          },
          {
            stagedEmbeddedMedia: stageOther.staged,
            onSnapshotCreated: (t) => otherTargets.push(t),
          },
        ),
    );
    expect(otherTargets).toHaveLength(0);
  });

  test("skips uploadObject and retires pending row if deadline expires after reservation, and terminates when failedUrlHashes reaches 800", async () => {
    const png = makeRealPng(12, 12, 0x71);
    let clock = 1_000_000;
    let uploadCalls = 0;
    const docTimeout = await seedSpaceDocSnap({
      markdown: "![Slow](https://cdn.example/post-reserve-timeout.png)",
      sanitizedHtml: null,
    });
    const outTimeout = await rehostSnapshotMedia(
      {
        spaceId: docTimeout.spaceId,
        documentId: docTimeout.documentId,
        snapshotId: docTimeout.snapshotId,
      },
      {
        spaceDb,
        deadlineMs: 5_000,
        nowMs: () => {
          clock += 1_500;
          return clock;
        },
        storage: {
          uploadObject: async () => {
            uploadCalls += 1;
            return { ok: true };
          },
          deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
        },
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );
    expect(uploadCalls).toBe(0);
    expect(outTimeout.status).toBe("partial");
    if (outTimeout.status === "partial") {
      expect(outTimeout.transientFailureCount).toBe(0);
      expect(outTimeout.deferredCount).toBe(1);
    }
    const danglingPending = await spaceDb.db
      .select({ id: documentMedia.id })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, docTimeout.spaceId),
          eq(documentMedia.status, "pending"),
          isNull(documentMedia.deletedAt),
        ),
      );
    expect(danglingPending).toHaveLength(0);

    const prior799 = Array.from(
      { length: 799 },
      (_, i) => `dead${String(i).padStart(60, "0")}`,
    );
    const docCap = await seedSpaceDocSnap({
      markdown: [1, 2, 3, 4, 5]
        .map(
          (n) =>
            `![d${String(n)}](https://cdn.example/over800-${String(n)}.png)`,
        )
        .join("\n\n"),
      sanitizedHtml: null,
    });
    const claimCap = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: docCap.spaceId,
      documentId: docCap.documentId,
      snapshotId: docCap.snapshotId,
    });
    expect(claimCap.claimed).toBe(true);
    if (!claimCap.claimed) return;
    const [curDoc] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, docCap.documentId));
    const curState = parseMediaRehostState(curDoc?.metadata);
    if (curState === null) throw new Error("Expected mediaRehost state");
    await spaceDb.db
      .update(documents)
      .set({
        metadata: {
          mediaRehost: {
            ...curState,
            failedUrlHashes: prior799,
          },
        },
      })
      .where(eq(documents.id, docCap.documentId));

    const outCap = await rehostSnapshotMedia(
      {
        spaceId: docCap.spaceId,
        documentId: docCap.documentId,
        snapshotId: docCap.snapshotId,
        claimToken: claimCap.claimToken,
      },
      {
        spaceDb,
        maxCandidates: 2,
        storage: createInMemoryStorage().client,
        fetchBinary: async (url) => {
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 404",
            retryable: false,
          });
        },
      },
    );
    expect(outCap.status).toBe("done");
  });

  test("resolves relative img src against Document canonicalUrl when counting, rehosting, and scrubbing legacy HTML Snapshots", async () => {
    const png = makeRealPng(12, 12, 0x88);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      canonicalUrl: "https://blog.example/posts/2026/article",
      markdown: "Legacy prose only.",
      sanitizedHtml:
        '<article><p>Legacy prose only.</p><p><img src="/assets/cover.png" alt="Cover"></p></article>',
    });

    expect(
      countExternalMediaCandidates({
        documentKind: "web",
        documentMetadata: {},
        markdownContent: "Legacy prose only.",
        sanitizedHtml:
          '<article><p>Legacy prose only.</p><p><img src="/assets/cover.png" alt="Cover"></p></article>',
        canonicalUrl: "https://blog.example/posts/2026/article",
      }),
    ).toBe(1);

    const claim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    const fetchedUrls: string[] = [];
    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => {
          fetchedUrls.push(url);
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );
    expect(out.status).toBe("done");
    expect(fetchedUrls).toEqual(["https://blog.example/assets/cover.png"]);

    const [snapAfter] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapAfter?.sanitizedHtml).not.toContain("/assets/cover.png");
    expect(snapAfter?.sanitizedHtml).toMatch(/data-almetia-media="[0-9a-f-]+"/);
  });

  test("retires unswept expired ready media during staging and repairs expired CID refs by stored content_hash even after external rehost", async () => {
    const pngCid = makeRealPng(12, 12, 0x91);
    const pngExt = makeRealPng(12, 12, 0x92);
    const storage = createInMemoryStorage();
    const seed = await seedSpaceDocSnap({
      markdown: "Seed",
      sanitizedHtml: null,
    });

    const stage1 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:unswept@example", bytes: pngCid },
      ],
      storage: storage.client,
    });
    expect(stage1.kind).toBe("ok");
    if (stage1.kind !== "ok") return;
    const oldCidId = Array.from(stage1.staged.mediaIdByContentHash.values())[0];
    if (oldCidId === undefined) throw new Error("Expected staged CID media id");

    await spaceDb.client`
      update public.document_media
      set expires_at = now() - interval '1 hour'
      where id = ${oldCidId}::uuid
    `;

    const stage2 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:unswept@example", bytes: pngCid },
      ],
      storage: storage.client,
    });
    expect(stage2.kind).toBe("ok");
    if (stage2.kind !== "ok") return;
    const freshCidId = Array.from(
      stage2.staged.mediaIdByContentHash.values(),
    )[0];
    expect(freshCidId).toBeDefined();
    expect(freshCidId).not.toBe(oldCidId);

    const extStage = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [{ placeholderUri: "almetia-cid:ext@example", bytes: pngExt }],
      storage: storage.client,
    });
    expect(extStage.kind).toBe("ok");
    if (extStage.kind !== "ok") return;
    const liveExtId = Array.from(
      extStage.staged.mediaIdByContentHash.values(),
    )[0];
    if (liveExtId === undefined) throw new Error("Expected live ext media id");

    const batch = {
      sourceKind: "newsletter" as const,
      sourceName: "Hash Repair Mail",
      documents: [
        {
          kind: "newsletter" as const,
          title: "Mixed CID And External",
          author: null,
          canonicalUrl: null,
          asin: null,
          externalId: "mixed-cid-ext-1",
          readingStatus: "inbox" as const,
          brainStatus: "none" as const,
          contentFormat: "text" as const,
          htmlContent:
            "Intro ![CID](almetia-cid:unswept@example) and ![Ext](https://cdn.example/ext.png)",
          embeddedMedia: [
            { placeholderUri: "almetia-cid:unswept@example", bytes: pngCid },
          ],
          tags: [],
          highlights: [],
        },
      ],
    };

    const t1: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage2.staged,
          onSnapshotCreated: (target) => t1.push(target),
        }),
    );
    const snapId = t1[0]?.snapshotId ?? "";
    const docId = t1[0]?.documentId ?? "";
    await spaceDb.db
      .update(documentSnapshots)
      .set({
        markdownContent: `Intro ![CID](${formatMediaRef(freshCidId ?? "")}) and ![Ext](${formatMediaRef(liveExtId)})`,
        sanitizedHtml: `<p>Intro <img data-almetia-media="${freshCidId ?? ""}" /> and <img data-almetia-media="${liveExtId}" /></p>`,
      })
      .where(eq(documentSnapshots.id, snapId));
    await spaceDb.db
      .delete(documentMediaLinks)
      .where(eq(documentMediaLinks.mediaId, freshCidId ?? ""));
    await spaceDb.client`
      update public.document_media
      set deleted_at = now(), retirement_reason = 'expired_unattached'
      where id = ${freshCidId ?? ""}::uuid
    `;

    const stage3 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:unswept@example", bytes: pngCid },
      ],
      storage: storage.client,
    });
    expect(stage3.kind).toBe("ok");
    if (stage3.kind !== "ok") return;
    const newestCidId = Array.from(
      stage3.staged.mediaIdByContentHash.values(),
    )[0];
    expect(newestCidId).toBeDefined();
    if (newestCidId === undefined) {
      throw new Error("Expected refreshed CID media id");
    }
    expect(newestCidId).not.toBe(freshCidId);

    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage3.staged,
        }),
    );
    const [repaired] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapId));
    expect(repaired?.markdownContent).toContain(
      formatMediaRef(newestCidId ?? ""),
    );
    expect(repaired?.markdownContent).toContain(formatMediaRef(liveExtId));
    expect(repaired?.markdownContent).not.toContain(
      formatMediaRef(freshCidId ?? ""),
    );
    expect(repaired?.sanitizedHtml).toContain(
      `data-almetia-media="${newestCidId ?? ""}"`,
    );
    expect(repaired?.sanitizedHtml).toContain(
      `data-almetia-media="${liveExtId}"`,
    );
    expect(repaired?.sanitizedHtml).not.toContain(freshCidId ?? "");

    const links = await spaceDb.db
      .select({ mediaId: documentMediaLinks.mediaId })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.documentId, docId));
    expect(links.map((l) => l.mediaId)).toContain(newestCidId);
  });

  test("locks matched Documents before Snapshots during staged-media import retry so concurrent rehost cannot deadlock", async () => {
    const pngCid = makeRealPng(12, 12, 0x95);
    const storage = createInMemoryStorage();
    const seed = await seedSpaceDocSnap({
      markdown: "Seed",
      sanitizedHtml: null,
    });

    const stage = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [{ placeholderUri: "almetia-cid:lock@example", bytes: pngCid }],
      storage: storage.client,
    });
    expect(stage.kind).toBe("ok");
    if (stage.kind !== "ok") return;

    const batch = {
      sourceKind: "newsletter" as const,
      sourceName: "Lock Order Mail",
      documents: [
        {
          kind: "newsletter" as const,
          title: "Lock Order Doc",
          author: null,
          canonicalUrl: null,
          asin: null,
          externalId: "lock-order-1",
          readingStatus: "inbox" as const,
          brainStatus: "none" as const,
          contentFormat: "text" as const,
          htmlContent: "Body ![CID](almetia-cid:lock@example)",
          embeddedMedia: [
            { placeholderUri: "almetia-cid:lock@example", bytes: pngCid },
          ],
          tags: [],
          highlights: [],
        },
      ],
    };

    const created: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage.staged,
          onSnapshotCreated: (target) => created.push(target),
        }),
    );
    const target = created[0];
    if (target === undefined) throw new Error("Expected persisted target");

    let releaseRehostTx: () => void = () => {};
    const rehostHeldDoc = new Promise<void>((resolve) => {
      releaseRehostTx = resolve;
    });

    const rehostPromise = spaceDb.db.transaction(async (tx) => {
      await tx.execute(sql`
        select id from public.documents
        where space_id = ${seed.spaceId}::uuid
          and id = ${target.documentId}::uuid
          and deleted_at is null
        for update
      `);
      const pidRow = await tx.execute<{ readonly pid: number }>(
        sql`select pg_backend_pid()::int as pid`,
      );
      const rehostPid = pidRow[0]?.pid ?? 0;
      releaseRehostTx();

      for (let i = 0; i < 60; i += 1) {
        const waiters = await spaceDb.client<{ readonly pid: number }[]>`
          select pid::int as pid
          from pg_stat_activity
          where pid <> ${rehostPid}
            and ${rehostPid} = any(pg_blocking_pids(pid))
        `;
        if (waiters.length > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      await tx.execute(sql`
        select id from public.document_snapshots
        where space_id = ${seed.spaceId}::uuid
          and document_id = ${target.documentId}::uuid
          and id = ${target.snapshotId}::uuid
          and deleted_at is null
        for update
      `);
    });

    await rehostHeldDoc;
    const retryPromise = withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage.staged,
        }),
    );

    const [, retrySummary] = await Promise.all([rehostPromise, retryPromise]);
    expect(retrySummary.documentsMatched).toBe(1);
  });

  test("counts distinct media_id values for the 200-media Document cap at load and publish", async () => {
    const pngExt = makeRealPng(12, 12, 0x96);
    const storage = createInMemoryStorage();
    const docDistinct = await seedSpaceDocSnap({
      markdown: "![New](https://cdn.example/distinct-cap-new.png)",
      sanitizedHtml:
        '<p><img src="https://cdn.example/distinct-cap-html.png" /></p>',
    });
    const [snap2] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId: docDistinct.spaceId,
        documentId: docDistinct.documentId,
        markdownContent: "Older snapshot",
        sanitizedHtml: null,
        extractedWith: "test",
        contentHash: "older-snap-distinct-hash",
      })
      .returning({ id: documentSnapshots.id });
    const media100 = Array.from({ length: 100 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: docDistinct.spaceId,
        storageKey: `${docDistinct.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 16,
        height: 16,
        contentHash: `a${String(i + 1).padStart(63, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media100);
    await spaceDb.db.insert(documentMediaLinks).values([
      ...media100.map((m) => ({
        spaceId: docDistinct.spaceId,
        mediaId: m.id,
        documentId: docDistinct.documentId,
        snapshotId: docDistinct.snapshotId,
      })),
      ...media100.map((m) => ({
        spaceId: docDistinct.spaceId,
        mediaId: m.id,
        documentId: docDistinct.documentId,
        snapshotId: snap2?.id ?? null,
      })),
    ]);

    const distinctOut = await rehostSnapshotMedia(
      {
        spaceId: docDistinct.spaceId,
        documentId: docDistinct.documentId,
        snapshotId: docDistinct.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("html") ? makeRealPng(14, 14, 0x97) : pngExt,
        }),
      },
    );
    expect(distinctOut.status).toBe("done");
    if (distinctOut.status === "done") {
      expect(distinctOut.rehostedCount).toBe(2);
      expect(distinctOut.skippedCount).toBe(0);
    }
    const [updatedSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, docDistinct.snapshotId));
    expect(updatedSnap?.markdownContent).toMatch(/almetia-media:[0-9a-f-]+/);
    expect(updatedSnap?.sanitizedHtml).toMatch(
      /data-almetia-media="[0-9a-f-]+"/,
    );
  });

  test("excludes productive byte-budget deferrals from retryCount across more than MAX_REHOST_ATTEMPTS runs while still charging zero-progress budget stalls", async () => {
    const pngs = Array.from({ length: 5 }, (_, i) =>
      makeRealPng(12, 12, 0xa0 + i),
    );
    const urls = pngs.map(
      (_, i) => `https://cdn.example/budget-multi-${i}.png`,
    );
    const storage = createInMemoryStorage();
    const seed = await seedSpaceDocSnap({
      markdown: urls.map((u, i) => `![Img ${i}](${u})`).join("\n\n"),
      sanitizedHtml: null,
    });
    const oneImageBudget = (pngs[0]?.byteLength ?? 128) + 16;

    for (let pass = 0; pass < 5; pass += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: seed.spaceId,
        documentId: seed.documentId,
        snapshotId: seed.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: seed.spaceId,
          documentId: seed.documentId,
          snapshotId: seed.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          concurrency: 1,
          maxTotalBytes: oneImageBudget,
          fetchBinary: async (url) => {
            const idx = urls.indexOf(url);
            const bytes = pngs[idx];
            if (bytes === undefined) throw new Error(`Unexpected url ${url}`);
            return {
              statusCode: 200,
              finalUrl: url,
              contentType: "image/png",
              bytes,
            };
          },
        },
      );
      expect(out.status).toBe(pass < 4 ? "partial" : "done");
      const [docRow] = await spaceDb.db
        .select({ metadata: documents.metadata })
        .from(documents)
        .where(eq(documents.id, seed.documentId));
      const state = parseMediaRehostState(docRow?.metadata);
      expect(state?.retryCount).toBe(0);
    }

    const stalledSeed = await seedSpaceDocSnap({
      markdown: "![TooBigForRun](https://cdn.example/stalled-budget.png)",
      sanitizedHtml: null,
    });
    const stalledOut = await rehostSnapshotMedia(
      {
        spaceId: stalledSeed.spaceId,
        documentId: stalledSeed.documentId,
        snapshotId: stalledSeed.snapshotId,
      },
      {
        spaceDb,
        storage: storage.client,
        maxTotalBytes: 8,
        fetchBinary: async (url, opts) => {
          const bytes = pngs[0] ?? makeRealPng(12, 12, 0xaf);
          if (
            opts?.maxBytes !== undefined &&
            opts.maxBytes < bytes.byteLength
          ) {
            throw new FetchFailed({
              url,
              code: "body_too_large",
              reason: "exceeded run budget",
              retryable: false,
            });
          }
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes,
          };
        },
      },
    );
    expect(stalledOut.status).toBe("partial");
    const [stalledDoc] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, stalledSeed.documentId));
    expect(parseMediaRehostState(stalledDoc?.metadata)?.retryCount).toBe(1);
  });

  test("repairs expired staged media refs only in image destinations and attributes without altering inline code spans or Reader text", async () => {
    const pngCid = makeRealPng(12, 12, 0xb1);
    const storage = createInMemoryStorage();
    const seed = await seedSpaceDocSnap({
      markdown: "Seed",
      sanitizedHtml: null,
    });

    const stage1 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:code-span@example", bytes: pngCid },
      ],
      storage: storage.client,
    });
    expect(stage1.kind).toBe("ok");
    if (stage1.kind !== "ok") return;
    const oldId = Array.from(stage1.staged.mediaIdByContentHash.values())[0];
    if (oldId === undefined) throw new Error("Expected staged media id");

    const batch = {
      sourceKind: "newsletter" as const,
      sourceName: "Code Span Mail",
      documents: [
        {
          kind: "newsletter" as const,
          title: "Code Span Parity",
          author: null,
          canonicalUrl: null,
          asin: null,
          externalId: "code-span-parity-1",
          readingStatus: "inbox" as const,
          brainStatus: "none" as const,
          contentFormat: "text" as const,
          htmlContent: "See ![CID](almetia-cid:code-span@example)",
          embeddedMedia: [
            { placeholderUri: "almetia-cid:code-span@example", bytes: pngCid },
          ],
          tags: [],
          highlights: [],
        },
      ],
    };

    const targets: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage1.staged,
          onSnapshotCreated: (target) => targets.push(target),
        }),
    );
    const snapId = targets[0]?.snapshotId ?? "";
    const oldRef = formatMediaRef(oldId);
    const markdownWithCodeSpan = `See ![CID](${oldRef}) and literal \`${oldRef}\` in code.`;
    const beforeReaderText =
      projectMarkdownToReaderText(markdownWithCodeSpan).plainText;
    await spaceDb.db
      .update(documentSnapshots)
      .set({
        markdownContent: markdownWithCodeSpan,
        sanitizedHtml: `<p>See <img data-almetia-media="${oldId}" /> and <code>${oldRef} data-almetia-media=&quot;${oldId}&quot; src=&quot;${oldRef}&quot;</code> and <pre>data-almetia-media="${oldId}" src="${oldRef}"</pre></p>`,
      })
      .where(eq(documentSnapshots.id, snapId));
    await spaceDb.db
      .delete(documentMediaLinks)
      .where(eq(documentMediaLinks.mediaId, oldId));
    await spaceDb.client`
      update public.document_media
      set deleted_at = now(), retirement_reason = 'expired_unattached'
      where id = ${oldId}::uuid
    `;

    const stage2 = await stageEmbeddedMediaForBatch(spaceDb, {
      spaceId: seed.spaceId,
      assets: [
        { placeholderUri: "almetia-cid:code-span@example", bytes: pngCid },
      ],
      storage: storage.client,
    });
    expect(stage2.kind).toBe("ok");
    if (stage2.kind !== "ok") return;
    const newId = Array.from(stage2.staged.mediaIdByContentHash.values())[0];
    if (newId === undefined) throw new Error("Expected fresh media id");

    await withSpaceTransaction(
      spaceDb,
      { userId: seed.userId, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, seed.spaceId, batch, {
          stagedEmbeddedMedia: stage2.staged,
        }),
    );

    const [repaired] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapId));
    expect(repaired?.markdownContent).toBe(
      `See ![CID](${formatMediaRef(newId)}) and literal \`${oldRef}\` in code.`,
    );
    expect(
      projectMarkdownToReaderText(repaired?.markdownContent ?? "").plainText,
    ).toBe(beforeReaderText);
    expect(repaired?.sanitizedHtml).toContain(`data-almetia-media="${newId}"`);
    expect(repaired?.sanitizedHtml).toContain(
      `data-almetia-media="${oldId}" src="${oldRef}"`,
    );
    expect(repaired?.sanitizedHtml).toContain(
      `<code>${oldRef} data-almetia-media`,
    );
  });

  test("reuses already-linked Document media IDs on a second Snapshot even when Document is at MAX_MEDIA_PER_DOCUMENT", async () => {
    const sharedPng = makeRealPng(12, 12, 0xc1);
    const brandNewPng = makeRealPng(12, 12, 0xc2);
    const sharedHash = createHash("sha256").update(sharedPng).digest("hex");
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "Initial snapshot",
      sanitizedHtml: null,
    });

    const media200 = Array.from({ length: 200 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: doc.spaceId,
        storageKey: `${doc.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: i === 0 ? sharedPng.byteLength : 64,
        width: 12,
        height: 12,
        contentHash: i === 0 ? sharedHash : `b${String(i).padStart(63, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    const sharedMediaId = media200[0]?.id ?? "";
    await spaceDb.db.insert(documentMedia).values(media200);
    await spaceDb.db.insert(documentMediaLinks).values(
      media200.map((m) => ({
        spaceId: doc.spaceId,
        mediaId: m.id,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      })),
    );

    const [snap2] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        markdownContent:
          "![Shared](https://cdn.example/reused-at-cap.png)\n\n![BrandNew](https://cdn.example/new-at-cap.png)",
        sanitizedHtml: null,
        extractedWith: "test",
        contentHash: "snap2-reuse-at-cap-hash",
      })
      .returning({ id: documentSnapshots.id });
    if (snap2 === undefined) throw new Error("Expected snap2");

    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: snap2.id,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("reused") ? sharedPng : brandNewPng,
        }),
      },
    );
    expect(out.status).toBe("done");
    if (out.status === "done") {
      expect(out.rehostedCount).toBe(1);
      expect(out.skippedCount).toBe(1);
    }
    expect(storage.objects.size).toBe(0);

    const [snap2After] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snap2.id));
    expect(snap2After?.markdownContent).toContain(
      formatMediaRef(sharedMediaId),
    );
    expect(snap2After?.markdownContent).toContain(
      "https://cdn.example/new-at-cap.png",
    );
  });

  test("treats deadline-limited upload timeouts after progress as budget deferrals without charging retryCount", async () => {
    const pngs = Array.from({ length: 3 }, (_, i) =>
      makeRealPng(12, 12, 0xd0 + i),
    );
    const urls = pngs.map((_, i) => `https://cdn.example/deadline-up-${i}.png`);
    const doc = await seedSpaceDocSnap({
      markdown: urls.map((u, i) => `![Up ${i}](${u})`).join("\n\n"),
      sanitizedHtml: null,
    });

    let clockMs = 10_000;
    let uploadsAttempted = 0;
    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        nowMs: () => clockMs,
        deadlineMs: 5_000,
        storage: {
          uploadObject: async () => {
            uploadsAttempted += 1;
            if (uploadsAttempted <= 2) {
              clockMs += 1_500;
              return { ok: true };
            }
            clockMs = 15_000;
            return {
              ok: false,
              message: "Storage upload failed: The operation timed out.",
            };
          },
          deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
        },
        fetchBinary: async (url) => {
          const idx = urls.indexOf(url);
          const bytes = pngs[idx] ?? makeRealPng(12, 12, 0xdf);
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes,
          };
        },
      },
    );
    expect(out.status).toBe("partial");
    if (out.status === "partial") {
      expect(out.rehostedCount).toBe(2);
      expect(out.transientFailureCount).toBe(0);
      expect(out.deferredCount).toBe(1);
    }
    const [docRow] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(parseMediaRehostState(docRow?.metadata)?.retryCount).toBe(0);
  });

  test("does not reopen a completed claim on repeat job delivery and settles zero-candidate claims to done", async () => {
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "![Missing](https://cdn.example/permanent-404-repeat.png)",
      sanitizedHtml: null,
    });

    const claim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    const firstRun = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => {
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 404",
            retryable: false,
          });
        },
      },
    );
    expect(firstRun.status).toBe("done");

    const [afterFirst] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    const stateAfterFirst = parseMediaRehostState(afterFirst?.metadata);
    expect(stateAfterFirst?.status).toBe("done");

    const redelivery = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async () => {
          throw new Error("should not fetch on redelivery of completed claim");
        },
      },
    );
    expect(redelivery.status).toBe("noop");

    const [afterRedelivery] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    const stateAfterRedelivery = parseMediaRehostState(
      afterRedelivery?.metadata,
    );
    expect(stateAfterRedelivery?.status).toBe("done");
    expect(stateAfterRedelivery?.leaseExpiresAt).toBe(
      stateAfterFirst?.leaseExpiresAt,
    );

    const nextClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(nextClaim).toEqual({ claimed: false, reason: "already_done" });

    const emptyDoc = await seedSpaceDocSnap({
      markdown: "![SoonRemoved](https://cdn.example/soon-removed.png)",
      sanitizedHtml: null,
    });
    const emptyClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: emptyDoc.spaceId,
      documentId: emptyDoc.documentId,
      snapshotId: emptyDoc.snapshotId,
    });
    expect(emptyClaim.claimed).toBe(true);
    if (!emptyClaim.claimed) return;
    await spaceDb.db
      .update(documentSnapshots)
      .set({ markdownContent: "Pure text snapshot with no images." })
      .where(eq(documentSnapshots.id, emptyDoc.snapshotId));
    const emptyRun = await rehostSnapshotMedia(
      {
        spaceId: emptyDoc.spaceId,
        documentId: emptyDoc.documentId,
        snapshotId: emptyDoc.snapshotId,
        claimToken: emptyClaim.claimToken,
      },
      { spaceDb, storage: storage.client },
    );
    expect(emptyRun.status).toBe("noop");
    const [afterEmpty] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, emptyDoc.documentId));
    expect(parseMediaRehostState(afterEmpty?.metadata)?.status).toBe("done");
  });

  test("retries dedup candidates whose ready media is retired before publication while preserving HTML img src", async () => {
    const pngShared = makeRealPng(12, 12, 0xe1);
    const pngFresh = makeRealPng(12, 12, 0xe2);
    const sharedHash = createHash("sha256").update(pngShared).digest("hex");
    const storage = createInMemoryStorage();

    const docA = await seedSpaceDocSnap({
      markdown: "Owner of shared media",
      sanitizedHtml: null,
    });
    const sharedMediaId = randomUUID();
    await spaceDb.db.insert(documentMedia).values({
      id: sharedMediaId,
      spaceId: docA.spaceId,
      storageKey: `${docA.spaceId}/${sharedMediaId}`,
      mimeType: "image/png",
      byteSize: pngShared.byteLength,
      width: 12,
      height: 12,
      contentHash: sharedHash,
      origin: "rehost",
      status: "ready",
    });
    await spaceDb.db.insert(documentMediaLinks).values({
      spaceId: docA.spaceId,
      mediaId: sharedMediaId,
      documentId: docA.documentId,
      snapshotId: docA.snapshotId,
    });

    const [docB] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId: docA.spaceId,
        kind: "web",
        title: "Doc B Vanishing Dedup",
        canonicalUrl: "https://example.com/vanish-dedup-b",
        readingStatus: "inbox",
        brainStatus: "none",
      })
      .returning({ id: documents.id });
    if (docB === undefined) throw new Error("Expected docB");
    const [snapB] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId: docA.spaceId,
        documentId: docB.id,
        markdownContent:
          "![Shared](https://cdn.example/vanish-shared.png)\n\n![Fresh](https://cdn.example/vanish-fresh.png)",
        sanitizedHtml:
          '<p><img src="https://cdn.example/vanish-shared.png" /><img src="https://cdn.example/vanish-fresh.png" /></p>',
        extractedWith: "test",
        contentHash: "vanish-dedup-snap-b",
      })
      .returning({ id: documentSnapshots.id });
    if (snapB === undefined) throw new Error("Expected snapB");

    let retiredDocA = false;
    const run1 = await rehostSnapshotMedia(
      {
        spaceId: docA.spaceId,
        documentId: docB.id,
        snapshotId: snapB.id,
      },
      {
        spaceDb,
        concurrency: 1,
        storage: {
          uploadObject: async (key, bytes, mimeType, opts) => {
            if (!retiredDocA) {
              retiredDocA = true;
              await spaceDb.db
                .update(documents)
                .set({ deletedAt: new Date() })
                .where(eq(documents.id, docA.documentId));
            }
            return storage.client.uploadObject(key, bytes, mimeType, opts);
          },
          deleteObject: storage.client.deleteObject,
        },
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("shared") ? pngShared : pngFresh,
        }),
      },
    );
    expect(run1.status).toBe("partial");
    if (run1.status === "partial") {
      expect(run1.rehostedCount).toBe(1);
      expect(run1.transientFailureCount).toBe(1);
    }

    const [snapBAfter1] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapB.id));
    expect(snapBAfter1?.sanitizedHtml).toContain(
      "https://cdn.example/vanish-shared.png",
    );

    const claim2 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: docA.spaceId,
      documentId: docB.id,
      snapshotId: snapB.id,
    });
    expect(claim2.claimed).toBe(true);
    if (!claim2.claimed) return;
    const run2 = await rehostSnapshotMedia(
      {
        spaceId: docA.spaceId,
        documentId: docB.id,
        snapshotId: snapB.id,
        claimToken: claim2.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: pngShared,
        }),
      },
    );
    expect(run2.status).toBe("done");
    if (run2.status === "done") {
      expect(run2.rehostedCount).toBe(1);
    }
  });

  test("checks Reader parity before spending the 200-media slot and re-checks cap before uploading when another writer fills the 200th slot", async () => {
    const pngBad = makeRealPng(12, 12, 0xf1);
    const pngGood = makeRealPng(12, 12, 0xf2);
    const storage1 = createInMemoryStorage();
    const doc1 = await seedSpaceDocSnap({
      markdown:
        "Before ![ParitySkip](https://cdn.example/img(1).png) middle ![Valid200](https://cdn.example/valid-200.png) after.",
      sanitizedHtml: null,
    });

    const media199 = Array.from({ length: 199 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: doc1.spaceId,
        storageKey: `${doc1.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 12,
        height: 12,
        contentHash: `c${String(i + 1).padStart(63, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media199);
    await spaceDb.db.insert(documentMediaLinks).values(
      media199.map((m) => ({
        spaceId: doc1.spaceId,
        mediaId: m.id,
        documentId: doc1.documentId,
        snapshotId: doc1.snapshotId,
      })),
    );

    const out1 = await rehostSnapshotMedia(
      {
        spaceId: doc1.spaceId,
        documentId: doc1.documentId,
        snapshotId: doc1.snapshotId,
      },
      {
        spaceDb,
        concurrency: 1,
        storage: storage1.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("img(1)") ? pngBad : pngGood,
        }),
      },
    );
    expect(out1.status).toBe("done");
    if (out1.status === "done") {
      expect(out1.rehostedCount).toBe(1);
      expect(out1.paritySkippedCount).toBe(1);
    }
    expect(storage1.objects.size).toBe(1);

    const storage2 = createInMemoryStorage();
    const doc2 = await seedSpaceDocSnap({
      markdown: "![Late](https://cdn.example/concurrent-cap.png)",
      sanitizedHtml: null,
    });
    const media199B = Array.from({ length: 199 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: doc2.spaceId,
        storageKey: `${doc2.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 12,
        height: 12,
        contentHash: `d${String(i + 1).padStart(63, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media199B);
    await spaceDb.db.insert(documentMediaLinks).values(
      media199B.map((m) => ({
        spaceId: doc2.spaceId,
        mediaId: m.id,
        documentId: doc2.documentId,
        snapshotId: doc2.snapshotId,
      })),
    );

    const out2 = await rehostSnapshotMedia(
      {
        spaceId: doc2.spaceId,
        documentId: doc2.documentId,
        snapshotId: doc2.snapshotId,
      },
      {
        spaceDb,
        storage: storage2.client,
        fetchBinary: async (url) => {
          const racerId = randomUUID();
          await spaceDb.db.insert(documentMedia).values({
            id: racerId,
            spaceId: doc2.spaceId,
            storageKey: `${doc2.spaceId}/${racerId}`,
            mimeType: "image/png",
            byteSize: 64,
            width: 12,
            height: 12,
            contentHash: "e".repeat(64),
            origin: "rehost",
            status: "ready",
          });
          await spaceDb.db.insert(documentMediaLinks).values({
            spaceId: doc2.spaceId,
            mediaId: racerId,
            documentId: doc2.documentId,
            snapshotId: doc2.snapshotId,
          });
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: pngGood,
          };
        },
      },
    );
    expect(out2.status).toBe("done");
    if (out2.status === "done") {
      expect(out2.rehostedCount).toBe(0);
      expect(out2.skippedCount).toBe(1);
    }
    expect(storage2.objects.size).toBe(0);
  });

  test("does not double-count a concurrently linked dedup media ID against the 200-media reservation cap", async () => {
    const pngDedup = makeRealPng(12, 12, 0xf8);
    const pngFresh = makeRealPng(12, 12, 0xf9);
    const dedupHash = createHash("sha256").update(pngDedup).digest("hex");
    const storage = createInMemoryStorage();

    const doc = await seedSpaceDocSnap({
      markdown:
        "![Dedup](https://cdn.example/dedup-199.png)\n\n![Fresh](https://cdn.example/fresh-200.png)",
      sanitizedHtml: null,
    });

    const media198 = Array.from({ length: 198 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        spaceId: doc.spaceId,
        storageKey: `${doc.spaceId}/${id}`,
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 12,
        height: 12,
        contentHash: `f${String(i + 1).padStart(63, "0")}`,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media198);
    await spaceDb.db.insert(documentMediaLinks).values(
      media198.map((m) => ({
        spaceId: doc.spaceId,
        mediaId: m.id,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      })),
    );

    const [otherDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId: doc.spaceId,
        kind: "web",
        title: "Other Doc Holding Dedup",
        readingStatus: "inbox",
        brainStatus: "none",
      })
      .returning({ id: documents.id });
    if (otherDoc === undefined) throw new Error("Expected otherDoc");
    const dedupMediaId = randomUUID();
    await spaceDb.db.insert(documentMedia).values({
      id: dedupMediaId,
      spaceId: doc.spaceId,
      storageKey: `${doc.spaceId}/${dedupMediaId}`,
      mimeType: "image/png",
      byteSize: pngDedup.byteLength,
      width: 12,
      height: 12,
      contentHash: dedupHash,
      origin: "rehost",
      status: "ready",
    });
    await spaceDb.db.insert(documentMediaLinks).values({
      spaceId: doc.spaceId,
      mediaId: dedupMediaId,
      documentId: otherDoc.id,
      snapshotId: null,
    });

    let txCount = 0;
    const proxiedDb = new Proxy(spaceDb.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            txCount += 1;
            if (txCount === 2) {
              await spaceDb.db
                .insert(documentMediaLinks)
                .values({
                  spaceId: doc.spaceId,
                  mediaId: dedupMediaId,
                  documentId: doc.documentId,
                  snapshotId: null,
                })
                .onConflictDoNothing();
            }
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const interceptedSpaceDb: SpaceDb = { ...spaceDb, db: proxiedDb };

    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb: interceptedSpaceDb,
        concurrency: 1,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("dedup") ? pngDedup : pngFresh,
        }),
      },
    );
    expect(out.status).toBe("done");
    if (out.status === "done") {
      expect(out.rehostedCount).toBe(2);
      expect(out.skippedCount).toBe(0);
    }
  });

  test("rejects delayed on-demand claims for older Snapshot A once newer Snapshot B is inserted and claimed", async () => {
    const png = makeRealPng(20, 20, 0x42);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "![a](https://cdn.example/a.png)",
    });

    const [snapB] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        markdownContent: "![b](https://cdn.example/b.png)",
        sanitizedHtml: "<p>b</p>",
        contentHash: "hash-newer-snap-b",
        extractedWith: "defuddle",
        capturedAt: new Date(Date.now() + 1_000),
      })
      .returning({ id: documentSnapshots.id });
    if (snapB === undefined) throw new Error("Expected snapB");

    const claimB = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: snapB.id,
    });
    expect(claimB.claimed).toBe(true);
    if (!claimB.claimed) return;

    const delayedClaimA = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(delayedClaimA.claimed).toBe(false);

    const delayedForcedClaimA = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      force: true,
    });
    expect(delayedForcedClaimA.claimed).toBe(false);

    const outB = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: snapB.id,
        claimToken: claimB.claimToken,
      },
      {
        spaceDb,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );
    expect(outB.status).toBe("done");
  });

  test("reuses a concurrently linked image even after an earlier candidate exhausts the 200-media Document cap", async () => {
    const pngFresh = makeRealPng(20, 20, 0x91);
    const pngShared = makeRealPng(20, 20, 0x92);
    const sharedHash = createHash("sha256").update(pngShared).digest("hex");
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown:
        "![Fresh](https://cdn.example/fresh.png)\n\n![Shared](https://cdn.example/shared.png)",
      sanitizedHtml: null,
    });

    const media199 = Array.from({ length: 199 }, (_, i) => {
      const mId = randomUUID();
      return {
        id: mId,
        spaceId: doc.spaceId,
        storageKey: `${doc.spaceId}/${mId}`,
        contentHash: createHash("sha256")
          .update(`existing-cap-skip-${i}`)
          .digest("hex"),
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 12,
        height: 12,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media199);
    await spaceDb.db.insert(documentMediaLinks).values(
      media199.map((m) => ({
        spaceId: doc.spaceId,
        mediaId: m.id,
        documentId: doc.documentId,
        snapshotId: null,
      })),
    );

    const sharedMediaId = randomUUID();
    let concurrentLinked = false;
    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb,
        concurrency: 1,
        storage: storage.client,
        fetchBinary: async (url) => {
          if (!concurrentLinked && url.includes("fresh")) {
            concurrentLinked = true;
            await spaceDb.db.insert(documentMedia).values({
              id: sharedMediaId,
              spaceId: doc.spaceId,
              storageKey: `${doc.spaceId}/${sharedMediaId}`,
              contentHash: sharedHash,
              mimeType: "image/png",
              byteSize: pngShared.byteLength,
              width: 20,
              height: 20,
              origin: "rehost",
              status: "ready",
            });
            await spaceDb.db.insert(documentMediaLinks).values({
              spaceId: doc.spaceId,
              mediaId: sharedMediaId,
              documentId: doc.documentId,
              snapshotId: null,
            });
          }
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: url.includes("shared") ? pngShared : pngFresh,
          };
        },
      },
    );

    expect(out.status).toBe("done");
    if (out.status === "done") {
      expect(out.rehostedCount).toBe(1);
      expect(out.skippedCount).toBe(1);
    }
    const [updatedSnap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(updatedSnap?.markdownContent).toContain(
      `![Shared](${formatMediaRef(sharedMediaId)})`,
    );
    const snapLinks = await spaceDb.db
      .select({ mediaId: documentMediaLinks.mediaId })
      .from(documentMediaLinks)
      .where(
        and(
          eq(documentMediaLinks.spaceId, doc.spaceId),
          eq(documentMediaLinks.snapshotId, doc.snapshotId),
        ),
      );
    expect(snapLinks.map((row) => row.mediaId)).toEqual([sharedMediaId]);
  });

  test("does not exhaust retryCount on productive multi-batch runs when one leading URL persistently returns 503", async () => {
    const png = makeRealPng(12, 12, 0x33);
    const storage = createInMemoryStorage();
    const lines = [
      "![Flaky](https://cdn.example/flaky-503.png)",
      ...Array.from(
        { length: 150 },
        (_, i) => `![Healthy ${i}](https://cdn.example/healthy-${i}.png)`,
      ),
    ];
    const doc = await seedSpaceDocSnap({
      markdown: lines.join("\n\n"),
      sanitizedHtml: null,
    });

    const fetchBinary = async (url: string) => {
      if (url.includes("flaky-503")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    let totalRehosted = 0;
    for (let batch = 0; batch < 4; batch += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          fetchBinary,
        },
      );
      expect(out.status).toBe("partial");
      if (out.status === "partial") {
        totalRehosted += out.rehostedCount;
      }
    }
    expect(totalRehosted).toBe(150);

    for (let retry = 0; retry < 2; retry += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          fetchBinary,
        },
      );
      expect(out.status).toBe("partial");
    }

    const exhaustedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(exhaustedClaim).toEqual({
      claimed: false,
      reason: "retries_exhausted",
    });
  });

  test("deprioritizes prior transient 503 URLs so 50 leading 503s never starve a healthy image at position 51", async () => {
    const png = makeRealPng(12, 12, 0x44);
    const storage = createInMemoryStorage();
    const lines = [
      ...Array.from(
        { length: 50 },
        (_, i) => `![Flaky ${i}](https://cdn.example/flaky-${i}.png)`,
      ),
      "![Healthy 51](https://cdn.example/healthy-51.png)",
    ];
    const doc = await seedSpaceDocSnap({
      markdown: lines.join("\n\n"),
      sanitizedHtml: null,
    });

    let healthyFetches = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("flaky-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      healthyFetches += 1;
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    let totalRehosted = 0;
    let batches = 0;
    while (batches < 10) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      if (!claim.claimed) {
        expect(claim.reason).toBe("retries_exhausted");
        break;
      }
      batches += 1;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          fetchBinary,
        },
      );
      expect(out.status).toBe("partial");
      if (out.status === "partial") {
        totalRehosted += out.rehostedCount;
      }
    }

    expect(healthyFetches).toBe(1);
    expect(totalRehosted).toBe(1);
    expect(batches).toBeLessThanOrEqual(6);
    const [updatedSnap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(updatedSnap?.markdownContent).toContain(
      "![Healthy 51](almetia-media:",
    );
  });

  test("defers cap-full candidates to the publish transaction so a link committed right after reuse lookup still reuses media", async () => {
    const pngNew1 = makeRealPng(20, 20, 0xa1);
    const pngShared2 = makeRealPng(20, 20, 0xa2);
    const shared2Hash = createHash("sha256").update(pngShared2).digest("hex");
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown:
        "![New1](https://cdn.example/new1.png)\n\n![Shared2](https://cdn.example/shared2.png)",
      sanitizedHtml: null,
    });

    const media199 = Array.from({ length: 199 }, (_, i) => {
      const mId = randomUUID();
      return {
        id: mId,
        spaceId: doc.spaceId,
        storageKey: `${doc.spaceId}/${mId}`,
        contentHash: createHash("sha256")
          .update(`existing-cap-toctou-${i}`)
          .digest("hex"),
        mimeType: "image/png" as const,
        byteSize: 64,
        width: 12,
        height: 12,
        origin: "rehost" as const,
        status: "ready" as const,
      };
    });
    await spaceDb.db.insert(documentMedia).values(media199);
    await spaceDb.db.insert(documentMediaLinks).values(
      media199.map((m) => ({
        spaceId: doc.spaceId,
        mediaId: m.id,
        documentId: doc.documentId,
        snapshotId: null,
      })),
    );

    const shared2MediaId = randomUUID();
    let executeCount = 0;
    let injectedLink = false;
    const proxiedDb = new Proxy(spaceDb.db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (...args: Parameters<typeof target.execute>) => {
            executeCount += 1;
            const res = await target.execute(...args);
            if (executeCount === 2 && !injectedLink) {
              injectedLink = true;
              await spaceDb.db.insert(documentMedia).values({
                id: shared2MediaId,
                spaceId: doc.spaceId,
                storageKey: `${doc.spaceId}/${shared2MediaId}`,
                contentHash: shared2Hash,
                mimeType: "image/png",
                byteSize: pngShared2.byteLength,
                width: 20,
                height: 20,
                origin: "rehost",
                status: "ready",
              });
              await spaceDb.db.insert(documentMediaLinks).values({
                spaceId: doc.spaceId,
                mediaId: shared2MediaId,
                documentId: doc.documentId,
                snapshotId: null,
              });
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const interceptedSpaceDb: SpaceDb = { ...spaceDb, db: proxiedDb };

    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      },
      {
        spaceDb: interceptedSpaceDb,
        concurrency: 1,
        storage: storage.client,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: url.includes("shared2") ? pngShared2 : pngNew1,
        }),
      },
    );

    expect(injectedLink).toBe(true);
    expect(out.status).toBe("done");
    if (out.status === "done") {
      expect(out.rehostedCount).toBe(1);
      expect(out.skippedCount).toBe(1);
    }
    const [updatedSnap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(updatedSnap?.markdownContent).toContain(
      `![Shared2](${formatMediaRef(shared2MediaId)})`,
    );
  });

  test("scrubs remote img hotlinks from sanitizedHtml once transient retries reach MAX_REHOST_ATTEMPTS", async () => {
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "![Flaky](https://cdn.example/always-503.png)",
      sanitizedHtml:
        '<p>Intro</p><img src="https://cdn.example/always-503.png" alt="Flaky" />',
    });

    const fetchBinary = async (url: string) => {
      throw new FetchFailed({
        url,
        code: "http_error",
        reason: "HTTP 503",
        retryable: true,
      });
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, fetchBinary },
      );
      expect(out.status).toBe("partial");
    }

    const nextClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(nextClaim).toEqual({ claimed: false, reason: "retries_exhausted" });

    const [snapAfterExhaustion] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapAfterExhaustion?.sanitizedHtml).not.toContain('src="https://');
    expect(snapAfterExhaustion?.sanitizedHtml).not.toContain(" src=");
  });

  test("counts only published HTML-only images in rehostedCount so stalled uploads increment retryCount", async () => {
    const png = makeRealPng(16, 16, 0xb1);
    const doc = await seedSpaceDocSnap({
      markdown: "Plain text body without markdown image syntax.",
      sanitizedHtml:
        '<p>Plain text</p><img src="https://cdn.example/html-only-timeout.png" alt="Legacy" />',
    });

    let fakeNow = 1_700_000_000_000;
    const timeoutStorage: RehostStorageClient = {
      uploadObject: async () => {
        fakeNow += 60_000;
        return { ok: false, message: "Upload timed out" };
      },
      deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
    };

    const claim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      nowMs: () => fakeNow,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    const out = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim.claimToken,
      },
      {
        spaceDb,
        storage: timeoutStorage,
        nowMs: () => fakeNow,
        deadlineMs: 30_000,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: png,
        }),
      },
    );

    expect(out.status).toBe("partial");
    if (out.status === "partial") {
      expect(out.rehostedCount).toBe(0);
    }
    const [docRow] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(parseMediaRehostState(docRow?.metadata)?.retryCount).toBe(1);
  });

  test("advances transient scan cursor past 850 leading 503 URLs so healthy image 851 is still rehosted", async () => {
    const png = makeRealPng(12, 12, 0xc3);
    const storage = createInMemoryStorage();
    const lines = [
      ...Array.from(
        { length: 850 },
        (_, i) => `![Flaky ${i}](https://cdn.example/over800-${i}.png)`,
      ),
      "![Healthy 851](https://cdn.example/healthy-851.png)",
    ];
    const doc = await seedSpaceDocSnap({
      markdown: lines.join("\n\n"),
      sanitizedHtml: null,
    });

    let healthyFetches = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("over800-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      healthyFetches += 1;
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    let totalRehosted = 0;
    let batches = 0;
    while (batches < 60) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      if (!claim.claimed) {
        expect(claim.reason).toBe("retries_exhausted");
        break;
      }
      batches += 1;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          fetchBinary,
        },
      );
      expect(out.status).toBe("partial");
      if (out.status === "partial") {
        totalRehosted += out.rehostedCount;
      }
    }

    expect(healthyFetches).toBe(1);
    expect(totalRehosted).toBe(1);
    expect(batches).toBeLessThanOrEqual(55);
    const [updatedSnap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(updatedSnap?.markdownContent).toContain(
      "![Healthy 851](almetia-media:",
    );
  });

  test("scrubs live img src on HTML-only retry exhaustion while keeping inert data-almetia-retry-url so force retry succeeds", async () => {
    const png = makeRealPng(18, 18, 0xd4);
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      markdown: "Legacy prose only without markdown image syntax.",
      sanitizedHtml:
        '<p>Legacy prose</p><img src="https://cdn.example/html-only-503.png" alt="Diagram" />',
    });

    let recovered = false;
    const fetchBinary = async (url: string) => {
      if (!recovered) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, fetchBinary },
      );
      expect(out.status).toBe("partial");
    }

    const [snapExhausted] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapExhausted?.sanitizedHtml).not.toContain('src="https://');
    expect(snapExhausted?.sanitizedHtml).not.toContain(" src=");

    const autoClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(autoClaim).toEqual({ claimed: false, reason: "retries_exhausted" });

    recovered = true;
    const forcedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      force: true,
    });
    expect(forcedClaim.claimed).toBe(true);
    if (!forcedClaim.claimed) return;

    const forcedOut = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: forcedClaim.claimToken,
        force: true,
      },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(forcedOut.status).toBe("done");
    if (forcedOut.status === "done") {
      expect(forcedOut.rehostedCount).toBe(1);
    }

    const [snapRecovered] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapRecovered?.sanitizedHtml).toContain("data-almetia-media=");
    expect(snapRecovered?.sanitizedHtml).not.toContain(
      "data-almetia-retry-url=",
    );
    expect(snapRecovered?.sanitizedHtml).not.toContain(
      "https://cdn.example/html-only-503.png",
    );
  });

  test("returns noop without fetching when a redelivered payload replays a claim already at MAX_REHOST_ATTEMPTS", async () => {
    const png = makeRealPng(16, 16, 0xe5);
    const doc = await seedSpaceDocSnap({
      markdown: "Legacy prose only.",
      sanitizedHtml:
        '<p>Legacy prose</p><img src="https://cdn.example/replay-exhausted.png" alt="Replay" />',
    });

    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    let uploadCalls = 0;
    const timeoutStorage: RehostStorageClient = {
      uploadObject: async () => {
        uploadCalls += 1;
        fakeNow += 60_000;
        return { ok: false, message: "Upload timed out" };
      },
      deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
    };

    let thirdClaimToken = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        nowMs: () => fakeNow,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      thirdClaimToken = claim.claimToken;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: timeoutStorage,
          nowMs: () => fakeNow,
          deadlineMs: 30_000,
          fetchBinary: async (url) => {
            fetchCalls += 1;
            return {
              statusCode: 200,
              finalUrl: url,
              contentType: "image/png",
              bytes: png,
            };
          },
        },
      );
      expect(out.status).toBe("partial");
    }

    expect(fetchCalls).toBe(3);
    expect(uploadCalls).toBe(3);

    const replayOut = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: thirdClaimToken,
      },
      {
        spaceDb,
        storage: timeoutStorage,
        nowMs: () => fakeNow,
        deadlineMs: 30_000,
        fetchBinary: async (url) => {
          fetchCalls += 1;
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );
    expect(replayOut).toEqual({ status: "noop", snapshotId: doc.snapshotId });
    expect(fetchCalls).toBe(3);
    expect(uploadCalls).toBe(3);

    const [docAfter] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(parseMediaRehostState(docAfter?.metadata)?.retryCount).toBe(3);
  });

  test("does not drop untried HTML-only images when 800 earlier images return 404", async () => {
    const png = makeRealPng(16, 16, 0xf1);
    const storage = createInMemoryStorage();

    const htmlOnlyImgs = [
      ...Array.from(
        { length: 800 },
        (_, i) =>
          `<img src="https://cdn.example/dead-html-${i}.png" alt="Dead ${i}" />`,
      ),
      '<img src="https://cdn.example/live-html-801.png" alt="Live 801" />',
    ].join("");
    const docHtml = await seedSpaceDocSnap({
      markdown: "Legacy HTML-only article.",
      sanitizedHtml: `<p>Body</p>${htmlOnlyImgs}`,
    });

    let liveHtmlFetches = 0;
    const fetchHtmlCase = async (url: string) => {
      if (url.includes("dead-html-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      }
      liveHtmlFetches += 1;
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    let batches = 0;
    let totalRehosted = 0;
    while (batches < 20) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: docHtml.spaceId,
        documentId: docHtml.documentId,
        snapshotId: docHtml.snapshotId,
      });
      if (!claim.claimed) break;
      batches += 1;
      const out = await rehostSnapshotMedia(
        {
          spaceId: docHtml.spaceId,
          documentId: docHtml.documentId,
          snapshotId: docHtml.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, fetchBinary: fetchHtmlCase },
      );
      if (out.status === "done" || out.status === "partial") {
        totalRehosted += out.rehostedCount;
      }
      if (out.status === "done") break;
    }
    expect(liveHtmlFetches).toBe(1);
    expect(totalRehosted).toBe(1);

    const [snapHtmlAfter] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, docHtml.snapshotId));
    expect(snapHtmlAfter?.sanitizedHtml).toContain("data-almetia-media=");
    expect(snapHtmlAfter?.sanitizedHtml).not.toContain('src="https://');

    const prior799 = Array.from(
      { length: 799 },
      (_, i) => `mddead${String(i).padStart(58, "0")}`,
    );
    const docMixed = await seedSpaceDocSnap({
      markdown: [
        "![M1](https://cdn.example/md-dead-1.png)",
        "![M2](https://cdn.example/md-dead-2.png)",
      ].join("\n\n"),
      sanitizedHtml:
        '<p>Mixed</p><img src="https://cdn.example/untried-html-801.png" alt="Untried" />',
    });
    const mixedClaim1 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: docMixed.spaceId,
      documentId: docMixed.documentId,
      snapshotId: docMixed.snapshotId,
    });
    expect(mixedClaim1.claimed).toBe(true);
    if (!mixedClaim1.claimed) return;
    const [mixedDocRow] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, docMixed.documentId));
    const mixedState = parseMediaRehostState(mixedDocRow?.metadata);
    if (mixedState === null) throw new Error("Expected mixedState");
    await spaceDb.db
      .update(documents)
      .set({
        metadata: {
          mediaRehost: { ...mixedState, failedUrlHashes: prior799 },
        },
      })
      .where(eq(documents.id, docMixed.documentId));

    const mixedOut1 = await rehostSnapshotMedia(
      {
        spaceId: docMixed.spaceId,
        documentId: docMixed.documentId,
        snapshotId: docMixed.snapshotId,
        claimToken: mixedClaim1.claimToken,
      },
      {
        spaceDb,
        maxCandidates: 2,
        storage: storage.client,
        fetchBinary: async (url) => {
          if (url.includes("md-dead-")) {
            throw new FetchFailed({
              url,
              code: "http_error",
              reason: "HTTP 404",
              retryable: false,
            });
          }
          return {
            statusCode: 200,
            finalUrl: url,
            contentType: "image/png",
            bytes: png,
          };
        },
      },
    );
    expect(mixedOut1.status).toBe("done");

    const [mixedSnapAfter1] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, docMixed.snapshotId));
    expect(mixedSnapAfter1?.sanitizedHtml).not.toContain('src="https://');
    expect(mixedSnapAfter1?.sanitizedHtml).toContain(
      'data-almetia-retry-url="https://cdn.example/untried-html-801.png"',
    );
  });

  test("wraps transientScanCursor across retry passes so image 851 recovers on its second attempt after 850 persistent 503s", async () => {
    const png = makeRealPng(12, 12, 0xaa);
    const storage = createInMemoryStorage();
    const lines = [
      ...Array.from(
        { length: 850 },
        (_, i) => `![Perm503 ${i}](https://cdn.example/perm503-${i}.png)`,
      ),
      "![Recovering 851](https://cdn.example/recovering-851.png)",
    ];
    const doc = await seedSpaceDocSnap({
      markdown: lines.join("\n\n"),
      sanitizedHtml: null,
    });

    let recoveringAttempts = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("perm503-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      recoveringAttempts += 1;
      if (recoveringAttempts === 1) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    let totalRehosted = 0;
    let batches = 0;
    while (batches < 60) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      if (!claim.claimed) {
        expect(claim.reason).toBe("retries_exhausted");
        break;
      }
      batches += 1;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        {
          spaceDb,
          storage: storage.client,
          fetchBinary,
        },
      );
      expect(out.status).toBe("partial");
      if (out.status === "partial") {
        totalRehosted += out.rehostedCount;
      }
    }

    expect(recoveringAttempts).toBe(2);
    expect(totalRehosted).toBe(1);
    const [updatedSnap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(updatedSnap?.markdownContent).toContain(
      "![Recovering 851](almetia-media:",
    );
  });

  test("resumes at the preserved untried PNG on force retry after 800 Markdown 404s exhaust the terminal hash cap", async () => {
    const png = makeRealPng(16, 16, 0xbb);
    const storage = createInMemoryStorage();
    const md404s = Array.from(
      { length: 800 },
      (_, i) => `![Dead ${i}](https://cdn.example/md404-${i}.png)`,
    ).join("\n\n");
    const doc = await seedSpaceDocSnap({
      markdown: md404s,
      sanitizedHtml:
        '<p>Article</p><img src="https://cdn.example/preserved-after-800.png" alt="Preserved" />',
    });

    let pngFetches = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("md404-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      }
      pngFetches += 1;
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: png,
      };
    };

    for (let batch = 0; batch < 16; batch += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, fetchBinary },
      );
      expect(out.status).toBe(batch < 15 ? "partial" : "done");
    }
    expect(pngFetches).toBe(0);

    const forcedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      force: true,
    });
    expect(forcedClaim.claimed).toBe(true);
    if (!forcedClaim.claimed) return;

    const forcedBatch1 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: forcedClaim.claimToken,
      },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(pngFetches).toBe(1);
    expect(
      forcedBatch1.status === "done" || forcedBatch1.status === "partial",
    ).toBe(true);
    if (forcedBatch1.status === "done" || forcedBatch1.status === "partial") {
      expect(forcedBatch1.rehostedCount).toBe(1);
    }

    const [snapAfterForce] = await spaceDb.db
      .select({ sanitizedHtml: documentSnapshots.sanitizedHtml })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, doc.snapshotId));
    expect(snapAfterForce?.sanitizedHtml).toContain("data-almetia-media=");
    expect(snapAfterForce?.sanitizedHtml).not.toContain(
      "preserved-after-800.png",
    );
  });

  test("indexes the cap-ending cursor against post-rewrite remaining URLs when the final batch rehosts images alongside the 800th 404", async () => {
    const validPng = makeRealPng(16, 16, 0xbc);
    const tailPng = makeRealPng(16, 16, 0xbd);
    const storage = createInMemoryStorage();
    const parts: string[] = [];
    for (let i = 0; i < 799; i += 1) {
      parts.push(`![Dead ${i}](https://cdn.example/shrink404-${i}.png)`);
    }
    parts.push("![Good Mid](https://cdn.example/shrink-good-mid.png)");
    parts.push("![Dead 799](https://cdn.example/shrink404-799.png)");
    for (let i = 0; i < 49; i += 1) {
      parts.push(
        `![Good Tail ${i}](https://cdn.example/shrink-good-tail-${i}.png)`,
      );
    }
    const doc = await seedSpaceDocSnap({
      markdown: parts.join("\n\n"),
      sanitizedHtml:
        '<p>Article</p><img src="https://cdn.example/shrink-preserved-html.png" alt="Preserved" />',
    });

    let tailPngFetches = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("shrink404-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      }
      if (url.includes("shrink-preserved-html.png")) {
        tailPngFetches += 1;
        return {
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: tailPng,
        };
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: validPng,
      };
    };

    for (let batch = 0; batch < 17; batch += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, fetchBinary },
      );
      expect(out.status).toBe(batch < 16 ? "partial" : "done");
    }
    expect(tailPngFetches).toBe(0);

    const [docAfterCap] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(
      parseMediaRehostState(docAfterCap?.metadata)?.transientScanCursor,
    ).toBe(800);

    const forcedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      force: true,
    });
    expect(forcedClaim.claimed).toBe(true);
    if (!forcedClaim.claimed) return;

    const forcedBatch1 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: forcedClaim.claimToken,
      },
      { spaceDb, storage: storage.client, fetchBinary },
    );
    expect(tailPngFetches).toBe(1);
    expect(
      forcedBatch1.status === "done" || forcedBatch1.status === "partial",
    ).toBe(true);
    if (forcedBatch1.status === "done" || forcedBatch1.status === "partial") {
      expect(forcedBatch1.rehostedCount).toBe(1);
    }
  });

  test("resumes at a recoverable YouTube thumbnail on first force retry when inline image shares the same URL and succeeds in the cap-ending batch", async () => {
    const validPng = makeRealPng(16, 16, 0xbe);
    const thumbPng = makeRealPng(16, 16, 0xbf);
    const sharedThumbUrl = "https://cdn.example/shared-yt-thumb.png";
    const storage = createInMemoryStorage();
    const parts: string[] = [];
    for (let i = 0; i < 799; i += 1) {
      parts.push(`![Dead ${i}](https://cdn.example/ytcap404-${i}.png)`);
    }
    parts.push("![Good Mid](https://cdn.example/ytcap-good-mid.png)");
    parts.push("![Dead 799](https://cdn.example/ytcap404-799.png)");
    parts.push(`![Inline Thumb](${sharedThumbUrl})`);

    const doc = await seedSpaceDocSnap({
      kind: "video",
      markdown: parts.join("\n\n"),
      sanitizedHtml: null,
      metadata: {
        provider: "youtube",
        thumbnailUrl: sharedThumbUrl,
      },
    });

    let sharedThumbAttempts = 0;
    const fetchBinary = async (url: string) => {
      if (url.includes("ytcap404-")) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      }
      if (url === sharedThumbUrl) {
        sharedThumbAttempts += 1;
        if (sharedThumbAttempts === 2) {
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        }
        return {
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: thumbPng,
        };
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: validPng,
      };
    };

    for (let batch = 0; batch < 17; batch += 1) {
      const claim = await claimSnapshotMediaRehost(spaceDb, {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      const out = await rehostSnapshotMedia(
        {
          spaceId: doc.spaceId,
          documentId: doc.documentId,
          snapshotId: doc.snapshotId,
          claimToken: claim.claimToken,
        },
        { spaceDb, storage: storage.client, concurrency: 1, fetchBinary },
      );
      expect(out.status).toBe(batch < 16 ? "partial" : "done");
    }
    expect(sharedThumbAttempts).toBe(2);

    const [docAfterCap] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    expect(
      parseMediaRehostState(docAfterCap?.metadata)?.transientScanCursor,
    ).toBe(800);

    const forcedClaim = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
      force: true,
    });
    expect(forcedClaim.claimed).toBe(true);
    if (!forcedClaim.claimed) return;

    const forcedBatch1 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: forcedClaim.claimToken,
      },
      { spaceDb, storage: storage.client, concurrency: 1, fetchBinary },
    );
    expect(sharedThumbAttempts).toBe(3);
    expect(
      forcedBatch1.status === "done" || forcedBatch1.status === "partial",
    ).toBe(true);
    if (forcedBatch1.status === "done" || forcedBatch1.status === "partial") {
      expect(forcedBatch1.rehostedCount).toBe(1);
    }

    const [docAfterForce] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    const meta = docAfterForce?.metadata;
    expect(
      typeof meta === "object" &&
        meta !== null &&
        "thumbnailMediaId" in meta &&
        typeof meta.thumbnailMediaId === "string",
    ).toBe(true);
  });

  test("does not let an inline Highlight parity rejection suppress retries for a shared-URL YouTube thumbnail", async () => {
    const thumbPng = makeRealPng(16, 16, 0xc4);
    const sharedParenUrl = "https://cdn.example/shared(1).png";
    const storage = createInMemoryStorage();
    const doc = await seedSpaceDocSnap({
      kind: "video",
      markdown: `Intro\n\n![Thumb](${sharedParenUrl})\n\nOutro`,
      sanitizedHtml: null,
      metadata: {
        provider: "youtube",
        thumbnailUrl: sharedParenUrl,
      },
    });

    let attempts = 0;
    const fetchBinary = async (url: string) => {
      attempts += 1;
      if (attempts === 2) {
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      }
      return {
        statusCode: 200,
        finalUrl: url,
        contentType: "image/png",
        bytes: thumbPng,
      };
    };

    const claim1 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim1.claimed).toBe(true);
    if (!claim1.claimed) return;

    const run1 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim1.claimToken,
      },
      { spaceDb, storage: storage.client, concurrency: 1, fetchBinary },
    );
    expect(run1.status).toBe("partial");
    expect(attempts).toBe(2);

    const claim2 = await claimSnapshotMediaRehost(spaceDb, {
      spaceId: doc.spaceId,
      documentId: doc.documentId,
      snapshotId: doc.snapshotId,
    });
    expect(claim2.claimed).toBe(true);
    if (!claim2.claimed) return;

    const run2 = await rehostSnapshotMedia(
      {
        spaceId: doc.spaceId,
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
        claimToken: claim2.claimToken,
      },
      { spaceDb, storage: storage.client, concurrency: 1, fetchBinary },
    );
    expect(run2.status).toBe("done");
    if (run2.status === "done") {
      expect(run2.rehostedCount).toBe(1);
    }
    expect(attempts).toBe(3);

    const [docAfter] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, doc.documentId));
    const meta = docAfter?.metadata;
    expect(
      typeof meta === "object" &&
        meta !== null &&
        "thumbnailMediaId" in meta &&
        typeof meta.thumbnailMediaId === "string",
    ).toBe(true);
  });

  test("skips legacy Markdown image rewrites that would alter Reader inlineSpans links while preserving safe siblings", () => {
    const innerUrl = "http://fixture.almetia.test/assets/inner.png";
    const outerUrl = "http://fixture.almetia.test/assets/outer.png";
    const siblingUrl = "http://fixture.almetia.test/assets/sibling.png";
    const legacyMarkdown = [
      `![Outer ![Inner](${innerUrl})](${outerUrl})`,
      "",
      `![Sibling](${siblingUrl})`,
    ].join("\n");

    const baseProjection = projectMarkdownToReaderText(legacyMarkdown);
    expect(baseProjection.blocks[0]?.inlineSpans).toEqual([
      {
        startOffset: 7,
        endOffset: 12,
        href: outerUrl,
      },
    ]);

    const outerRef = "almetia-media:11111111-1111-4111-8111-111111111111";
    const siblingRef = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      legacyMarkdown,
      new Map([
        [outerUrl, outerRef],
        [siblingUrl, siblingRef],
      ]),
    );
    expect(result.paritySkipped).toEqual([outerUrl]);
    expect(result.applied.get(siblingUrl)).toBe(siblingRef);
    expect(result.applied.has(outerUrl)).toBe(false);
    expect(result.markdown).toContain(
      `![Outer ![Inner](${innerUrl})](${outerUrl})`,
    );
    expect(result.markdown).toContain(`![Sibling](${siblingRef})`);
    assertProjectionParity(
      baseProjection,
      projectMarkdownToReaderText(result.markdown),
    );
  });
});
