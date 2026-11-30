import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  buildHighlightAnchor,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa990001-1111-4111-8111-111111111111";
const USER_B = "bb990002-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const HighlightCreateRespSchema = z.object({
  highlight: z.object({
    id: z.uuid(),
    text: z.string(),
    locationStart: z.string().nullable(),
    anchor: z
      .object({
        snapshotId: z.uuid(),
        exact: z.string(),
        prefix: z.string(),
        suffix: z.string(),
        startOffset: z.number(),
        endOffset: z.number(),
      })
      .nullable(),
  }),
  deduplicated: z.boolean(),
});

const DocumentDetailRespSchema = z.object({
  document: z.object({
    id: z.uuid(),
    readingProgress: z.number(),
  }),
  snapshot: z
    .object({
      id: z.uuid(),
      markdownContent: z.string(),
      sanitizedHtml: z.string().nullable(),
      contentHash: z.string(),
      syncSeq: z.number(),
      syncXid: z.number(),
    })
    .nullable(),
  highlights: z.array(
    z.object({
      id: z.uuid(),
      text: z.string(),
      locationStart: z.string().nullable(),
      anchor: z
        .object({
          snapshotId: z.uuid(),
          exact: z.string(),
          prefix: z.string(),
          suffix: z.string(),
          startOffset: z.number(),
          endOffset: z.number(),
        })
        .nullable(),
    }),
  ),
});

describe("pilot-m3 B09 Web Reader end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let jwtA = "";
  let jwtB = "";
  let app: ReturnType<typeof createApiApp>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'pilot-m3-b09-a@almetia.test'),
        (${USER_B}, 'pilot-m3-b09-b@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const spaceA = spaceRows.find((r) => r.ownerId === USER_A);
    if (spaceA === undefined) {
      throw new Error("Expected Space for B09 e2e user");
    }
    spaceAId = spaceA.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m3-b09-k1",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m3-b09-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);
    jwtB = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m3-b09-k1" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m3-b09",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 400 },
    });
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B})
    `;
    await spaceDb.close();
  });

  test("persists anchored Highlights across emoji and repeated passages separately with exact UTF-16 slices [criterion:B09-ANCHOR-1] [control:reader-anchor-roundtrip]", async () => {
    const markdown = [
      "# Commonplace Notes 📖",
      "",
      "First context: Durable recall 🚀 grows with care. Alpha note.",
      "",
      "- Second context: Durable recall 🚀 grows with care. Beta note.",
      "",
      "```ts",
      "const anchor = true;",
      "```",
    ].join("\n");

    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${spaceAId}, 'web', 'Commonplace Notes', 'https://b09.example/anchor', 'inbox', 'evergreen', 'ready')
      returning id
    `;
    if (docRow === undefined) throw new Error("Expected docRow");

    const [snapRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      )
      values (
        ${spaceAId}, ${docRow.id}, ${markdown}, '<p>Commonplace Notes</p>', 'defuddle', 'b09-anchor-snap-1'
      )
      returning id
    `;
    if (snapRow === undefined) throw new Error("Expected snapRow");

    const projection = projectMarkdownToReaderText(markdown);
    const passage = "Durable recall 🚀 grows with care.";
    const firstStart = projection.plainText.indexOf(passage);
    const secondStart = projection.plainText.lastIndexOf(passage);
    expect(secondStart).toBeGreaterThan(firstStart);

    const anchor1 = buildHighlightAnchor({
      snapshotId: snapRow.id,
      plainText: projection.plainText,
      startOffset: firstStart,
      endOffset: firstStart + passage.length,
    });
    const anchor2 = buildHighlightAnchor({
      snapshotId: snapRow.id,
      plainText: projection.plainText,
      startOffset: secondStart,
      endOffset: secondStart + passage.length,
    });
    expect(anchor1.ok && anchor2.ok).toBe(true);
    if (!anchor1.ok || !anchor2.ok) return;

    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const res1 = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: docRow.id,
        text: anchor1.value.exact,
        anchor: anchor1.value,
      }),
    });
    expect(res1.status).toBe(200);
    const hl1 = HighlightCreateRespSchema.parse(await res1.json());

    const res2 = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: docRow.id,
        text: anchor2.value.exact,
        anchor: anchor2.value,
      }),
    });
    expect(res2.status).toBe(200);
    const hl2 = HighlightCreateRespSchema.parse(await res2.json());

    expect(hl1.highlight.id).not.toBe(hl2.highlight.id);
    expect(hl2.deduplicated).toBe(false);
    expect(hl1.highlight.locationStart).toBe(`offset:${firstStart}`);
    expect(hl2.highlight.locationStart).toBe(`offset:${secondStart}`);
    expect(
      projection.plainText.slice(
        hl2.highlight.anchor?.startOffset ?? 0,
        hl2.highlight.anchor?.endOffset ?? 0,
      ),
    ).toBe(passage);
  });

  test("re-anchors Highlights deterministically after a newer Snapshot shifts offsets or falls back to unanchored [criterion:B09-REANCHOR-1] [control:reader-reanchor-states]", async () => {
    const v1Markdown = [
      "Alpha intro: repeated anchor line. Alpha outro.",
      "",
      "Beta intro: repeated anchor line. Beta outro.",
      "",
      "Passage scheduled for deletion.",
    ].join("\n");

    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${spaceAId}, 'web', 'Re-anchor Essay', 'https://b09.example/reanchor', 'inbox', 'none', 'ready')
      returning id
    `;
    if (docRow === undefined) throw new Error("Expected docRow");

    const [snapV1] = await spaceDb.client<{ id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
      )
      values (
        ${spaceAId}, ${docRow.id}, ${v1Markdown}, '<p>v1</p>', 'defuddle', 'b09-reanchor-v1', now() - interval '1 hour'
      )
      returning id
    `;
    if (snapV1 === undefined) throw new Error("Expected snapV1");

    const projV1 = projectMarkdownToReaderText(v1Markdown);
    const betaStart = projV1.plainText.lastIndexOf("repeated anchor line.");
    const betaAnchor = buildHighlightAnchor({
      snapshotId: snapV1.id,
      plainText: projV1.plainText,
      startOffset: betaStart,
      endOffset: betaStart + "repeated anchor line.".length,
    });
    const deletedStart = projV1.plainText.indexOf(
      "Passage scheduled for deletion.",
    );
    const deletedAnchor = buildHighlightAnchor({
      snapshotId: snapV1.id,
      plainText: projV1.plainText,
      startOffset: deletedStart,
      endOffset: deletedStart + "Passage scheduled for deletion.".length,
    });
    expect(betaAnchor.ok && deletedAnchor.ok).toBe(true);
    if (!betaAnchor.ok || !deletedAnchor.ok) return;

    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const betaRes = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: docRow.id,
        text: betaAnchor.value.exact,
        anchor: betaAnchor.value,
      }),
    });
    expect(betaRes.status).toBe(200);
    const betaHl = HighlightCreateRespSchema.parse(await betaRes.json());

    const delRes = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: docRow.id,
        text: deletedAnchor.value.exact,
        anchor: deletedAnchor.value,
      }),
    });
    expect(delRes.status).toBe(200);
    const delHl = HighlightCreateRespSchema.parse(await delRes.json());

    const v2Markdown = [
      "Inserted foreword shifts all paragraph offsets forward.",
      "",
      "Alpha intro: repeated anchor line. Alpha outro.",
      "",
      "Beta intro: repeated anchor line. Beta outro.",
    ].join("\n");

    const [snapV2] = await spaceDb.client<{ id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
      )
      values (
        ${spaceAId}, ${docRow.id}, ${v2Markdown}, '<p>v2</p>', 'defuddle', 'b09-reanchor-v2', now()
      )
      returning id
    `;
    if (snapV2 === undefined) throw new Error("Expected snapV2");

    const detailRes = await app.request(
      `/v1/documents/detail?documentId=${docRow.id}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(detailRes.status).toBe(200);
    const detail = DocumentDetailRespSchema.parse(await detailRes.json());
    expect(detail.snapshot?.id).toBe(snapV2.id);

    const projV2 = projectMarkdownToReaderText(
      detail.snapshot?.markdownContent ?? "",
    );
    const storedBeta = detail.highlights.find(
      (h) => h.id === betaHl.highlight.id,
    );
    const storedDel = detail.highlights.find(
      (h) => h.id === delHl.highlight.id,
    );
    expect(storedBeta?.anchor).not.toBeNull();
    expect(storedDel?.anchor).not.toBeNull();
    if (!storedBeta?.anchor || !storedDel?.anchor) return;

    const resolvedBeta = resolveHighlightAnchor(
      projV2.plainText,
      storedBeta.anchor,
      snapV2.id,
    );
    expect(resolvedBeta.status).toBe("reanchored");
    if (resolvedBeta.status === "reanchored") {
      expect(resolvedBeta.startOffset).toBe(
        projV2.plainText.lastIndexOf("repeated anchor line."),
      );
    }

    const resolvedDel = resolveHighlightAnchor(
      projV2.plainText,
      storedDel.anchor,
      snapV2.id,
    );
    expect(resolvedDel.status).toBe("unanchored");
  });

  test("persists readingProgress across REST, tRPC, and MCP, returns Snapshot sync metadata, and rejects invalid or deleted calls [criterion:B09-PROGRESS-1] [control:b09-progress-doors]", async () => {
    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${spaceAId}, 'web', 'Progress Doors Essay', 'https://b09.example/progress', 'inbox', 'none', 'ready')
      returning id
    `;
    if (docRow === undefined) throw new Error("Expected docRow");

    const [snapRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      )
      values (
        ${spaceAId}, ${docRow.id}, 'Progress body text.', '<p>Progress body text.</p>', 'defuddle', 'b09-progress-hash'
      )
      returning id
    `;
    if (snapRow === undefined) throw new Error("Expected snapRow");

    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const restOk = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ documentId: docRow.id, readingProgress: 0.35 }),
    });
    expect(restOk.status).toBe(200);

    const trpcOkRes = await app.request("/trpc/documents.updateProgress", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        json: { documentId: docRow.id, readingProgress: 0.6 },
      }),
    });
    expect(trpcOkRes.status).toBe(200);

    const mcpOkRes = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtA}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "documents_update_progress",
          arguments: { documentId: docRow.id, readingProgress: 0.9 },
        },
      }),
    });
    expect(mcpOkRes.status).toBe(200);

    const detailRes = await app.request(
      `/v1/documents/detail?documentId=${docRow.id}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(detailRes.status).toBe(200);
    const detail = DocumentDetailRespSchema.parse(await detailRes.json());
    expect(detail.document.readingProgress).toBe(0.9);
    expect(detail.snapshot?.id).toBe(snapRow.id);
    expect(detail.snapshot?.sanitizedHtml).toBe("<p>Progress body text.</p>");
    expect(detail.snapshot?.contentHash).toBe("b09-progress-hash");
    expect(detail.snapshot?.syncSeq).toBeGreaterThanOrEqual(0);
    expect(detail.snapshot?.syncXid).toBeGreaterThanOrEqual(0);

    for (const badVal of [-0.01, 1.01, "NaN", null]) {
      const badRes = await app.request("/v1/documents/progress", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          documentId: docRow.id,
          readingProgress: badVal,
        }),
      });
      expect(badRes.status).toBe(400);
    }

    const crossSpace = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ documentId: docRow.id, readingProgress: 0.2 }),
    });
    expect(crossSpace.status).toBe(404);

    const delRes = await app.request(`/v1/documents?documentId=${docRow.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(delRes.status).toBe(200);

    const deletedProgress = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ documentId: docRow.id, readingProgress: 0.5 }),
    });
    expect(deletedProgress.status).toBe(404);
  });
});
