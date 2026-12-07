import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  encodeZipArchive,
  ExportBundleV1Schema,
  listZipBinaryEntries,
  MEDIA_BUCKET,
  MediaCreateUploadResultSchema,
  MediaFinalizeResultSchema,
  MediaResolveResultSchema,
  SPACE_DELETE_CONFIRMATION,
} from "@almetia/schemas";
import { executeMediaPurgeSweep } from "@almetia/tasks/media";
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

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function u16BE(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function u16LE(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u32LE(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function makePng(width: number, height: number, tag: number): Uint8Array {
  const ihdrData = [...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0];
  const textPayload = [...ascii("Comment"), 0, tag & 0xff];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32BE(13),
    ...ascii("IHDR"),
    ...ihdrData,
    0,
    0,
    0,
    0,
    ...u32BE(textPayload.length),
    ...ascii("tEXt"),
    ...textPayload,
    0,
    0,
    0,
    0,
    ...u32BE(0),
    ...ascii("IEND"),
    0,
    0,
    0,
    0,
  ]);
}

function makeJpeg(width: number, height: number, tag: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    ...u16BE(16),
    ...ascii("JFIF"),
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00,
    0xff,
    0xfe,
    ...u16BE(3),
    tag & 0xff,
    0xff,
    0xc0,
    ...u16BE(11),
    0x08,
    ...u16BE(height),
    ...u16BE(width),
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    ...u16BE(8),
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0x00,
    0xff,
    0xd9,
  ]);
}

function makeGif(width: number, height: number): Uint8Array {
  return new Uint8Array([
    ...ascii("GIF89a"),
    ...u16LE(width),
    ...u16LE(height),
    0x00,
    0x00,
    0x00,
    0x3b,
  ]);
}

function makeWebpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const chunkPayload = [0x2f, ...u32LE(bits), 0x00, 0x00, 0x00, 0x00, 0x00];
  const riffSize = 4 + 8 + chunkPayload.length;
  return new Uint8Array([
    ...ascii("RIFF"),
    ...u32LE(riffSize),
    ...ascii("WEBP"),
    ...ascii("VP8L"),
    ...u32LE(chunkPayload.length),
    ...chunkPayload,
  ]);
}

function isoBox(type: string, payload: readonly number[]): number[] {
  return [...u32BE(8 + payload.length), ...ascii(type), ...payload];
}

function makeAvif(width: number, height: number): Uint8Array {
  const ftyp = isoBox("ftyp", [
    ...ascii("avif"),
    ...u32BE(0),
    ...ascii("mif1"),
    ...ascii("avif"),
  ]);
  const ispe = isoBox("ispe", [0, 0, 0, 0, ...u32BE(width), ...u32BE(height)]);
  const ipco = isoBox("ipco", ispe);
  const iprp = isoBox("iprp", ipco);
  const meta = isoBox("meta", [0, 0, 0, 0, ...iprp]);
  return new Uint8Array([...ftyp, ...meta]);
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function storageObjectExists(storageKey: string): Promise<boolean> {
  const encoded = storageKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetch(
    `${SUPABASE_URL}/storage/v1/object/authenticated/${MEDIA_BUCKET}/${encoded}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        apikey: SUPABASE_SERVICE_ROLE_KEY,
      },
    },
  );
  return response.ok;
}

async function deleteStorageObjectDirect(storageKey: string): Promise<void> {
  const encoded = storageKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  await fetch(`${SUPABASE_URL}/storage/v1/object/${MEDIA_BUCKET}/${encoded}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: SUPABASE_SERVICE_ROLE_KEY,
    },
  });
}

async function uploadToSignedUrl(
  uploadUrl: string,
  mimeType: string,
  bytes: Uint8Array,
): Promise<Response> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": mimeType,
    },
    body: copy.buffer,
  });
}

const McpToolCallResponseSchema = z.object({
  result: z
    .object({
      content: z.array(z.object({ text: z.string() })).optional(),
      isError: z.boolean().optional(),
      tools: z.array(z.object({ name: z.string() })).optional(),
    })
    .optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
});

const TrpcResultEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

describe("B06 live Supabase Storage media doors, binary export, and out-of-cascade purge [control:b06-media-doors] [control:b06-media-export-purge]", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: typeof fetch;
  let signUserJwt: (userId: string) => Promise<string>;
  const createdUserIds: string[] = [];
  const createdStorageKeys: string[] = [];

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
        `Live Supabase Storage container ${MEDIA_BUCKET} is unavailable at ${SUPABASE_URL} (HTTP ${String(bucketCheck.status)}). Start Supabase with \`bun run supabase:start:storage\`.`,
      );
    }

    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b06-storage-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = Object.assign(
      async () =>
        new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      { preconnect: fetch.preconnect },
    );
    signUserJwt = (userId) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b06-storage-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(key.privateKey);
  });

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      await deleteStorageObjectDirect(key).catch(() => undefined);
    }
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

  async function seedUserSpace(label: string): Promise<{
    readonly userId: string;
    readonly spaceId: string;
    readonly jwt: string;
  }> {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`b06-${label}-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.client<{ readonly id: string }[]>`
      select id from public.spaces where owner_id = ${userId}::uuid limit 1
    `;
    const spaceId = rows[0]?.id;
    if (spaceId === undefined) {
      throw new Error("Expected trigger-created Space");
    }
    const jwt = await signUserJwt(userId);
    return { userId, spaceId, jwt };
  }

  async function seedDocumentAndSnapshot(
    spaceId: string,
    title: string,
  ): Promise<{ readonly documentId: string; readonly snapshotId: string }> {
    const docRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.documents (space_id, kind, title)
      values (${spaceId}::uuid, 'web', ${title})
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
        ${spaceId}::uuid, ${documentId}::uuid, ${`# ${title}`}, ${`<p>${title}</p>`},
        'defuddle', ${sha256Hex(`${title}-${documentId}`)}
      )
      returning id
    `;
    const snapshotId = snapRows[0]?.id;
    if (snapshotId === undefined) {
      throw new Error("Expected Snapshot row");
    }
    return { documentId, snapshotId };
  }

  function buildApp(options?: {
    readonly beforePublish?: (() => Promise<void>) | undefined;
    readonly nowMs?: (() => number) | undefined;
  }) {
    return createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b06", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      spaceDelete: {
        supabaseUrl: SUPABASE_URL,
        supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
      },
      media: {
        supabaseUrl: SUPABASE_URL,
        supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
        beforePublish: options?.beforePublish,
        nowMs: options?.nowMs,
      },
      ...(options?.nowMs !== undefined
        ? { billing: { nowMs: options.nowMs } }
        : {}),
    });
  }

  test("round-trips upload, finalize, and 600s resolve across REST, tRPC, and MCP while enforcing verification, URL single-use, retries, expiry, and lapsed Space rules", async () => {
    const owner = await seedUserSpace("doors");
    const doc = await seedDocumentAndSnapshot(
      owner.spaceId,
      "3-Door Media Doc",
    );
    const app = buildApp();

    // 1. REST /v1: reserve -> early finalize (409 retryable) -> PUT PNG -> finalize -> repeat finalize -> reuse URL blocked -> resolve
    const pngBytes = makePng(120, 80, 1);
    const pngHash = sha256Hex(pngBytes);
    const restReserve = await app.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({
        mimeType: "image/png",
        byteSize: pngBytes.byteLength,
        origin: "upload",
        documentId: doc.documentId,
        snapshotId: doc.snapshotId,
      }),
    });
    expect(restReserve.status).toBe(200);
    const reserved = MediaCreateUploadResultSchema.parse(
      await restReserve.json(),
    );
    createdStorageKeys.push(reserved.storageKey);

    const earlyFinalize = await app.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({
        mediaId: reserved.mediaId,
        expectedSha256: pngHash,
      }),
    });
    expect(earlyFinalize.status).toBe(409);

    const uploadRes = await uploadToSignedUrl(
      reserved.uploadUrl,
      "image/png",
      pngBytes,
    );
    expect(uploadRes.ok).toBe(true);

    const restFinalize = await app.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({
        mediaId: reserved.mediaId,
        expectedSha256: pngHash,
      }),
    });
    expect(restFinalize.status).toBe(200);
    const finalized = MediaFinalizeResultSchema.parse(
      await restFinalize.json(),
    );
    expect(finalized.deduplicated).toBe(false);
    expect(finalized.media.id).toBe(reserved.mediaId);
    expect(finalized.media.width).toBe(120);
    expect(finalized.media.height).toBe(80);
    expect(finalized.media.contentHash).toBe(pngHash);
    expect(finalized.media.expiresAt).toBeNull();

    // Lost-response repeat finalize returns the exact same canonical ID.
    const repeatFinalize = await app.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({
        mediaId: reserved.mediaId,
        expectedSha256: pngHash,
      }),
    });
    expect(repeatFinalize.status).toBe(200);
    const repeated = MediaFinalizeResultSchema.parse(
      await repeatFinalize.json(),
    );
    expect(repeated.media.id).toBe(reserved.mediaId);

    // Reusing the signed upload URL after finalize cannot overwrite the ready object.
    const overwriteAttempt = await uploadToSignedUrl(
      reserved.uploadUrl,
      "image/png",
      makePng(32, 32, 99),
    );
    expect(overwriteAttempt.ok).toBe(false);

    const restResolve = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ mediaIds: [reserved.mediaId] }),
    });
    expect(restResolve.status).toBe(200);
    const resolved = MediaResolveResultSchema.parse(await restResolve.json());
    expect(resolved.items).toHaveLength(1);
    const resolvedUrl = resolved.items[0]?.url;
    if (resolvedUrl === undefined) {
      throw new Error("Expected resolved signed URL");
    }
    const downloaded = await fetch(resolvedUrl);
    expect(downloaded.status).toBe(200);
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual(
      Array.from(pngBytes),
    );

    // 2. tRPC /trpc: verify JPEG, GIF, WebP, and AVIF uploads round-trip cleanly.
    const formats: readonly {
      readonly mimeType:
        "image/jpeg" | "image/gif" | "image/webp" | "image/avif";
      readonly bytes: Uint8Array;
      readonly width: number;
      readonly height: number;
    }[] = [
      {
        mimeType: "image/jpeg",
        bytes: makeJpeg(200, 100, 2),
        width: 200,
        height: 100,
      },
      { mimeType: "image/gif", bytes: makeGif(64, 48), width: 64, height: 48 },
      {
        mimeType: "image/webp",
        bytes: makeWebpVp8l(96, 72),
        width: 96,
        height: 72,
      },
      {
        mimeType: "image/avif",
        bytes: makeAvif(160, 90),
        width: 160,
        height: 90,
      },
    ];
    for (const fmt of formats) {
      const trpcRes = await app.request("/trpc/media.createUpload", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({
          json: {
            mimeType: fmt.mimeType,
            byteSize: fmt.bytes.byteLength,
            documentId: doc.documentId,
            snapshotId: doc.snapshotId,
          },
        }),
      });
      expect(trpcRes.status).toBe(200);
      const envelope = TrpcResultEnvelopeSchema.parse(await trpcRes.json());
      const resData = MediaCreateUploadResultSchema.parse(
        envelope.result.data.json,
      );
      createdStorageKeys.push(resData.storageKey);

      const putFmt = await uploadToSignedUrl(
        resData.uploadUrl,
        fmt.mimeType,
        fmt.bytes,
      );
      expect(putFmt.ok).toBe(true);

      const finRes = await app.request("/trpc/media.finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({
          json: {
            mediaId: resData.mediaId,
            expectedSha256: sha256Hex(fmt.bytes),
          },
        }),
      });
      expect(finRes.status).toBe(200);
      const finEnv = TrpcResultEnvelopeSchema.parse(await finRes.json());
      const finData = MediaFinalizeResultSchema.parse(finEnv.result.data.json);
      expect(finData.media.mimeType).toBe(fmt.mimeType);
      expect(finData.media.width).toBe(fmt.width);
      expect(finData.media.height).toBe(fmt.height);
    }

    // 3. MCP /mcp: owner PAT exercises media_create_upload -> media_finalize -> media_resolve.
    const ownerPat = `alm_pat_b06_owner_${randomUUID().replaceAll("-", "")}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${owner.spaceId}::uuid, 'b06-owner-pat', ${sha256Hex(ownerPat)}, ${["documents:read", "documents:write"]})
    `;
    const mcpPng = makePng(50, 40, 7);
    const mcpCreate = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ownerPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "media_create_upload",
          arguments: {
            mimeType: "image/png",
            byteSize: mcpPng.byteLength,
            documentId: doc.documentId,
          },
        },
      }),
    });
    expect(mcpCreate.status).toBe(200);
    const mcpCreateParsed = McpToolCallResponseSchema.parse(
      await mcpCreate.json(),
    );
    const mcpReserved = MediaCreateUploadResultSchema.parse(
      JSON.parse(mcpCreateParsed.result?.content?.[0]?.text ?? "{}"),
    );
    createdStorageKeys.push(mcpReserved.storageKey);
    expect(
      (await uploadToSignedUrl(mcpReserved.uploadUrl, "image/png", mcpPng)).ok,
    ).toBe(true);

    const mcpFin = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ownerPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "media_finalize",
          arguments: { mediaId: mcpReserved.mediaId },
        },
      }),
    });
    expect(mcpFin.status).toBe(200);
    const mcpFinParsed = McpToolCallResponseSchema.parse(await mcpFin.json());
    expect(mcpFinParsed.result?.isError).not.toBe(true);

    const mcpResolve = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ownerPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "media_resolve",
          arguments: { mediaIds: [mcpReserved.mediaId] },
        },
      }),
    });
    expect(mcpResolve.status).toBe(200);
    const mcpResolveParsed = McpToolCallResponseSchema.parse(
      await mcpResolve.json(),
    );
    const mcpResolvedData = MediaResolveResultSchema.parse(
      JSON.parse(mcpResolveParsed.result?.content?.[0]?.text ?? "{}"),
    );
    expect(mcpResolvedData.items).toHaveLength(1);

    // 4. Reject SVG, 1x1 tracker, MIME spoof, hash mismatch, truncated PNG -> purge deletes rejected Storage objects.
    const badPayloads: readonly {
      readonly declaredMime: "image/png" | "image/jpeg";
      readonly bytes: Uint8Array;
      readonly expectedSha256?: string | undefined;
    }[] = [
      {
        declaredMime: "image/png",
        bytes: new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        ),
      },
      { declaredMime: "image/png", bytes: makePng(1, 1, 9) },
      { declaredMime: "image/jpeg", bytes: makePng(32, 32, 10) },
      {
        declaredMime: "image/png",
        bytes: makePng(32, 32, 11),
        expectedSha256: "f".repeat(64),
      },
      {
        declaredMime: "image/png",
        bytes: makePng(32, 32, 12).subarray(0, 26),
      },
    ];
    const rejectedKeys: string[] = [];
    for (const bad of badPayloads) {
      const r = await app.request("/v1/media/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({
          mimeType: bad.declaredMime,
          byteSize: Math.max(1, bad.bytes.byteLength),
        }),
      });
      expect(r.status).toBe(200);
      const resBad = MediaCreateUploadResultSchema.parse(await r.json());
      createdStorageKeys.push(resBad.storageKey);
      rejectedKeys.push(resBad.storageKey);
      expect(
        (await uploadToSignedUrl(resBad.uploadUrl, bad.declaredMime, bad.bytes))
          .ok,
      ).toBe(true);

      const f = await app.request("/v1/media/finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({
          mediaId: resBad.mediaId,
          ...(bad.expectedSha256 !== undefined
            ? { expectedSha256: bad.expectedSha256 }
            : {}),
        }),
      });
      expect(f.status).toBe(400);
    }

    await executeMediaPurgeSweep({
      spaceDb,
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    for (const key of rejectedKeys) {
      expect(await storageObjectExists(key)).toBe(false);
    }

    // 5. Lapsed Space: reserve + finalize return 402 PAYMENT_REQUIRED while resolve stays 200 OK.
    const preLapseReserve = await app.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({
        mimeType: "image/png",
        byteSize: pngBytes.byteLength,
      }),
    });
    expect(preLapseReserve.status).toBe(200);
    const preLapse = MediaCreateUploadResultSchema.parse(
      await preLapseReserve.json(),
    );
    createdStorageKeys.push(preLapse.storageKey);
    expect(
      (
        await uploadToSignedUrl(
          preLapse.uploadUrl,
          "image/png",
          makePng(40, 40, 20),
        )
      ).ok,
    ).toBe(true);

    await spaceDb.client`
      update public.spaces set plan = 'lapsed' where id = ${owner.spaceId}::uuid
    `;
    const lapsedReserve = await app.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ mimeType: "image/png", byteSize: 64 }),
    });
    expect(lapsedReserve.status).toBe(402);

    const lapsedFinalize = await app.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ mediaId: preLapse.mediaId }),
    });
    expect(lapsedFinalize.status).toBe(402);

    const lapsedResolve = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ mediaIds: [reserved.mediaId] }),
    });
    expect(lapsedResolve.status).toBe(200);
    expect(
      MediaResolveResultSchema.parse(await lapsedResolve.json()).items,
    ).toHaveLength(1);
  });

  test("converges concurrent Space-wide deduplication to one canonical ID, keeps both links, purges loser object, and isolates another Space", async () => {
    const spaceA = await seedUserSpace("dedup-a");
    const spaceB = await seedUserSpace("dedup-b");
    const doc1 = await seedDocumentAndSnapshot(spaceA.spaceId, "Dedup Doc 1");
    const doc2 = await seedDocumentAndSnapshot(spaceA.spaceId, "Dedup Doc 2");
    const docB = await seedDocumentAndSnapshot(spaceB.spaceId, "Space B Doc");

    let arrived = 0;
    let releaseBarrier: (() => void) | null = null;
    const barrierPromise = new Promise<void>((resolveBarrier) => {
      releaseBarrier = resolveBarrier;
    });

    const raceApp = buildApp({
      beforePublish: async () => {
        arrived += 1;
        if (arrived === 2 && releaseBarrier !== null) {
          releaseBarrier();
        }
        await barrierPromise;
      },
    });

    const sharedBytes = makePng(144, 96, 42);
    const [res1, res2] = await Promise.all([
      raceApp.request("/v1/media/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${spaceA.jwt}`,
        },
        body: JSON.stringify({
          mimeType: "image/png",
          byteSize: sharedBytes.byteLength,
          documentId: doc1.documentId,
          snapshotId: doc1.snapshotId,
        }),
      }),
      raceApp.request("/v1/media/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${spaceA.jwt}`,
        },
        body: JSON.stringify({
          mimeType: "image/png",
          byteSize: sharedBytes.byteLength,
          documentId: doc2.documentId,
          snapshotId: doc2.snapshotId,
        }),
      }),
    ]);
    const up1 = MediaCreateUploadResultSchema.parse(await res1.json());
    const up2 = MediaCreateUploadResultSchema.parse(await res2.json());
    createdStorageKeys.push(up1.storageKey, up2.storageKey);

    expect(
      (await uploadToSignedUrl(up1.uploadUrl, "image/png", sharedBytes)).ok,
    ).toBe(true);
    expect(
      (await uploadToSignedUrl(up2.uploadUrl, "image/png", sharedBytes)).ok,
    ).toBe(true);

    const [fin1Res, fin2Res] = await Promise.all([
      raceApp.request("/v1/media/finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${spaceA.jwt}`,
        },
        body: JSON.stringify({ mediaId: up1.mediaId }),
      }),
      raceApp.request("/v1/media/finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${spaceA.jwt}`,
        },
        body: JSON.stringify({ mediaId: up2.mediaId }),
      }),
    ]);
    expect(fin1Res.status).toBe(200);
    expect(fin2Res.status).toBe(200);
    const fin1 = MediaFinalizeResultSchema.parse(await fin1Res.json());
    const fin2 = MediaFinalizeResultSchema.parse(await fin2Res.json());

    expect(fin1.media.id).toBe(fin2.media.id);
    expect([fin1.deduplicated, fin2.deduplicated].sort()).toEqual([
      false,
      true,
    ]);

    const canonicalId = fin1.media.id;
    const loserId = canonicalId === up1.mediaId ? up2.mediaId : up1.mediaId;
    const winnerKey = `${spaceA.spaceId}/${canonicalId}`;
    const loserKey = `${spaceA.spaceId}/${loserId}`;

    // Repeat finalize on the losing media ID still returns the canonical ID.
    const normalApp = buildApp();
    const repeatLoser = await normalApp.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${spaceA.jwt}`,
      },
      body: JSON.stringify({ mediaId: loserId }),
    });
    expect(repeatLoser.status).toBe(200);
    const repeatLoserParsed = MediaFinalizeResultSchema.parse(
      await repeatLoser.json(),
    );
    expect(repeatLoserParsed.media.id).toBe(canonicalId);
    expect(repeatLoserParsed.deduplicated).toBe(true);

    const links = await spaceDb.client<{ readonly document_id: string }[]>`
      select document_id from public.document_media_links
      where space_id = ${spaceA.spaceId}::uuid and media_id = ${canonicalId}::uuid
    `;
    expect(links.map((l) => l.document_id).sort()).toEqual(
      [doc1.documentId, doc2.documentId].sort(),
    );

    await executeMediaPurgeSweep({
      spaceDb,
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    expect(await storageObjectExists(winnerKey)).toBe(true);
    expect(await storageObjectExists(loserKey)).toBe(false);

    // Identical bytes in Space B get an independent canonical ID and cannot resolve Space A's media.
    const upBRes = await normalApp.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${spaceB.jwt}`,
      },
      body: JSON.stringify({
        mimeType: "image/png",
        byteSize: sharedBytes.byteLength,
        documentId: docB.documentId,
      }),
    });
    const upB = MediaCreateUploadResultSchema.parse(await upBRes.json());
    createdStorageKeys.push(upB.storageKey);
    expect(
      (await uploadToSignedUrl(upB.uploadUrl, "image/png", sharedBytes)).ok,
    ).toBe(true);
    const finBRes = await normalApp.request("/v1/media/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${spaceB.jwt}`,
      },
      body: JSON.stringify({ mediaId: upB.mediaId }),
    });
    const finB = MediaFinalizeResultSchema.parse(await finBRes.json());
    expect(finB.deduplicated).toBe(false);
    expect(finB.media.id).not.toBe(canonicalId);

    const crossSpaceResolve = await normalApp.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${spaceB.jwt}`,
      },
      body: JSON.stringify({ mediaIds: [canonicalId] }),
    });
    expect(crossSpaceResolve.status).toBe(200);
    expect(
      MediaResolveResultSchema.parse(await crossSpaceResolve.json()).items,
    ).toEqual([]);
  });

  test("enforces Agent Grant source:read isolation, hides unattached media, packs verified Space and Project binary ZIPs, and purges on last unlink and Space delete", async () => {
    const owner = await seedUserSpace("export-grant");
    const app = buildApp();

    const projRows = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.projects (space_id, name)
      values (${owner.spaceId}::uuid, 'B06 Granted Export Project')
      returning id
    `;
    const projectId = projRows[0]?.id;
    if (projectId === undefined) {
      throw new Error("Expected Project row");
    }

    const grantedDoc = await seedDocumentAndSnapshot(
      owner.spaceId,
      "Granted Project Doc",
    );
    const sharedDoc = await seedDocumentAndSnapshot(
      owner.spaceId,
      "Second Shared Doc",
    );
    const inboxDoc = await seedDocumentAndSnapshot(
      owner.spaceId,
      "Outside Inbox Doc",
    );
    await spaceDb.client`
      insert into public.project_items (space_id, project_id, document_id)
      values (${owner.spaceId}::uuid, ${projectId}::uuid, ${grantedDoc.documentId}::uuid)
    `;

    const uploadAndFinalize = async (
      bytes: Uint8Array,
      mimeType: "image/png" | "image/jpeg",
      target?: { readonly documentId: string; readonly snapshotId?: string },
    ) => {
      const r = await app.request("/v1/media/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({
          mimeType,
          byteSize: bytes.byteLength,
          ...(target !== undefined ? target : {}),
        }),
      });
      expect(r.status).toBe(200);
      const up = MediaCreateUploadResultSchema.parse(await r.json());
      createdStorageKeys.push(up.storageKey);
      expect((await uploadToSignedUrl(up.uploadUrl, mimeType, bytes)).ok).toBe(
        true,
      );
      const f = await app.request("/v1/media/finalize", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.jwt}`,
        },
        body: JSON.stringify({ mediaId: up.mediaId }),
      });
      expect(f.status).toBe(200);
      return MediaFinalizeResultSchema.parse(await f.json());
    };

    const grantedBytes = makePng(110, 70, 51);
    const inboxBytes = makeJpeg(130, 90, 52);
    const unattachedBytes = makePng(88, 66, 53);

    const grantedMedia = await uploadAndFinalize(grantedBytes, "image/png", {
      documentId: grantedDoc.documentId,
      snapshotId: grantedDoc.snapshotId,
    });
    // Also link grantedMedia to sharedDoc via deduplication upload!
    const sharedMedia = await uploadAndFinalize(grantedBytes, "image/png", {
      documentId: sharedDoc.documentId,
      snapshotId: sharedDoc.snapshotId,
    });
    expect(sharedMedia.media.id).toBe(grantedMedia.media.id);
    expect(sharedMedia.deduplicated).toBe(true);

    const inboxMedia = await uploadAndFinalize(inboxBytes, "image/jpeg", {
      documentId: inboxDoc.documentId,
      snapshotId: inboxDoc.snapshotId,
    });
    const unattachedMedia = await uploadAndFinalize(
      unattachedBytes,
      "image/png",
    );
    expect(unattachedMedia.media.expiresAt).not.toBeNull();

    // Agent Grant A: documents:read ONLY -> denied media.resolve and omitted in MCP tools/list.
    const docsOnlyPat = `alm_pat_b06_docs_only_${randomUUID().replaceAll("-", "")}`;
    const docsOnlyTok = await spaceDb.client<{ readonly id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${owner.spaceId}::uuid, 'docs-only', ${sha256Hex(docsOnlyPat)}, ${["projects:read", "documents:read"]})
      returning id
    `;
    const docsOnlyTokId = docsOnlyTok[0]?.id;
    if (docsOnlyTokId === undefined) {
      throw new Error("Expected docs-only API token ID");
    }
    const docsOnlyGrant = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
      values (${owner.spaceId}::uuid, 'docs-only-grant', ${docsOnlyTokId}::uuid, ${["projects:read", "documents:read"]}, now() + interval '1 day')
      returning id
    `;
    const docsOnlyGrantId = docsOnlyGrant[0]?.id;
    if (docsOnlyGrantId === undefined) {
      throw new Error("Expected docs-only grant ID");
    }
    await spaceDb.client`
      insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${owner.spaceId}::uuid, ${docsOnlyGrantId}::uuid, ${projectId}::uuid)
    `;

    const docsOnlyResolve = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${docsOnlyPat}`,
      },
      body: JSON.stringify({ mediaIds: [grantedMedia.media.id] }),
    });
    expect(docsOnlyResolve.status).toBe(403);

    const docsOnlyMcpList = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${docsOnlyPat}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    });
    const docsOnlyTools =
      McpToolCallResponseSchema.parse(
        await docsOnlyMcpList.json(),
      ).result?.tools?.map((t) => t.name) ?? [];
    expect(docsOnlyTools).not.toContain("media_resolve");

    // Agent Grant B: source:read -> resolves ONLY grantedMedia (hides inboxMedia and unattachedMedia) and blocks write doors.
    const sourceReadPat = `alm_pat_b06_source_read_${randomUUID().replaceAll("-", "")}`;
    const sourceReadTok = await spaceDb.client<{ readonly id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${owner.spaceId}::uuid, 'source-read', ${sha256Hex(sourceReadPat)}, ${["projects:read", "source:read"]})
      returning id
    `;
    const sourceReadTokId = sourceReadTok[0]?.id;
    if (sourceReadTokId === undefined) {
      throw new Error("Expected source:read API token ID");
    }
    const sourceReadGrant = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
      values (${owner.spaceId}::uuid, 'source-read-grant', ${sourceReadTokId}::uuid, ${["projects:read", "source:read"]}, now() + interval '1 day')
      returning id
    `;
    const sourceReadGrantId = sourceReadGrant[0]?.id;
    if (sourceReadGrantId === undefined) {
      throw new Error("Expected source:read grant ID");
    }
    await spaceDb.client`
      insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${owner.spaceId}::uuid, ${sourceReadGrantId}::uuid, ${projectId}::uuid)
    `;

    const agentResolve = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sourceReadPat}`,
      },
      body: JSON.stringify({
        mediaIds: [
          grantedMedia.media.id,
          inboxMedia.media.id,
          unattachedMedia.media.id,
        ],
      }),
    });
    expect(agentResolve.status).toBe(200);
    const agentItems = MediaResolveResultSchema.parse(
      await agentResolve.json(),
    ).items;
    expect(agentItems.map((i) => i.mediaId)).toEqual([grantedMedia.media.id]);

    const agentWrite = await app.request("/v1/media/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sourceReadPat}`,
      },
      body: JSON.stringify({ mimeType: "image/png", byteSize: 64 }),
    });
    expect(agentWrite.status).toBe(403);

    await spaceDb.client`
      update public.agent_grants set revoked_at = now() where id = ${sourceReadGrantId}::uuid
    `;
    const revokedResolve = await app.request("/v1/media/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sourceReadPat}`,
      },
      body: JSON.stringify({ mediaIds: [grantedMedia.media.id] }),
    });
    expect(revokedResolve.status).toBe(403);

    // Space export vs Project export + binary ZIP integrity + legacy V1 restore.
    const spaceExportRes = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(spaceExportRes.status).toBe(200);
    const spaceBundle = ExportBundleV1Schema.parse(await spaceExportRes.json());
    expect(spaceBundle.manifest.media.map((m) => m.id).sort()).toEqual(
      [grantedMedia.media.id, inboxMedia.media.id].sort(),
    );
    expect(spaceBundle.mediaDownloads.map((d) => d.mediaId).sort()).toEqual(
      [grantedMedia.media.id, inboxMedia.media.id].sort(),
    );

    // Download each blob from real Storage, verify SHA-256, and encode binary ZIP.
    const zipEntries: (
      | { readonly path: string; readonly content: string }
      | { readonly path: string; readonly bytes: Uint8Array }
    )[] = [...spaceBundle.files];
    for (const dl of spaceBundle.mediaDownloads) {
      const resp = await fetch(dl.url);
      expect(resp.status).toBe(200);
      const blob = new Uint8Array(await resp.arrayBuffer());
      expect(sha256Hex(blob)).toBe(dl.contentHash);
      zipEntries.push({ path: dl.path, bytes: blob });
    }
    const archive = encodeZipArchive(zipEntries);
    const unzipped = listZipBinaryEntries(archive);
    expect(
      unzipped.find((e) => e.path === `media/${grantedMedia.media.id}.png`)
        ?.bytes,
    ).toEqual(grantedBytes);
    expect(
      unzipped.find((e) => e.path === `media/${inboxMedia.media.id}.jpg`)
        ?.bytes,
    ).toEqual(inboxBytes);
    const manifestInZip = new TextDecoder().decode(
      unzipped.find((e) => e.path === "manifest.json")?.bytes,
    );
    expect(manifestInZip).not.toContain("token=");

    // Project export includes ONLY grantedMedia (zero leak of inboxMedia!).
    const projectExportRes = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ projectId }),
    });
    expect(projectExportRes.status).toBe(200);
    const projectBundle = ExportBundleV1Schema.parse(
      await projectExportRes.json(),
    );
    expect(projectBundle.manifest.media.map((m) => m.id)).toEqual([
      grantedMedia.media.id,
    ]);
    expect(projectBundle.mediaDownloads.map((d) => d.mediaId)).toEqual([
      grantedMedia.media.id,
    ]);

    // Legacy V1 restore (manifest missing media/mediaIds) succeeds without clobbering existing live links.
    const legacyManifest = {
      ...spaceBundle.manifest,
      snapshots: spaceBundle.manifest.snapshots.map(
        ({ mediaIds: _omit, ...snap }) => snap,
      ),
    };
    const { media: _omitMedia, ...legacyManifestWithoutMedia } = legacyManifest;
    const restoreRes = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ manifest: legacyManifestWithoutMedia }),
    });
    expect(restoreRes.status).toBe(200);
    const postRestoreLinks = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::int as count from public.document_media_links
      where space_id = ${owner.spaceId}::uuid and media_id = ${grantedMedia.media.id}::uuid
    `;
    expect(postRestoreLinks[0]?.count).toBe(2);

    // Soft-delete first shared Document -> media stays alive in Storage; soft-delete second -> purged from Storage!
    const delDoc1 = await app.request("/v1/documents", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ documentId: grantedDoc.documentId }),
    });
    expect(delDoc1.status).toBe(200);
    await executeMediaPurgeSweep({
      spaceDb,
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    expect(await storageObjectExists(grantedMedia.media.storageKey)).toBe(true);

    const delDoc2 = await app.request("/v1/documents", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ documentId: sharedDoc.documentId }),
    });
    expect(delDoc2.status).toBe(200);
    await executeMediaPurgeSweep({
      spaceDb,
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    expect(await storageObjectExists(grantedMedia.media.storageKey)).toBe(
      false,
    );

    // Space delete: remaining ready objects (inboxMedia + unattachedMedia) survive in purge queue and get physically deleted!
    expect(await storageObjectExists(inboxMedia.media.storageKey)).toBe(true);
    expect(await storageObjectExists(unattachedMedia.media.storageKey)).toBe(
      true,
    );

    // Fail-closed export check: deleting an object out-of-band causes export.create to return 502 instead of shipping a partial export.
    const missingDoc = await seedDocumentAndSnapshot(
      owner.spaceId,
      "Missing Object Export Doc",
    );
    const missingMedia = await uploadAndFinalize(
      makePng(72, 72, 77),
      "image/png",
      { documentId: missingDoc.documentId, snapshotId: missingDoc.snapshotId },
    );
    await deleteStorageObjectDirect(missingMedia.media.storageKey);
    const failClosedExport = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(failClosedExport.status).toBe(502);

    const deleteSpaceRes = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.jwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(deleteSpaceRes.status).toBe(200);

    await executeMediaPurgeSweep({
      spaceDb,
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    expect(await storageObjectExists(inboxMedia.media.storageKey)).toBe(false);
    expect(await storageObjectExists(unattachedMedia.media.storageKey)).toBe(
      false,
    );
  });
});
