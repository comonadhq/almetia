import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { crc32, deflateSync } from "node:zlib";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documentMedia,
  documentSnapshots,
  highlights,
  projectItems,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import {
  createRehostStorageClient,
  type DnsLookupFn,
  type PinnedSocketConnectFn,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  encodeStorageKey,
  EXTENSION_TOKEN_SCOPES,
  ExtensionTokenExchangeSuccessSchema,
  MEDIA_BUCKET,
  MediaCreateUploadResultSchema,
  MediaFinalizeResultSchema,
  MediaResolveResultSchema,
  PageCaptureResultSchema,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { executeCaptureReplay } from "@almetia/tasks/captures";
import { executeRehostSnapshotMedia } from "@almetia/tasks/media";
import { asc, eq } from "drizzle-orm";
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

const CHROME_EXTENSION_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CHROME_REDIRECT = `https://${CHROME_EXTENSION_ID}.chromiumapp.org/almetia`;
const CHROME_ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}`;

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

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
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

async function deleteStorageObjectDirect(storageKey: string): Promise<void> {
  await fetch(
    `${SUPABASE_URL}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        apikey: SUPABASE_SERVICE_ROLE_KEY,
      },
    },
  );
}

const TrpcResultEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

const CaptureReplayJobSchema = z.object({
  spaceId: z.uuid(),
  captureEventId: z.uuid(),
  claimToken: z.uuid(),
});

const RehostJobSchema = z.object({
  spaceId: z.uuid(),
  documentId: z.uuid(),
  snapshotId: z.uuid(),
  claimToken: z.uuid().optional(),
});

describe("B09 live extension PKCE S256 handoff and page_as_seen Storage E2E [control:b09-page-capture-storage]", () => {
  let spaceDb: SpaceDb;
  let fixtureServer: http.Server;
  let fixturePort = 0;
  let jwksFetch: typeof fetch;
  let signUserJwt: (userId: string) => Promise<string>;
  let pinnedLookup: DnsLookupFn;
  let pinnedConnect: PinnedSocketConnectFn;

  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];
  const uploadedKeysToClean: string[] = [];
  const fixtureRequests: string[] = [];

  const pngBoundHero = makeRealPng(48, 32, 0x33);
  const pngRemoteAsset = makeRealPng(40, 28, 0x77);
  const liveStorage = createRehostStorageClient({
    supabaseUrl: SUPABASE_URL,
    supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
  });

  beforeAll(async () => {
    const bucketCheck = await fetch(
      `${SUPABASE_URL}/storage/v1/bucket/${MEDIA_BUCKET}`,
      {
        headers: {
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          apikey: SUPABASE_SERVICE_ROLE_KEY,
        },
      },
    );
    if (!bucketCheck.ok) {
      throw new Error(
        `Live Supabase Storage bucket ${MEDIA_BUCKET} unavailable at ${SUPABASE_URL}`,
      );
    }

    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b09-storage-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = Object.assign(
      async () =>
        new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      { preconnect: fetch.preconnect },
    );
    signUserJwt = (userId) =>
      new SignJWT({ role: "authenticated", aud: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b09-storage-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(key.privateKey);

    fixtureServer = http.createServer((req, res) => {
      const path = req.url ?? "/";
      fixtureRequests.push(path);
      if (path === "/remote.png") {
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.end(Buffer.from(pngRemoteAsset));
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
      throw new Error("Expected TCP fixture port");
    }
    fixturePort = addr.port;
    pinnedLookup = async (hostname) => {
      if (hostname === "fixture.almetia.test") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      throw new Error(`Unexpected DNS lookup in B09 storage test: ${hostname}`);
    };
    pinnedConnect = (options) =>
      net.connect({
        host: "127.0.0.1",
        port: fixturePort,
        servername: options.servername,
      });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    for (const spaceId of createdSpaceIds) {
      const rows = await spaceDb.db
        .select({ storageKey: documentMedia.storageKey })
        .from(documentMedia)
        .where(eq(documentMedia.spaceId, spaceId));
      for (const row of rows) {
        uploadedKeysToClean.push(row.storageKey);
      }
    }
    for (const key of new Set(uploadedKeysToClean)) {
      await deleteStorageObjectDirect(key).catch(() => undefined);
    }
    for (const userId of createdUserIds) {
      await spaceDb.client`delete from auth.users where id = ${userId}`;
    }
    for (const spaceId of createdSpaceIds) {
      await spaceDb.client`delete from private.document_media_purge_queue where space_id = ${spaceId}::uuid`;
    }
    await spaceDb.close();
  });

  test("round-trips PKCE S256 PAT handoff, pre-uploaded media, page_as_seen replay, selective rehost, re-clip anchor parity, and Settings revocation", async () => {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}, ${`b09-e2e-${userId.slice(0, 8)}@almetia.test`})
    `;
    const [space] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    if (space === undefined) throw new Error("Expected Space for B09 E2E user");
    createdSpaceIds.push(space.id);
    const jwt = await signUserJwt(userId);

    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b09-e2e", fetchFn: jwksFetch },
      jobTransport: transport,
      extensionAuth: { redirectAllowlist: [CHROME_REDIRECT] },
      media: {
        supabaseUrl: SUPABASE_URL,
        supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
      },
    });

    const verifier = `b09-live-verifier-${randomUUID().replace(/-/g, "")}abcdefgh`;
    const challenge = sha256Base64Url(verifier);
    const state = `b09-state-${randomUUID()}`;

    const authResp = await app.request("/trpc/extension.authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        json: {
          browser: "chrome",
          redirectUri: CHROME_REDIRECT,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          state,
          deviceLabel: "Chrome Live E2E",
        },
      }),
    });
    expect(authResp.status).toBe(200);
    const authData = z
      .object({ redirectTo: z.url(), expiresAt: z.iso.datetime() })
      .parse(
        TrpcResultEnvelopeSchema.parse(await authResp.json()).result.data.json,
      );
    const issuedCode = new URL(authData.redirectTo).searchParams.get("code");
    expect(issuedCode).not.toBeNull();

    const tokenResp = await app.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: CHROME_ORIGIN,
      },
      body: JSON.stringify({
        code: issuedCode,
        codeVerifier: verifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(tokenResp.status).toBe(200);
    expect(tokenResp.headers.get("cache-control")).toBe("no-store");
    expect(tokenResp.headers.get("access-control-allow-origin")).toBe(
      CHROME_ORIGIN,
    );
    expect(
      tokenResp.headers.get("access-control-allow-credentials"),
    ).toBeNull();
    const minted = ExtensionTokenExchangeSuccessSchema.parse(
      await tokenResp.json(),
    );
    expect(minted.scopes).toEqual([...EXTENSION_TOKEN_SCOPES]);

    const projectResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
        origin: CHROME_ORIGIN,
      },
      body: JSON.stringify({ name: "B09 Extension Clips" }),
    });
    expect(projectResp.status).toBe(200);
    const project = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await projectResp.json()).project;

    const reserveResp = await app.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({
        mimeType: "image/png",
        byteSize: pngBoundHero.byteLength,
        origin: "clip",
      }),
    });
    expect(reserveResp.status).toBe(200);
    const reserved = MediaCreateUploadResultSchema.parse(
      await reserveResp.json(),
    );
    uploadedKeysToClean.push(reserved.storageKey);

    const putCopy = new Uint8Array(pngBoundHero.byteLength);
    putCopy.set(pngBoundHero);
    const putResp = await fetch(reserved.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: putCopy.buffer,
    });
    expect(putResp.ok).toBe(true);

    const finalizeResp = await app.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({ mediaId: reserved.mediaId }),
    });
    expect(finalizeResp.status).toBe(200);
    const finalized = MediaFinalizeResultSchema.parse(
      await finalizeResp.json(),
    );
    expect(finalized.media.status).toBe("ready");
    expect(finalized.media.width).toBe(48);
    expect(finalized.media.height).toBe(32);

    const victimMediaId = randomUUID();
    const pageUrl = `http://fixture.almetia.test/articles/b09-${randomUUID().slice(0, 8)}`;
    const html1 = `<!doctype html>
      <html>
        <head><title>B09 Live Storage Clip</title></head>
        <body>
          <article>
            <h1>B09 Live Storage Clip</h1>
            <p>Authenticated browser capture preserves exact prose for anchoring Highlights even when later snapshots arrive.</p>
            <p><img src="http://fixture.almetia.test/bound-hero.png" srcset="http://fixture.almetia.test/bound-hero-2x.png 2x" alt="Bound Hero"></p>
            <figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 80" width="160" height="80"><title>inline.svg</title><rect width="160" height="80" fill="#ffffff"/><text x="80" y="45" text-anchor="middle">Chart</text></svg></figure>
            <p><img src="http://fixture.almetia.test/remote.png" alt="Remote Asset"></p>
            <p><img src="almetia-media:${victimMediaId}" data-almetia-media="${victimMediaId}" alt="Spoofed"></p>
          </article>
        </body>
      </html>`;

    const captureResp = await app.request("/v1/captures/page", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
        origin: CHROME_ORIGIN,
      },
      body: JSON.stringify({
        mode: "page_as_seen",
        url: pageUrl,
        title: "Fallback",
        projectId: project.id,
        idempotencyKey: `b09-e2e-clip-1-${randomUUID()}`,
        html: html1,
        uploadedMedia: [
          {
            sourceUrl: "http://fixture.almetia.test/bound-hero.png",
            mediaId: finalized.media.id,
          },
        ],
        remoteMediaUrls: [
          "http://fixture.almetia.test/remote.png",
          "http://fixture.almetia.test/non-dom.png",
        ],
      }),
    });
    expect(captureResp.status).toBe(200);
    expect(captureResp.headers.get("access-control-allow-origin")).toBe(
      CHROME_ORIGIN,
    );
    const capture1 = PageCaptureResultSchema.parse(await captureResp.json());
    expect(capture1.jobQueued).toBe(true);
    expect(capture1.uploadId).not.toBeNull();

    const replayJob1 = transport.runs.find(
      (r) =>
        r.taskId === "capture.replay" &&
        r.payload.captureEventId === capture1.captureEventId,
    );
    expect(replayJob1).toBeDefined();
    const replayPayload1 = CaptureReplayJobSchema.parse(replayJob1?.payload);

    const replayOut1 = await executeCaptureReplay(replayPayload1, {
      spaceDb,
      jobTransport: transport,
      mediaStorage: liveStorage,
    });
    expect(replayOut1.outcome).toBe("completed");
    expect(fixtureRequests).toEqual([]);
    if (
      replayOut1.outcome !== "completed" ||
      replayOut1.resultDocumentId === undefined ||
      replayOut1.resultDocumentId === null
    ) {
      throw new Error("Expected completed B09 E2E replay");
    }
    const documentId = replayOut1.resultDocumentId;

    const rehostJobs = transport.runs.filter(
      (r) =>
        r.taskId === "document.rehost_media" &&
        r.payload.documentId === documentId,
    );
    expect(rehostJobs).toHaveLength(1);
    const rehostPayload = RehostJobSchema.parse(rehostJobs[0]?.payload);

    const rehostOut = await executeRehostSnapshotMedia(rehostPayload, {
      spaceDb,
      storage: liveStorage,
      lookup: pinnedLookup,
      createConnection: pinnedConnect,
    });
    expect(rehostOut.status).toBe("done");
    expect(fixtureRequests).toEqual(["/remote.png"]);

    const snaps1 = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, documentId))
      .orderBy(asc(documentSnapshots.createdAt));
    expect(snaps1).toHaveLength(1);
    const snap1 = snaps1[0];
    if (snap1 === undefined) throw new Error("Expected Snapshot 1");
    expect(snap1.markdownContent).not.toContain(victimMediaId);
    expect(snap1.markdownContent).not.toContain("http://fixture.almetia.test");

    const mediaIds = extractMediaIds(snap1.markdownContent);
    expect(mediaIds).toContain(finalized.media.id);
    expect(mediaIds).toHaveLength(3);

    const resolveResp = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({ mediaIds }),
    });
    expect(resolveResp.status).toBe(200);
    const resolvedMedia = MediaResolveResultSchema.parse(
      await resolveResp.json(),
    );
    expect(resolvedMedia.items).toHaveLength(3);
    for (const item of resolvedMedia.items) {
      const signedResp = await fetch(item.url);
      expect(signedResp.status).toBe(200);
      const bytes = new Uint8Array(await signedResp.arrayBuffer());
      expect(bytes[0]).toBe(0x89);
      expect(bytes[1]).toBe(0x50);
    }

    const memberships = await spaceDb.db
      .select({ projectId: projectItems.projectId })
      .from(projectItems)
      .where(eq(projectItems.documentId, documentId));
    expect(memberships.map((m) => m.projectId)).toContain(project.id);

    const projected = projectMarkdownToReaderText(snap1.markdownContent);
    const quote = "Authenticated browser capture preserves exact prose";
    const startOffset = projected.plainText.indexOf(quote);
    expect(startOffset).toBeGreaterThanOrEqual(0);
    const hlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({
        documentId,
        text: quote,
        anchor: {
          snapshotId: snap1.id,
          exact: quote,
          prefix: "",
          suffix: "",
          startOffset,
          endOffset: startOffset + quote.length,
        },
      }),
    });
    expect(hlResp.status).toBe(200);

    const html2 = `<!doctype html><html><head><title>B09 Live Storage Clip v2</title></head><body><article><h1>B09 Live Storage Clip v2</h1><p>Updated page content saved on re-clip appends a fresh Snapshot while leaving Snapshot 1 and Highlights intact.</p></article></body></html>`;
    const captureResp2 = await app.request("/v1/captures/page", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({
        mode: "page_as_seen",
        url: pageUrl,
        idempotencyKey: `b09-e2e-clip-2-${randomUUID()}`,
        html: html2,
      }),
    });
    expect(captureResp2.status).toBe(200);
    const capture2 = PageCaptureResultSchema.parse(await captureResp2.json());
    const replayJob2 = transport.runs.find(
      (r) =>
        r.taskId === "capture.replay" &&
        r.payload.captureEventId === capture2.captureEventId,
    );
    const replayOut2 = await executeCaptureReplay(
      CaptureReplayJobSchema.parse(replayJob2?.payload),
      { spaceDb, jobTransport: transport, mediaStorage: liveStorage },
    );
    expect(replayOut2.outcome).toBe("completed");
    if (replayOut2.outcome === "completed") {
      expect(replayOut2.resultDocumentId).toBe(documentId);
    }

    const snaps2 = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, documentId))
      .orderBy(asc(documentSnapshots.createdAt));
    expect(snaps2).toHaveLength(2);
    const savedHighlights = await spaceDb.db
      .select()
      .from(highlights)
      .where(eq(highlights.documentId, documentId));
    expect(savedHighlights).toHaveLength(1);
    expect(
      projectMarkdownToReaderText(
        snaps2[0]?.markdownContent ?? "",
      ).plainText.slice(startOffset, startOffset + quote.length),
    ).toBe(quote);

    const revokeResp = await app.request("/trpc/space.revokeToken", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ json: { tokenId: minted.tokenId } }),
    });
    expect(revokeResp.status).toBe(200);

    const afterRevoke = await app.request("/v1/captures/page", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({
        mode: "url_only",
        url: "https://example.invalid/after-revoke",
      }),
    });
    expect(afterRevoke.status).toBe(401);
  });
});
