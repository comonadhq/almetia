import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { WebFetchService } from "@almetia/domain-ingestion";
import { createInMemoryJobTransport, JOB_SCHEMAS } from "@almetia/jobs";
import { syncMobileSpace } from "@almetia/mobile/sync";
import {
  AGENT_FULL_OPERATIONS,
  AgentRequestStatusSchema,
  AgentCaptureReceiptSchema,
  AgentCaptureSubmissionSchema,
  CaptureEventDetailSchema,
  CitationSchema,
  type HighlightCitation,
  LibrarySearchOutputSchema,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import {
  captureActivePage,
  createDocumentHighlight,
  createProject,
  getCaptureDetail,
  testApiConnection,
} from "../../../apps/extension/src/lib/clipper";
import {
  planRemoval,
  queueRemoval,
  readRemoval,
} from "../../../apps/mobile/src/lib/mobile-removal";
import { executeCaptureReplay } from "../../../apps/tasks/src/trigger/captures";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

function makeFakeWebFetchLayer(title: string): Layer.Layer<WebFetchService> {
  return Layer.succeed(WebFetchService, {
    fetchHtml: async () =>
      `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>Agent captured source body for verification with enough content for clean extraction and chunk indexing.</p></article></body></html>`,
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function liveExpiry(): string {
  return new Date(Date.now() + 86_400_000).toISOString();
}

const TextContentSchema = z.array(
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
);

async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    },
  });
  const client = new Client({
    name: "almetia-b20-e2e-client",
    version: "1.0.0",
  });
  const adapter: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
    setProtocolVersion: (version) => transport.setProtocolVersion(version),
  };
  Object.defineProperties(adapter, {
    onclose: {
      enumerable: true,
      get: () => transport.onclose,
      set: (fn: StreamableHTTPClientTransport["onclose"]) => {
        if (fn === undefined) {
          delete transport.onclose;
        } else {
          transport.onclose = fn;
        }
      },
    },
    onerror: {
      enumerable: true,
      get: () => transport.onerror,
      set: (fn: StreamableHTTPClientTransport["onerror"]) => {
        if (fn === undefined) {
          delete transport.onerror;
        } else {
          transport.onerror = fn;
        }
      },
    },
    onmessage: {
      enumerable: true,
      get: () => transport.onmessage,
      set: (fn: StreamableHTTPClientTransport["onmessage"]) => {
        if (fn === undefined) {
          delete transport.onmessage;
        } else {
          transport.onmessage = fn;
        }
      },
    },
  });
  await client.connect(adapter);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

describe("B20 live @modelcontextprotocol/sdk client harness", () => {
  const userId = randomUUID();
  const renewalClientId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const docA1 = randomUUID();
  const docA2 = randomUUID();
  const docB = randomUUID();
  const snapA1 = randomUUID();
  const snapA2 = randomUUID();
  const snapB = randomUUID();
  const hlA1 = randomUUID();
  const hlA2 = randomUUID();
  const hlStandaloneA = randomUUID();
  const hlB = randomUUID();
  const noteA = randomUUID();
  const noteB = randomUUID();
  const cardA = randomUUID();
  const cardB = randomUUID();
  const capturePatId = randomUUID();
  const capturePat = `alm_pat_${randomUUID()}`;
  let jobTransport: ReturnType<typeof createInMemoryJobTransport>;
  let rejectNextReplay = false;

  let db: SpaceDb;
  let spaceId = "";
  let ownerJwt = "";
  let signOwner: (id: string) => Promise<string>;
  let baseUrl = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  let oauthAccessToken = "";
  let oauthGrantId = "";
  let oauthClientName = "";

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await db.client`insert into auth.users (id, email) values (${userId}, ${`b20-${userId}@almetia.test`})`;
    const [space] = await db.client<{ id: string }[]>`
      select id from public.spaces where owner_id = ${userId}
    `;
    if (space === undefined) throw new Error("Missing Space for B20 user");
    spaceId = space.id;

    await db.client`insert into public.projects (id, space_id, name) values
      (${projectA}, ${spaceId}, 'Project A'),
      (${projectB}, ${spaceId}, 'Project B')`;
    await db.client`insert into public.documents (id, space_id, kind, title, author, canonical_url, reading_status, brain_status) values
      (${docA1}, ${spaceId}, 'web', 'B20 Wayfinding Essay', 'Ada Lovelace', 'https://example.com/b20-wayfinding', 'later', 'evergreen'),
      (${docA2}, ${spaceId}, 'web', 'B20 Celestial Navigation', 'Grace Hopper', 'https://example.com/b20-navigation', 'later', 'evergreen'),
      (${docB}, ${spaceId}, 'web', 'B20 Private Blueprint', 'Secret Author', 'https://example.com/b20-private', 'later', 'evergreen')`;
    await db.client`update public.documents set metadata='{"byline":"PrivateDocumentMetadata"}',ai_summary='PrivateSourceSummary' where id=${docA1}`;
    await db.client`insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash) values
      (${snapA1}, ${spaceId}, ${docA1}, 'Full snapshot text for AstrolabeCalibrationToken study.', '<p>Full snapshot</p>', 'defuddle', 'b20-snap-a1'),
      (${snapA2}, ${spaceId}, ${docA2}, 'Navigation snapshot text.', '<p>Nav</p>', 'defuddle', 'b20-snap-a2'),
      (${snapB}, ${spaceId}, ${docB}, 'Private B snapshot text.', '<p>Private</p>', 'defuddle', 'b20-snap-b')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, location_start, location_end, chapter, anchor, content_hash) values
      (${hlA1}, ${spaceId}, ${docA1}, 'SextantBearingToken aligns stars with ocean currents.', 'loc 10', 'loc 12', 'Chapter 1', ${JSON.stringify(
        {
          snapshotId: snapA1,
          exact: "SextantBearingToken aligns stars with ocean currents.",
          prefix: "PrivateAnchorContext",
          suffix: "PrivateAnchorContext",
          startOffset: 0,
          endOffset: 52,
        },
      )}::jsonb, 'b20-hl-a1'),
      (${hlA2}, ${spaceId}, ${docA2}, 'SextantBearingToken cross-checks dead reckoning across swells.', 'loc 44', 'loc 46', 'Chapter 3', '{}'::jsonb, 'b20-hl-a2'),
      (${hlB}, ${spaceId}, ${docB}, 'SextantBearingToken confidential Project B secret passage.', 'loc 99', null, null, '{}'::jsonb, 'b20-hl-b')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, provenance, attributed_to, attributed_work, attributed_url, attributed_locator, content_hash) values
      (${hlStandaloneA}, ${spaceId}, null, 'CompassDriftToken standalone field proverb.', 'verified', 'Polynesian Wayfinder', 'Oral Notes', 'https://example.com/wayfinder', 'p. 7', 'b20-hl-standalone-a')`;
    await db.client`insert into public.notes (id, space_id, title, slug, body_markdown) values
      (${noteA}, ${spaceId}, 'B20 Shared Note', 'b20-shared-note', 'SextantBearingToken synthesis note in Project A.'),
      (${noteB}, ${spaceId}, 'B20 Private Note', 'b20-private-note', 'SextantBearingToken secret synthesis note in Project B.')`;
    await db.client`insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id) values
      (${spaceId}, ${projectA}, ${docA1}, null, null),
      (${spaceId}, ${projectB}, ${docA1}, null, null),
      (${spaceId}, ${projectA}, ${docA2}, null, null),
      (${spaceId}, ${projectA}, null, ${hlStandaloneA}, null),
      (${spaceId}, ${projectB}, null, ${hlStandaloneA}, null),
      (${spaceId}, ${projectA}, null, null, ${noteA}),
      (${spaceId}, ${projectB}, null, null, ${noteA}),
      (${spaceId}, ${projectB}, ${docB}, null, null),
      (${spaceId}, ${projectB}, null, null, ${noteB})`;
    await db.client`insert into public.chunks (space_id, document_id, highlight_id, note_id, content) values
      (${spaceId}, ${docA1}, null, null, 'Full snapshot text for AstrolabeCalibrationToken study.'),
      (${spaceId}, ${docA1}, ${hlA1}, null, 'SextantBearingToken aligns stars with ocean currents.'),
      (${spaceId}, ${docA2}, ${hlA2}, null, 'SextantBearingToken cross-checks dead reckoning across swells.'),
      (${spaceId}, null, ${hlStandaloneA}, null, 'CompassDriftToken standalone field proverb.'),
      (${spaceId}, null, null, ${noteA}, 'SextantBearingToken synthesis note in Project A.'),
      (${spaceId}, ${docB}, null, null, 'AstrolabeCalibrationToken secret Project B source chunk.'),
      (${spaceId}, ${docB}, ${hlB}, null, 'SextantBearingToken confidential Project B secret passage.'),
      (${spaceId}, null, null, ${noteB}, 'SextantBearingToken secret synthesis note in Project B.')`;
    await db.client`insert into public.learning_enrolments (space_id, highlight_id, note_id, status) values
      (${spaceId}, ${hlA1}, null, 'active'),
      (${spaceId}, ${hlStandaloneA}, null, 'active'),
      (${spaceId}, null, ${noteA}, 'active'),
      (${spaceId}, ${hlB}, null, 'active')`;
    await db.client`insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at) values
      (${cardA}, ${spaceId}, ${hlA1}, 'qa', 'What does SextantBearingToken align?', 'Stars with ocean currents', now() - interval '1 hour'),
      (${cardB}, ${spaceId}, ${hlB}, 'qa', 'Private B question', 'Private B answer', now() - interval '1 hour')`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
      (${capturePatId}, ${spaceId}, 'B20 Capture Only PAT', ${sha256Hex(capturePat)}, array['capture:read', 'capture:write'])`;
  });

  beforeEach(async () => {
    jobTransport = createInMemoryJobTransport();
    rejectNextReplay = false;
    const keys = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(keys.publicKey)),
      kid: "b20",
      alg: "ES256",
    };
    signOwner = (id) =>
      new SignJWT({ role: "authenticated" })
        .setSubject(id)
        .setProtectedHeader({ alg: "ES256", kid: "b20" })
        .setExpirationTime("30m")
        .sign(keys.privateKey);
    ownerJwt = await signOwner(userId);

    let apiApp: ReturnType<typeof createApiApp> | null = null;
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        if (apiApp === null) {
          return new Response("Starting", { status: 503 });
        }
        return apiApp.fetch(request);
      },
    });
    baseUrl = `http://127.0.0.1:${String(server.port)}`;
    apiApp = createApiApp({
      spaceDb: db,
      issuerBaseUrl: baseUrl,
      portalBaseUrl: `${baseUrl}/portal`,
      jobTransport: {
        async trigger(job) {
          if (rejectNextReplay && job.taskId === "capture.replay") {
            rejectNextReplay = false;
            throw new Error("Private dispatch detail");
          }
          return jobTransport.trigger(job);
        },
      },
      jwks: {
        jwksUrl: "https://jwks.almetia.test",
        fetchFn: async () => Response.json({ keys: [jwk] }),
      },
    });
  });

  afterEach(() => {
    server?.stop(true);
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.client`delete from private.oauth_clients where client_id=${renewalClientId}`;
    if (oauthClientName.length > 0) {
      await db.client`delete from private.oauth_clients where name = ${oauthClientName}`;
    }
    await db.close();
  });

  test("completes OAuth discovery, PKCE consent, scoped listTools, and cited callTool reads with zero Project B leakage [criterion:B20-CITATIONS-1] [criterion:B20-REDACT-1] [criterion:B20-MCP-SDK-1] [control:b20-cited-scoped-reads] [control:b20-source-read-redaction] [control:b20-mcp-sdk-client] [prop:b20-cited-scoped-reads] [prop:b20-source-read-redaction] [prop:b20-mcp-sdk-client]", async () => {
    const prmRes = await fetch(
      `${baseUrl}/.well-known/oauth-protected-resource`,
    );
    expect(prmRes.status).toBe(200);
    const prm = z
      .object({
        resource: z.string(),
        authorization_servers: z.array(z.string()),
      })
      .parse(await prmRes.json());
    expect(prm.resource).toBe(`${baseUrl}/mcp`);

    const asRes = await fetch(
      `${baseUrl}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(200);
    const asMeta = z
      .object({
        registration_endpoint: z.string(),
        token_endpoint: z.string(),
        scopes_supported: z.array(z.string()),
      })
      .parse(await asRes.json());
    expect(asMeta.scopes_supported).toEqual([
      ...AGENT_FULL_OPERATIONS,
      "offline_access",
    ]);

    oauthClientName = `B20 MCP SDK Client ${userId}`;
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: oauthClientName,
        redirect_uris: ["http://127.0.0.1/b20-callback"],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = z
      .object({ client_id: z.string() })
      .parse(await regRes.json());

    const verifier = "b20-pkce-verifier-value-with-length-over-43-chars";
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    const consentRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        clientId,
        redirectUri: "http://127.0.0.1/b20-callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        label: "B20 Live MCP Client",
        projectIds: [projectA],
        scopes: [
          "projects:read",
          "documents:read",
          "highlights:read",
          "brain:read",
          "recall:read",
        ],
        operations: [
          "projects:read",
          "documents:read",
          "highlights:read",
          "brain:read",
          "recall:read",
        ],
        expiresAt: liveExpiry(),
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(consentRes.status).toBe(201);
    const { code } = z
      .object({ code: z.string(), redirectUrl: z.url() })
      .parse(await consentRes.json());
    const [createdGrant] = await db.client<{ id: string }[]>`
      select id::text as id from public.agent_grants where oauth_client_id = ${clientId} and revoked_at is null
    `;
    if (createdGrant === undefined) throw new Error("Missing OAuth grant");
    oauthGrantId = createdGrant.id;

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1/b20-callback",
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(tokenRes.status).toBe(200);
    oauthAccessToken = z
      .object({ access_token: z.string() })
      .parse(await tokenRes.json()).access_token;

    const session = await connectMcpClient(`${baseUrl}/mcp`, oauthAccessToken);
    try {
      const listed = await session.client.listTools();
      const toolNames = listed.tools.map((tool) => tool.name);
      expect(toolNames).toContain("documents_get");
      expect(toolNames).toContain("highlights_list");
      expect(toolNames).toContain("notes_get");
      expect(toolNames).toContain("review_daily");
      const dailyInputs = listed.tools.find(
        (tool) => tool.name === "review_daily",
      )?.inputSchema.properties;
      expect(Object.keys(dailyInputs ?? {}).sort()).toEqual([
        "projectId",
        "recallCursor",
        "recallLimit",
        "rediscoverLimit",
        "reflectLimit",
        "seed",
      ]);
      const owner = await connectMcpClient(`${baseUrl}/mcp`, ownerJwt);
      try {
        const ownerTools = await owner.client.listTools();
        const ownerInputs = ownerTools.tools.find(
          (tool) => tool.name === "review_daily",
        )?.inputSchema.properties;
        expect(ownerInputs).toHaveProperty("recallIndex");
        expect(ownerInputs).toHaveProperty("resumeReflect");
        const ownerPlan = await owner.client.callTool({
          name: "review_daily",
          arguments: { recallIndex: "ids", recallLimit: 0 },
        });
        expect(ownerPlan.structuredContent).toMatchObject({
          dueRecallIds: expect.arrayContaining([cardA]),
        });
      } finally {
        await owner.close();
      }
      expect(toolNames).not.toContain("review_practice");
      expect(toolNames).not.toContain("recall_preview");
      expect(toolNames).not.toContain("recall_memorise");
      const restricted = await fetch(`${baseUrl}/v1/review/practice`, {
        headers: { authorization: `Bearer ${oauthAccessToken}` },
      });
      expect(restricted.status).toBe(403);
      expect(toolNames).toContain("library_search");
      expect(toolNames).toContain("brain_related_highlights");
      expect(toolNames).not.toContain("space_me");
      expect(toolNames).not.toContain("highlights_create");
      expect(toolNames).not.toContain("documents_save_url");
      expect(toolNames).not.toContain("grants_list");

      for (const tool of listed.tools) {
        expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
        expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
        expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(true);
      }

      const docCall = await session.client.callTool({
        name: "documents_get",
        arguments: { documentId: docA1 },
      });
      const docText = TextContentSchema.parse(docCall.content)[0]?.text ?? "{}";
      const docParsed = z
        .object({
          document: z.object({ id: z.string(), title: z.string() }),
          snapshot: z.null(),
          sourceTextRedacted: z.literal(true),
          citation: CitationSchema,
          highlights: z.array(
            z.object({ id: z.string(), citation: CitationSchema }),
          ),
        })
        .parse(JSON.parse(docText));
      expect(docCall.structuredContent).toEqual(JSON.parse(docText));
      expect(docCall.structuredContent).toMatchObject({
        appUrl: `${baseUrl}/portal/documents/${docA1}`,
        highlights: expect.arrayContaining([
          expect.objectContaining({
            appUrl: `${baseUrl}/portal/documents/${docA1}?highlight=${hlA1}`,
          }),
        ]),
      });
      expect(docParsed.citation).toEqual({
        kind: "document",
        documentId: docA1,
        title: "B20 Wayfinding Essay",
        author: "Ada Lovelace",
        canonicalUrl: "https://example.com/b20-wayfinding",
        projectIds: [projectA],
      });
      expect(docParsed.highlights[0]?.citation).toMatchObject({
        kind: "highlight",
        highlightId: hlA1,
        documentId: docA1,
        locationStart: "loc 10",
        anchor: { snapshotId: snapA1 },
        projectIds: [projectA],
      });
      expect(docText).not.toContain(projectB);
      expect(docText).not.toContain("PrivateAnchorContext");
      expect(docText).not.toContain("PrivateDocumentMetadata");
      expect(docText).not.toContain("PrivateSourceSummary");
      expect(session.client.getInstructions()).toContain("library_search");

      const restDocRes = await fetch(
        `${baseUrl}/v1/documents/detail?documentId=${docA1}`,
        { headers: { authorization: `Bearer ${oauthAccessToken}` } },
      );
      expect(restDocRes.status).toBe(200);
      expect(await restDocRes.json()).toMatchObject({
        sourceTextRedacted: true,
        snapshot: null,
        citation: docParsed.citation,
      });

      const hlCall = await session.client.callTool({
        name: "highlights_list",
        arguments: { limit: 20 },
      });
      const hlText = TextContentSchema.parse(hlCall.content)[0]?.text ?? "{}";
      const hlParsed = z
        .object({
          highlights: z.array(
            z.object({ id: z.string(), citation: CitationSchema }),
          ),
        })
        .parse(JSON.parse(hlText));
      expect(hlCall.structuredContent).toEqual(JSON.parse(hlText));
      expect(hlParsed.highlights.map((h) => h.id)).not.toContain(hlB);
      const standaloneHit = hlParsed.highlights.find(
        (h) => h.id === hlStandaloneA,
      );
      expect(standaloneHit?.citation).toMatchObject({
        kind: "highlight",
        highlightId: hlStandaloneA,
        documentId: null,
        provenance: "verified",
        attributedTo: "Polynesian Wayfinder",
        attributedWork: "Oral Notes",
        attributedLocator: "p. 7",
        projectIds: [projectA],
      });
      expect(hlText).not.toContain(projectB);
      expect(hlText).not.toContain("PrivateAnchorContext");
      const search = await session.client.callTool({
        name: "library_search",
        arguments: { query: "SextantBearingToken", mode: "lexical" },
      });
      expect(JSON.stringify(search.structuredContent)).toContain(hlA1);
      expect(JSON.stringify(search.structuredContent)).not.toContain(
        "PrivateAnchorContext",
      );

      const noteCall = await session.client.callTool({
        name: "notes_get",
        arguments: { id: noteA },
      });
      const noteText =
        TextContentSchema.parse(noteCall.content)[0]?.text ?? "{}";
      const noteParsed = z
        .object({
          note: z.object({ id: z.string() }),
          citation: CitationSchema,
        })
        .parse(JSON.parse(noteText));
      expect(noteCall.structuredContent).toEqual(JSON.parse(noteText));
      expect(noteParsed.citation).toEqual({
        kind: "note",
        noteId: noteA,
        title: "B20 Shared Note",
        slug: "b20-shared-note",
        projectIds: [projectA],
      });
      expect(noteText).not.toContain(projectB);

      const reviewCall = await session.client.callTool({
        name: "review_daily",
        arguments: {},
      });
      const reviewText =
        TextContentSchema.parse(reviewCall.content)[0]?.text ?? "{}";
      const reviewParsed = z
        .object({
          recall: z.array(
            z.object({ cardId: z.string(), citation: CitationSchema }),
          ),
          rediscover: z.array(z.object({ citation: CitationSchema })),
          reflect: z.array(z.object({ citation: CitationSchema })),
        })
        .parse(JSON.parse(reviewText));
      expect(reviewCall.structuredContent).toEqual(JSON.parse(reviewText));
      expect(reviewParsed.recall.map((r) => r.cardId)).toEqual([cardA]);
      expect(reviewParsed.recall[0]?.citation).toMatchObject({
        kind: "highlight",
        highlightId: hlA1,
        projectIds: [projectA],
      });
      expect(
        reviewParsed.rediscover.length + reviewParsed.reflect.length,
      ).toBeGreaterThan(0);
      expect(reviewText).not.toContain(projectB);
      expect(reviewText).not.toContain(cardB);
      const indexed = await session.client.callTool({
        name: "review_daily",
        arguments: { recallIndex: "ids", recallLimit: 0 },
      });
      expect(indexed.structuredContent).toMatchObject({ recall: [] });
      expect(indexed.structuredContent).not.toHaveProperty("dueRecallIds");
      const invalid = await session.client.callTool({
        name: "review_daily",
        arguments: { recallIndex: "everything" },
      });
      expect(invalid.isError).toBe(true);

      const searchCall = await session.client.callTool({
        name: "library_search",
        arguments: {
          query: "SextantBearingToken",
          brainStatuses: ["evergreen"],
        },
      });
      const searchText =
        TextContentSchema.parse(searchCall.content)[0]?.text ?? "{}";
      const searchParsed = z
        .object({
          hits: z.array(
            z.object({
              kind: z.enum(["document", "highlight", "note"]),
              id: z.string(),
              citation: CitationSchema,
            }),
          ),
        })
        .parse(JSON.parse(searchText));
      expect(searchCall.structuredContent).toEqual(JSON.parse(searchText));
      expect(searchParsed.hits.length).toBeGreaterThanOrEqual(2);
      for (const hit of searchParsed.hits) {
        expect(hit.citation.projectIds).toEqual([projectA]);
      }
      expect(searchText).not.toContain(projectB);
      expect(searchText).not.toContain(hlB);
      expect(searchText).not.toContain(noteB);

      const noSourceSearch = await session.client.callTool({
        name: "library_search",
        arguments: { query: "AstrolabeCalibrationToken" },
      });
      const noSourceHits = z
        .object({ hits: z.array(z.unknown()) })
        .parse(noSourceSearch.structuredContent);
      expect(noSourceHits.hits).toEqual([]);

      const relatedCall = await session.client.callTool({
        name: "brain_related_highlights",
        arguments: { documentId: docA1, projectId: projectA },
      });
      const relatedText =
        TextContentSchema.parse(relatedCall.content)[0]?.text ?? "{}";
      const relatedParsed = z
        .object({
          related: z.array(
            z.object({
              highlightId: z.string(),
              sourceKind: z.null(),
              citation: CitationSchema,
            }),
          ),
        })
        .parse(JSON.parse(relatedText));
      expect(relatedCall.structuredContent).toEqual(JSON.parse(relatedText));
      expect(relatedParsed.related.map((r) => r.highlightId)).toContain(hlA2);
      expect(relatedParsed.related.map((r) => r.highlightId)).not.toContain(
        hlB,
      );
      expect(relatedParsed.related[0]?.citation.projectIds).toEqual([projectA]);
      expect(relatedText).not.toContain(projectB);

      await db.client`update public.agent_grants set operations = array_append(operations, 'source:read') where id = ${oauthGrantId}`;
      await db.client`update private.oauth_tokens set scopes = array_append(scopes, 'source:read') where space_id = ${spaceId} and client_id = ${clientId}`;

      const withSourceDoc = await session.client.callTool({
        name: "documents_get",
        arguments: { documentId: docA1 },
      });
      expect(JSON.stringify(withSourceDoc.structuredContent)).toContain(
        "PrivateAnchorContext",
      );
      expect(withSourceDoc.structuredContent).toMatchObject({
        sourceTextRedacted: false,
        snapshot: {
          id: snapA1,
          markdownContent:
            "Full snapshot text for AstrolabeCalibrationToken study.",
        },
      });

      const withSourceSearch = await session.client.callTool({
        name: "library_search",
        arguments: { query: "AstrolabeCalibrationToken" },
      });
      const sourceSearchParsed = z
        .object({
          hits: z.array(
            z.object({
              kind: z.enum(["document", "highlight", "note"]),
              id: z.string(),
              citation: CitationSchema,
            }),
          ),
        })
        .parse(withSourceSearch.structuredContent);
      expect(sourceSearchParsed.hits).toEqual([
        expect.objectContaining({
          kind: "document",
          id: docA1,
          citation: expect.objectContaining({
            kind: "document",
            documentId: docA1,
            projectIds: [projectA],
          }),
        }),
      ]);

      const revokeRes = await fetch(`${baseUrl}/v1/grants/revoke`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerJwt}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: oauthGrantId }),
      });
      expect(revokeRes.status).toBe(200);

      let postRevokeRejected = false;
      try {
        await session.client.callTool({
          name: "documents_get",
          arguments: { documentId: docA1 },
        });
      } catch {
        postRevokeRejected = true;
      }
      expect(postRevokeRejected).toBe(true);
    } finally {
      await session.close();
    }
  });

  test("reports dispatch failure and reuses the Capture Event on retry without projects:write [control:agent-receipt] [criterion:B20-CAPTURE-1] [control:b20-agent-capture-routing] [prop:b20-agent-capture-routing]", async () => {
    const grantRes = await fetch(`${baseUrl}/v1/grants`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        label: "Capture Only Agent",
        projectIds: [projectA],
        operations: ["capture:write"],
        credential: { kind: "pat", apiTokenId: capturePatId },
        expiresAt: liveExpiry(),
      }),
    });
    expect(grantRes.status).toBe(200);
    const { id: captureGrantId } = z
      .object({ id: z.string() })
      .parse(await grantRes.json());

    const missingProjectRes = await fetch(`${baseUrl}/v1/notes/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${capturePat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Missing Project Note",
        bodyMarkdown: "Should fail 403",
      }),
    });
    expect(missingProjectRes.status).toBe(403);

    const ungrantedProjectRes = await fetch(`${baseUrl}/v1/notes/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${capturePat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Ungranted Project B Note",
        bodyMarkdown: "Should fail 403",
        projectId: projectB,
      }),
    });
    expect(ungrantedProjectRes.status).toBe(403);

    const session = await connectMcpClient(`${baseUrl}/mcp`, capturePat);
    try {
      const listed = await session.client.listTools();
      const toolNames = listed.tools.map((tool) => tool.name);
      expect(toolNames).toContain("documents_save_url");
      expect(toolNames).toContain("highlights_create_standalone");
      expect(toolNames).toContain("notes_create");
      expect(toolNames).toContain("captures_list");
      expect(toolNames).toContain("captures_get");
      for (const name of [
        "documents_save_url",
        "highlights_create_standalone",
        "notes_create",
      ]) {
        expect(
          listed.tools.find((tool) => tool.name === name)?.inputSchema.required,
        ).toContain("projectId");
      }
      expect(toolNames).not.toContain("projects_add_items");
      expect(toolNames).not.toContain("highlights_create");

      const badMcpCapture = await session.client.callTool({
        name: "highlights_create_standalone",
        arguments: {
          text: "Blocked capture",
          projectId: projectB,
        },
      });
      expect(badMcpCapture.isError).toBe(true);

      const capturedUrl = "https://example.com/b20-agent-captured-url";
      const saveUrlCall = await session.client.callTool({
        name: "documents_save_url",
        arguments: {
          url: capturedUrl,
          title: "Agent Captured Essay",
          projectId: projectA,
          idempotencyKey: "b20-url-key-1",
        },
      });
      const saveUrlOut = z
        .object({
          queued: z.literal(true),
          captureEventId: z.uuid(),
          destinationProjectId: z.literal(projectA),
          resolvedToInbox: z.literal(false),
        })
        .parse(saveUrlCall.structuredContent);

      const shCall = await session.client.callTool({
        name: "highlights_create_standalone",
        arguments: {
          text: "AgentStandaloneQuoteToken captured via MCP.",
          provenance: "verified",
          attributedTo: "B20 Harness",
          projectId: projectA,
          idempotencyKey: "b20-sh-key-1",
        },
      });
      const shOut = z
        .object({
          queued: z.literal(true),
          captureEventId: z.uuid(),
          destinationProjectId: z.literal(projectA),
        })
        .parse(shCall.structuredContent);

      const noteRequest = {
        name: "notes_create",
        arguments: {
          title: "Agent Captured Note",
          bodyMarkdown: "AgentNoteBodyToken captured via MCP.",
          projectId: projectA,
          idempotencyKey: "b20-note-key-1",
        },
      };
      rejectNextReplay = true;
      const failed = await session.client.callTool(noteRequest);
      const { captureEventId } = z
        .object({ captureEventId: z.uuid() })
        .parse(failed.structuredContent);
      const failedReceipt = {
        id: captureEventId,
        provider: "note",
        state: "failed",
        destinationProjectId: projectA,
        resolvedToInbox: false,
        errorCode: "dispatch_failed",
        resultDocumentId: null,
        resultHighlightId: null,
        resultNoteId: null,
        retryCount: 0,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        completedAt: null,
        webCopyStatus: null,
        appUrl: null,
        citation: null,
      };
      expect(failed.structuredContent).toEqual({
        ...failedReceipt,
        captureEventId,
        queued: false,
        jobQueued: false,
        deduplicated: false,
      });
      const ownerDetail = await fetch(
        `${baseUrl}/v1/captures/detail?id=${captureEventId}`,
        { headers: { authorization: `Bearer ${ownerJwt}` } },
      );
      const { capture } = z
        .object({ capture: CaptureEventDetailSchema })
        .parse(await ownerDetail.json());
      expect(capture).toMatchObject({
        id: captureEventId,
        payload: { bodyMarkdown: noteRequest.arguments.bodyMarkdown },
        idempotencyKey: noteRequest.arguments.idempotencyKey,
        errorMessage: "Failed to enqueue background job",
        leaseExpiresAt: null,
      });
      const statusRequest = {
        name: "captures_get",
        arguments: { id: captureEventId },
      };
      const failedStatus = await session.client.callTool(statusRequest);
      expect(failedStatus.structuredContent).toEqual({
        capture: failedReceipt,
      });
      const failures = await session.client.callTool({
        name: "captures_list",
        arguments: { state: "failed", provider: "note" },
      });
      expect(failures.structuredContent).toEqual({ captures: [failedReceipt] });
      for (const reply of [failed, failedStatus, failures]) {
        const [text] = TextContentSchema.parse(reply.content);
        expect(text?.text).toBe(JSON.stringify(reply.structuredContent));
      }
      const noteCall = await session.client.callTool(noteRequest);
      const noteOut = z
        .object({
          queued: z.literal(true),
          jobQueued: z.literal(true),
          deduplicated: z.literal(true),
          state: z.literal("processing"),
          captureEventId: z.literal(captureEventId),
          destinationProjectId: z.literal(projectA),
        })
        .parse(noteCall.structuredContent);

      const dupNoteCall = await session.client.callTool(noteRequest);
      expect(dupNoteCall.structuredContent).toMatchObject({
        captureEventId: noteOut.captureEventId,
        queued: false,
        jobQueued: false,
        state: "processing",
        deduplicated: true,
      });

      const captureIds = [
        saveUrlOut.captureEventId,
        shOut.captureEventId,
        noteOut.captureEventId,
      ];
      const eventRows = await db.client<
        {
          id: string;
          grant_id: string | null;
          destination_project_id: string | null;
          fallback_to_inbox: boolean;
        }[]
      >`
        select id::text as id, grant_id::text as grant_id, destination_project_id::text as destination_project_id, fallback_to_inbox
        from public.capture_events
        where id = any(${captureIds}::uuid[])
      `;
      expect(eventRows).toHaveLength(3);
      for (const row of eventRows) {
        expect(row.grant_id).toBe(captureGrantId);
        expect(row.destination_project_id).toBe(projectA);
        expect(row.fallback_to_inbox).toBe(false);
      }

      const replayJobs = jobTransport.runs.filter(
        (job) => job.taskId === "capture.replay",
      );
      expect(replayJobs.length).toBeGreaterThanOrEqual(3);

      const completedIds: {
        documentId?: string;
        highlightId?: string;
        noteId?: string;
      } = {};
      for (const job of replayJobs) {
        const payload = z
          .object({
            spaceId: z.uuid(),
            captureEventId: z.uuid(),
            claimToken: z.uuid(),
          })
          .parse(job.payload);
        if (!captureIds.includes(payload.captureEventId)) continue;
        const result = await executeCaptureReplay(payload, {
          spaceDb: db,
          webFetchLayer: makeFakeWebFetchLayer("Agent Captured Essay"),
        });
        expect(result.outcome).toBe("completed");
        if (result.outcome === "completed") {
          if (result.resultDocumentId) {
            completedIds.documentId = result.resultDocumentId;
          }
          if (result.resultHighlightId) {
            completedIds.highlightId = result.resultHighlightId;
          }
          if (result.resultNoteId) {
            completedIds.noteId = result.resultNoteId;
          }
        }
      }

      expect(completedIds.documentId).toBeDefined();
      expect(completedIds.highlightId).toBeDefined();
      expect(completedIds.noteId).toBeDefined();

      const memberships = await db.client<
        {
          project_id: string;
          document_id: string | null;
          highlight_id: string | null;
          note_id: string | null;
        }[]
      >`
        select project_id::text as project_id, document_id::text as document_id, highlight_id::text as highlight_id, note_id::text as note_id
        from public.project_items
        where space_id = ${spaceId}
          and project_id = ${projectA}
          and deleted_at is null
          and (
            document_id = ${completedIds.documentId ?? null}::uuid
            or highlight_id = ${completedIds.highlightId ?? null}::uuid
            or note_id = ${completedIds.noteId ?? null}::uuid
          )
      `;
      expect(memberships).toHaveLength(3);

      const indexedChunks = await db.client<{ count: number }[]>`
        select count(*)::int as count
        from public.chunks
        where space_id = ${spaceId}
          and deleted_at is null
          and (
            document_id = ${completedIds.documentId ?? null}::uuid
            or highlight_id = ${completedIds.highlightId ?? null}::uuid
            or note_id = ${completedIds.noteId ?? null}::uuid
          )
      `;
      expect(indexedChunks[0]?.count).toBeGreaterThanOrEqual(3);

      expect(session.client.getInstructions()).not.toContain("library_search");
      const inspectCapture = await session.client.callTool(statusRequest);
      expect(inspectCapture.structuredContent).toEqual({
        capture: {
          ...failedReceipt,
          state: "completed",
          errorCode: null,
          retryCount: 1,
          completedAt: expect.any(String),
          resultNoteId: completedIds.noteId,
        },
      });
    } finally {
      await session.close();
    }
  });

  test("two clients search, save, archive and disconnect independently [control:library-client] [control:private-duplicate] [control:agent-receipt-scope] [control:request-sdk]", async () => {
    const person = randomUUID();
    const privatePassage = randomUUID();
    const sharedPassage = randomUUID();
    const project = randomUUID();
    const other = randomUUID();
    const assistantId = randomUUID();
    const researchId = randomUUID();
    const assistantToken = `alm_pat_${assistantId}`;
    const researchToken = `alm_pat_${researchId}`;
    const scopes = [
      "highlights:read",
      "documents:read",
      "documents:archive",
      "capture:read",
      "capture:write",
      "brain:read",
      "projects:read",
    ];
    const signed = await signOwner(person);
    const owner = (path: string, body: object) =>
      fetch(`${baseUrl}/v1/${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${signed}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    async function grant(
      apiTokenId: string,
      choice:
        | { scopeKind: "entire_library" }
        | { scopeKind: "selected_projects"; projectIds: string[] },
    ) {
      const credential = { kind: "pat", apiTokenId };
      const expiresAt = liveExpiry();
      const params = new URLSearchParams({
        scopeKind: choice.scopeKind,
        operations: scopes.join(","),
        credential: JSON.stringify(credential),
        expiresAt,
      });
      if (choice.scopeKind === "selected_projects")
        params.set("projectIds", choice.projectIds.join(","));
      const preview = await fetch(`${baseUrl}/v1/grants/preview?${params}`, {
        headers: { authorization: `Bearer ${signed}` },
      });
      expect(preview.status).toBe(200);
      const data = z
        .object({
          previewKey: z.string().min(1),
          projectCount: z.number(),
          highlightCount: z.number(),
          snapshotsShared: z.boolean(),
        })
        .parse(await preview.json());
      expect(data.projectCount).toBe(
        choice.scopeKind === "entire_library" ? 0 : 1,
      );
      expect(data.highlightCount).toBe(1);
      expect(data.snapshotsShared).toBe(false);
      const response = await owner("grants", {
        credential,
        previewKey: data.previewKey,
        label: "Assistant",
        expiresAt,
        operations: scopes,
        ...choice,
      });
      expect(response.status).toBe(200);
      return z.object({ id: z.uuid() }).parse(await response.json()).id;
    }
    async function queue(
      client: Client,
      name: string,
      args: object,
      destination: string | null,
    ) {
      const request = {
        name,
        arguments: { ...args, idempotencyKey: randomUUID() },
      };
      const result = await client.callTool(request);
      expect(result.isError).not.toBe(true);
      const receipt = AgentCaptureSubmissionSchema.parse(
        result.structuredContent,
      );
      expect(receipt).toMatchObject({
        id: receipt.captureEventId,
        queued: true,
        jobQueued: true,
        deduplicated: false,
        state: "processing",
        citation: null,
        appUrl: null,
        destinationProjectId: destination,
      });
      const job = jobTransport.runs.find(
        (entry) =>
          entry.taskId === "capture.replay" &&
          entry.payload.captureEventId === receipt.captureEventId,
      );
      const payload = z
        .strictObject({
          spaceId: z.uuid(),
          captureEventId: z.uuid(),
          claimToken: z.uuid(),
        })
        .parse(job?.payload);
      return {
        id: receipt.captureEventId,
        repeat: () => client.callTool(request),
        status: () =>
          client.callTool({
            name: "captures_get",
            arguments: { id: receipt.captureEventId },
          }),
        run: (webFetchLayer = makeFakeWebFetchLayer("Saved for later")) =>
          executeCaptureReplay(payload, {
            spaceDb: db,
            webFetchLayer,
          }),
      };
    }
    async function search(client: Client) {
      const result = await client.callTool({
        name: "library_search",
        arguments: { query: "OrchardToken", mode: "lexical" },
      });
      const { hits } = LibrarySearchOutputSchema.parse(
        result.structuredContent,
      );
      return hits.map((hit) => hit.id).sort();
    }
    await db.client`insert into auth.users(id,email) values(${person},${person + "@agent.test"})`;
    const [row] =
      await db.client`select id from public.spaces where owner_id=${person}`;
    const library = z.object({ id: z.uuid() }).parse(row).id;
    try {
      await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes) values
      (${assistantId},${library},'Personal',${sha256Hex(assistantToken)},${scopes}),
      (${researchId},${library},'Research',${sha256Hex(researchToken)},${scopes})`;
      await db.client`insert into public.highlights(id,space_id,text,content_hash,provenance) values
      (${privatePassage},${library},'OrchardToken before setup',${privatePassage},'unverified'),
      (${other},${spaceId},'OrchardToken other owner',${other},'unverified')`;
      await db.client`insert into public.chunks(space_id,highlight_id,content)
        select space_id,id,text from public.highlights where id in (${other},${privatePassage})`;
      const assistantGrant = await grant(assistantId, {
        scopeKind: "entire_library",
      });
      const assistant = await connectMcpClient(
        `${baseUrl}/mcp`,
        assistantToken,
      );
      try {
        expect(await search(assistant.client)).toEqual([privatePassage]);
        const { tools } = await assistant.client.listTools();
        const available = tools.map((tool) => tool.name);
        expect(available).toContain("agent_requests_propose");
        for (const name of [
          "agent_requests_resolve",
          "agent_requests_list",
          "removal_confirm",
          "removal_preview",
          "documents_delete",
          "learning_paused",
        ]) {
          expect(available).not.toContain(name);
        }
        const proposedId = randomUUID();
        await db.client`insert into public.documents(id,space_id,kind,title) values (${proposedId},${library},'web','Agent request document')`;
        const proposal = {
          name: "agent_requests_propose",
          arguments: {
            operationId: randomUUID(),
            action: {
              kind: "delete_document",
              documentId: proposedId,
              includeHighlights: false,
            },
          },
        };
        const proposed = await assistant.client.callTool(proposal);
        const request = AgentRequestStatusSchema.parse(
          proposed.structuredContent,
        );
        expect(request.status).toBe("pending");
        expect(JSON.stringify(proposed)).not.toContain("cardCount");
        expect(
          await db.client`select id from public.documents where id=${proposedId} and deleted_at is null`,
        ).toHaveLength(1);
        const decision = { id: request.id, decision: "approve" };
        const blocked = await fetch(`${baseUrl}/v1/agent-requests/resolve`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${assistantToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(decision),
        });
        expect(blocked.status).toBe(403);
        const approved = await owner("agent-requests/resolve", decision);
        expect(approved.status).toBe(200);
        expect(AgentRequestStatusSchema.parse(await approved.json())).toEqual({
          ...request,
          status: "approved",
        });
        const resolved = await assistant.client.callTool(proposal);
        expect(resolved.structuredContent).toEqual({
          ...request,
          status: "approved",
        });
        expect(
          await db.client`select id from public.documents where id=${proposedId} and deleted_at is null`,
        ).toHaveLength(0);
        for (const name of [
          "documents_save_url",
          "highlights_create_standalone",
          "notes_create",
        ]) {
          const tool = tools.find((item) => item.name === name);
          expect(tool?.description).toContain("unfiled");
          expect(tool?.inputSchema.required ?? []).not.toContain("projectId");
        }
        const url = "https://example.test/personal-library-link";
        const quote = { text: "Save this once", provenance: "unverified" };
        const linkJob = await queue(
          assistant.client,
          "documents_save_url",
          { url, title: "My original" },
          null,
        );
        const quoteJob = await queue(
          assistant.client,
          "highlights_create_standalone",
          quote,
          null,
        );
        const noteJob = await queue(
          assistant.client,
          "notes_create",
          { title: "Unfiled", bodyMarkdown: "Keep this note" },
          null,
        );
        const link = z
          .object({
            outcome: z.literal("completed"),
            resultDocumentId: z.uuid(),
          })
          .parse(await linkJob.run());
        const passage = z
          .object({
            outcome: z.literal("completed"),
            resultHighlightId: z.uuid(),
          })
          .parse(await quoteJob.run());
        const note = z
          .object({
            outcome: z.literal("completed"),
            resultNoteId: z.uuid(),
          })
          .parse(await noteJob.run());
        const listed = await assistant.client.callTool({
          name: "captures_list",
          arguments: { state: "completed" },
        });
        const { captures } = z
          .object({ captures: z.array(AgentCaptureReceiptSchema) })
          .parse(listed.structuredContent);
        expect(captures).toHaveLength(3);
        const savedLink = captures.find((event) => event.id === linkJob.id);
        expect(savedLink).toMatchObject({
          state: "completed",
          resultDocumentId: link.resultDocumentId,
          webCopyStatus: "ready",
          appUrl: `${baseUrl}/portal/documents/${link.resultDocumentId}`,
          citation: {
            kind: "document",
            documentId: link.resultDocumentId,
            title: "My original",
            canonicalUrl: url,
            projectIds: [],
          },
        });
        expect(
          captures.find((event) => event.id === quoteJob.id),
        ).toMatchObject({
          resultHighlightId: passage.resultHighlightId,
          appUrl: `${baseUrl}/portal/highlights/${passage.resultHighlightId}`,
          citation: {
            kind: "highlight",
            highlightId: passage.resultHighlightId,
            documentId: null,
          },
          webCopyStatus: null,
        });
        expect(captures.find((event) => event.id === noteJob.id)).toMatchObject(
          {
            resultNoteId: note.resultNoteId,
            appUrl: `${baseUrl}/portal/notes/${note.resultNoteId}`,
            citation: {
              kind: "note",
              noteId: note.resultNoteId,
              title: "Unfiled",
            },
          },
        );
        const beforeRepeat = jobTransport.runs.length;
        expect((await linkJob.repeat()).structuredContent).toEqual({
          ...savedLink,
          captureEventId: linkJob.id,
          deduplicated: true,
          queued: false,
          jobQueued: false,
        });
        expect(jobTransport.runs).toHaveLength(beforeRepeat);
        const uncached = await queue(
          assistant.client,
          "documents_save_url",
          { url: "https://example.test/uncached", title: "Saved link" },
          null,
        );
        let whileFetching: unknown;
        const upstreamError = "Private upstream failure";
        await uncached.run(
          Layer.succeed(WebFetchService, {
            fetchHtml: async () => {
              whileFetching = (await uncached.status()).structuredContent;
              throw new Error(upstreamError);
            },
          }),
        );
        const copy = await uncached.status();
        const { capture: failedCopy } = z
          .object({ capture: AgentCaptureReceiptSchema })
          .parse(copy.structuredContent);
        const linkFields = {
          id: uncached.id,
          resultDocumentId: z.uuid().parse(failedCopy.resultDocumentId),
          citation: {
            kind: "document",
            documentId: failedCopy.resultDocumentId,
            title: "Saved link",
          },
        };
        expect(whileFetching).toMatchObject({
          capture: {
            ...linkFields,
            state: "processing",
            webCopyStatus: "pending",
            errorCode: null,
          },
        });
        expect(failedCopy).toMatchObject({
          ...linkFields,
          state: "failed",
          webCopyStatus: "failed",
          errorCode: "web_copy_failed",
        });
        const [storedFailure] =
          await db.client`select error_message from public.capture_events
          where id=${uncached.id} and space_id=${library}`;
        expect(storedFailure?.error_message).toContain(upstreamError);
        expect(JSON.stringify(copy)).not.toContain(upstreamError);
        const stored =
          await db.client`select reading_status from public.documents where id=${link.resultDocumentId}`;
        expect(stored[0]?.reading_status).toBe("inbox");
        await db.client`update public.documents set reading_progress=0.42 where id=${link.resultDocumentId}`;
        await db.client`insert into public.projects(id,space_id,name) values(${project},${library},'New research')`;
        await db.client`insert into public.highlights(id,space_id,text,content_hash,provenance) values
          (${sharedPassage},${library},'OrchardToken after setup',${sharedPassage},'unverified')`;
        await db.client`insert into public.chunks(space_id,highlight_id,content)
          select space_id,id,text from public.highlights where id=${sharedPassage}`;
        await db.client`insert into public.project_items(space_id,project_id,highlight_id) values(${library},${project},${sharedPassage})`;
        expect(await search(assistant.client)).toEqual(
          [privatePassage, sharedPassage].sort(),
        );
        const limitedId = await grant(researchId, {
          scopeKind: "selected_projects",
          projectIds: [project],
        });
        const research = await connectMcpClient(
          `${baseUrl}/mcp`,
          researchToken,
        );
        try {
          expect(await search(research.client)).toEqual([sharedPassage]);
          const unfiled = await research.client.callTool({
            name: "notes_create",
            arguments: { title: "Out of scope", bodyMarkdown: "Not shared" },
          });
          expect(unfiled.isError).toBe(true);
          const foreign = await assistant.client.callTool({
            name: "documents_save_url",
            arguments: { url, projectId: projectA },
          });
          expect(foreign.isError).toBe(true);
          const deniedArchive = await research.client.callTool({
            name: "documents_archive",
            arguments: { documentId: link.resultDocumentId },
          });
          expect(deniedArchive.isError).toBe(true);
          for (const [name, args, result] of [
            [
              "documents_save_url",
              { url },
              { resultDocumentId: link.resultDocumentId },
            ],
            [
              "highlights_create_standalone",
              quote,
              { resultHighlightId: passage.resultHighlightId },
            ],
          ] as const) {
            const hidden = await queue(
              research.client,
              name,
              { ...args, projectId: project },
              project,
            );
            expect(await hidden.run()).toMatchObject({ outcome: "failed" });
            const status = await hidden.status();
            expect(status.structuredContent).toMatchObject({
              capture: {
                state: "failed",
                errorCode: "cannot_save_here",
                citation: null,
                appUrl: null,
                webCopyStatus: null,
                resultDocumentId: null,
                resultHighlightId: null,
              },
            });
            const repeated = await hidden.repeat();
            expect(repeated.structuredContent).toMatchObject({
              captureEventId: hidden.id,
              state: "failed",
              deduplicated: true,
              jobQueued: false,
              queued: false,
              errorCode: "cannot_save_here",
              citation: null,
              appUrl: null,
            });
            const visible = JSON.stringify([status, repeated]);
            for (const secret of [
              link.resultDocumentId,
              passage.resultHighlightId,
              "My original",
            ])
              expect(visible).not.toContain(secret);
            const again = await queue(assistant.client, name, args, null);
            expect(await again.run()).toMatchObject({
              outcome: "completed",
              ...result,
            });
          }
          const memberships =
            await db.client`select id from public.project_items where project_id=${project} and
            (document_id=${link.resultDocumentId} or highlight_id=${passage.resultHighlightId})`;
          expect(memberships).toHaveLength(0);
          const shared = await queue(
            research.client,
            "notes_create",
            {
              title: "Project field notes",
              bodyMarkdown: "Original observations",
              projectId: project,
            },
            project,
          );
          const { resultNoteId } = z
            .object({ resultNoteId: z.uuid() })
            .parse(await shared.run());
          expect((await shared.status()).structuredContent).toMatchObject({
            capture: {
              id: shared.id,
              resultNoteId,
              appUrl: `${baseUrl}/portal/notes/${resultNoteId}`,
              state: "completed",
              citation: {
                kind: "note",
                noteId: resultNoteId,
                projectIds: [project],
                title: "Project field notes",
              },
            },
          });
          await db.client`update public.project_items set deleted_at=now()
            where space_id=${library} and project_id=${project} and note_id=${resultNoteId}`;
          const removed = await shared.status();
          const replay = await shared.repeat();
          const visibleEvents = await research.client.callTool({
            name: "captures_list",
            arguments: {},
          });
          expect(removed.isError).toBe(true);
          expect(replay.isError).toBe(true);
          const remaining = z
            .object({ captures: z.array(AgentCaptureReceiptSchema) })
            .parse(visibleEvents.structuredContent);
          expect(remaining.captures.map((row) => row.errorCode)).toEqual([
            "cannot_save_here",
            "cannot_save_here",
          ]);
          const replies = JSON.stringify([removed, replay, visibleEvents]);
          for (const secret of [
            resultNoteId,
            "Project field notes",
            "Original observations",
            shared.id,
          ]) {
            expect(replies).not.toContain(secret);
          }
          const progress =
            await db.client`select reading_progress from public.documents where id=${link.resultDocumentId}`;
          expect(progress[0]?.reading_progress).toBe(0.42);
          const archive = await assistant.client.callTool({
            name: "documents_archive",
            arguments: { documentId: link.resultDocumentId },
          });
          expect(archive.structuredContent).toMatchObject({
            document: { readingStatus: "archived" },
            recallCardsEnrolled: 0,
          });
          const pending = await queue(
            research.client,
            "highlights_create_standalone",
            { text: "Do not store", projectId: project },
            project,
          );
          expect((await owner("grants/revoke", { id: limitedId })).status).toBe(
            200,
          );
          expect(await pending.run()).toMatchObject({
            outcome: "failed",
            errorCode: "grant_inactive",
          });
          expect(
            await db.client`select id from public.highlights where space_id=${library} and text='Do not store'`,
          ).toHaveLength(0);
          const res = await fetch(`${baseUrl}/v1/highlights`, {
            headers: { authorization: `Bearer ${researchToken}` },
          });
          expect(res.status).toBe(403);
          expect(await search(assistant.client)).toEqual(
            [privatePassage, sharedPassage].sort(),
          );
          expect(
            (await owner("grants/revoke", { id: assistantGrant })).status,
          ).toBe(200);
        } finally {
          await research.close();
        }
      } finally {
        await assistant.close();
      }
    } finally {
      await db.client`delete from public.highlights where id=${other}`;
      await db.client`delete from auth.users where id=${person}`;
    }
  });

  test("a browser clip keeps its source and Project after offline removal from memory [control:capture-continue] [control:capture-linked-identity] [control:capture-explicit-learning] [control:capture-offline-retirement] [control:capture-scoped-citation]", async () => {
    const reader = randomUUID();
    const token = await signOwner(reader);
    const portalBaseUrl = `${baseUrl}/portal`;
    const config = { apiBaseUrl: baseUrl, portalBaseUrl, token };
    const text =
      "Mariners measure the altitude of Polaris to estimate latitude.";
    async function owner(path: string, body?: object): Promise<unknown> {
      const response = await fetch(`${baseUrl}/v1/${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(200);
      return response.json();
    }
    const passageList = z.strictObject({
      highlights: z.array(
        z.object({
          id: z.uuid(),
          text: z.string(),
          citation: CitationSchema,
          appUrl: z.url(),
        }),
      ),
      nextCursor: z.null(),
    });
    const practiceRow = z
      .object({
        id: z.uuid(),
        highlightId: z.uuid(),
        deletedAt: z.iso.datetime().nullable(),
      })
      .transform(({ id, highlightId, deletedAt }) => ({
        id,
        highlightId,
        retired: deletedAt !== null,
      }));
    async function practice() {
      const { recallCards, learningEnrolments } = z
        .object({
          hasMore: z.literal(false),
          recallCards: z.array(practiceRow),
          learningEnrolments: z.array(practiceRow),
        })
        .parse(await owner("sync/pull"));
      return {
        cards: recallCards.sort((a, b) => a.id.localeCompare(b.id)),
        enrolments: learningEnrolments,
      };
    }
    async function clip(title: string, author: string, url: string) {
      const project = await createProject(config, { name: title });
      const idempotencyKey = randomUUID();
      const page = await captureActivePage(config, {
        mode: "page_as_seen",
        url,
        title,
        projectId: project.id,
        idempotencyKey,
        html: `<html><head><title>${title}</title><meta name="author" content="${author}"></head>
          <body><article><h1>${title}</h1><p>${text}</p></article></body></html>`,
      });
      expect(page).toMatchObject({ jobQueued: true, resolvedToInbox: false });
      const job = jobTransport.runs.find(
        (run) =>
          run.taskId === "capture.replay" &&
          run.payload.captureEventId === page.captureEventId,
      );
      const payload = JOB_SCHEMAS["capture.replay"].parse(job?.payload);
      const replay = await executeCaptureReplay(payload, { spaceDb: db });
      expect(replay.outcome).toBe("completed");
      const { capture } = await getCaptureDetail(config, page.captureEventId);
      const documentId = z.uuid().parse(capture.resultDocumentId);
      expect(replay).toMatchObject({ resultDocumentId: documentId });
      expect(capture).toMatchObject({
        id: page.captureEventId,
        state: "completed",
        destinationProjectId: project.id,
      });
      const { highlight, recallCardCreated } = await createDocumentHighlight(
        config,
        {
          documentId,
          text,
          idempotencyKey: `${idempotencyKey}:hl`,
        },
      );
      expect(highlight).toMatchObject({ documentId, text });
      expect(recallCardCreated).toBe(false);
      const citation = {
        kind: "highlight",
        highlightId: highlight.id,
        documentId,
        documentTitle: title,
        documentAuthor: author,
        canonicalUrl: url,
        projectIds: [project.id],
        locationStart: null,
        locationEnd: null,
        chapter: null,
        anchor: null,
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      } satisfies HighlightCitation;
      return {
        id: highlight.id,
        citation,
        appUrl: `${portalBaseUrl}/documents/${documentId}?highlight=${highlight.id}`,
      };
    }

    const dir = await mkdtemp(join(tmpdir(), "passage-"));
    async function openPhone() {
      const store = createLocalSpaceStore(
        await openAutoSqlite(join(dir, "phone.sqlite")),
      );
      store.initSchema();
      return store;
    }
    try {
      await db.client`insert into auth.users (id, email) values (${reader}, ${reader + "@clip.test"})`;
      const { id: library } = await testApiConnection(config);
      const chosen = await clip(
        "Field notes",
        "Jo Ellis",
        "https://example.test/notes",
      );
      const other = await clip(
        "Star charts",
        "Lin Young",
        "https://example.test/charts",
      );
      expect(chosen.id).not.toBe(other.id);
      expect(await practice()).toEqual({ cards: [], enrolments: [] });

      const operations = [
        "brain:read",
        "documents:read",
        "highlights:read",
        "projects:read",
      ];
      const clients = [chosen, other].map((visible) => ({
        visible,
        accessToken: `alm_pat_${randomUUID()}`,
      }));
      for (const { visible, accessToken } of clients) {
        const apiTokenId = randomUUID();
        const label = visible.citation.documentTitle;
        await db.client`insert into private.api_tokens (id,space_id,name,token_hash,scopes)
          values (${apiTokenId},${library},${label},${sha256Hex(accessToken)},${operations})`;
        await owner("grants", {
          credential: { kind: "pat", apiTokenId },
          label,
          operations,
          expiresAt: liveExpiry(),
          scopeKind: "selected_projects",
          projectIds: visible.citation.projectIds,
        });
      }

      const subject = { kind: "highlight", highlightId: chosen.id } as const;
      async function addCard(front: string, back: string) {
        const record = z.object({
          id: z.uuid(),
          highlightId: z.literal(chosen.id),
        });
        return z
          .object({ card: record, enrolment: record })
          .parse(
            await owner("recall/cards", { subject, mode: "qa", front, back }),
          );
      }
      const first = await addCard(
        "What do mariners measure?",
        "The altitude of Polaris",
      );
      const second = await addCard("What do mariners estimate?", "Latitude");
      const cardIds = [first.card.id, second.card.id].sort();
      const enrolmentId = first.enrolment.id;
      expect(first.card.id).not.toBe(second.card.id);
      expect(second.enrolment.id).toBe(enrolmentId);
      function expectedPractice(retired: boolean) {
        const row = (id: string) => ({ id, highlightId: chosen.id, retired });
        return { cards: cardIds.map(row), enrolments: [row(enrolmentId)] };
      }
      const sync = {
        apiBaseUrl: baseUrl,
        authToken: token,
        userId: reader,
        spaceId: library,
      };
      const clientOpId = randomUUID();
      const saved = {
        id: chosen.id,
        document_id: chosen.citation.documentId,
        text,
      };
      const phone = await openPhone();
      try {
        await syncMobileSpace({ ...sync, store: phone });
        expect(phone.getHighlightById(chosen.id, library)).toMatchObject(saved);
        expect(
          phone
            .listRecallCards()
            .map((card) => card.id)
            .sort(),
        ).toEqual(cardIds);
        expect(phone.listLearningEnrolments()).toMatchObject([
          { id: enrolmentId, highlight_id: chosen.id, status: "active" },
        ]);
        const scope = { sessionUserId: reader, getStore: () => phone };
        const facts = readRemoval(scope, {
          action: { kind: "end_learning", subject },
          clientOpId,
        });
        if (!facts.ok) throw new Error(facts.error.message);
        const choice = planRemoval(facts.value);
        expect(choice.counts).toEqual({
          highlightCount: 1,
          cardCount: 2,
          enrolmentCount: 1,
        });
        expect(queueRemoval(scope, choice)).toEqual({
          ok: true,
          value: { kind: "queued", clientOpId },
        });
      } finally {
        phone.close();
      }
      const reopened = await openPhone();
      try {
        expect(reopened.listOutbox()).toMatchObject([
          { id: clientOpId, kind: "removal.confirm", status: "queued" },
        ]);
        expect(reopened.listRecallCards()).toEqual([]);
        expect(reopened.listLearningEnrolments()).toEqual([]);
        expect(reopened.getHighlightById(chosen.id, library)).toMatchObject(
          saved,
        );
        expect(await practice()).toEqual(expectedPractice(false));
        expect(
          await syncMobileSpace({ ...sync, store: reopened }),
        ).toMatchObject({
          flushedCount: 1,
          queuedCount: 0,
          failedCount: 0,
          requiresSignIn: false,
        });
        expect(reopened.listOutbox()).toEqual([]);
        expect(reopened.listRecallCards()).toEqual([]);
        expect(reopened.listLearningEnrolments()).toEqual([]);
      } finally {
        reopened.close();
      }
      expect(await practice()).toEqual(expectedPractice(true));
      const web = passageList.parse(
        await owner(`highlights?highlightId=${chosen.id}`),
      );
      expect(web.highlights).toEqual([{ ...chosen, text }]);

      for (const { visible, accessToken } of clients) {
        const session = await connectMcpClient(`${baseUrl}/mcp`, accessToken);
        try {
          const search = await session.client.callTool({
            name: "library_search",
            arguments: {
              query: "Polaris",
              types: ["highlight"],
              mode: "lexical",
            },
          });
          const { hits, nextCursor } = LibrarySearchOutputSchema.parse(
            search.structuredContent,
          );
          expect(
            hits.map(({ id, citation, appUrl }) => ({ id, citation, appUrl })),
          ).toEqual([visible]);
          expect(nextCursor).toBeNull();
          const lookup = await session.client.callTool({
            name: "highlights_list",
            arguments: { highlightId: chosen.id },
          });
          const { highlights } = passageList.parse(lookup.structuredContent);
          expect(highlights).toEqual(visible === chosen ? web.highlights : []);
          for (const result of [search, lookup]) {
            const content = TextContentSchema.parse(result.content);
            expect(
              content.map((item): unknown => JSON.parse(item.text)),
            ).toEqual([result.structuredContent]);
          }
        } finally {
          await session.close();
        }
      }
    } finally {
      await db.client`delete from auth.users where id=${reader}`;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unfiled agent save keeps its original expiry across renewal [control:renewal-capture]", async () => {
    const clientId = renewalClientId;
    const redirectUri = "https://assistant.example/callback";
    const verifier = randomUUID() + randomUUID();
    const scopes = ["capture:write", "highlights:read"];
    await db.client`insert into private.oauth_clients (client_id, name, redirect_uris) values (${clientId}, 'Rotating assistant', ${[redirectUri]})`;
    const approval = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        clientId,
        redirectUri,
        codeChallengeMethod: "S256",
        codeChallenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        scopeKind: "entire_library",
        label: "Rotating assistant",
        expiresAt: liveExpiry(),
        scopes,
        operations: scopes,
        offlineAccess: true,
      }),
    });
    expect(approval.status).toBe(201);
    const { code } = z
      .object({ code: z.string() })
      .parse(await approval.json());
    const exchange = async (params: Record<string, string>) => {
      const response = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId,
          resource: `${baseUrl}/mcp`,
          ...params,
        }),
      });
      expect(response.status).toBe(200);
      return z
        .object({ refresh_token: z.string(), access_token: z.string() })
        .parse(await response.json());
    };
    const first = await exchange({
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const enqueue = async (client: Client, text: string) => {
      const call = await client.callTool({
        name: "highlights_create_standalone",
        arguments: { text, idempotencyKey: randomUUID() },
      });
      expect(call.isError).not.toBe(true);
      const { captureEventId } = z
        .object({ captureEventId: z.uuid() })
        .parse(call.structuredContent);
      const job = jobTransport.runs.find(
        (run) =>
          run.taskId === "capture.replay" &&
          run.payload.captureEventId === captureEventId,
      );
      const payload = z
        .strictObject({
          spaceId: z.uuid(),
          captureEventId: z.uuid(),
          claimToken: z.uuid(),
        })
        .parse(job?.payload);
      return () =>
        executeCaptureReplay(payload, {
          spaceDb: db,
          webFetchLayer: makeFakeWebFetchLayer("Unused"),
        });
    };
    const initial = await connectMcpClient(
      `${baseUrl}/mcp`,
      first.access_token,
    );
    try {
      const ready = await enqueue(
        initial.client,
        "A quotation before rotation",
      );
      const expired = await enqueue(initial.client, "An expired quotation");
      const second = await exchange({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
      });
      expect(await ready()).toMatchObject({
        outcome: "completed",
        resultHighlightId: expect.any(String),
      });
      await db.client`update private.oauth_tokens set expires_at=now()-interval '1 second' where token_hash=${sha256Hex(first.access_token)}`;
      expect(await expired()).toMatchObject({
        outcome: "failed",
        errorCode: "grant_inactive",
      });
      const current = await connectMcpClient(
        `${baseUrl}/mcp`,
        second.access_token,
      );
      try {
        const revoked = await enqueue(current.client, "A revoked quotation");
        const response = await fetch(`${baseUrl}/oauth/revoke`, {
          method: "POST",
          body: new URLSearchParams({
            client_id: clientId,
            token: second.refresh_token,
          }),
        });
        expect(response.status).toBe(200);
        expect(await revoked()).toMatchObject({
          outcome: "failed",
          errorCode: "grant_inactive",
        });
        const rows =
          await db.client`select text from public.highlights where space_id=${spaceId} and text in ('A quotation before rotation','An expired quotation','A revoked quotation')`;
        expect([...rows]).toEqual([{ text: "A quotation before rotation" }]);
      } finally {
        await current.close();
      }
    } finally {
      await initial.close();
    }
  });
});
