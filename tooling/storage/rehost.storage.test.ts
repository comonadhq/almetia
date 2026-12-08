import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  type SpaceDb,
  sources,
  spaces,
} from "@almetia/db";
import {
  createRehostStorageClient,
  type DnsLookupFn,
  extractMarkdownImageUrls,
  makeGuardedWebFetchLayer,
  type PinnedSocketConnectFn,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  encodeStorageKey,
  isStorageObjectNotFound,
  MEDIA_BUCKET,
  MediaResolveResultSchema,
  projectMarkdownToReaderText,
  SPACE_DELETE_CONFIRMATION,
} from "@almetia/schemas";
import { executeCaptureReplay } from "@almetia/tasks/captures";
import { executeCacheDocumentUrl } from "@almetia/tasks/documents";
import { executePollFeedSource } from "@almetia/tasks/feeds";
import {
  createStorageDeleteFn,
  executeMediaPurgeSweep,
  executeRehostSnapshotMedia,
} from "@almetia/tasks/media";
import { and, desc, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const SUPABASE_URL = (
  process.env.SUPABASE_URL ?? "http://127.0.0.1:54921"
).replace(/\/+$/, "");
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function makeRealPng(
  width: number,
  height: number,
  fillByte: number,
): Uint8Array {
  const ihdrData = Buffer.from([
    ...u32BE(width),
    ...u32BE(height),
    8,
    2,
    0,
    0,
    0,
  ]);
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * rowLen;
    raw[start] = 0;
    raw.fill(fillByte & 0xff, start + 1, start + rowLen);
  }
  const idat = deflateSync(raw);
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(
      crc32(out.subarray(4, 8 + data.length)) >>> 0,
      8 + data.length,
    );
    return out;
  };
  const buf = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdrData),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function buildMinimalZip(
  entries: readonly { readonly name: string; readonly data: Uint8Array }[],
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  const combined = Buffer.concat([...localParts, centralBuf, eocd]);
  return new Uint8Array(
    combined.buffer,
    combined.byteOffset,
    combined.byteLength,
  );
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function extractMediaIds(markdown: string): string[] {
  const ids = new Set<string>();
  for (const match of markdown.matchAll(
    /almetia-media:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
  )) {
    const id = match[1];
    if (id !== undefined) ids.add(id.toLowerCase());
  }
  return Array.from(ids);
}

async function storageObjectExists(storageKey: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        apikey: SUPABASE_SERVICE_ROLE_KEY,
      },
    },
  );
  if (res.ok) return true;
  const body = await res.text().catch(() => "");
  if (isStorageObjectNotFound(res.status, body)) return false;
  throw new Error(`Unexpected Storage status ${String(res.status)}: ${body}`);
}

const RehostJobPayloadSchema = z.object({
  spaceId: z.uuid(),
  documentId: z.uuid(),
  snapshotId: z.uuid(),
  claimToken: z.uuid().optional(),
});

describe("B07 live Supabase Storage server media rehost integration [control:b07-live-storage-rehost]", () => {
  let spaceDb: SpaceDb;
  let fixtureServer: http.Server;
  let fixturePort = 0;
  let jwksFetch: (url: string) => Promise<Response>;
  let signUserJwt: (userId: string) => Promise<string>;
  let pinnedLookup: DnsLookupFn;
  let pinnedConnect: PinnedSocketConnectFn;

  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];
  const uploadedKeysToClean: string[] = [];

  const pngHero = makeRealPng(64, 48, 0x22);
  const pngSubstack = makeRealPng(48, 32, 0x44);
  const pngCid = makeRealPng(40, 40, 0x66);
  const pngEpub = makeRealPng(36, 28, 0x88);
  const pngFeed = makeRealPng(50, 30, 0xaa);
  const pngReadwise = makeRealPng(44, 34, 0xcc);
  const pngYoutube = makeRealPng(80, 45, 0xee);
  const pngPixel = makeRealPng(1, 1, 0x00);

  const storageConfig = {
    supabaseUrl: SUPABASE_URL,
    supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
  };
  const liveStorage = createRehostStorageClient(storageConfig);

  async function createTestUserAndSpace(label: string) {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}, ${`b07-storage-${label}-${userId.slice(0, 8)}@almetia.test`})
    `;
    const [space] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    if (space === undefined) throw new Error("Expected Space for test user");
    createdSpaceIds.push(space.id);
    return {
      userId,
      spaceId: space.id,
      jwt: await signUserJwt(userId),
    };
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b07-storage-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    signUserJwt = async (userId: string) =>
      new SignJWT({ role: "authenticated", aud: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b07-storage-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(key.privateKey);

    fixtureServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/old-post") {
        res.statusCode = 302;
        res.setHeader(
          "location",
          "http://fixture.almetia.test/2026/mito/index.html",
        );
        res.end();
        return;
      }
      if (url === "/2026/mito/index.html") {
        const html = `<!doctype html><html><head><title>How Hot Are Mitochondria?</title></head><body><article><h1>How Hot Are Mitochondria?</h1><p>Cellular respiration releases heat across inner membranes in living tissues and drives metabolic thermogenesis across diverse eukaryotic cells.</p><p><img src="../assets/hero.png" alt="Hero Chart" /></p><p><a href="http://fixture.almetia.test/zoom"><img src="http://fixture.almetia.test/assets/substack.png" alt="Substack Linked" /></a></p><p><img src="http://fixture.almetia.test/assets/pixel.png" alt="Pixel" /><img src="http://fixture.almetia.test/assets/vector.svg" alt="Vector" /></p></article></body></html>`;
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(html);
        return;
      }
      const binaries: Readonly<
        Record<string, { readonly mime: string; readonly bytes: Uint8Array }>
      > = {
        "/2026/assets/hero.png": { mime: "image/png", bytes: pngHero },
        "/assets/substack.png": { mime: "image/png", bytes: pngSubstack },
        "/assets/feed.png": { mime: "image/png", bytes: pngFeed },
        "/assets/readwise.png": { mime: "image/png", bytes: pngReadwise },
        "/assets/yt-thumb.png": { mime: "image/png", bytes: pngYoutube },
        "/assets/pixel.png": { mime: "image/png", bytes: pngPixel },
        "/assets/paren(1).png": { mime: "image/png", bytes: pngHero },
      };
      const hit = binaries[url];
      if (hit !== undefined) {
        res.statusCode = 200;
        res.setHeader("content-type", hit.mime);
        res.end(Buffer.from(hit.bytes));
        return;
      }
      if (url === "/assets/vector.svg") {
        res.statusCode = 200;
        res.setHeader("content-type", "image/svg+xml");
        res.end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"></svg>',
        );
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      fixtureServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = fixtureServer.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address for fixtureServer");
    }
    fixturePort = addr.port;
    pinnedLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    pinnedConnect = () => net.connect({ host: "127.0.0.1", port: fixturePort });
  });

  afterAll(async () => {
    const deleteObject = createStorageDeleteFn(storageConfig);
    for (const key of uploadedKeysToClean) {
      await deleteObject(key).catch(() => {});
    }
    for (const userId of createdUserIds) {
      await spaceDb.client`delete from auth.users where id = ${userId}`;
    }
    if (createdSpaceIds.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where space_id = any(${createdSpaceIds}::uuid[])
      `;
    }
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await spaceDb.close();
  });

  test("rehosts redirected Web images into private Supabase Storage with byte-identical Reader parity and scrubbed sanitizedHtml [criterion:B07-EXTRACT-1] [criterion:B07-REHOST-1] [criterion:B07-PARITY-1] [prop:b07-zero-drift-rewrite]", async () => {
    const { spaceId, jwt } = await createTestUserAndSpace("web");
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b07", fetchFn: jwksFetch },
      jobTransport: transport,
      media: storageConfig,
    });

    const [docRow] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "old post (fixture.almetia.test)",
        canonicalUrl: "http://fixture.almetia.test/old-post",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    if (docRow === undefined) throw new Error("Expected Document row");

    const cacheRes = await executeCacheDocumentUrl(
      { spaceId, documentId: docRow.id },
      {
        spaceDb,
        webFetchLayer: makeGuardedWebFetchLayer({
          lookup: pinnedLookup,
          createConnection: pinnedConnect,
        }),
        jobTransport: transport,
      },
    );
    expect(cacheRes.status).toBe("ready");

    const rehostRuns = transport.runs.filter(
      (run) => run.taskId === "document.rehost_media",
    );
    expect(rehostRuns).toHaveLength(1);
    const jobPayload = RehostJobPayloadSchema.parse(rehostRuns[0]?.payload);

    const [beforeSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, jobPayload.snapshotId));
    if (beforeSnap === undefined) throw new Error("Expected Snapshot row");
    expect(beforeSnap.markdownContent).toContain(
      "http://fixture.almetia.test/2026/assets/hero.png",
    );
    const beforeProj = projectMarkdownToReaderText(beforeSnap.markdownContent);

    const rehostRes = await executeRehostSnapshotMedia(jobPayload, {
      spaceDb,
      storage: liveStorage,
      lookup: pinnedLookup,
      createConnection: pinnedConnect,
    });
    expect(rehostRes.status).toBe("done");
    if (rehostRes.status === "done") {
      expect(rehostRes.rehostedCount).toBe(2);
    }

    const [afterSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, jobPayload.snapshotId));
    if (afterSnap === undefined) throw new Error("Expected updated Snapshot");

    const afterProj = projectMarkdownToReaderText(afterSnap.markdownContent);
    expect(afterProj.plainText).toBe(beforeProj.plainText);
    expect(afterProj.blocks).toEqual(beforeProj.blocks);
    expect(afterSnap.markdownContent).not.toContain("hero.png");
    expect(afterSnap.markdownContent).not.toContain("substack.png");
    expect(afterSnap.sanitizedHtml ?? "").not.toMatch(/<img[^>]*\bsrc=/i);
    expect(afterSnap.sanitizedHtml ?? "").toContain("data-almetia-media=");

    const mediaIds = extractMediaIds(afterSnap.markdownContent);
    expect(mediaIds).toHaveLength(2);

    const mediaRows = await spaceDb.db
      .select({ id: documentMedia.id, storageKey: documentMedia.storageKey })
      .from(documentMedia)
      .where(eq(documentMedia.spaceId, spaceId));
    for (const row of mediaRows) {
      uploadedKeysToClean.push(row.storageKey);
    }

    const resolveResp = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ mediaIds }),
    });
    expect(resolveResp.status).toBe(200);
    const resolved = MediaResolveResultSchema.parse(await resolveResp.json());
    expect(resolved.items).toHaveLength(2);

    const downloadedHashes = new Set<string>();
    for (const item of resolved.items) {
      const signedFetch = await fetch(item.url);
      expect(signedFetch.status).toBe(200);
      const bytes = new Uint8Array(await signedFetch.arrayBuffer());
      downloadedHashes.add(sha256Hex(bytes));
    }
    expect(downloadedHashes.has(sha256Hex(pngHero))).toBe(true);
    expect(downloadedHashes.has(sha256Hex(pngSubstack))).toBe(true);

    const firstKey = mediaRows[0]?.storageKey;
    if (firstKey !== undefined) {
      const unsignedResp = await fetch(
        `${SUPABASE_URL}/storage/v1/object/public/${MEDIA_BUCKET}/${encodeStorageKey(firstKey)}`,
      );
      expect(unsignedResp.ok).toBe(false);
    }
  });

  test("rehosts Newsletter CID, EPUB chapter, RSS media:content, Readwise HTML, and YouTube thumbnail into private Storage [criterion:B07-SOURCES-1]", async () => {
    const { spaceId, jwt } = await createTestUserAndSpace("sources");
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b07", fetchFn: jwksFetch },
      jobTransport: transport,
      media: storageConfig,
    });

    const epubZip = buildMinimalZip([
      {
        name: "META-INF/container.xml",
        data: Buffer.from(
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
          "utf8",
        ),
      },
      {
        name: "OEBPS/content.opf",
        data: Buffer.from(
          '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Illustrated EPUB</dc:title></metadata><manifest><item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>',
          "utf8",
        ),
      },
      {
        name: "OEBPS/text/ch1.xhtml",
        data: Buffer.from(
          '<html><body><h1>Chapter 1</h1><p>EPUB body text.</p><img src="../images/fig.png" alt="EPUB Figure" /></body></html>',
          "utf8",
        ),
      },
      { name: "OEBPS/images/fig.png", data: pngEpub },
    ]);

    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow === undefined) throw new Error("Expected inboxSlug");

    const claimToken = randomUUID();
    const [emailCapture] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id, provider, idempotency_key, payload_digest, payload, state, claim_token, lease_expires_at
      ) values (
        ${spaceId}::uuid,
        'email',
        ${`email:${randomUUID()}`},
        ${`digest-${randomUUID()}`},
        ${JSON.stringify({
          kind: "resend_email_received",
          emailId: "email_b07_live",
          from: "Editor <editor@example.com>",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: "Inline CID + EPUB Dispatch",
          html: '<p>Newsletter body.</p><p><img src="cid:hero-inline@example" alt="Inline CID" /></p><p><img src="http://fixture.almetia.test/assets/substack.png" alt="Remote" /></p>',
          attachments: [
            {
              id: "att_cid",
              filename: "inline.png",
              content_id: "<hero-inline@example>",
              content_disposition: "inline",
              content_type: "image/png",
              content: Buffer.from(pngCid).toString("base64"),
            },
            {
              id: "att_epub",
              filename: "illustrated.epub",
              content_type: "application/epub+zip",
              content: Buffer.from(epubZip).toString("base64"),
            },
          ],
        })}::jsonb,
        'processing',
        ${claimToken}::uuid,
        now() + interval '5 minutes'
      )
      returning id
    `;
    if (emailCapture === undefined) throw new Error("Expected capture row");

    const emailReplay = await executeCaptureReplay(
      { spaceId, captureEventId: emailCapture.id, claimToken },
      { spaceDb, jobTransport: transport, mediaStorage: liveStorage },
    );
    expect(emailReplay.outcome).toBe("completed");

    const emailSnaps = await spaceDb.db
      .select({
        documentId: documentSnapshots.documentId,
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.spaceId, spaceId));
    expect(emailSnaps).toHaveLength(2);
    for (const snap of emailSnaps) {
      expect(snap.markdownContent).not.toContain("almetia-cid:");
      expect(snap.markdownContent).not.toContain("almetia-epub-asset:");
      expect(snap.sanitizedHtml ?? "").not.toContain("almetia-cid:");
      expect(snap.sanitizedHtml ?? "").not.toContain("almetia-epub-asset:");
      expect(
        extractMediaIds(snap.markdownContent).length,
      ).toBeGreaterThanOrEqual(1);
    }

    const [feedSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId,
        kind: "rss",
        name: "B07 Visual Feed",
        externalId: "https://feed.example/rss.xml",
      })
      .returning({ id: sources.id });
    if (feedSource === undefined) throw new Error("Expected RSS source");
    const filler = Array.from(
      { length: 85 },
      (_, i) => `word${String(i)}`,
    ).join(" ");
    const feedXml = `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>B07 Feed</title><item><title>Full RSS Image Post</title><link>https://feed.example/post-1</link><guid>guid-rss-1</guid><media:content url="http://fixture.almetia.test/assets/feed.png" medium="image" type="image/png" /><content:encoded><![CDATA[<p>${filler}</p>]]></content:encoded></item></channel></rss>`;

    const feedRes = await executePollFeedSource(
      { spaceId, sourceId: feedSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async () => ({
          status: "ok",
          statusCode: 200,
          contentType: "application/rss+xml",
          body: feedXml,
          finalUrl: "https://feed.example/rss.xml",
          etag: null,
          lastModified: null,
        }),
      },
    );
    expect(feedRes.status).toBe("ok");
    expect(feedRes.entriesIngested).toBe(1);

    const rwResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "reader_v3",
        payload: {
          results: [
            {
              id: "rw-b07-live-1",
              title: "Readwise Visual Import",
              source_url: "http://fixture.almetia.test/posts/rw",
              category: "article",
              location: "new",
              html_content:
                '<article><p>Readwise text.</p><img src="/assets/readwise.png" alt="RW Image" /></article>',
            },
          ],
        },
      }),
    });
    expect(rwResp.status).toBe(200);

    const [ytDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "video",
        title: "YouTube B07 Clip",
        canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        metadata: {
          provider: "youtube",
          thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        },
      })
      .returning({ id: documents.id });
    if (ytDoc === undefined) throw new Error("Expected YouTube doc");
    const [ytSnap] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId,
        documentId: ytDoc.id,
        markdownContent: "YouTube summary.",
        sanitizedHtml: "<p>YouTube summary.</p>",
        contentHash: "yt-hash-1",
        extractedWith: "youtube_oembed",
      })
      .returning({ id: documentSnapshots.id });
    if (ytSnap === undefined) throw new Error("Expected YouTube snapshot");

    const rehostJobs = transport.runs
      .filter((r) => r.taskId === "document.rehost_media")
      .map((r) => RehostJobPayloadSchema.parse(r.payload));
    expect(rehostJobs.length).toBeGreaterThanOrEqual(3);

    for (const job of rehostJobs) {
      const outcome = await executeRehostSnapshotMedia(job, {
        spaceDb,
        storage: liveStorage,
        lookup: pinnedLookup,
        createConnection: pinnedConnect,
      });
      expect(outcome.status).toBe("done");
    }

    const ytRehost = await executeRehostSnapshotMedia(
      { spaceId, documentId: ytDoc.id, snapshotId: ytSnap.id },
      {
        spaceDb,
        storage: liveStorage,
        fetchBinary: async (url) => ({
          statusCode: 200,
          finalUrl: url,
          contentType: "image/png",
          bytes: pngYoutube,
        }),
      },
    );
    expect(ytRehost.status).toBe("done");

    const ytLinks = await spaceDb.db
      .select()
      .from(documentMediaLinks)
      .where(
        and(
          eq(documentMediaLinks.spaceId, spaceId),
          eq(documentMediaLinks.documentId, ytDoc.id),
        ),
      );
    expect(ytLinks).toHaveLength(1);
    expect(ytLinks[0]?.snapshotId).toBeNull();

    const allMedia = await spaceDb.db
      .select({
        id: documentMedia.id,
        storageKey: documentMedia.storageKey,
        contentHash: documentMedia.contentHash,
      })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, spaceId),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
        ),
      );
    for (const m of allMedia) {
      uploadedKeysToClean.push(m.storageKey);
      expect(await storageObjectExists(m.storageKey)).toBe(true);
    }
    const hashes = new Set(allMedia.map((m) => m.contentHash));
    expect(hashes.has(sha256Hex(pngCid))).toBe(true);
    expect(hashes.has(sha256Hex(pngEpub))).toBe(true);
    expect(hashes.has(sha256Hex(pngSubstack))).toBe(true);
    expect(hashes.has(sha256Hex(pngFeed))).toBe(true);
    expect(hashes.has(sha256Hex(pngReadwise))).toBe(true);
    expect(hashes.has(sha256Hex(pngYoutube))).toBe(true);
  });

  test("backfills older Snapshots via documents.get with parity skip and anti-loop, and physically purges Storage objects on Space delete [criterion:B07-ONDEMAND-1] [prop:b07-media-storage-safety]", async () => {
    const { spaceId, jwt } = await createTestUserAndSpace("backfill-purge");
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b07", fetchFn: jwksFetch },
      jobTransport: transport,
      media: storageConfig,
    });

    const legacyMd = [
      "[![](http://fixture.almetia.test/assets/substack.png)](https://substack.example/open)",
      "[![alt](http://fixture.almetia.test/assets/paren(1).png)](https://substack.example/x) tail",
      "![Missing](http://fixture.almetia.test/assets/missing-404.png)",
    ].join("\n\n");
    const beforeProj = projectMarkdownToReaderText(legacyMd);

    const [docRow] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Older Substack Snapshot",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    if (docRow === undefined) throw new Error("Expected legacy Document");
    const [snapRow] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId,
        documentId: docRow.id,
        markdownContent: legacyMd,
        sanitizedHtml:
          '<p><img src="http://fixture.almetia.test/assets/substack.png"></p>',
        contentHash: "legacy-hash-1",
        extractedWith: "defuddle",
      })
      .returning({ id: documentSnapshots.id });
    if (snapRow === undefined) throw new Error("Expected legacy Snapshot");

    const getResp1 = await app.request(
      `/v1/documents/detail?documentId=${docRow.id}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(getResp1.status).toBe(200);
    const queued = transport.runs.filter(
      (r) => r.taskId === "document.rehost_media",
    );
    expect(queued).toHaveLength(1);

    const runOutcome = await executeRehostSnapshotMedia(
      RehostJobPayloadSchema.parse(queued[0]?.payload),
      {
        spaceDb,
        storage: liveStorage,
        lookup: pinnedLookup,
        createConnection: pinnedConnect,
      },
    );
    expect(runOutcome.status).toBe("done");

    const [updatedSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.id, snapRow.id));
    if (updatedSnap === undefined) throw new Error("Expected updated snap");

    const afterProj = projectMarkdownToReaderText(updatedSnap.markdownContent);
    expect(afterProj.plainText).toBe(beforeProj.plainText);
    expect(afterProj.blocks).toEqual(beforeProj.blocks);
    expect(extractMediaIds(updatedSnap.markdownContent)).toHaveLength(1);
    expect(updatedSnap.markdownContent).toContain("paren(1).png");
    expect(extractMarkdownImageUrls(updatedSnap.markdownContent)).toContain(
      "http://fixture.almetia.test/assets/missing-404.png",
    );

    const getResp2 = await app.request(
      `/v1/documents/detail?documentId=${docRow.id}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(getResp2.status).toBe(200);
    expect(
      transport.runs.filter((r) => r.taskId === "document.rehost_media"),
    ).toHaveLength(1);

    const storedRows = await spaceDb.db
      .select({ storageKey: documentMedia.storageKey })
      .from(documentMedia)
      .where(
        and(
          eq(documentMedia.spaceId, spaceId),
          eq(documentMedia.status, "ready"),
          isNull(documentMedia.deletedAt),
        ),
      )
      .orderBy(desc(documentMedia.createdAt));
    expect(storedRows).toHaveLength(1);
    const liveKey = storedRows[0]?.storageKey ?? "";
    expect(await storageObjectExists(liveKey)).toBe(true);

    const delResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(delResp.status).toBe(200);

    const sweep = await executeMediaPurgeSweep({
      spaceDb,
      deleteObject: createStorageDeleteFn(storageConfig),
    });
    expect(sweep.purgedCount).toBeGreaterThanOrEqual(1);
    expect(await storageObjectExists(liveKey)).toBe(false);
  });
});
