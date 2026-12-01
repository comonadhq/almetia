import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  notes,
  projectItems,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { IngestionError, WebFetchService } from "@almetia/domain-ingestion";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import {
  executeCaptureReplay,
  executePurgeCompletedCapturePayloads,
} from "@almetia/tasks/captures";
import {
  executeCacheDocumentUrl,
  sweepStalled,
} from "@almetia/tasks/documents";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa880001-1111-4111-8111-111111111111";
const USER_B = "bb880002-2222-4222-8222-222222222222";
const USER_CASCADE = "cc880003-3333-4333-8333-333333333333";

const RAW_SECRET_BYTES = Buffer.from(
  "almetia-m3-b08-svix-secret-32byte",
  "utf8",
);
const SVIX_SECRET = `whsec_${RAW_SECRET_BYTES.toString("base64")}`;

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function signSvix(
  rawBody: string,
  svixId: string,
  timestampSec: number,
): Record<string, string> {
  const key = Buffer.from(SVIX_SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key)
    .update(`${svixId}.${timestampSec}.${rawBody}`, "utf8")
    .digest("base64");
  return {
    "content-type": "application/json",
    "svix-id": svixId,
    "svix-timestamp": String(timestampSec),
    "svix-signature": `v1,${sig}`,
  };
}

function pgErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && typeof error.code === "string") {
      return error.code;
    }
    if ("cause" in error) {
      return pgErrorCode(error.cause);
    }
  }
  return null;
}

const SaveUrlResponseSchema = z.object({
  document: z.object({ id: z.uuid() }),
  captureEventId: z.uuid(),
  resolvedToInbox: z.boolean(),
});

const ProjectResponseSchema = z.object({
  project: z.object({ id: z.uuid(), status: z.string() }),
});

const CaptureListResponseSchema = z.object({
  captures: z.array(
    z.object({
      id: z.uuid(),
      provider: z.string(),
      state: z.string(),
      retryCount: z.number(),
      errorCode: z.string().nullable(),
    }),
  ),
});

const CaptureRetryResponseSchema = z.object({
  capture: z.object({
    id: z.uuid(),
    state: z.string(),
    retryCount: z.number(),
  }),
  jobQueued: z.boolean(),
});

const ReplayJobPayloadSchema = z.object({
  spaceId: z.uuid(),
  captureEventId: z.uuid(),
  claimToken: z.uuid(),
});

const HighlightCreateResponseSchema = z.object({
  highlight: z.object({ id: z.uuid() }),
  captureEventId: z.uuid(),
});

const NoteUpsertResponseSchema = z.object({
  note: z.object({ id: z.uuid(), slug: z.string() }),
  captureEventId: z.uuid(),
});

const ImportResponseSchema = z.object({
  captureEventId: z.uuid(),
  documentsCreated: z.number(),
});

const TokenCreateResponseSchema = z.object({
  rawToken: z.string(),
});

describe("pilot-m3 B08 Capture Events end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let inboxSlugA = "";
  let jwtA = "";
  let jwkPublic: Record<string, unknown> = {};
  let jobTransport = createInMemoryJobTransport();
  let nextEmailFails = false;
  let app: ReturnType<typeof createApiApp>;

  async function callMcpTool(
    token: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly status: number; readonly body: string }> {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return { status: res.status, body: await res.text() };
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'pilot-m3-b08-a@almetia.test'),
        (${USER_B}, 'pilot-m3-b08-b@almetia.test'),
        (${USER_CASCADE}, 'pilot-m3-b08-cascade@almetia.test')
      on conflict (id) do nothing
    `;

    const spaceRows = await spaceDb.db
      .select({
        id: spaces.id,
        ownerId: spaces.ownerId,
        inboxSlug: spaces.inboxSlug,
      })
      .from(spaces);
    const spaceA = spaceRows.find((r) => r.ownerId === USER_A);
    const spaceB = spaceRows.find((r) => r.ownerId === USER_B);
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected Spaces for B08 e2e users");
    }
    spaceAId = spaceA.id;
    inboxSlugA = spaceA.inboxSlug;
    spaceBId = spaceB.id;

    const key = await generateKeyPair("ES256");
    jwkPublic = {
      ...(await exportJWK(key.publicKey)),
      kid: "m3-b08-k1",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m3-b08-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);

    jobTransport = createInMemoryJobTransport();

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m3-b08",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), { status: 200 }),
      },
      jobTransport,
      rateLimit: { windowMs: 60_000, maxRequests: 600 },
      resendWebhookSecret: SVIX_SECRET,
      resendApiKey: "re_test_b08",
      fetchReceivedEmail: async (emailId) => {
        if (nextEmailFails) {
          throw new Error("Resend Receiving API returned 502");
        }
        return {
          id: emailId,
          from: "editor@example.com",
          to: [`${inboxSlugA}@inbox.almetia.com`],
          subject: "B08 Inbound Dispatch",
          html: "<article><h1>Inbound Dispatch</h1><p>Committed capture first.</p></article>",
          text: "Committed capture first.",
          message_id: `<${emailId}@example.com>`,
        };
      },
    });
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B}, ${USER_CASCADE})
    `;
    await spaceDb.close();
  });

  test("blocks authenticated SQL mutations with 42501, cross-Space FKs with 23503, and cascades Space delete cleanly [criterion:B08-RLS-1] [control:captures-rls-42501]", async () => {
    const [captureB] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
      values (${spaceBId}, 'web_clip', 'b08-rls-b-1', 'digest-b1', '{"url":"https://b.example/1"}'::jsonb)
      returning id
    `;
    if (captureB === undefined) {
      throw new Error("Expected captureB insert");
    }

    const [docB] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${spaceBId}, 'web', 'Doc B', 'https://b.example/doc', 'inbox', 'none', 'ready')
      returning id
    `;
    if (docB === undefined) {
      throw new Error("Expected docB insert");
    }

    async function runAsUserAExpectError(
      statement: string,
    ): Promise<string | null> {
      try {
        await spaceDb.client.begin(async (tx) => {
          await tx.unsafe("set local role authenticated");
          await tx.unsafe(
            `select set_config('request.jwt.claim.sub', '${USER_A}', true)`,
          );
          await tx.unsafe(statement);
        });
        return null;
      } catch (err) {
        return pgErrorCode(err);
      }
    }

    const updateCode = await runAsUserAExpectError(
      `update public.capture_events set state = 'completed' where space_id = '${spaceAId}'`,
    );
    expect(updateCode).toBe("42501");

    const stateInsertCode = await runAsUserAExpectError(
      `insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, state) values ('${spaceAId}', 'web_clip', 'b08-rls-forged', 'digest-f', '{}'::jsonb, 'completed')`,
    );
    expect(stateInsertCode).toBe("42501");

    const crossSpaceTransitionCode = await runAsUserAExpectError(
      `select * from public.begin_capture_processing('${spaceBId}'::uuid, '${captureB.id}'::uuid, gen_random_uuid(), 300)`,
    );
    expect(crossSpaceTransitionCode).toBe("42501");

    let crossSpaceFkCode: string | null = null;
    try {
      await spaceDb.client`
        insert into public.capture_events (
          space_id,
          provider,
          idempotency_key,
          payload_digest,
          payload,
          result_document_id
        )
        values (
          ${spaceAId},
          'web_clip',
          'b08-rls-fk-cross',
          'digest-fk',
          '{}'::jsonb,
          ${docB.id}
        )
      `;
    } catch (err) {
      crossSpaceFkCode = pgErrorCode(err);
    }
    expect(crossSpaceFkCode).toBe("23503");

    const [cascadeSpace] = await spaceDb.client<{ id: string }[]>`
      select id from public.spaces where owner_id = ${USER_CASCADE}
    `;
    if (cascadeSpace === undefined) {
      throw new Error("Expected cascadeSpace");
    }
    const [cProj] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name) values (${cascadeSpace.id}, 'Cascade Proj') returning id
    `;
    const [cDoc] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${cascadeSpace.id}, 'web', 'Cascade Doc', 'https://cascade.example/1', 'inbox', 'none', 'ready')
      returning id
    `;
    if (cProj === undefined || cDoc === undefined) {
      throw new Error("Expected cascade fixtures");
    }
    const [cHl] = await spaceDb.client<{ id: string }[]>`
      insert into public.highlights (space_id, document_id, text, content_hash)
      values (${cascadeSpace.id}, ${cDoc.id}, 'Cascade hl', 'hash-cascade-1')
      returning id
    `;
    const [cNote] = await spaceDb.client<{ id: string }[]>`
      insert into public.notes (space_id, slug, title, body_markdown)
      values (${cascadeSpace.id}, 'cascade-note', 'Cascade Note', 'Body')
      returning id
    `;
    if (cHl === undefined || cNote === undefined) {
      throw new Error("Expected cascade highlight and note");
    }
    await spaceDb.client`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        destination_project_id,
        result_document_id,
        result_highlight_id,
        result_note_id
      )
      values (
        ${cascadeSpace.id},
        'web_clip',
        'b08-cascade-all-fks',
        'digest-c',
        '{}'::jsonb,
        ${cProj.id},
        ${cDoc.id},
        ${cHl.id},
        ${cNote.id}
      )
    `;
    await spaceDb.client`delete from public.spaces where id = ${cascadeSpace.id}`;
    const remainingCascade = await spaceDb.client<{ id: string }[]>`
      select id from public.capture_events where space_id = ${cascadeSpace.id}
    `;
    expect(remainingCascade).toHaveLength(0);
  });

  test("commits Capture Events first across all 11 entry doors, dedupes identical keys, returns 409 on payload mismatch, and reclaims expired leases [criterion:B08-IDEM-1] [control:captures-idempotent]", async () => {
    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const saveUrl1 = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/article-1",
        title: "Article One",
        idempotencyKey: "b08-idem-url-1",
      }),
    });
    expect(saveUrl1.status).toBe(200);
    const saved1 = SaveUrlResponseSchema.parse(await saveUrl1.json());

    const saveUrlReplay = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/article-1",
        title: "Article One",
        idempotencyKey: "b08-idem-url-1",
      }),
    });
    expect(saveUrlReplay.status).toBe(200);
    const replayed1 = SaveUrlResponseSchema.parse(await saveUrlReplay.json());
    expect(replayed1.captureEventId).toBe(saved1.captureEventId);
    expect(replayed1.document.id).toBe(saved1.document.id);

    const saveUrlMismatch = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/article-different",
        title: "Different Article",
        idempotencyKey: "b08-idem-url-1",
      }),
    });
    expect(saveUrlMismatch.status).toBe(409);

    const readwiseRes = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "csv",
        payload:
          'Highlight,Book Title,Book Author,Amazon Book ID,Note,Color,Tags,Location Type,Location,Highlighted at,Document tags\n"Readwise capture first","Systems Book","Ada","","note","yellow","","page","12","2026-11-30T10:00:00Z",""',
      }),
    });
    expect(readwiseRes.status).toBe(200);
    const readwiseBody = ImportResponseSchema.parse(await readwiseRes.json());

    const clippingsRes = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clippingsText: [
          "Deep Work (Cal Newport)",
          "- Your Highlight on Location 10-12 | Added on Monday, November 30, 2026 10:00:00 AM",
          "",
          "Clippings capture first passage.",
          "==========",
        ].join("\n"),
      }),
    });
    expect(clippingsRes.status).toBe(200);
    const clippingsBody = ImportResponseSchema.parse(await clippingsRes.json());

    const kindleCloudRes = await app.request("/v1/ingestion/kindle-cloud", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        asin: "B08TESTASIN",
        title: "Cloud Book",
        author: "Grace Hopper",
        annotationsHtml:
          '<div class="kp-notebook-highlight"><span id="highlight">Cloud capture first highlight.</span></div>',
      }),
    });
    expect(kindleCloudRes.status).toBe(200);
    const kindleCloudBody = ImportResponseSchema.parse(
      await kindleCloudRes.json(),
    );

    const appleRes = await app.request("/v1/ingestion/apple-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        annotations: [
          {
            assetId: "APPLE-B08-1",
            title: "Apple Books Essay",
            author: "Alan Kay",
            selectedText: "Apple Books capture first quote.",
          },
        ],
      }),
    });
    expect(appleRes.status).toBe(200);
    const appleBody = ImportResponseSchema.parse(await appleRes.json());

    const koboRes = await app.request("/v1/ingestion/kobo", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        bookmarks: [
          {
            volumeId: "KOBO-B08-1",
            title: "Kobo Volume",
            author: "Barbara Liskov",
            text: "Kobo capture first quote.",
          },
        ],
      }),
    });
    expect(koboRes.status).toBe(200);
    const koboBody = ImportResponseSchema.parse(await koboRes.json());

    const newsletterRes = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        from: "writer@example.com",
        to: `${inboxSlugA}@inbox.almetia.com`,
        subject: "Newsletter API Door",
        text: "Newsletter capture first body.",
        messageId: "<b08-newsletter-api@example.com>",
      }),
    });
    expect(newsletterRes.status).toBe(200);
    const newsletterBody = ImportResponseSchema.parse(
      await newsletterRes.json(),
    );

    const hlRes = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: saved1.document.id,
        text: "Document highlight capture first.",
      }),
    });
    expect(hlRes.status).toBe(200);
    const hlBody = HighlightCreateResponseSchema.parse(await hlRes.json());

    const standaloneRes = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "Standalone highlight capture first.",
        attributedWork: "Field Notes",
      }),
    });
    expect(standaloneRes.status).toBe(200);
    const standaloneBody = HighlightCreateResponseSchema.parse(
      await standaloneRes.json(),
    );

    const noteRes1 = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "b08-evergreen-note",
        title: "B08 Note v1",
        bodyMarkdown: "Initial body",
      }),
    });
    expect(noteRes1.status).toBe(200);
    const noteBody1 = NoteUpsertResponseSchema.parse(await noteRes1.json());

    const noteRes2 = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "b08-evergreen-note",
        title: "B08 Note v2",
        bodyMarkdown: "Updated body",
      }),
    });
    expect(noteRes2.status).toBe(200);
    const noteBody2 = NoteUpsertResponseSchema.parse(await noteRes2.json());
    expect(noteBody2.note.id).toBe(noteBody1.note.id);
    expect(noteBody2.captureEventId).not.toBe(noteBody1.captureEventId);

    const nowSec = Math.floor(Date.now() / 1000);
    const webhookOkPayload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b08-email-ok-1",
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject: "B08 Inbound Dispatch",
      },
    });
    const webhookOkRes = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(webhookOkPayload, "svix-b08-ok-1", nowSec),
      body: webhookOkPayload,
    });
    expect(webhookOkRes.status).toBe(200);

    nextEmailFails = true;
    const webhookFailPayload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b08-email-502-1",
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject: "B08 Inbound 502",
      },
    });
    const webhookFailRes = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(webhookFailPayload, "svix-b08-502-1", nowSec),
      body: webhookFailPayload,
    });
    nextEmailFails = false;
    expect(webhookFailRes.status).toBe(502);

    const badTargetHl = await app.request("/v1/highlights", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: "00000000-0000-4000-8000-000000000999",
        text: "Target doc does not exist.",
      }),
    });
    expect(badTargetHl.status).toBe(404);

    const recordedEvents = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.spaceId, spaceAId));

    const byId = new Map(recordedEvents.map((row) => [row.id, row]));
    expect(byId.get(saved1.captureEventId)?.resultDocumentId).toBe(
      saved1.document.id,
    );
    expect(byId.get(readwiseBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(clippingsBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(kindleCloudBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(appleBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(koboBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(newsletterBody.captureEventId)?.state).toBe("completed");
    expect(byId.get(hlBody.captureEventId)?.resultHighlightId).toBe(
      hlBody.highlight.id,
    );
    expect(byId.get(hlBody.captureEventId)?.resultDocumentId).toBe(
      saved1.document.id,
    );
    expect(byId.get(standaloneBody.captureEventId)?.resultHighlightId).toBe(
      standaloneBody.highlight.id,
    );
    expect(byId.get(noteBody1.captureEventId)?.resultNoteId).toBe(
      noteBody1.note.id,
    );
    expect(byId.get(noteBody2.captureEventId)?.resultNoteId).toBe(
      noteBody2.note.id,
    );

    const failedInbound = recordedEvents.find(
      (row) => row.idempotencyKey === "b08-email-502-1",
    );
    expect(failedInbound?.state).toBe("failed");

    const failedMissingDoc = recordedEvents.find(
      (row) => row.provider === "highlight" && row.state === "failed",
    );
    expect(failedMissingDoc?.errorCode).toBe("document_not_found");

    const [expiredRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        state,
        lease_expires_at
      )
      values (
        ${spaceAId},
        'web_clip',
        'b08-expired-lease-key',
        ${
          byId.get(saved1.captureEventId)?.payloadDigest ??
          "unused-digest-placeholder"
        },
        '{"url":"https://b08.example/expired"}'::jsonb,
        'processing',
        now() - interval '10 minutes'
      )
      returning id
    `;
    expect(expiredRow).toBeDefined();
    await spaceDb.client`
      update public.capture_events
      set lease_expires_at = now() - interval '10 minutes'
      where id = ${saved1.captureEventId}
    `;
    const reclaimedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/article-1",
        title: "Article One",
        idempotencyKey: "b08-idem-url-1",
      }),
    });
    expect(reclaimedRes.status).toBe(200);
    const reclaimedBody = SaveUrlResponseSchema.parse(
      await reclaimedRes.json(),
    );
    expect(reclaimedBody.captureEventId).toBe(saved1.captureEventId);
  });

  test("enforces projects:write on saveUrl with projectId, falls back to Inbox or 404 for deleted Projects, and attaches archived or repeated URLs [criterion:B08-FALLBACK-1] [control:captures-fallback]", async () => {
    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const createActive = await app.request("/v1/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "B08 Active Project" }),
    });
    const activeProject = ProjectResponseSchema.parse(
      await createActive.json(),
    ).project;

    const createArchived = await app.request("/v1/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "B08 Archived Project" }),
    });
    const archivedProject = ProjectResponseSchema.parse(
      await createArchived.json(),
    ).project;
    const archiveRes = await app.request("/v1/projects", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: archivedProject.id,
        status: "archived",
      }),
    });
    expect(archiveRes.status).toBe(200);

    const createDeleted = await app.request("/v1/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "B08 Deleted Project" }),
    });
    const deletedProject = ProjectResponseSchema.parse(
      await createDeleted.json(),
    ).project;
    const deleteRes = await app.request(
      `/v1/projects?id=${encodeURIComponent(deletedProject.id)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(deleteRes.status).toBe(200);

    const patRes = await app.request("/v1/space/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "docs-only-pat",
        scopes: ["documents:write"],
      }),
    });
    const docsOnlyPat = TokenCreateResponseSchema.parse(
      await patRes.json(),
    ).rawToken;

    const deniedSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        authorization: `Bearer ${docsOnlyPat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url: "https://b08.example/scope-check",
        projectId: activeProject.id,
      }),
    });
    expect(deniedSave.status).toBe(403);

    const activeSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/shared-project-url",
        projectId: activeProject.id,
      }),
    });
    expect(activeSave.status).toBe(200);
    const activeSaved = SaveUrlResponseSchema.parse(await activeSave.json());
    expect(activeSaved.resolvedToInbox).toBe(false);

    const repeatedSaveArchived = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/shared-project-url",
        projectId: archivedProject.id,
      }),
    });
    expect(repeatedSaveArchived.status).toBe(200);
    const archivedSaved = SaveUrlResponseSchema.parse(
      await repeatedSaveArchived.json(),
    );
    expect(archivedSaved.document.id).toBe(activeSaved.document.id);
    expect(archivedSaved.resolvedToInbox).toBe(false);

    const memberships = await spaceDb.db
      .select({ projectId: projectItems.projectId })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, spaceAId),
          eq(projectItems.documentId, activeSaved.document.id),
        ),
      );
    const memberProjectIds = new Set(memberships.map((m) => m.projectId));
    expect(memberProjectIds.has(activeProject.id)).toBe(true);
    expect(memberProjectIds.has(archivedProject.id)).toBe(true);

    const fallbackTrue = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/fallback-inbox",
        projectId: deletedProject.id,
        fallbackToInbox: true,
      }),
    });
    expect(fallbackTrue.status).toBe(200);
    const fallbackBody = SaveUrlResponseSchema.parse(await fallbackTrue.json());
    expect(fallbackBody.resolvedToInbox).toBe(true);

    const fallbackFalse = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/fallback-strict",
        projectId: deletedProject.id,
        fallbackToInbox: false,
      }),
    });
    expect(fallbackFalse.status).toBe(404);
  });

  test("replays failed captures across 3 doors, fences discarded runs by claim token, reverts dispatch errors, and returns 409 on terminal retries [criterion:B08-REPLAY-1] [control:captures-replay-bounds]", async () => {
    const authHeaders = {
      authorization: `Bearer ${jwtA}`,
      "content-type": "application/json",
    };

    const savedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/replay-target",
        title: "Replay Target",
        idempotencyKey: "b08-replay-1",
      }),
    });
    expect(savedRes.status).toBe(200);
    const saved = SaveUrlResponseSchema.parse(await savedRes.json());

    const failingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: (url) =>
        Promise.reject(
          new IngestionError({
            url,
            stage: "fetch",
            code: "network_error",
            message: "Origin returned 502",
          }),
        ),
    });

    await executeCacheDocumentUrl(
      {
        spaceId: spaceAId,
        documentId: saved.document.id,
      },
      { spaceDb, webFetchLayer: failingFetchLayer },
    );

    const restList = await app.request("/v1/captures?state=failed", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(restList.status).toBe(200);
    const restCaptures = CaptureListResponseSchema.parse(
      await restList.json(),
    ).captures;
    expect(restCaptures.some((c) => c.id === saved.captureEventId)).toBe(true);

    const trpcList = await app.request(
      `/trpc/captures.list?input=${encodeURIComponent(
        JSON.stringify({ state: "failed" }),
      )}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(trpcList.status).toBe(200);
    expect(await trpcList.text()).toContain(saved.captureEventId);

    const mcpList = await callMcpTool(jwtA, "captures_list", {
      state: "failed",
    });
    expect(mcpList.status).toBe(200);
    expect(mcpList.body).toContain(saved.captureEventId);

    const retryRes = await app.request("/v1/captures/retry", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: saved.captureEventId }),
    });
    expect(retryRes.status).toBe(200);
    const retried = CaptureRetryResponseSchema.parse(await retryRes.json());
    expect(retried.jobQueued).toBe(true);
    const replayRun = [...jobTransport.runs]
      .reverse()
      .find((r) => r.taskId === "capture.replay");
    expect(replayRun).toBeDefined();
    const replayPayload = ReplayJobPayloadSchema.parse(replayRun?.payload);
    expect(replayPayload.captureEventId).toBe(saved.captureEventId);
    expect(Object.keys(replayPayload).sort()).toEqual([
      "captureEventId",
      "claimToken",
      "spaceId",
    ]);
    const claimToken = replayPayload.claimToken;

    const succeedingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: () =>
        Promise.resolve(
          "<html><head><title>Replay Target</title></head><body><article><h1>Replay Target</h1><p>Recovered cleanly.</p></article></body></html>",
        ),
    });

    const replayOutcome = await executeCaptureReplay(
      {
        spaceId: spaceAId,
        captureEventId: saved.captureEventId,
        claimToken,
      },
      { spaceDb, webFetchLayer: succeedingFetchLayer },
    );
    expect(replayOutcome.outcome).toBe("completed");

    const [docAfterReplay] = await spaceDb.db
      .select({ fetchStatus: documents.fetchStatus })
      .from(documents)
      .where(eq(documents.id, saved.document.id));
    expect(docAfterReplay?.fetchStatus).toBe("ready");

    const retryCompleted = await app.request("/v1/captures/retry", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: saved.captureEventId }),
    });
    expect(retryCompleted.status).toBe(409);

    const savedFenceRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://b08.example/fence-target",
        idempotencyKey: "b08-fence-1",
      }),
    });
    const savedFence = SaveUrlResponseSchema.parse(await savedFenceRes.json());
    await executeCacheDocumentUrl(
      {
        spaceId: spaceAId,
        documentId: savedFence.document.id,
      },
      { spaceDb, webFetchLayer: failingFetchLayer },
    );

    const retryFenceRes = await app.request("/v1/captures/retry", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: savedFence.captureEventId }),
    });
    const retryFence = CaptureRetryResponseSchema.parse(
      await retryFenceRes.json(),
    );
    expect(retryFence.jobQueued).toBe(true);
    const fenceRun = [...jobTransport.runs]
      .reverse()
      .find((r) => r.taskId === "capture.replay");
    const staleClaimToken = ReplayJobPayloadSchema.parse(
      fenceRun?.payload,
    ).claimToken;

    const discardRes = await app.request("/v1/captures/discard", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: savedFence.captureEventId }),
    });
    expect(discardRes.status).toBe(200);

    const fencedOutcome = await executeCaptureReplay(
      {
        spaceId: spaceAId,
        captureEventId: savedFence.captureEventId,
        claimToken: staleClaimToken,
      },
      { spaceDb, webFetchLayer: succeedingFetchLayer },
    );
    expect(fencedOutcome.outcome).toBe("fenced_out");

    const retryDiscarded = await app.request("/v1/captures/retry", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: savedFence.captureEventId }),
    });
    expect(retryDiscarded.status).toBe(409);

    const failingTransport: JobTransport = {
      trigger: () => Promise.reject(new Error("Trigger dispatch 503")),
    };
    const failingApp = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m3-b08-fail",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), { status: 200 }),
      },
      jobTransport: failingTransport,
      rateLimit: { windowMs: 60_000, maxRequests: 100 },
    });

    const [dispatchTarget] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        state
      )
      values (
        ${spaceAId},
        'web_clip',
        'b08-dispatch-fail-1',
        'digest-dispatch-fail',
        '{"url":"https://b08.example/dispatch-fail"}'::jsonb,
        'failed'
      )
      returning id
    `;
    const dispatchRetryRes = await failingApp.request("/v1/captures/retry", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: dispatchTarget?.id }),
    });
    expect(dispatchRetryRes.status).toBe(200);
    const dispatchRetryBody = CaptureRetryResponseSchema.parse(
      await dispatchRetryRes.json(),
    );
    expect(dispatchRetryBody.jobQueued).toBe(false);
    expect(dispatchRetryBody.capture.state).toBe("failed");
  });

  test("purges payloads only on completed Capture Events older than 30 days while keeping metadata and pointers [criterion:B08-PURGE-1] [control:captures-purge-30d]", async () => {
    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${spaceAId}, 'web', 'Purge Target Doc', 'https://b08.example/purge-doc', 'inbox', 'none', 'ready')
      returning id
    `;
    const docId = docRow?.id;
    if (docId === undefined) {
      throw new Error("Expected purge target doc");
    }

    const [oldCompleted] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        state,
        result_document_id,
        completed_at
      )
      values (
        ${spaceAId},
        'web_clip',
        'b08-purge-old-completed',
        'digest-purge-old',
        '{"url":"https://b08.example/old"}'::jsonb,
        'completed',
        ${docId},
        now() - interval '35 days'
      )
      returning id
    `;
    const [recentCompleted] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        state,
        completed_at
      )
      values (
        ${spaceAId},
        'web_clip',
        'b08-purge-recent-completed',
        'digest-purge-recent',
        '{"url":"https://b08.example/recent"}'::jsonb,
        'completed',
        now() - interval '5 days'
      )
      returning id
    `;
    const [oldFailed] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        payload,
        state,
        created_at
      )
      values (
        ${spaceAId},
        'web_clip',
        'b08-purge-old-failed',
        'digest-purge-failed',
        '{"url":"https://b08.example/failed"}'::jsonb,
        'failed',
        now() - interval '40 days'
      )
      returning id
    `;

    const purgeResult = await executePurgeCompletedCapturePayloads(spaceDb, 30);
    expect(purgeResult.purgedCount).toBeGreaterThanOrEqual(1);

    const rows = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(
        sql`${captureEvents.id} in (${oldCompleted?.id}, ${recentCompleted?.id}, ${oldFailed?.id})`,
      );
    const byId = new Map(rows.map((r) => [r.id, r]));

    const purged = byId.get(oldCompleted?.id ?? "");
    expect(purged?.payload).toBeNull();
    expect(purged?.payloadPurgedAt).not.toBeNull();
    expect(purged?.resultDocumentId).toBe(docId);
    expect(purged?.payloadDigest).toBe("digest-purge-old");

    const recent = byId.get(recentCompleted?.id ?? "");
    expect(recent?.payload).not.toBeNull();
    expect(recent?.payloadPurgedAt).toBeNull();

    const failed = byId.get(oldFailed?.id ?? "");
    expect(failed?.payload).not.toBeNull();
    expect(failed?.payloadPurgedAt).toBeNull();
  });

  test("links Capture Events before dispatching document.cache_url on both created and existing_retried saves", async () => {
    let behavior: "fail" | "ok" = "fail";
    const eagerWebFetch = Layer.succeed(WebFetchService, {
      fetchHtml: async (rawUrl: string) => {
        if (behavior === "fail") {
          throw new IngestionError({
            url: rawUrl,
            stage: "fetch",
            code: "network_error",
            message: "Simulated fast worker failure",
          });
        }
        return "<html><head><title>Eager Worker Race</title></head><body><article><h1>Eager Worker Race</h1><p>This document settled synchronously inside job dispatch and must link the Capture Event first.</p></article></body></html>";
      },
    });
    const eagerTransport = createInMemoryJobTransport(async (record) => {
      if (record.taskId !== "document.cache_url") return;
      const spaceId = record.payload.spaceId;
      const documentId = record.payload.documentId;
      if (spaceId === undefined || documentId === undefined) return;
      await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: eagerWebFetch,
        },
      );
    });

    const eagerApp = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b08-eager",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), { status: 200 }),
      },
      jobTransport: eagerTransport,
    });

    const firstRes = await eagerApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        url: "https://b08.example/eager-worker-race",
        title: "Eager Worker Race",
        idempotencyKey: "b08-eager-created-1",
      }),
    });
    expect(firstRes.status).toBe(200);
    const firstBody = SaveUrlResponseSchema.parse(await firstRes.json());

    const [afterCreated] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, firstBody.captureEventId))
      .limit(1);
    expect(afterCreated?.state).toBe("failed");
    expect(afterCreated?.errorCode).toBe("network_error");
    expect(afterCreated?.resultDocumentId).toBe(firstBody.document.id);

    behavior = "ok";
    const retryRes = await eagerApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        url: "https://b08.example/eager-worker-race",
        title: "Eager Worker Race",
        idempotencyKey: "b08-eager-retried-2",
      }),
    });
    expect(retryRes.status).toBe(200);
    const retryBody = SaveUrlResponseSchema.parse(await retryRes.json());

    const [afterRetried] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, retryBody.captureEventId))
      .limit(1);
    expect(afterRetried?.state).toBe("completed");
    expect(afterRetried?.resultDocumentId).toBe(firstBody.document.id);
  });

  test("recovers a failed Resend inbound receive via both webhook redelivery (no 409) and capture replay refetch", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    nextEmailFails = true;
    const redeliverPayload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b08-email-redeliver-1",
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject: "B08 Redelivered Newsletter",
      },
    });
    const first502 = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(redeliverPayload, "svix-b08-redel-1", nowSec),
      body: redeliverPayload,
    });
    expect(first502.status).toBe(502);

    nextEmailFails = false;
    const secondDelivery = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(redeliverPayload, "svix-b08-redel-2", nowSec),
      body: redeliverPayload,
    });
    expect(secondDelivery.status).toBe(200);
    const secondBody = z
      .object({ ok: z.literal(true), captureEventId: z.uuid() })
      .parse(await secondDelivery.json());
    const [afterRedeliver] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, secondBody.captureEventId))
      .limit(1);
    expect(afterRedeliver?.state).toBe("completed");
    expect(afterRedeliver?.resultDocumentId).not.toBeNull();

    nextEmailFails = true;
    const replayPayload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b08-email-replay-1",
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject: "B08 Replayed Newsletter",
      },
    });
    const failForReplay = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(replayPayload, "svix-b08-rep-1", nowSec),
      body: replayPayload,
    });
    nextEmailFails = false;
    expect(failForReplay.status).toBe(502);

    const [failedRow] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, "b08-email-replay-1"),
        ),
      )
      .limit(1);
    expect(failedRow?.state).toBe("failed");
    if (failedRow === undefined) throw new Error("Expected failed email row");

    const retryReq = await app.request("/v1/captures/retry", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ id: failedRow.id }),
    });
    expect(retryReq.status).toBe(200);
    const replayJob = jobTransport.runs.at(-1);
    expect(replayJob?.taskId).toBe("capture.replay");
    const parsedJob = ReplayJobPayloadSchema.parse(replayJob?.payload);

    const replayed = await executeCaptureReplay(parsedJob, {
      spaceDb,
      fetchReceivedEmail: async (emailId) => ({
        id: emailId,
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject: "B08 Replayed Newsletter",
        html: "<p>Replayed body recovered from Resend Receiving API.</p>",
      }),
    });
    expect(replayed.outcome).toBe("completed");
    if (replayed.outcome === "completed") {
      expect(replayed.resultDocumentId).not.toBeNull();
    }
  });

  test("does not overwrite newer Note edits when an older idempotencyKey is retried", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const slug = `idem-no-clobber-${Date.now()}`;

    const saveA = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Note Version A",
        slug,
        bodyMarkdown: "Body A",
        idempotencyKey: `key-a-${slug}`,
      }),
    });
    expect(saveA.status).toBe(200);
    const bodyA = NoteUpsertResponseSchema.parse(await saveA.json());

    const saveB = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Note Version B",
        slug,
        bodyMarkdown: "Body B",
        idempotencyKey: `key-b-${slug}`,
      }),
    });
    expect(saveB.status).toBe(200);
    const bodyB = NoteUpsertResponseSchema.parse(await saveB.json());
    expect(bodyB.note.id).toBe(bodyA.note.id);

    const delayedRetryA = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Note Version A",
        slug,
        bodyMarkdown: "Body A",
        idempotencyKey: `key-a-${slug}`,
      }),
    });
    expect(delayedRetryA.status).toBe(200);
    const retryBody = z
      .object({
        note: z.object({
          id: z.uuid(),
          title: z.string(),
          bodyMarkdown: z.string(),
        }),
        captureEventId: z.uuid(),
      })
      .parse(await delayedRetryA.json());

    expect(retryBody.captureEventId).toBe(bodyA.captureEventId);
    expect(retryBody.note.id).toBe(bodyA.note.id);
    expect(retryBody.note.bodyMarkdown).toBe("Body B");
  });

  test("applies unkeyed Note edits when reverting A -> B -> A instead of deduplicating by content hash", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const slug = `unkeyed-revert-${Date.now()}`;
    const notePayloadSchema = z.object({
      note: z.object({
        id: z.uuid(),
        title: z.string(),
        bodyMarkdown: z.string(),
      }),
      captureEventId: z.uuid(),
    });

    const saveA = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Revertable Note",
        slug,
        bodyMarkdown: "Body A",
      }),
    });
    expect(saveA.status).toBe(200);
    const firstA = notePayloadSchema.parse(await saveA.json());
    expect(firstA.note.bodyMarkdown).toBe("Body A");

    const saveB = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Revertable Note",
        slug,
        bodyMarkdown: "Body B",
      }),
    });
    expect(saveB.status).toBe(200);
    const secondB = notePayloadSchema.parse(await saveB.json());
    expect(secondB.note.bodyMarkdown).toBe("Body B");

    const revertA = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Revertable Note",
        slug,
        bodyMarkdown: "Body A",
      }),
    });
    expect(revertA.status).toBe(200);
    const reverted = notePayloadSchema.parse(await revertA.json());
    expect(reverted.captureEventId).not.toBe(firstA.captureEventId);
    expect(reverted.note.id).toBe(firstA.note.id);
    expect(reverted.note.bodyMarkdown).toBe("Body A");

    const [persisted] = await spaceDb.db
      .select({ bodyMarkdown: notes.bodyMarkdown })
      .from(notes)
      .where(eq(notes.id, firstA.note.id));
    expect(persisted?.bodyMarkdown).toBe("Body A");
  });

  test("reclaims an existing failed Capture Event when the same saveUrl request is resubmitted so recovery settles to completed", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const url = `https://b08.example/resubmit-failed-${Date.now()}`;

    const firstRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url, title: "Resubmit Failed URL" }),
    });
    expect(firstRes.status).toBe(200);
    const first = SaveUrlResponseSchema.parse(await firstRes.json());

    const failingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: (target) =>
        Promise.reject(
          new IngestionError({
            url: target,
            stage: "fetch",
            code: "network_error",
            message: "Origin 503 during initial fetch",
          }),
        ),
    });
    await executeCacheDocumentUrl(
      { spaceId: spaceAId, documentId: first.document.id },
      { spaceDb, webFetchLayer: failingFetchLayer },
    );

    const [failedCapture] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, first.captureEventId))
      .limit(1);
    expect(failedCapture?.state).toBe("failed");

    const secondRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url, title: "Resubmit Failed URL" }),
    });
    expect(secondRes.status).toBe(200);
    const second = SaveUrlResponseSchema.extend({
      jobQueued: z.boolean(),
    }).parse(await secondRes.json());
    expect(second.captureEventId).toBe(first.captureEventId);
    expect(second.jobQueued).toBe(true);

    const [reclaimedCapture] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, first.captureEventId))
      .limit(1);
    expect(reclaimedCapture?.state).toBe("processing");

    const succeedingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: () =>
        Promise.resolve(
          "<html><head><title>Resubmit Failed URL</title></head><body><article><h1>Recovered</h1><p>Content recovered after resubmit.</p></article></body></html>",
        ),
    });
    await executeCacheDocumentUrl(
      { spaceId: spaceAId, documentId: first.document.id },
      { spaceDb, webFetchLayer: succeedingFetchLayer },
    );

    const [completedCapture] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, first.captureEventId))
      .limit(1);
    expect(completedCapture?.state).toBe("completed");
  });

  test("revalidates destination Project inside saveUrl transaction so concurrent soft-delete honors fallbackToInbox true and false", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();

    const makeProject = async (name: string): Promise<string> => {
      const res = await app.request("/v1/projects", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(200);
      return ProjectResponseSchema.parse(await res.json()).project.id;
    };

    const runDeleteRace = async (
      projectId: string,
      fallbackToInbox: boolean,
    ) => {
      const holdStarted = Promise.withResolvers<void>();
      const releaseDelete = Promise.withResolvers<void>();
      const deleterPromise = spaceDb.client.begin(async (txSql) => {
        await txSql`select id from public.projects where id = ${projectId}::uuid for update`;
        holdStarted.resolve();
        await releaseDelete.promise;
        await txSql`update public.projects set deleted_at = now() where id = ${projectId}::uuid`;
      });

      await holdStarted.promise;

      const savePromise = app.request("/v1/documents/save-url", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          url: `https://b08.example/proj-race-${fallbackToInbox ? "fb" : "strict"}-${uniq}`,
          title: "Project Race URL",
          projectId,
          fallbackToInbox,
        }),
      });

      let sawBlocked = false;
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const blocked = await spaceDb.client<{ readonly count: string }[]>`
            select count(*)::text as count
            from pg_locks l
            where l.locktype = 'transactionid' and not l.granted
          `;
          if (Number(blocked[0]?.count ?? "0") > 0) {
            sawBlocked = true;
            break;
          }
          await Bun.sleep(15);
        }
      } finally {
        releaseDelete.resolve();
      }

      await deleterPromise;
      const response = await savePromise;
      return { response, sawBlocked };
    };

    const fallbackProjId = await makeProject(`Race Fallback ${uniq}`);
    const fallbackRace = await runDeleteRace(fallbackProjId, true);
    expect(fallbackRace.sawBlocked).toBe(true);
    expect(fallbackRace.response.status).toBe(200);
    const fallbackBody = SaveUrlResponseSchema.parse(
      await fallbackRace.response.json(),
    );
    expect(fallbackBody.resolvedToInbox).toBe(true);
    const fallbackItems = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, fallbackProjId));
    expect(fallbackItems).toHaveLength(0);

    const strictProjId = await makeProject(`Race Strict ${uniq}`);
    const strictRace = await runDeleteRace(strictProjId, false);
    expect(strictRace.sawBlocked).toBe(true);
    expect(strictRace.response.status).toBe(404);
    const strictItems = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, strictProjId));
    expect(strictItems).toHaveLength(0);
  });

  test("reclaims failed import Capture Events when the same import payload is resubmitted and returns 409 once retry cap is reached", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const readwiseBody = {
      format: "v2_json" as const,
      payload: [
        {
          user_book_id: uniq,
          title: `Import Reclaim Book ${uniq}`,
          author: "Seneca",
          category: "books",
          source_url: `https://b08.example/import-reclaim-${uniq}`,
          highlights: [
            {
              id: uniq + 1,
              text: `Transiently failed import highlight ${uniq}`,
              note: "",
              location: 12,
            },
          ],
        },
      ],
    };

    const firstRes = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(readwiseBody),
    });
    expect(firstRes.status).toBe(200);
    const firstParsed = z
      .object({ captureEventId: z.uuid() })
      .parse(await firstRes.json());

    await spaceDb.client`
      update public.capture_events
      set state = 'failed',
          result_document_id = null,
          error_code = 'import_failed',
          error_message = 'Simulated transient DB failure',
          completed_at = null,
          claim_token = null,
          lease_expires_at = null
      where id = ${firstParsed.captureEventId}::uuid
    `;

    const resubmitRes = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(readwiseBody),
    });
    expect(resubmitRes.status).toBe(200);
    const resubmitParsed = z
      .object({ captureEventId: z.uuid() })
      .parse(await resubmitRes.json());
    expect(resubmitParsed.captureEventId).toBe(firstParsed.captureEventId);

    const [recoveredRow] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, firstParsed.captureEventId))
      .limit(1);
    expect(recoveredRow?.state).toBe("completed");
    expect(recoveredRow?.resultDocumentId).not.toBeNull();

    await spaceDb.client`
      update public.capture_events
      set state = 'failed',
          retry_count = 5,
          completed_at = null,
          claim_token = null,
          lease_expires_at = null
      where id = ${firstParsed.captureEventId}::uuid
    `;

    const cappedRes = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(readwiseBody),
    });
    expect(cappedRes.status).toBe(409);
  });

  test("atomically reconciles Capture Event state when a fetching Document settles before existing_unchanged link commits", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const url = `https://b08.example/reconcile-existing-fetch-${uniq}`;

    const firstRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url, idempotencyKey: `first-fetch-${uniq}` }),
    });
    expect(firstRes.status).toBe(200);
    const first = SaveUrlResponseSchema.parse(await firstRes.json());

    await spaceDb.client`
      update public.documents
      set fetch_status = 'fetching'
      where id = ${first.document.id}::uuid
    `;

    const holdStarted = Promise.withResolvers<void>();
    const releaseWorker = Promise.withResolvers<void>();
    const workerPromise = spaceDb.client.begin(async (txSql) => {
      await txSql`
        update public.documents
        set fetch_status = 'failed',
            fetch_error = 'network_error: settled before second save linked'
        where id = ${first.document.id}::uuid
      `;
      holdStarted.resolve();
      await releaseWorker.promise;
    });

    await holdStarted.promise;

    const secondPromise = app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url, idempotencyKey: `second-fetch-${uniq}` }),
    });

    try {
      const deadline = Date.now() + 300;
      while (Date.now() < deadline) {
        const blocked = await spaceDb.client<{ readonly count: string }[]>`
          select count(*)::text as count
          from pg_locks l
          where l.locktype = 'transactionid' and not l.granted
        `;
        if (Number(blocked[0]?.count ?? "0") > 0) {
          break;
        }
        await Bun.sleep(15);
      }
    } finally {
      releaseWorker.resolve();
    }

    await workerPromise;
    const secondRes = await secondPromise;
    expect(secondRes.status).toBe(200);
    const second = SaveUrlResponseSchema.parse(await secondRes.json());
    expect(second.captureEventId).not.toBe(first.captureEventId);

    const [secondCapture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, second.captureEventId))
      .limit(1);
    expect(secondCapture?.resultDocumentId).toBe(first.document.id);
    expect(secondCapture?.state).toBe("failed");
    expect(secondCapture?.errorCode).toBe("network_error");
  });

  test("rolls back synchronous Note writes and returns 409 when a processing Capture Event is discarded mid-flight", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const slug = `fenced-note-${uniq}`;

    const seedRes = await app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug,
        title: "Original Title",
        bodyMarkdown: "Original Body",
      }),
    });
    expect(seedRes.status).toBe(200);
    const seeded = NoteUpsertResponseSchema.parse(await seedRes.json());

    const holdStarted = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const lockerPromise = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.notes where id = ${seeded.note.id}::uuid for update`;
      holdStarted.resolve();
      await releaseLock.promise;
    });

    await holdStarted.promise;

    const fencedKey = `fenced-note-key-${uniq}`;
    const upsertPromise = app.request("/v1/notes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug,
        title: "Superseded Title",
        bodyMarkdown: "Superseded Body",
        idempotencyKey: fencedKey,
      }),
    });

    let captureId: string | undefined;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const rows = await spaceDb.db
          .select({ id: captureEvents.id, state: captureEvents.state })
          .from(captureEvents)
          .where(
            and(
              eq(captureEvents.spaceId, spaceAId),
              eq(captureEvents.idempotencyKey, fencedKey),
            ),
          )
          .limit(1);
        if (rows[0]?.state === "processing") {
          captureId = rows[0].id;
          break;
        }
        await Bun.sleep(15);
      }
      if (captureId === undefined) {
        throw new Error("Expected processing capture event before discard");
      }

      const discardRes = await app.request("/v1/captures/discard", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: captureId }),
      });
      expect(discardRes.status).toBe(200);
    } finally {
      releaseLock.resolve();
    }

    await lockerPromise;
    const upsertRes = await upsertPromise;
    expect(upsertRes.status).toBe(409);

    const [persisted] = await spaceDb.db
      .select({
        title: notes.title,
        bodyMarkdown: notes.bodyMarkdown,
      })
      .from(notes)
      .where(eq(notes.id, seeded.note.id))
      .limit(1);
    expect(persisted?.title).toBe("Original Title");
    expect(persisted?.bodyMarkdown).toBe("Original Body");
  });

  test("returns the existing Standalone Highlight instead of inserting a duplicate when a completed capture is retried after text edit", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const key = `standalone-edited-retry-${uniq}`;
    const originalText = `Original standalone quote ${uniq}`;
    const editedText = `Edited standalone quote ${uniq}`;

    const createRes = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: originalText,
        attributedWork: "Meditationes",
        idempotencyKey: key,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = z
      .object({
        highlight: z.object({ id: z.uuid(), text: z.string() }),
        deduplicated: z.boolean(),
        captureEventId: z.uuid(),
      })
      .parse(await createRes.json());
    expect(created.deduplicated).toBe(false);

    const updateRes = await app.request("/v1/highlights/standalone", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: created.highlight.id,
        text: editedText,
      }),
    });
    expect(updateRes.status).toBe(200);

    const retryRes = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: originalText,
        attributedWork: "Meditationes",
        idempotencyKey: key,
      }),
    });
    expect(retryRes.status).toBe(200);
    const retried = z
      .object({
        highlight: z.object({ id: z.uuid(), text: z.string() }),
        deduplicated: z.boolean(),
        recallCardCreated: z.literal(false),
        captureEventId: z.uuid(),
      })
      .parse(await retryRes.json());
    expect(retried.captureEventId).toBe(created.captureEventId);
    expect(retried.highlight.id).toBe(created.highlight.id);
    expect(retried.highlight.text).toBe(editedText);
    expect(retried.deduplicated).toBe(true);
  });

  test("rolls back Resend inbound email persistence and returns 409 when its Capture Event is discarded during fetchReceivedEmail", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const emailId = `b08-email-fenced-${uniq}`;
    const subject = `Fenced Inbound Subject ${uniq}`;

    const fencedApp = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m3-b08-fenced",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), { status: 200 }),
      },
      jobTransport,
      rateLimit: { windowMs: 60_000, maxRequests: 600 },
      resendWebhookSecret: SVIX_SECRET,
      resendApiKey: "re_test_b08_fenced",
      fetchReceivedEmail: async (id) => {
        const [processingRow] = await spaceDb.db
          .select({ id: captureEvents.id, state: captureEvents.state })
          .from(captureEvents)
          .where(
            and(
              eq(captureEvents.spaceId, spaceAId),
              eq(captureEvents.idempotencyKey, id),
            ),
          )
          .limit(1);
        if (
          processingRow === undefined ||
          processingRow.state !== "processing"
        ) {
          throw new Error(
            "Expected processing email Capture Event before discard",
          );
        }
        const discardRes = await app.request("/v1/captures/discard", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ id: processingRow.id }),
        });
        expect(discardRes.status).toBe(200);
        return {
          id,
          from: "editor@example.com",
          to: [`${inboxSlugA}@inbox.almetia.com`],
          subject,
          html: "<article><h1>Should Roll Back</h1><p>Discarded capture must not persist.</p></article>",
          text: "Discarded capture must not persist.",
          message_id: `<${id}@example.com>`,
        };
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: "email.received",
      data: {
        email_id: emailId,
        from: "editor@example.com",
        to: [`${inboxSlugA}@inbox.almetia.com`],
        subject,
      },
    });
    const res = await fencedApp.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(rawBody, `svix-fenced-${uniq}`, nowSec),
      body: rawBody,
    });
    expect(res.status).toBe(409);

    const persistedDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(eq(documents.spaceId, spaceAId), eq(documents.title, subject)),
      );
    expect(persistedDocs).toHaveLength(0);

    const [finalCapture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, emailId),
        ),
      )
      .limit(1);
    expect(finalCapture?.state).toBe("discarded");
    expect(finalCapture?.resultDocumentId).toBeNull();
  });

  test("creates a new Standalone Highlight on an unkeyed request after the earlier Highlight was edited to different text", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const textA = `Unkeyed standalone text A ${uniq}`;
    const textB = `Unkeyed standalone text B ${uniq}`;

    const firstRes = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: textA,
        attributedWork: "Enchiridion",
      }),
    });
    expect(firstRes.status).toBe(200);
    const first = z
      .object({
        highlight: z.object({ id: z.uuid(), text: z.string() }),
        deduplicated: z.boolean(),
        captureEventId: z.uuid(),
      })
      .parse(await firstRes.json());
    expect(first.deduplicated).toBe(false);
    expect(first.highlight.text).toBe(textA);

    const updateRes = await app.request("/v1/highlights/standalone", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: first.highlight.id,
        text: textB,
      }),
    });
    expect(updateRes.status).toBe(200);

    const secondRes = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: textA,
        attributedWork: "Enchiridion",
      }),
    });
    expect(secondRes.status).toBe(200);
    const second = z
      .object({
        highlight: z.object({ id: z.uuid(), text: z.string() }),
        deduplicated: z.boolean(),
        captureEventId: z.uuid(),
      })
      .parse(await secondRes.json());
    expect(second.deduplicated).toBe(false);
    expect(second.highlight.id).not.toBe(first.highlight.id);
    expect(second.highlight.text).toBe(textA);
    expect(second.captureEventId).not.toBe(first.captureEventId);
  });

  test("stops keyed saveUrl retry with 409 when its Document was deleted while unkeyed saveUrl creates a fresh Document", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const url = `https://example.com/deleted-save-url-${uniq}`;
    const key = `save-url-deleted-${uniq}`;

    const firstRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url,
        title: "Original URL Doc",
        idempotencyKey: key,
      }),
    });
    expect(firstRes.status).toBe(200);
    const first = SaveUrlResponseSchema.parse(await firstRes.json());

    await spaceDb.client`
      update public.capture_events
         set state = 'completed',
             completed_at = now(),
             claim_token = null,
             lease_expires_at = null
       where id = ${first.captureEventId}::uuid
    `;

    const deleteRes = await app.request(
      `/v1/documents?documentId=${encodeURIComponent(first.document.id)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(deleteRes.status).toBe(200);

    const retryKeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url,
        title: "Original URL Doc",
        idempotencyKey: key,
      }),
    });
    expect(retryKeyedRes.status).toBe(409);

    const activeAfterKeyedRetry = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceAId),
          eq(documents.canonicalUrl, url),
          isNull(documents.deletedAt),
        ),
      );
    expect(activeAfterKeyedRetry).toHaveLength(0);

    const freshUnkeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url,
        title: "Re-saved URL Doc",
      }),
    });
    expect(freshUnkeyedRes.status).toBe(200);
    const fresh = SaveUrlResponseSchema.extend({
      deduplicated: z.boolean(),
    }).parse(await freshUnkeyedRes.json());
    expect(fresh.document.id).not.toBe(first.document.id);
    expect(fresh.captureEventId).not.toBe(first.captureEventId);
    expect(fresh.deduplicated).toBe(false);
  });

  test("rolls back created and retried URL writes and skips cache dispatch when a processing Capture Event is discarded mid-flight", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();

    const projRes = await app.request("/v1/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: `Fenced URL Project ${uniq}`,
      }),
    });
    expect(projRes.status).toBe(200);
    const { project } = ProjectResponseSchema.parse(await projRes.json());

    const createdUrl = `https://example.com/fenced-created-${uniq}`;
    const createdKey = `fenced-url-created-${uniq}`;
    const jobsBeforeCreated = jobTransport.runs.length;

    const createHoldStarted = Promise.withResolvers<void>();
    const createReleaseLock = Promise.withResolvers<void>();
    const createLocker = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.projects where id = ${project.id}::uuid for no key update`;
      createHoldStarted.resolve();
      await createReleaseLock.promise;
    });

    await createHoldStarted.promise;

    const createSavePromise = app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: createdUrl,
        title: "Should Roll Back Created URL",
        projectId: project.id,
        idempotencyKey: createdKey,
      }),
    });

    try {
      let createdCaptureId: string | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const rows = await spaceDb.db
          .select({ id: captureEvents.id, state: captureEvents.state })
          .from(captureEvents)
          .where(
            and(
              eq(captureEvents.spaceId, spaceAId),
              eq(captureEvents.idempotencyKey, createdKey),
            ),
          )
          .limit(1);
        if (rows[0]?.state === "processing") {
          createdCaptureId = rows[0].id;
          break;
        }
        await Bun.sleep(15);
      }
      if (createdCaptureId === undefined) {
        throw new Error(
          "Expected processing URL capture event before discard (created)",
        );
      }
      const discardRes = await app.request("/v1/captures/discard", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: createdCaptureId }),
      });
      expect(discardRes.status).toBe(200);
    } finally {
      createReleaseLock.resolve();
    }

    await createLocker;
    const createSaveRes = await createSavePromise;
    expect(createSaveRes.status).toBe(409);

    const leakedDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceAId),
          eq(documents.canonicalUrl, createdUrl),
          isNull(documents.deletedAt),
        ),
      );
    expect(leakedDocs).toHaveLength(0);

    const leakedItems = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, project.id));
    expect(leakedItems).toHaveLength(0);
    expect(jobTransport.runs.length).toBe(jobsBeforeCreated);

    const retryUrl = `https://example.com/fenced-retried-${uniq}`;
    const seedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: retryUrl,
        title: "Failed URL Before Fenced Retry",
        idempotencyKey: `fenced-url-seed-${uniq}`,
      }),
    });
    expect(seedRes.status).toBe(200);
    const seeded = SaveUrlResponseSchema.parse(await seedRes.json());

    await spaceDb.client`
      update public.documents
         set fetch_status = 'failed',
             fetch_error = 'network_error',
             fetch_attempts = 1
       where id = ${seeded.document.id}::uuid
    `;
    await spaceDb.client`
      update public.capture_events
         set state = 'completed',
             completed_at = now(),
             claim_token = null,
             lease_expires_at = null
       where id = ${seeded.captureEventId}::uuid
    `;

    const retryKey = `fenced-url-retry-${uniq}`;
    const jobsBeforeRetry = jobTransport.runs.length;
    const retryHoldStarted = Promise.withResolvers<void>();
    const retryReleaseLock = Promise.withResolvers<void>();
    const retryLocker = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.documents where id = ${seeded.document.id}::uuid for update`;
      retryHoldStarted.resolve();
      await retryReleaseLock.promise;
    });

    await retryHoldStarted.promise;

    const retrySavePromise = app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: retryUrl,
        title: "Failed URL Before Fenced Retry",
        projectId: project.id,
        idempotencyKey: retryKey,
      }),
    });

    try {
      let retryCaptureId: string | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const rows = await spaceDb.db
          .select({ id: captureEvents.id, state: captureEvents.state })
          .from(captureEvents)
          .where(
            and(
              eq(captureEvents.spaceId, spaceAId),
              eq(captureEvents.idempotencyKey, retryKey),
            ),
          )
          .limit(1);
        if (rows[0]?.state === "processing") {
          retryCaptureId = rows[0].id;
          break;
        }
        await Bun.sleep(15);
      }
      if (retryCaptureId === undefined) {
        throw new Error(
          "Expected processing URL capture event before discard (existing_retried)",
        );
      }
      const discardRes = await app.request("/v1/captures/discard", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: retryCaptureId }),
      });
      expect(discardRes.status).toBe(200);
    } finally {
      retryReleaseLock.resolve();
    }

    await retryLocker;
    const retrySaveRes = await retrySavePromise;
    expect(retrySaveRes.status).toBe(409);

    const [docAfterFencedRetry] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, seeded.document.id))
      .limit(1);
    expect(docAfterFencedRetry?.fetchStatus).toBe("failed");
    expect(docAfterFencedRetry?.fetchError).toBe("network_error");

    const retryLeakedItems = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, project.id));
    expect(retryLeakedItems).toHaveLength(0);
    expect(jobTransport.runs.length).toBe(jobsBeforeRetry);
  });

  test("reclaims linked failed Capture Events during documents.retryCache so successful caching completes them without reviving discarded captures", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const url = `https://example.com/retry-cache-reconcile-${uniq}`;

    const saveRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url,
        title: "Retry Cache Target",
        idempotencyKey: `retry-cache-primary-${uniq}`,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = SaveUrlResponseSchema.parse(await saveRes.json());

    const failingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: () =>
        Promise.reject(
          new IngestionError({
            url,
            stage: "fetch",
            code: "network_error",
            message: "Origin 502 before retryCache",
          }),
        ),
    });
    const succeedingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: () =>
        Promise.resolve(
          "<html><head><title>Recovered via retryCache</title></head><body><article><h1>Recovered via retryCache</h1><p>Content recovered cleanly.</p></article></body></html>",
        ),
    });

    await executeCacheDocumentUrl(
      { spaceId: spaceAId, documentId: saved.document.id },
      { spaceDb, webFetchLayer: failingFetchLayer },
    );

    const [failedBefore] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, saved.captureEventId))
      .limit(1);
    expect(failedBefore?.state).toBe("failed");

    const discardedCaptureRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url,
        title: "Retry Cache Target Discarded Duplicate",
        idempotencyKey: `retry-cache-discarded-${uniq}`,
      }),
    });
    expect(discardedCaptureRes.status).toBe(200);
    const discardedSaved = SaveUrlResponseSchema.parse(
      await discardedCaptureRes.json(),
    );
    const discardRes = await app.request("/v1/captures/discard", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: discardedSaved.captureEventId }),
    });
    expect(discardRes.status).toBe(200);

    await executeCacheDocumentUrl(
      { spaceId: spaceAId, documentId: saved.document.id },
      { spaceDb, webFetchLayer: failingFetchLayer },
    );

    const retryCacheRes = await app.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ documentId: saved.document.id }),
    });
    expect(retryCacheRes.status).toBe(200);

    const [reclaimedMid] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, saved.captureEventId))
      .limit(1);
    expect(reclaimedMid?.state).toBe("processing");

    await executeCacheDocumentUrl(
      { spaceId: spaceAId, documentId: saved.document.id },
      { spaceDb, webFetchLayer: succeedingFetchLayer },
    );

    const [completedAfter] = await spaceDb.db
      .select({
        state: captureEvents.state,
        completedAt: captureEvents.completedAt,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, saved.captureEventId))
      .limit(1);
    expect(completedAfter?.state).toBe("completed");
    expect(completedAfter?.completedAt).not.toBeNull();
    expect(completedAfter?.errorCode).toBeNull();

    const [discardedAfter] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, discardedSaved.captureEventId))
      .limit(1);
    expect(discardedAfter?.state).toBe("discarded");
  });

  test("restores Project membership on a fresh unkeyed saveUrl after removal while explicitly keyed retries keep stored results", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();

    const projRes = await app.request("/v1/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: `Reattach Project ${uniq}` }),
    });
    expect(projRes.status).toBe(200);
    const { project } = ProjectResponseSchema.parse(await projRes.json());

    const unkeyedUrl = `https://example.com/unkeyed-reattach-${uniq}`;
    const firstUnkeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: unkeyedUrl,
        title: "Unkeyed Reattach Doc",
        projectId: project.id,
      }),
    });
    expect(firstUnkeyedRes.status).toBe(200);
    const firstUnkeyed = SaveUrlResponseSchema.parse(
      await firstUnkeyedRes.json(),
    );

    await spaceDb.client`
      update public.capture_events
         set state = 'completed',
             completed_at = now(),
             claim_token = null,
             lease_expires_at = null
       where id = ${firstUnkeyed.captureEventId}::uuid
    `;

    const removeUnkeyedRes = await app.request("/v1/projects/items/remove", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        projectId: project.id,
        items: [{ kind: "document", documentId: firstUnkeyed.document.id }],
      }),
    });
    expect(removeUnkeyedRes.status).toBe(200);

    const secondUnkeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: unkeyedUrl,
        title: "Unkeyed Reattach Doc",
        projectId: project.id,
      }),
    });
    expect(secondUnkeyedRes.status).toBe(200);
    const secondUnkeyed = SaveUrlResponseSchema.parse(
      await secondUnkeyedRes.json(),
    );
    expect(secondUnkeyed.document.id).toBe(firstUnkeyed.document.id);

    const restoredMemberships = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.projectId, project.id),
          eq(projectItems.documentId, firstUnkeyed.document.id),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(restoredMemberships).toHaveLength(1);

    const keyedUrl = `https://example.com/keyed-no-reattach-${uniq}`;
    const key = `keyed-project-save-${uniq}`;
    const firstKeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: keyedUrl,
        title: "Keyed Project Doc",
        projectId: project.id,
        idempotencyKey: key,
      }),
    });
    expect(firstKeyedRes.status).toBe(200);
    const firstKeyed = SaveUrlResponseSchema.parse(await firstKeyedRes.json());

    await spaceDb.client`
      update public.capture_events
         set state = 'completed',
             completed_at = now(),
             claim_token = null,
             lease_expires_at = null
       where id = ${firstKeyed.captureEventId}::uuid
    `;

    const removeKeyedRes = await app.request("/v1/projects/items/remove", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        projectId: project.id,
        items: [{ kind: "document", documentId: firstKeyed.document.id }],
      }),
    });
    expect(removeKeyedRes.status).toBe(200);

    const retryKeyedRes = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: keyedUrl,
        title: "Keyed Project Doc",
        projectId: project.id,
        idempotencyKey: key,
      }),
    });
    expect(retryKeyedRes.status).toBe(200);
    const retryKeyed = SaveUrlResponseSchema.parse(await retryKeyedRes.json());
    expect(retryKeyed.captureEventId).toBe(firstKeyed.captureEventId);

    const keyedMemberships = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.projectId, project.id),
          eq(projectItems.documentId, firstKeyed.document.id),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(keyedMemberships).toHaveLength(0);
  });

  test("exposes expired processing synchronous captures in recovery queries and transitions them to failed via sweepStalled", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const expiredNoteKey = `expired-sync-note-${uniq}`;
    const activeNoteKey = `active-sync-note-${uniq}`;

    const [expiredRow] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id, provider, idempotency_key, payload_digest, state, payload, claim_token, lease_expires_at
      )
      values (
        ${spaceAId}::uuid,
        'note',
        ${expiredNoteKey},
        ${`digest-${expiredNoteKey}`},
        'processing',
        ${JSON.stringify({
          kind: "note",
          slug: `recovered-note-${uniq}`,
          title: "Abandoned Sync Note",
          bodyMarkdown: "Must be recoverable",
        })}::jsonb,
        gen_random_uuid(),
        now() - interval '10 minutes'
      )
      returning id::text as id
    `;
    const [activeRow] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id, provider, idempotency_key, payload_digest, state, payload, claim_token, lease_expires_at
      )
      values (
        ${spaceAId}::uuid,
        'note',
        ${activeNoteKey},
        ${`digest-${activeNoteKey}`},
        'processing',
        ${JSON.stringify({
          kind: "note",
          slug: `inflight-note-${uniq}`,
          title: "In-flight Sync Note",
          bodyMarkdown: "Still active",
        })}::jsonb,
        gen_random_uuid(),
        now() + interval '4 minutes'
      )
      returning id::text as id
    `;
    if (expiredRow === undefined || activeRow === undefined) {
      throw new Error("Expected seeded processing capture events");
    }

    const recoveryListRes = await app.request(
      "/v1/captures?state=failed&includeExpiredProcessing=true&limit=50",
      { headers: authHeaders },
    );
    expect(recoveryListRes.status).toBe(200);
    const recoveryList = CaptureListResponseSchema.parse(
      await recoveryListRes.json(),
    );
    expect(recoveryList.captures.some((c) => c.id === expiredRow.id)).toBe(
      true,
    );
    expect(recoveryList.captures.some((c) => c.id === activeRow.id)).toBe(
      false,
    );

    const swept = await sweepStalled(spaceDb, { spaceId: spaceAId });
    expect(swept.expiredCaptureIds).toContain(expiredRow.id);
    expect(swept.expiredCaptureIds).not.toContain(activeRow.id);

    const [expiredAfter] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, expiredRow.id))
      .limit(1);
    expect(expiredAfter?.state).toBe("failed");
    expect(expiredAfter?.errorCode).toBe("lease_expired");

    const [activeAfter] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, activeRow.id))
      .limit(1);
    expect(activeAfter?.state).toBe("processing");
  });
});
