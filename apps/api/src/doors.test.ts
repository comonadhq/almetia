import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { AiError, AiService } from "@almetia/domain-ai";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { CitationSchema, LibrarySearchOutputSchema } from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "./app";
import { type FetchLike, sha256Hex } from "./auth/jwks";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "f1111111-1111-4111-8111-111111111111";
const USER_2 = "f2222222-2222-4222-8222-222222222222";
const USER_TODAY = "f3333333-3333-4333-8333-333333333333";
const USER_LIBRARY = "f4444444-4444-4444-8444-444444444444";
const USER_HIGHLIGHTS = "f5555555-5555-4555-8555-555555555555";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe("apps/api all-three-doors parity and DOOR-1", () => {
  let spaceDb: SpaceDb;
  let space1Id = "";
  let jwt1 = "";
  let jwt2 = "";
  let patSpaceReadOnly = "";
  let jwksFetch: FetchLike;
  let signUserJwt: (userId: string) => Promise<string>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_1}, 'doors-1@almetia.test'), (${USER_2}, 'doors-2@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_1");
    space1Id = row.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "doors-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
      });

    signUserJwt = (userId) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "doors-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(key.privateKey);
    jwt1 = await signUserJwt(USER_1);
    jwt2 = await signUserJwt(USER_2);

    patSpaceReadOnly = "alm_pat_space_only_scope_token_1234567890";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${space1Id}, 'space-only', ${sha256Hex(patSpaceReadOnly)}, ${["space:read"]})
    `;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_1}, ${USER_2}, ${USER_TODAY}, ${USER_LIBRARY}, ${USER_HIGHLIGHTS})`;
    await spaceDb.close();
  });

  test("round-trips space.me and documents across /trpc, /v1, and /mcp with cross-Space isolation and scope filtering", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // Save a URL via REST /v1
    const saveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/metis",
        title: "On Metis",
      }),
    });
    expect(saveResp.status).toBe(200);
    const saved = (await saveResp.json()) as {
      document: {
        id: string;
        spaceId: string;
        readingStatus: string;
        brainStatus: string;
      };
      jobQueued: boolean;
    };
    expect(saved.document.spaceId).toBe(space1Id);
    expect(saved.document.readingStatus).toBe("inbox");
    expect(saved.document.brainStatus).toBe("none");
    expect(saved.jobQueued).toBe(true);

    const repeatSaveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/metis",
        title: "On Metis",
      }),
    });
    expect(repeatSaveResp.status).toBe(200);
    const repeatSaved = (await repeatSaveResp.json()) as {
      document: { id: string };
      deduplicated?: boolean;
    };
    expect(repeatSaved.document.id).toBe(saved.document.id);
    expect(repeatSaved.deduplicated).toBe(true);

    // Read back via REST /v1
    const restDocsResp = await app.request(
      "/v1/documents?readingStatus=inbox",
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(restDocsResp.status).toBe(200);
    const restDocs = (await restDocsResp.json()) as {
      documents: { id: string }[];
    };
    expect(restDocs.documents.some((d) => d.id === saved.document.id)).toBe(
      true,
    );

    // Read back via tRPC /trpc
    const trpcResp = await app.request("/trpc/space.me", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(trpcResp.status).toBe(200);
    const trpcBody = (await trpcResp.json()) as {
      result: { data: { json: { id: string } } };
    };
    expect(trpcBody.result.data.json.id).toBe(space1Id);

    // Read back via MCP /mcp tools/call space_me and tools/list scope filtering
    const mcpListScoped = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${patSpaceReadOnly}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcpListScoped.status).toBe(200);
    const listBody = (await mcpListScoped.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(listBody.result.tools.map((t) => t.name).sort()).toEqual([
      "billing_status",
      "metrics_weekly_loop",
      "space_me",
      "sync_pull",
      "telegram_status",
    ]);

    const mcpCallMe = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${patSpaceReadOnly}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "space_me", arguments: {} },
      }),
    });
    expect(mcpCallMe.status).toBe(200);
    const callBody = (await mcpCallMe.json()) as {
      result: { content: { type: string; text: string }[] };
    };
    const meText = callBody.result.content[0]?.text ?? "{}";
    expect(JSON.parse(meText)).toMatchObject({ id: space1Id });

    // User 2 sees 0 of User 1's Documents via REST and MCP
    const user2DocsResp = await app.request("/v1/documents", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
    expect(user2DocsResp.status).toBe(200);
    expect(await user2DocsResp.json()).toEqual({
      documents: [],
      nextCursor: null,
    });

    // OpenAPI 3.1 includes all exposed routes
    const openApiResp = await app.request("/v1/openapi.json");
    expect(openApiResp.status).toBe(200);
    const openApi = (await openApiResp.json()) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(openApi.paths).sort()).toEqual([
      "/agent-requests",
      "/agent-requests/propose",
      "/agent-requests/resolve",
      "/billing/checkout",
      "/billing/portal",
      "/billing/status",
      "/brain/ghostreader",
      "/brain/related-highlights",
      "/captures",
      "/captures/detail",
      "/captures/discard",
      "/captures/image",
      "/captures/page",
      "/captures/retry",
      "/captures/uploads",
      "/digests/preview",
      "/digests/send-test",
      "/documents",
      "/documents/archive",
      "/documents/attach-transcript",
      "/documents/detail",
      "/documents/progress",
      "/documents/refresh",
      "/documents/rehost-media",
      "/documents/retry-cache",
      "/documents/save-url",
      "/documents/triage",
      "/export",
      "/export/restore",
      "/feeds",
      "/feeds/import-opml",
      "/feeds/poll",
      "/grants",
      "/grants/events",
      "/grants/oauth-client",
      "/grants/oauth-client/authorize",
      "/grants/preview",
      "/grants/revoke",
      "/highlights",
      "/highlights/standalone",
      "/ingestion/apple-books",
      "/ingestion/google-play-books",
      "/ingestion/instapaper",
      "/ingestion/kindle-clippings",
      "/ingestion/kindle-cloud",
      "/ingestion/kobo",
      "/ingestion/newsletter",
      "/ingestion/pocket",
      "/ingestion/readwise",
      "/learning/bulk-pause-project",
      "/learning/enrolment",
      "/learning/enrolments",
      "/learning/paused",
      "/library/search",
      "/media/finalize",
      "/media/resolve",
      "/media/uploads",
      "/metrics/weekly-loop",
      "/notes",
      "/notes/backlinks",
      "/notes/create",
      "/notes/detail",
      "/projects",
      "/projects/detail",
      "/projects/items",
      "/projects/items/remove",
      "/projects/learning-paused",
      "/projects/suggestions/dismiss",
      "/projects/suggestions/inbox",
      "/projects/suggestions/item",
      "/recall/cards",
      "/recall/daily",
      "/recall/memorise",
      "/recall/preview",
      "/recall/review",
      "/recall/upgrade",
      "/removal/confirm",
      "/removal/preview",
      "/review/daily",
      "/review/events",
      "/review/pending-agent-reviews",
      "/review/pending-agent-reviews/resolve",
      "/review/practice",
      "/space",
      "/space/me",
      "/space/rotate-inbox-slug",
      "/space/settings",
      "/space/tokens",
      "/space/tokens/revoke",
      "/sync/pull",
      "/sync/push",
      "/telegram/link",
      "/telegram/link-token",
      "/telegram/status",
      "/today/quote",
      "/today/summary",
    ]);

    const meBeforeResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(meBeforeResp.status).toBe(200);
    const meBefore = (await meBeforeResp.json()) as { inboxSlug: string };

    const forbiddenRotate = await app.request("/v1/space/rotate-inbox-slug", {
      method: "POST",
      headers: { authorization: `Bearer ${patSpaceReadOnly}` },
    });
    expect(forbiddenRotate.status).toBe(403);

    const rotateResp = await app.request("/v1/space/rotate-inbox-slug", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(rotateResp.status).toBe(200);
    const rotated = (await rotateResp.json()) as {
      id: string;
      inboxSlug: string;
      inboxSlugRotatedAt: string;
    };
    expect(rotated.id).toBe(space1Id);
    expect(rotated.inboxSlug).toMatch(/^[0-9a-hjkmnp-tv-z]{10}$/);
    expect(rotated.inboxSlug).not.toBe(meBefore.inboxSlug);
    expect(rotated.inboxSlugRotatedAt.endsWith("Z")).toBe(true);

    const meAfterResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(meAfterResp.status).toBe(200);
    const meAfter = (await meAfterResp.json()) as {
      inboxSlug: string;
      inboxSlugRotatedAt: string | null;
    };
    expect(meAfter.inboxSlug).toBe(rotated.inboxSlug);
    expect(meAfter.inboxSlugRotatedAt).not.toBeNull();

    const createPatResp = await app.request("/v1/space/tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        name: "Claude Desktop MCP",
        scopes: ["space:read", "space:write", "brain:read"],
        expiresInDays: 30,
      }),
    });
    expect(createPatResp.status).toBe(200);
    const createdPat = (await createPatResp.json()) as {
      token: { id: string; name: string; scopes: string[] };
      rawToken: string;
    };
    expect(createdPat.rawToken.startsWith("alm_pat_")).toBe(true);
    expect(createdPat.token.name).toBe("Claude Desktop MCP");

    const patMeResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${createdPat.rawToken}` },
    });
    expect(patMeResp.status).toBe(200);

    const patEscalationResp = await app.request("/v1/space/tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${createdPat.rawToken}`,
      },
      body: JSON.stringify({
        name: "Escalated",
        scopes: ["space:read"],
      }),
    });
    expect(patEscalationResp.status).toBe(403);

    const listPatResp = await app.request("/v1/space/tokens", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(listPatResp.status).toBe(200);
    const listedPats = (await listPatResp.json()) as {
      tokens: { id: string; name: string }[];
    };
    expect(listedPats.tokens.some((t) => t.id === createdPat.token.id)).toBe(
      true,
    );

    const revokePatResp = await app.request("/v1/space/tokens/revoke", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ tokenId: createdPat.token.id }),
    });
    expect(revokePatResp.status).toBe(200);

    const revokedPatMeResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${createdPat.rawToken}` },
    });
    expect(revokedPatMeResp.status).toBe(401);
  });

  test("enforces 429 Retry-After before DB checkout and maps malformed JSON to 400 [criterion:DOOR-1] [control:door-auth-parity]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 2 },
    });

    const badJson = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
        "x-forwarded-for": "10.0.0.99",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    const unauth = await app.request("/v1/space/me", {
      headers: { "x-forwarded-for": "10.0.0.99" },
    });
    expect(unauth.status).toBe(401);

    const limited = await app.request("/v1/space/me", {
      headers: {
        authorization: `Bearer ${jwt1}`,
        "x-forwarded-for": "10.0.0.99",
      },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
  });

  test("round-trips projects across /trpc, /v1, and /mcp and enforces projects:read on library.search projectIds", async () => {
    const patBrainOnly = "alm_pat_brain_only_project_scope_probe_1234";
    const patBrainAndProjects = "alm_pat_brain_and_projects_scope_probe_1234";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${space1Id}, 'brain-only', ${sha256Hex(patBrainOnly)}, ${["brain:read"]}),
        (${space1Id}, 'brain-and-projects', ${sha256Hex(patBrainAndProjects)}, ${["brain:read", "projects:read"]})
    `;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const createResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        name: "Doors Project",
        descriptionMarkdown: "Three-door parity check",
      }),
    });
    expect(createResp.status).toBe(200);
    const created = (await createResp.json()) as {
      project: { id: string; name: string };
    };
    const projectId = created.project.id;

    const dupResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ name: "  doors project  " }),
    });
    expect(dupResp.status).toBe(409);

    const trpcListResp = await app.request("/trpc/projects.list", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(trpcListResp.status).toBe(200);
    const trpcList = (await trpcListResp.json()) as {
      result: { data: { json: { projects: { id: string }[] } } };
    };
    expect(
      trpcList.result.data.json.projects.some((p) => p.id === projectId),
    ).toBe(true);

    const mcpGetResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patBrainAndProjects}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "projects_get", arguments: { id: projectId } },
      }),
    });
    expect(mcpGetResp.status).toBe(200);
    const mcpGetBody = (await mcpGetResp.json()) as {
      result: { content: { type: string; text: string }[] };
    };
    expect(
      JSON.parse(mcpGetBody.result.content[0]?.text ?? "{}"),
    ).toMatchObject({
      project: { id: projectId, name: "Doors Project" },
    });

    const brainOnlySearch = await app.request(
      `/v1/library/search?query=doors&projectIds=${projectId}`,
      { headers: { authorization: `Bearer ${patBrainOnly}` } },
    );
    expect(brainOnlySearch.status).toBe(403);

    const scopedSearch = await app.request(
      `/v1/library/search?query=doors&projectIds=${projectId}`,
      { headers: { authorization: `Bearer ${patBrainAndProjects}` } },
    );
    expect(scopedSearch.status).toBe(200);

    const user2ProjectsResp = await app.request("/v1/projects", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
    expect(user2ProjectsResp.status).toBe(200);
    expect(await user2ProjectsResp.json()).toEqual({ projects: [] });

    const deleteResp = await app.request(`/v1/projects?id=${projectId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(deleteResp.status).toBe(200);
  });

  test("MCP advertises only safe batch and Reader fields [control:consent-discovery]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const { result } = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              inputSchema: z.record(z.string(), z.unknown()),
            }),
          ),
        }),
      })
      .parse(await response.json());
    const byName = new Map(
      result.tools.map((tool) => [tool.name, JSON.stringify(tool.inputSchema)]),
    );
    const sync = byName.get("sync_push");
    expect(sync).toContain("highlight.standalone.create");
    for (const kind of [
      "highlight.delete",
      "document.delete",
      "project.delete",
      "document.triage",
      "learning.enrolment.set",
      "discarded",
    ])
      expect(sync).not.toContain(kind);
    expect(byName.get("documents_triage")).toContain("archived");
    expect(byName.get("documents_triage")).not.toContain("brainStatus");
    expect(byName.get("documents_triage")).not.toContain("discarded");
    expect(byName.get("documents_save_url")).not.toContain("discarded");
    for (const name of [
      "space_delete",
      "space_create_token",
      "grants_list",
      "grants_authorize_oauth_client",
      "review_resolve_pending_agent_review",
      "captures_discard",
      "projects_delete",
    ])
      expect(byName.has(name)).toBe(false);
  });

  test("only the owner can preview this Note and retry one confirmation across the three doors [control:memorise-doors]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const noteId = randomUUID();
    await spaceDb.client`insert into public.notes (id,space_id,title,slug,body_markdown)
      values (${noteId},${space1Id},'Question',${noteId},'Private source')`;
    const post = (path: string, body: unknown, token = jwt1) =>
      app.request(path, {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const source = { kind: "note", noteId };
    const preview = { source, mode: "qa" };
    const mcp = (name: string, args: object, token = jwt1) =>
      post(
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        },
        token,
      );
    const reply = await post("/trpc/recall.preview", { json: preview });
    expect(reply.status).toBe(200);
    const { version } = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({
              version: z.string(),
              text: z.literal("Private source"),
            }),
          }),
        }),
      })
      .parse(await reply.json()).result.data.json;
    const draft = {
      source,
      version,
      operationId: randomUUID(),
      draft: { mode: "qa", front: "What source?", back: "Private" },
    };
    expect((await post("/v1/recall/preview", preview, jwt2)).status).toBe(404);
    expect(
      (await post("/trpc/recall.memorise", { json: draft }, jwt2)).status,
    ).toBe(404);
    expect(
      await (await mcp("recall_preview", preview, jwt2)).text(),
    ).not.toContain("Private source");
    const result = await post("/v1/recall/memorise", draft);
    expect(result.status).toBe(200);
    const saved = z
      .object({
        cardId: z.uuid(),
        subject: z.object({
          kind: z.literal("note"),
          noteId: z.literal(noteId),
        }),
      })
      .parse(await result.json());
    expect(await (await mcp("recall_memorise", draft)).json()).toMatchObject({
      result: { structuredContent: saved },
    });
    expect(
      await spaceDb.client`select id from public.recall_cards where note_id=${noteId}`,
    ).toHaveLength(1);
    const practice = { topic: "What source?" };
    const expected = {
      questions: [
        { cardId: saved.cardId, front: "What source?", back: "Private" },
      ],
    };
    expect(await (await mcp("review_practice", practice)).json()).toMatchObject(
      {
        result: { structuredContent: expected },
      },
    );
    expect(
      await (await mcp("review_practice", practice, jwt2)).json(),
    ).toMatchObject({
      result: { structuredContent: { questions: [] } },
    });
  });

  test("[control:agent-archive] OAuth, bound and personal tokens archive through each door without owner rights", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const clientId = randomUUID();
    const boundId = randomUUID();
    const oauth = `alm_oat_${randomUUID()}`;
    const bound = `alm_pat_${boundId}`;
    const personal = `alm_pat_${randomUUID()}`;
    const scopes = [
      "documents:read",
      "documents:archive",
      "documents:write",
      "space:read",
      "space:write",
      "recall:write",
    ];
    await spaceDb.client`insert into private.oauth_clients (client_id, name, redirect_uris)
        values (${clientId}, 'Assistant', array['https://client.example/cb'])`;
    await spaceDb.client`insert into private.oauth_tokens (token_hash, client_id, space_id, user_id, scopes, expires_at)
        values (${sha256Hex(oauth)}, ${clientId}, ${space1Id}, ${USER_1}, ${scopes}, now() + interval '1 day')`;
    await spaceDb.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
        values (${boundId}, ${space1Id}, 'Shared', ${sha256Hex(bound)}, array['documents:archive']),
        (gen_random_uuid(), ${space1Id}, 'Personal', ${sha256Hex(personal)}, ${scopes})`;
    await spaceDb.client`insert into public.agent_grants (space_id, label, scope_kind, api_token_id, oauth_client_id, operations, expires_at)
        values (${space1Id}, 'OAuth', 'entire_library', null, ${clientId}, ${scopes}, now() + interval '1 day'),
        (${space1Id}, 'Bound', 'entire_library', ${boundId}, null, ${scopes}, now() + interval '1 day')`;
    try {
      for (const token of [oauth, bound, personal]) {
        const headers = { ...MCP_HEADERS, authorization: `Bearer ${token}` };
        const post = (path: string, body: object) =>
          app.request(path, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          });
        const mcp = (name: string, args: object) =>
          post("/mcp", {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          });
        const list = await post("/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        });
        const tools = z
          .object({
            result: z.object({
              tools: z.array(z.object({ name: z.string() })),
            }),
          })
          .parse(await list.json())
          .result.tools.map((tool) => tool.name);
        expect(tools).toContain("documents_archive");
        expect(tools).toContain("documents_list");
        if (token !== personal) {
          expect(tools).not.toContain("recall_memorise");
          expect(tools).not.toContain("recall_preview");
        }
        if (token === bound) {
          expect(tools).not.toContain("review_record_events");
        }
        for (const name of [
          "documents_delete",
          "documents_triage",
          "space_delete",
          "grants_create",
          "space_create_token",
          "space_list_tokens",
          "space_revoke_token",
          "review_resolve_pending_agent_review",
          "learning_set_enrolment",
        ]) {
          expect(tools).not.toContain(name);
        }
        for (const door of ["rest", "trpc", "mcp"]) {
          const documentId = randomUUID();
          await spaceDb.client`insert into public.documents (id, space_id, kind, title, brain_status, reading_progress)
            values (${documentId}, ${space1Id}, 'web', 'Keep this', 'reference', 0.41)`;
          const payload = { documentId };
          const receipt = {
            document: {
              id: documentId,
              readingStatus: "archived",
              brainStatus: "reference",
            },
            recallCardsEnrolled: 0,
          };
          const result =
            door === "rest"
              ? await post("/v1/documents/archive", payload)
              : door === "trpc"
                ? await post("/trpc/documents.archive", { json: payload })
                : await mcp("documents_archive", payload);
          expect(result.status).toBe(200);
          expect(await result.json()).toMatchObject(
            door === "rest"
              ? receipt
              : door === "trpc"
                ? { result: { data: { json: receipt } } }
                : { result: { structuredContent: receipt } },
          );
          for (const extra of [
            { readingStatus: "discarded" },
            { brainStatus: "evergreen" },
          ]) {
            expect(
              (await post("/v1/documents/archive", { documentId, ...extra }))
                .status,
            ).toBe(400);
            expect(
              JSON.stringify(
                await (
                  await mcp("documents_archive", { documentId, ...extra })
                ).json(),
              ),
            ).not.toContain("recallCardsEnrolled");
          }
          expect([
            ...(await spaceDb.client`select reading_status, brain_status, reading_progress, deleted_at
            from public.documents where id = ${documentId}`),
          ]).toEqual([
            {
              reading_status: "archived",
              brain_status: "reference",
              reading_progress: 0.41,
              deleted_at: null,
            },
          ]);
        }
      }
    } finally {
      await spaceDb.client`delete from private.oauth_clients where client_id = ${clientId}`;
    }
  });

  test("archive and Undo preserve cards and progress, rejecting stale revisions across all doors [control:reader-archive]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const headers = { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` };
    const receipt = z.object({
      previousReadingStatus: z.string(),
      document: z.object({
        id: z.uuid(),
        syncSeq: z.number(),
        readingStatus: z.string(),
        brainStatus: z.string(),
      }),
      recallCardsEnrolled: z.literal(0),
    });
    for (const queue of ["inbox", "later"]) {
      const documentId = randomUUID();
      const highlightId = randomUUID();
      await spaceDb.client`
        insert into public.documents (id, space_id, kind, title, reading_status, brain_status, reading_progress)
        values (${documentId}, ${space1Id}, 'web', 'Finish reading', ${queue}, 'none', 0.33)
      `;
      await spaceDb.client`
        insert into public.highlights (id, space_id, document_id, text, content_hash)
        values (${highlightId}, ${space1Id}, ${documentId}, 'Preserve this', ${randomUUID()})
      `;
      if (queue === "later") {
        await spaceDb.client`insert into public.learning_enrolments (space_id, highlight_id, status)
          values (${space1Id}, ${highlightId}, 'active')`;
        await spaceDb.client`insert into public.recall_cards (space_id, highlight_id, mode, front, back)
          values (${space1Id}, ${highlightId}, 'qa', 'What?', 'Preserve this')`;
      }
      const cards = () =>
        spaceDb.client`select * from public.recall_cards where highlight_id = ${highlightId}`;
      const before = await cards();
      expect(before.length).toBe(queue === "later" ? 1 : 0);
      const detail = async () => {
        const response = await app.request(
          `/v1/documents/detail?documentId=${documentId}`,
          { headers },
        );
        return z
          .object({
            document: z.object({
              syncSeq: z.number(),
              readingProgress: z.number(),
              readingStatus: z.string(),
              brainStatus: z.string(),
            }),
          })
          .parse(await response.json()).document;
      };
      const rest = (change: object, token = jwt1) =>
        app.request("/v1/documents/triage", {
          method: "PATCH",
          headers: { ...headers, authorization: `Bearer ${token}` },
          body: JSON.stringify({ documentId, ...change }),
        });
      const trpc = (change: object) =>
        app.request("/trpc/documents.triage", {
          method: "POST",
          headers,
          body: JSON.stringify({ json: { documentId, ...change } }),
        });
      const mcp = async (change: object) => {
        const response = await app.request("/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 37,
            method: "tools/call",
            params: {
              name: "documents_triage",
              arguments: { documentId, ...change },
            },
          }),
        });
        return z
          .object({
            result: z.object({
              isError: z.boolean().optional(),
              structuredContent: receipt.optional(),
            }),
          })
          .parse(await response.json()).result;
      };
      const initial = await detail();
      const save = await app.request("/v1/documents/progress", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ documentId, readingProgress: 0.41 }),
      });
      const progress = z
        .object({
          document: z.object({
            previousSyncSeq: z.number(),
            syncSeq: z.number(),
          }),
        })
        .parse(await save.json()).document;
      expect(progress.previousSyncSeq).toBe(initial.syncSeq);
      const archive = {
        readingStatus: "archived",
        baseSyncSeq: progress.syncSeq,
      };
      expect((await rest(archive, jwt2)).status).toBe(404);
      const archived = receipt.parse(await (await rest(archive)).json());
      expect(archived.previousReadingStatus).toBe(queue);
      expect(archived.document).toMatchObject({
        id: documentId,
        readingStatus: "archived",
        brainStatus: "none",
      });
      expect(archived.document.syncSeq).toBeGreaterThan(progress.syncSeq);
      expect(await cards()).toEqual(before);
      const undo = {
        readingStatus: queue,
        baseSyncSeq: archived.document.syncSeq,
      };
      const undone = z
        .object({ result: z.object({ data: z.object({ json: receipt }) }) })
        .parse(await (await trpc(undo)).json()).result.data.json;
      expect(undone.previousReadingStatus).toBe("archived");
      expect(undone.document.readingStatus).toBe(queue);
      const again = await mcp({
        ...archive,
        baseSyncSeq: undone.document.syncSeq,
      });
      expect(again.structuredContent?.document.readingStatus).toBe("archived");
      expect((await rest({ brainStatus: "evergreen" })).status).toBe(200);
      const stale = {
        ...undo,
        baseSyncSeq: again.structuredContent?.document.syncSeq,
      };
      expect((await rest(stale)).status).toBe(409);
      expect((await trpc(stale)).status).toBe(409);
      expect((await mcp(stale)).isError).toBe(true);
      expect(await detail()).toMatchObject({
        readingStatus: "archived",
        brainStatus: "evergreen",
        readingProgress: 0.41,
      });
      expect(await cards()).toEqual(before);
    }
  });

  test("round-trips documents.updateProgress across 3 doors, exposes Snapshot sync metadata, and separates repeated anchored Highlights", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${space1Id}, 'web', 'Reader Progress Doc', 'https://reader.example/progress', 'inbox', 'none', 'ready')
      returning id
    `;
    if (docRow === undefined) throw new Error("Expected docRow");

    const markdown =
      "Repeated passage here.\n\nMiddle paragraph.\n\nRepeated passage here.";
    const [snapRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.document_snapshots (
        space_id,
        document_id,
        markdown_content,
        sanitized_html,
        extracted_with,
        content_hash
      )
      values (
        ${space1Id},
        ${docRow.id},
        ${markdown},
        '<p>Repeated passage here.</p>',
        'defuddle',
        'reader-progress-snap-hash'
      )
      returning id
    `;
    if (snapRow === undefined) throw new Error("Expected snapRow");

    const restPatch = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: docRow.id,
        readingProgress: 0.42,
      }),
    });
    expect(restPatch.status).toBe(200);

    const trpcPatch = await app.request("/trpc/documents.updateProgress", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        json: {
          documentId: docRow.id,
          readingProgress: 0.65,
          readingProgressUnit: "utf16",
        },
      }),
    });
    expect(trpcPatch.status).toBe(200);
    const trpcPatchBody = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({
              document: z.object({
                id: z.uuid(),
                readingProgress: z.number(),
                readingProgressUnit: z.enum(["scroll", "utf16"]),
              }),
            }),
          }),
        }),
      })
      .parse(await trpcPatch.json());
    expect(trpcPatchBody.result.data.json.document.readingProgressUnit).toBe(
      "utf16",
    );

    const mcpPatch = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "documents_update_progress",
          arguments: {
            documentId: docRow.id,
            readingProgress: 0.85,
            readingProgressUnit: "utf16",
          },
        },
      }),
    });
    expect(mcpPatch.status).toBe(200);

    const detailResp = await app.request(
      `/v1/documents/detail?documentId=${docRow.id}`,
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(detailResp.status).toBe(200);
    const detail = z
      .object({
        document: z.object({
          id: z.uuid(),
          readingProgress: z.number(),
          readingProgressUnit: z.enum(["scroll", "utf16"]),
        }),
        snapshot: z.object({
          id: z.uuid(),
          sanitizedHtml: z.string().nullable(),
          contentHash: z.string(),
          syncSeq: z.number(),
          syncXid: z.number(),
        }),
      })
      .parse(await detailResp.json());
    expect(detail.document.id).toBe(docRow.id);
    expect(detail.document.readingProgress).toBe(0.85);
    expect(detail.document.readingProgressUnit).toBe("utf16");
    expect(detail.snapshot.id).toBe(snapRow.id);
    expect(detail.snapshot.sanitizedHtml).toBe("<p>Repeated passage here.</p>");
    expect(detail.snapshot.contentHash).toBe("reader-progress-snap-hash");
    expect(detail.snapshot.syncSeq).toBeGreaterThanOrEqual(0);
    expect(detail.snapshot.syncXid).toBeGreaterThanOrEqual(0);

    for (const invalid of [-0.1, 1.1, null, "NaN"]) {
      const badResp = await app.request("/v1/documents/progress", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt1}`,
        },
        body: JSON.stringify({
          documentId: docRow.id,
          readingProgress: invalid,
        }),
      });
      expect(badResp.status).toBe(400);
    }

    const crossSpacePatch = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        documentId: docRow.id,
        readingProgress: 0.5,
      }),
    });
    expect(crossSpacePatch.status).toBe(404);

    const firstStart = markdown.indexOf("Repeated passage here.");
    const secondStart = markdown.lastIndexOf("Repeated passage here.");
    const hl1Resp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: docRow.id,
        text: "Repeated passage here.",
        anchor: {
          snapshotId: snapRow.id,
          exact: "Repeated passage here.",
          prefix: "",
          suffix: "\n\nMiddle paragraph.",
          startOffset: firstStart,
          endOffset: firstStart + "Repeated passage here.".length,
        },
      }),
    });
    expect(hl1Resp.status).toBe(200);
    const HighlightRespSchema = z.object({
      highlight: z.object({
        id: z.uuid(),
        locationStart: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
    });
    const hl1 = HighlightRespSchema.parse(await hl1Resp.json());

    const hl2Resp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: docRow.id,
        text: "Repeated passage here.",
        anchor: {
          snapshotId: snapRow.id,
          exact: "Repeated passage here.",
          prefix: "Middle paragraph.\n\n",
          suffix: "",
          startOffset: secondStart,
          endOffset: secondStart + "Repeated passage here.".length,
        },
      }),
    });
    expect(hl2Resp.status).toBe(200);
    const hl2 = HighlightRespSchema.parse(await hl2Resp.json());
    expect(hl1.highlight.id).not.toBe(hl2.highlight.id);
    expect(hl1.highlight.locationStart).toBe(`offset:${firstStart}`);
    expect(hl2.highlight.locationStart).toBe(`offset:${secondStart}`);
    expect(hl2.deduplicated).toBe(false);

    const deleteDocResp = await app.request(
      `/v1/documents?documentId=${docRow.id}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(deleteDocResp.status).toBe(200);

    const deletedPatch = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: docRow.id,
        readingProgress: 0.9,
      }),
    });
    expect(deletedPatch.status).toBe(404);
  });

  test("enforces projects:write on saveUrl with projectId, attaches repeated saveUrl to Project, and serves captures across 3 doors", async () => {
    const patDocsWriteOnly = "alm_pat_docs_write_only_capture_1234";
    const patCaptureReadOnly = "alm_pat_capture_read_only_1234";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${space1Id}, 'docs-write-only', ${sha256Hex(patDocsWriteOnly)}, ${["documents:write"]}),
        (${space1Id}, 'capture-read-only', ${sha256Hex(patCaptureReadOnly)}, ${["capture:read"]})
    `;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const createProjResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ name: "Capture Scope Project" }),
    });
    expect(createProjResp.status).toBe(200);
    const createdProj = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await createProjResp.json());
    const projectId = createdProj.project.id;

    const forbiddenSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patDocsWriteOnly}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/capture-scope-test",
        projectId,
      }),
    });
    expect(forbiddenSave.status).toBe(403);

    const firstSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/capture-repeat-attach",
        title: "Repeat Attach",
      }),
    });
    expect(firstSave.status).toBe(200);
    const firstBody = z
      .object({
        document: z.object({ id: z.string() }),
        captureEventId: z.string(),
      })
      .parse(await firstSave.json());

    const repeatWithProject = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/capture-repeat-attach",
        title: "Repeat Attach",
        projectId,
      }),
    });
    expect(repeatWithProject.status).toBe(200);

    const projDetailResp = await app.request(
      `/v1/projects/detail?id=${projectId}`,
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(projDetailResp.status).toBe(200);
    const projDetail = z
      .object({ documents: z.array(z.object({ id: z.string() })) })
      .parse(await projDetailResp.json());
    expect(
      projDetail.documents.some((doc) => doc.id === firstBody.document.id),
    ).toBe(true);

    const listRest = await app.request("/v1/captures?limit=20", {
      headers: { authorization: `Bearer ${patCaptureReadOnly}` },
    });
    expect(listRest.status).toBe(200);
    const listBody = z
      .object({ captures: z.array(z.object({ id: z.string() })) })
      .parse(await listRest.json());
    expect(
      listBody.captures.some((item) => item.id === firstBody.captureEventId),
    ).toBe(true);

    const forbiddenDiscard = await app.request("/v1/captures/discard", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patCaptureReadOnly}`,
      },
      body: JSON.stringify({ id: firstBody.captureEventId }),
    });
    expect(forbiddenDiscard.status).toBe(403);

    const mcpCaptureGet = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patCaptureReadOnly}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "captures_get",
          arguments: { id: firstBody.captureEventId },
        },
      }),
    });
    expect(mcpCaptureGet.status).toBe(200);
    const mcpCaptureBody = z
      .object({
        result: z.object({
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcpCaptureGet.json());
    const captureDetail = z
      .object({ capture: z.object({ id: z.string() }) })
      .parse(JSON.parse(mcpCaptureBody.result.content[0]?.text ?? "{}"));
    expect(captureDetail.capture.id).toBe(firstBody.captureEventId);
  });

  test("keeps Effect orchestration out of apps/api/src/services/captures.ts and captures router doors (ADR 0002)", () => {
    const serviceSource = readFileSync(
      resolve(import.meta.dir, "services/captures.ts"),
      "utf8",
    );
    expect(serviceSource).not.toMatch(/from\s+["']effect(?:\/|["'])/);

    const routerSource = readFileSync(
      resolve(import.meta.dir, "trpc/router.ts"),
      "utf8",
    );
    const capturesRouterMatch =
      /captures:\s*createTRPCRouter\(\{[\s\S]*?\n  \}\),/.exec(routerSource);
    expect(capturesRouterMatch).not.toBeNull();
    const capturesBlock = capturesRouterMatch?.[0] ?? "";
    expect(capturesBlock).toContain("discard:");
    expect(capturesBlock).not.toMatch(
      /\bEffect\.|\bwithSpaceTxEffect\b|\brunDomainEffect\b/,
    );

    const existingNoteBranchMatch =
      /if\s*\(recorded\.kind === "existing"\)\s*\{[\s\S]*?return\s*\{[\s\S]*?captureEventId:\s*recorded\.event\.id,[\s\S]*?\};[\s\S]*?\}/.exec(
        routerSource,
      );
    expect(existingNoteBranchMatch).not.toBeNull();
    const existingNoteBranch = existingNoteBranchMatch?.[0] ?? "";
    expect(existingNoteBranch).toContain("resultNoteId");
    expect(existingNoteBranch).not.toMatch(
      /\bEffect\.|\bwithSpaceTxEffect\b|\brunDomainEffect\b/,
    );
  });

  test("serves sync.push across tRPC, REST, and MCP for narrow highlights:write PAT while blocking space:read PATs with 403", async () => {
    const patHighlightsOnly = "alm_pat_sync_push_highlights_only_1234";
    const patSpaceReadOnly = "alm_pat_sync_push_space_read_only_1234";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${space1Id}, 'Sync Push Highlights PAT', ${sha256Hex(patHighlightsOnly)}, ARRAY['highlights:write']),
        (${space1Id}, 'Sync Push ReadOnly PAT', ${sha256Hex(patSpaceReadOnly)}, ARRAY['space:read'])
    `;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const forbiddenRest = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patSpaceReadOnly}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: "ro-blocked-1",
            kind: "project.delete",
            id: "11111111-1111-4111-8111-111111111111",
          },
        ],
      }),
    });
    expect(forbiddenRest.status).toBe(403);

    const mcpReadOnlyList = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patSpaceReadOnly}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcpReadOnlyList.status).toBe(200);
    const roTools = z
      .object({
        result: z.object({
          tools: z.array(z.object({ name: z.string() })),
        }),
      })
      .parse(await mcpReadOnlyList.json());
    expect(roTools.result.tools.map((tool) => tool.name).sort()).toEqual([
      "billing_status",
      "metrics_weekly_loop",
      "space_me",
      "sync_pull",
      "telegram_status",
    ]);

    const uniq = Date.now();
    const restPush = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `door-rest-hl-${uniq}`,
            kind: "highlight.standalone.create",
            text: `REST sync push quote ${uniq}`,
            provenance: "verified",
          },
          {
            clientOpId: `door-rest-proj-${uniq}`,
            kind: "project.delete",
            id: "11111111-1111-4111-8111-111111111111",
          },
        ],
      }),
    });
    expect(restPush.status).toBe(200);
    const restBody = z
      .object({
        results: z.array(
          z.object({
            clientOpId: z.string(),
            status: z.string(),
            reason: z.string().optional(),
          }),
        ),
      })
      .parse(await restPush.json());
    expect(restBody.results[0]?.status).toBe("applied");
    expect(restBody.results[1]?.status).toBe("rejected");
    expect(restBody.results[1]?.reason).toBe("forbidden_scope");

    const trpcPush = await app.request("/trpc/sync.push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        json: {
          ops: [
            {
              clientOpId: `door-trpc-hl-${uniq}`,
              kind: "highlight.standalone.create",
              text: `tRPC sync push quote ${uniq}`,
              provenance: "verified",
            },
          ],
        },
      }),
    });
    expect(trpcPush.status).toBe(200);
    const trpcBody = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({
              results: z.array(z.object({ status: z.string() })),
            }),
          }),
        }),
      })
      .parse(await trpcPush.json());
    expect(trpcBody.result.data.json.results[0]?.status).toBe("applied");

    const mcpPush = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "sync_push",
          arguments: {
            ops: [
              {
                clientOpId: `door-mcp-hl-${uniq}`,
                kind: "highlight.standalone.create",
                text: `MCP sync push quote ${uniq}`,
                provenance: "verified",
              },
            ],
          },
        },
      }),
    });
    expect(mcpPush.status).toBe(200);
    const mcpBody = z
      .object({
        result: z.object({
          content: z.array(z.object({ text: z.string() })),
          structuredContent: z.object({
            results: z.array(z.object({ status: z.string() })),
          }),
        }),
      })
      .parse(await mcpPush.json());
    const mcpData = z
      .object({ results: z.array(z.object({ status: z.string() })) })
      .parse(JSON.parse(mcpBody.result.content[0]?.text ?? "{}"));
    expect(mcpData.results[0]?.status).toBe("applied");
    expect(mcpBody.result.structuredContent.results[0]?.status).toBe("applied");

    const routerSource = readFileSync(
      resolve(import.meta.dir, "trpc/router.ts"),
      "utf8",
    );
    const syncPushMatch = /push:\s*scopedProcedure\([\s\S]*?\n  \}\),/.exec(
      routerSource,
    );
    expect(syncPushMatch).not.toBeNull();
    expect(syncPushMatch?.[0] ?? "").not.toMatch(
      /\bEffect\.|\bwithSpaceTxEffect\b|\brunDomainEffect\b/,
    );
  });

  test("[criterion:OPS-2] enforces highlights:write for highlight.update and highlight.delete across REST, tRPC, and MCP sync.push doors", async () => {
    const uniq = crypto.randomUUID();
    const patHighlightsOnly = `alm_pat_hl_ops_${uniq}`;
    const patDocsOnly = `alm_pat_docs_ops_${uniq}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${space1Id}, ${`hl-ops-${uniq}`}, ${sha256Hex(patHighlightsOnly)}, ARRAY['highlights:write']::text[]),
        (${space1Id}, ${`docs-ops-${uniq}`}, ${sha256Hex(patDocsOnly)}, ARRAY['documents:write']::text[])
    `;
    const [docRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url)
      values (${space1Id}, 'web', ${`Door Highlight Ops ${uniq}`}, ${`https://doors-hl-ops.example.test/${uniq}`})
      returning id
    `;
    const docId = docRow?.id ?? "";
    expect(docId.length).toBeGreaterThan(0);

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const createRest = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `door-hl-create-${uniq}`,
            kind: "highlight.create",
            documentId: docId,
            text: `Door passage ${uniq}`,
          },
        ],
      }),
    });
    expect(createRest.status).toBe(200);
    const createdBody = z
      .object({
        results: z.array(
          z.object({
            status: z.string(),
            entityId: z.string().nullable().optional(),
            serverRecord: z
              .object({
                syncSeq: z.number().int().positive(),
                syncXid: z.number().int().positive(),
                updatedAt: z.string(),
              })
              .optional(),
          }),
        ),
      })
      .parse(await createRest.json());
    const hlId = createdBody.results[0]?.entityId ?? "";
    const syncSeq = createdBody.results[0]?.serverRecord?.syncSeq ?? -1;
    expect(hlId.length).toBeGreaterThan(0);
    expect(syncSeq).toBeGreaterThan(0);

    const forbiddenRest = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patDocsOnly}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `door-hl-upd-forbid-${uniq}`,
            kind: "highlight.update",
            id: hlId,
            note: "No scope",
            baseSyncSeq: syncSeq,
          },
        ],
      }),
    });
    expect(forbiddenRest.status).toBe(200);
    const forbiddenBody = z
      .object({
        results: z.array(
          z.object({ status: z.string(), reason: z.string().optional() }),
        ),
      })
      .parse(await forbiddenRest.json());
    expect(forbiddenBody.results[0]?.status).toBe("rejected");
    expect(forbiddenBody.results[0]?.reason).toBe("forbidden_scope");

    const trpcUpdate = await app.request("/trpc/sync.push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        json: {
          ops: [
            {
              clientOpId: `door-trpc-hl-upd-${uniq}`,
              kind: "highlight.update",
              id: hlId,
              note: "Edited via tRPC",
              color: "green",
              baseSyncSeq: syncSeq,
            },
          ],
        },
      }),
    });
    expect(trpcUpdate.status).toBe(200);
    const trpcBody = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({
              results: z.array(z.object({ status: z.string() })),
            }),
          }),
        }),
      })
      .parse(await trpcUpdate.json());
    expect(trpcBody.result.data.json.results[0]?.status).toBe("applied");

    const mcpDelete = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "sync_push",
          arguments: {
            ops: [
              {
                clientOpId: `door-mcp-hl-before-delete-${uniq}`,
                kind: "highlight.create",
                documentId: docId,
                text: "Rejected with the rest of this batch",
              },
              {
                clientOpId: `door-mcp-hl-del-${uniq}`,
                kind: "highlight.delete",
                id: hlId,
              },
            ],
          },
        },
      }),
    });
    expect(mcpDelete.status).toBe(200);
    expect(await mcpDelete.json()).toMatchObject({ result: { isError: true } });
    expect([
      ...(await spaceDb.client`select id,deleted_at from public.highlights where document_id = ${docId}`),
    ]).toEqual([{ id: hlId, deleted_at: null }]);
    const remove = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patHighlightsOnly}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `door-rest-hl-del-${uniq}`,
            kind: "highlight.delete",
            id: hlId,
          },
        ],
      }),
    });
    expect(await remove.json()).toMatchObject({
      results: [{ status: "applied" }],
    });
  });

  test("prevents unscoped capture:write-only PATs from escalating into owner direct writes and rejects standalone projectId replay conflicts", async () => {
    const uniq = crypto.randomUUID();
    const patCaptureWriteOnly = `alm_pat_capture_write_only_${uniq}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${space1Id}, ${`capture-write-only-${uniq}`}, ${sha256Hex(patCaptureWriteOnly)}, ${["capture:write"]})
    `;
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const saveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patCaptureWriteOnly}`,
      },
      body: JSON.stringify({
        url: `https://almetia.com/notes/unscoped-capture-only-${uniq}`,
      }),
    });
    expect(saveResp.status).toBe(403);

    const standaloneResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patCaptureWriteOnly}`,
      },
      body: JSON.stringify({
        text: `Unscoped capture:write should not bypass highlights:write ${uniq}`,
        provenance: "verified",
      }),
    });
    expect(standaloneResp.status).toBe(403);

    const noteResp = await app.request("/v1/notes/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patCaptureWriteOnly}`,
      },
      body: JSON.stringify({
        title: `Unscoped Note ${uniq}`,
        bodyMarkdown: "Must require brain:write for non-grant PATs.",
      }),
    });
    expect(noteResp.status).toBe(403);

    const projAResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ name: `Standalone Idem A ${uniq}` }),
    });
    const projBResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ name: `Standalone Idem B ${uniq}` }),
    });
    const projA = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await projAResp.json()).project.id;
    const projB = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await projBResp.json()).project.id;

    const idemKey = `owner-standalone-proj-${uniq}`;
    const firstCreate = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        text: `Owner standalone project replay check ${uniq}`,
        provenance: "verified",
        projectId: projA,
        idempotencyKey: idemKey,
      }),
    });
    expect(firstCreate.status).toBe(200);

    const mismatchCreate = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        text: `Owner standalone project replay check ${uniq}`,
        provenance: "verified",
        projectId: projB,
        idempotencyKey: idemKey,
      }),
    });
    expect(mismatchCreate.status).toBe(409);
  });

  test("exposes telegram.status, telegram.createLinkToken, and telegram.unlink consistently across /trpc, /v1, and /mcp [criterion:B25-CAPTURE-1]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      telegram: {
        botUsername: "AlmetiaDoorsBot",
        webhookSecret: "doors-tg-secret",
      },
    });

    const trpcStatus = await app.request("/trpc/telegram.status", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(trpcStatus.status).toBe(200);

    const restStatus = await app.request("/v1/telegram/status", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(restStatus.status).toBe(200);
    const restStatusJson = z
      .object({
        botConfigured: z.boolean(),
        botUsername: z.string().nullable(),
        linked: z.boolean(),
      })
      .parse(await restStatus.json());
    expect(restStatusJson.botConfigured).toBe(true);
    expect(restStatusJson.botUsername).toBe("AlmetiaDoorsBot");

    const restToken = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(restToken.status).toBe(200);
    const tokenJson = z
      .object({
        deepLinkUrl: z.url(),
        botUsername: z.string(),
      })
      .parse(await restToken.json());
    expect(tokenJson.deepLinkUrl).toContain(
      "https://t.me/AlmetiaDoorsBot?start=",
    );

    const mcpResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "telegram_status",
          arguments: {},
        },
      }),
    });
    expect(mcpResp.status).toBe(200);

    const mcpStrictResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "telegram_status",
          arguments: { unexpectedKey: true },
        },
      }),
    });
    expect(mcpStrictResp.status).toBe(200);
    const mcpStrictBody = z
      .object({
        error: z.object({ code: z.number() }).optional(),
        result: z.object({ isError: z.boolean().optional() }).optional(),
      })
      .parse(await mcpStrictResp.json());
    expect(
      mcpStrictBody.error?.code === -32602 ||
        mcpStrictBody.result?.isError === true,
    ).toBe(true);

    const patStatus = await app.request("/v1/telegram/status", {
      headers: { authorization: `Bearer ${patSpaceReadOnly}` },
    });
    expect(patStatus.status).toBe(200);

    const restUnlink = await app.request("/v1/telegram/link", {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(restUnlink.status).toBe(200);
  });

  test("exposes documents.attachTranscript consistently across /trpc, /v1, and /mcp and enforces owner_only and 2 MB cap [criterion:B26-TRANSCRIPT-1]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const savedResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://youtu.be/b26Doors001?si=track&t=12",
      }),
    });
    expect(savedResp.status).toBe(200);
    const saved = z
      .object({
        document: z.object({
          id: z.uuid(),
          canonicalUrl: z.string(),
        }),
      })
      .parse(await savedResp.json());
    expect(saved.document.canonicalUrl).toBe(
      "https://www.youtube.com/watch?v=b26Doors001",
    );

    const restAttach = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript:
          "WEBVTT\n\n00:00:02.000 --> 00:00:05.000\nREST attached transcript line.",
        format: "auto",
        source: "upload",
        filename: "talk.vtt",
      }),
    });
    expect(restAttach.status).toBe(200);
    const restAttachJson = z
      .object({
        documentId: z.uuid(),
        snapshotId: z.uuid(),
        format: z.literal("vtt"),
        cueCount: z.number(),
      })
      .parse(await restAttach.json());
    expect(restAttachJson.cueCount).toBe(1);

    const trpcAttach = await app.request("/trpc/documents.attachTranscript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        json: {
          documentId: saved.document.id,
          transcript: "0:08\ntRPC attached transcript line.",
          format: "txt",
          source: "paste",
        },
      }),
    });
    expect(trpcAttach.status).toBe(200);

    const mcpAttach = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "documents_attach_transcript",
          arguments: {
            documentId: saved.document.id,
            transcript:
              "1\n00:00:10,000 --> 00:00:14,000\nMCP attached SRT line.",
            format: "srt",
            source: "clipper",
          },
        },
      }),
    });
    expect(mcpAttach.status).toBe(200);

    const readOnlyForbidden = await app.request(
      "/v1/documents/attach-transcript",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${patSpaceReadOnly}`,
        },
        body: JSON.stringify({
          documentId: saved.document.id,
          transcript: "Should fail scope",
        }),
      },
    );
    expect(readOnlyForbidden.status).toBe(403);

    const detailResp = await app.request(
      `/v1/documents/detail?documentId=${saved.document.id}`,
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(detailResp.status).toBe(200);
    const detail = z
      .object({
        document: z.object({
          kind: z.string(),
          metadata: z.record(z.string(), z.unknown()),
        }),
        snapshot: z.object({
          extractedWith: z.string(),
          markdownContent: z.string(),
        }),
      })
      .parse(await detailResp.json());
    expect(detail.document.kind).toBe("video");
    expect(detail.document.metadata.provider).toBe("youtube");
    expect(detail.document.metadata.hasTranscript).toBe(true);
    expect(detail.document.metadata.transcriptFormat).toBe("srt");
    expect(detail.snapshot.extractedWith).toBe("youtube_transcript_srt");
    expect(detail.snapshot.markdownContent).toContain(
      "[00:10] MCP attached SRT line.",
    );
  });

  test("B27 digests.preview and digests.sendTest work identically across tRPC, REST, and MCP with scope enforcement [criterion:B27-DELIVERY-1]", async () => {
    const sentEmails: string[] = [];
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      digests: {
        sendEmail: async (input) => {
          sentEmails.push(input.subject);
          return { messageId: `re_door_${String(sentEmails.length)}` };
        },
      },
    });

    const restPreview = await app.request(
      "/v1/digests/preview?date=2026-12-03",
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(restPreview.status).toBe(200);
    const restBody = z
      .object({
        digestDate: z.string(),
        subject: z.string(),
        items: z.array(z.unknown()),
      })
      .parse(await restPreview.json());
    expect(restBody.digestDate).toBe("2026-12-03");

    const trpcPreview = await app.request(
      `/trpc/digests.preview?input=${encodeURIComponent(JSON.stringify({ json: { date: "2026-12-03" } }))}`,
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(trpcPreview.status).toBe(200);

    const mcpPreview = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "digests_preview",
          arguments: { date: "2026-12-03" },
        },
      }),
    });
    expect(mcpPreview.status).toBe(200);

    const patDeniedPreview = await app.request("/v1/digests/preview", {
      headers: { authorization: `Bearer ${patSpaceReadOnly}` },
    });
    expect(patDeniedPreview.status).toBe(403);

    const restSendTest = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ channel: "email", date: "2026-12-03" }),
    });
    expect(restSendTest.status).toBe(200);

    const mcpSendTest = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "digests_send_test",
          arguments: { channel: "email", date: "2026-12-03" },
        },
      }),
    });
    expect(mcpSendTest.status).toBe(200);
  });

  test("B31 projects.suggestForItem, projects.suggestInboxItems, and projects.dismissSuggestion work identically across tRPC, REST, and MCP [criterion:B31-DOORS-1]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const projResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        name: "B31 Door Compilers",
        descriptionMarkdown:
          "Bytecode compilers, SSA register allocation, and JIT inline caches.",
      }),
    });
    expect(projResp.status).toBe(200);
    const proj = (await projResp.json()) as { project: { id: string } };
    const projectId = proj.project.id;

    const docResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/notes/b31-ssa-jit",
        title: "SSA Register Allocation and JIT Inline Caches",
      }),
    });
    expect(docResp.status).toBe(200);
    const doc = (await docResp.json()) as { document: { id: string } };

    // REST suggestForItem
    const restSuggest = await app.request(
      `/v1/projects/suggestions/item?documentId=${doc.document.id}&limit=3`,
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(restSuggest.status).toBe(200);
    const restSuggestBody = (await restSuggest.json()) as {
      suggestions: { projectId: string; citedSources: unknown[] }[];
    };
    expect(restSuggestBody.suggestions.map((s) => s.projectId)).toContain(
      projectId,
    );

    // tRPC suggestInboxItems
    const trpcInbox = await app.request(
      `/trpc/projects.suggestInboxItems?input=${encodeURIComponent(JSON.stringify({ json: { projectId, limit: 5 } }))}`,
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(trpcInbox.status).toBe(200);
    const trpcInboxBody = (await trpcInbox.json()) as {
      result: { data: { json: { items: { documentId: string }[] } } };
    };
    expect(
      trpcInboxBody.result.data.json.items.some(
        (item) => item.documentId === doc.document.id,
      ),
    ).toBe(true);

    // MCP dismissSuggestion
    const mcpDismiss = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "projects_dismiss_suggestion",
          arguments: { projectId, documentId: doc.document.id },
        },
      }),
    });
    expect(mcpDismiss.status).toBe(200);
    const mcpDismissBody = (await mcpDismiss.json()) as {
      result: {
        structuredContent: { dismissed: boolean; alreadyDismissed: boolean };
      };
    };
    expect(mcpDismissBody.result.structuredContent.dismissed).toBe(true);
    expect(mcpDismissBody.result.structuredContent.alreadyDismissed).toBe(
      false,
    );

    // Scoped PAT without projects:read gets 403 on REST
    const patDenied = await app.request(
      `/v1/projects/suggestions/item?documentId=${doc.document.id}`,
      { headers: { authorization: `Bearer ${patSpaceReadOnly}` } },
    );
    expect(patDenied.status).toBe(403);
  });

  const SubjectSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("highlight"), highlightId: z.string() }),
    z.object({ kind: z.literal("note"), noteId: z.string() }),
  ]);
  const ReviewPlanIdsSchema = z.object({
    seed: z.number(),
    totalDueRecall: z.number(),
    recall: z.array(z.object({ cardId: z.string(), subject: SubjectSchema })),
    rediscover: z.array(z.object({ subject: SubjectSchema })),
    reflect: z.array(z.object({ subject: SubjectSchema })),
  });
  const TodayBodySchema = z.object({
    review: ReviewPlanIdsSchema,
    inbox: z.object({
      count: z.number(),
      items: z.array(z.object({ id: z.string() })),
    }),
    continueReading: z.array(z.object({ id: z.string() })),
    recentHighlights: z.array(
      z.object({ id: z.string(), sourceTitle: z.string().nullable() }),
    ),
    projects: z.array(z.object({ id: z.string(), highlightCount: z.number() })),
    recentCaptures: z.array(z.object({ id: z.string() })),
  });

  async function ensureUserSpace(userId: string, email: string) {
    await spaceDb.client`
      insert into auth.users (id, email) values (${userId}, ${email})
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    const row = rows[0];
    if (row === undefined) throw new Error(`Expected Space for ${email}`);
    return row.id;
  }

  test("[control:agent-citation] Daily review and search cite shared passages without exposing private parents or source context", async () => {
    const userId = randomUUID();
    const spaceId = await ensureUserSpace(
      userId,
      `cite-${userId}@almetia.test`,
    );
    const portal = "https://reader.almetia.test";
    let afterRanking: (() => Promise<void>) | undefined;
    const db = new Proxy(spaceDb.db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<typeof target.transaction>) => {
          const result = await target.transaction(...args);
          if (afterRanking && args[1]?.isolationLevel === "repeatable read") {
            const remove = afterRanking;
            afterRanking = undefined;
            await remove();
          }
          return result;
        };
      },
    });
    const app = createApiApp({
      spaceDb: { ...spaceDb, db },
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      portalBaseUrl: portal,
    });
    const project = randomUUID();
    const shared = randomUUID();
    const hidden = randomUUID();
    const linked = randomUUID();
    const direct = randomUUID();
    const standalone = randomUUID();
    const note = randomUUID();
    const tokenId = randomUUID();
    const grant = randomUUID();
    const token = `alm_pat_${tokenId}`;
    const scopes = [
      "projects:read",
      "documents:read",
      "highlights:read",
      "brain:read",
      "recall:read",
    ];
    const linkedUrl = `${portal}/documents/${shared}?highlight=${linked}`;
    const directUrl = `${portal}/highlights/${direct}`;
    const standaloneUrl = `${portal}/highlights/${standalone}`;
    const noteUrl = `${portal}/notes/${note}`;
    const call = async (name: string, args: object, bearer = token) => {
      const response = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(200);
      const { result } = z
        .object({
          result: z.object({
            content: z.tuple([
              z.object({ type: z.literal("text"), text: z.string() }),
            ]),
            structuredContent: z.record(z.string(), z.unknown()),
          }),
        })
        .parse(await response.json());
      const text = result.content[0].text;
      expect(result.structuredContent).toEqual(JSON.parse(text));
      expect(text).not.toContain(hidden);
      expect(text).not.toContain("Private parent");
      expect(text).not.toContain("Hidden context");
      expect(text).not.toContain("?edit=");
      return result.structuredContent;
    };

    try {
      await spaceDb.client`insert into public.projects (id, space_id, name) values (${project}, ${spaceId}, 'Study')`;
      await spaceDb.client`insert into public.documents (id, space_id, kind, title, brain_status) values
        (${shared}, ${spaceId}, 'web', 'Shared source', 'evergreen'),
        (${hidden}, ${spaceId}, 'web', 'Private parent', 'evergreen')`;
      for (const [id, parent] of [
        [linked, shared],
        [direct, hidden],
      ] as const) {
        const snapshotId = randomUUID();
        const exact = "Sundial passage";
        const prefix = "Hidden context";
        const anchor = {
          snapshotId,
          exact,
          prefix,
          suffix: "Hidden context",
          startOffset: prefix.length,
          endOffset: prefix.length + exact.length,
        };
        await spaceDb.client`insert into public.document_snapshots (id, space_id, document_id, markdown_content, extracted_with, content_hash)
          values (${snapshotId}, ${spaceId}, ${parent}, ${anchor.prefix + exact + anchor.suffix}, 'test', ${snapshotId})`;
        await spaceDb.client`insert into public.highlights (id, space_id, document_id, text, anchor, content_hash)
          values (${id}, ${spaceId}, ${parent}, ${exact}, ${JSON.stringify(anchor)}::jsonb, ${id})`;
        await spaceDb.client`insert into public.chunks (space_id, document_id, highlight_id, content)
          values (${spaceId}, ${parent}, ${id}, ${exact})`;
      }
      await spaceDb.client`insert into public.highlights (id, space_id, text, content_hash, provenance, attributed_work, converted_from_document_id)
        values (${standalone}, ${spaceId}, 'Sundial proverb', ${standalone}, 'verified', 'Field guide', gen_random_uuid())`;
      await spaceDb.client`insert into public.notes (id, space_id, title, slug, body_markdown)
        values (${note}, ${spaceId}, 'Sundial note', 'sundial', 'Study notes')`;
      await spaceDb.client`insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id) values
        (${spaceId}, ${project}, ${shared}, null, null),
        (${spaceId}, ${project}, null, ${direct}, null),
        (${spaceId}, ${project}, null, ${standalone}, null),
        (${spaceId}, ${project}, null, null, ${note})`;
      await spaceDb.client`insert into public.learning_enrolments (space_id, highlight_id, note_id, status) values
        (${spaceId}, ${linked}, null, 'active'), (${spaceId}, ${direct}, null, 'active'),
        (${spaceId}, ${standalone}, null, 'active'), (${spaceId}, null, ${note}, 'active')`;
      await spaceDb.client`insert into public.recall_cards (space_id, highlight_id, note_id, mode, front, back, due_at)
        select space_id, highlight_id, note_id, 'qa', 'What measures time?', 'A sundial', now() - interval '1 hour'
        from public.learning_enrolments where space_id = ${spaceId}`;
      await spaceDb.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
        values (${tokenId}, ${spaceId}, 'Study', ${sha256Hex(token)}, ${[...scopes, "source:read"]})`;
      await spaceDb.client`insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
        values (${grant}, ${spaceId}, ${tokenId}, 'Study', ${scopes}, now() + interval '1 day')`;
      await spaceDb.client`insert into public.agent_grant_projects (space_id, grant_id, project_id)
        values (${spaceId}, ${grant}, ${project})`;

      const links = [linkedUrl, directUrl, standaloneUrl, noteUrl].sort();
      for (const list of ["recall", "rediscover", "reflect"]) {
        const plan = await call("review_daily", {
          recallLimit: 0,
          rediscoverLimit: 0,
          reflectLimit: 0,
          [`${list}Limit`]: 10,
        });
        const items = z
          .array(
            z.object({
              documentId: z.uuid().nullable(),
              citation: CitationSchema,
              appUrl: z.string(),
            }),
          )
          .parse(plan[list]);
        expect(items.map((item) => item.appUrl).sort()).toEqual(links);
        expect(items.find((item) => item.appUrl === directUrl)).toMatchObject({
          documentId: null,
          citation: {
            highlightId: direct,
            documentId: null,
            anchor: null,
            projectIds: [project],
          },
        });
        expect(items.find((item) => item.appUrl === linkedUrl)).toMatchObject({
          documentId: shared,
          citation: {
            highlightId: linked,
            documentId: shared,
            anchor: { prefix: "", suffix: "" },
          },
        });
      }
      const query = { query: "sundial", mode: "lexical" };
      const page = LibrarySearchOutputSchema.parse(
        await call("library_search", query),
      );
      expect(page.hits.map((hit) => hit.appUrl).sort()).toEqual(links);
      expect(await call("documents_get", { documentId: shared })).toMatchObject(
        {
          appUrl: `${portal}/documents/${shared}`,
          sourceTextRedacted: true,
          snapshot: null,
          highlights: [
            {
              id: linked,
              appUrl: linkedUrl,
              anchor: { prefix: "", suffix: "" },
            },
          ],
        },
      );
      for (const args of [{}, { query: "sundial" }]) {
        const result = await call("highlights_list", args);
        const highlights = z
          .array(z.object({ appUrl: z.string(), citation: CitationSchema }))
          .parse(result.highlights);
        expect(highlights.map((hit) => hit.appUrl).sort()).toEqual(
          [linkedUrl, directUrl, standaloneUrl].sort(),
        );
      }
      expect(await call("notes_get", { id: note })).toMatchObject({
        appUrl: noteUrl,
      });
      const related = await call("brain_related_highlights", {
        documentId: shared,
        query: "sundial",
      });
      expect(related).toMatchObject({
        related: [{ highlightId: direct, documentId: null, appUrl: directUrl }],
      });
      expect(related).not.toHaveProperty("related.0.content");
      expect(await call("library_search", query, jwt2)).toMatchObject({
        hits: [],
      });
      expect(await call("review_daily", {}, jwt2)).toMatchObject({
        recall: [],
        rediscover: [],
        reflect: [],
      });

      const narrow = `alm_pat_${randomUUID()}`;
      await spaceDb.client`insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${spaceId}, 'Passages only', ${sha256Hex(narrow)}, array['recall:read','highlights:read'])`;
      const passages = await call("review_daily", {}, narrow);
      expect(JSON.stringify(passages)).not.toContain(shared);
      expect(JSON.stringify(passages)).not.toContain("Shared source");
      expect(passages.recall).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            documentTitle: "Field guide",
            appUrl: standaloneUrl,
          }),
          expect.objectContaining({
            documentTitle: null,
            appUrl: `${portal}/highlights/${linked}`,
          }),
          expect.objectContaining({ noteTitle: null, appUrl: null }),
        ]),
      );
      for (const args of [{}, { query: "sundial" }]) {
        const filter = { ...args, documentId: shared };
        expect(await call("highlights_list", filter)).toMatchObject({
          highlights: [{ id: linked, appUrl: linkedUrl }],
        });
        expect(await call("highlights_list", filter, narrow)).toMatchObject({
          highlights: [],
        });
        expect(
          await call(
            "highlights_list",
            { ...args, highlightId: standalone },
            narrow,
          ),
        ).toMatchObject({
          highlights: [
            {
              id: standalone,
              convertedFromDocumentId: null,
              appUrl: standaloneUrl,
            },
          ],
        });
      }

      await spaceDb.client`update public.agent_grants set operations = array_append(operations, 'source:read') where id = ${grant}`;
      const source = await app.request(
        `/v1/documents/detail?documentId=${shared}`,
        {
          headers: { authorization: `Bearer ${token}` },
        },
      );
      expect(await source.json()).toMatchObject({
        sourceTextRedacted: false,
        highlights: [
          {
            id: linked,
            appUrl: linkedUrl,
            anchor: { prefix: "Hidden context", suffix: "Hidden context" },
          },
        ],
      });
      expect(
        await call("highlights_list", { highlightId: direct }),
      ).toMatchObject({
        highlights: [
          { id: direct, documentId: null, appUrl: directUrl, anchor: null },
        ],
      });
      await spaceDb.client`update public.project_items set deleted_at = now() where project_id = ${project} and highlight_id = ${direct}`;
      expect(
        await call("highlights_list", { highlightId: direct }),
      ).toMatchObject({ highlights: [] });
      await spaceDb.client`insert into public.project_items (space_id, project_id, highlight_id)
        values (${spaceId}, ${project}, ${linked})`;
      afterRanking = async () => {
        await spaceDb.client`update public.project_items set deleted_at = now()
          where project_id = ${project} and document_id = ${shared}`;
      };
      const latest = await call("highlights_list", {
        highlightId: linked,
        query: "sundial",
      });
      expect(afterRanking).toBeUndefined();
      expect(latest).toMatchObject({
        highlights: [
          {
            id: linked,
            documentId: null,
            documentTitle: null,
            anchor: null,
            appUrl: `${portal}/highlights/${linked}`,
          },
        ],
      });
      expect(JSON.stringify(latest)).not.toContain(shared);
      for (const args of [{}, { query: "sundial" }]) {
        expect(
          await call("highlights_list", { ...args, documentId: shared }),
        ).toMatchObject({ highlights: [] });
      }
      await spaceDb.client`update public.agent_grants set operations = array['recall:read'] where id = ${grant}`;
      const cardsOnly = await call("review_daily", {});
      expect(
        z.array(z.object({ appUrl: z.null() })).parse(cardsOnly.recall),
      ).toHaveLength(3);
      expect(JSON.stringify(cardsOnly)).not.toContain(shared);
      expect(JSON.stringify(cardsOnly)).not.toContain(direct);
    } finally {
      await spaceDb.client`delete from auth.users where id = ${userId}`;
    }
  });

  test("today.summary Review counts equal review.daily 10/5/3 with totalDueRecall and stay readable for a lapsed trial [control:b02-today-review-parity]", async () => {
    const todaySpaceId = await ensureUserSpace(
      USER_TODAY,
      "doors-today@almetia.test",
    );
    const jwtToday = await signUserJwt(USER_TODAY);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const postJson = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtToday}`,
        },
        body: JSON.stringify(body),
      });

    const highlightIds: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const created = await postJson("/v1/highlights/standalone", {
        text: `Today parity passage ${String(index)}`,
        attributedWork: "Seeing Like a State",
      });
      expect(created.status).toBe(200);
      const id = z
        .object({ highlight: z.object({ id: z.string() }) })
        .parse(await created.json()).highlight.id;
      highlightIds.push(id);
      const enrolled = await postJson("/v1/learning/enrolment", {
        subject: { kind: "highlight", highlightId: id },
        status: "active",
      });
      expect(enrolled.status).toBe(200);
    }
    const [cardHighlightId] = highlightIds;
    const card = await postJson("/v1/recall/cards", {
      subject: { kind: "highlight", highlightId: cardHighlightId },
      mode: "qa",
      front: "What does a State need to see?",
    });
    expect(card.status).toBe(200);

    const reviewResp = await app.request(
      "/v1/review/daily?recallLimit=10&rediscoverLimit=5&reflectLimit=3",
      { headers: { authorization: `Bearer ${jwtToday}` } },
    );
    expect(reviewResp.status).toBe(200);
    const reviewPlan = ReviewPlanIdsSchema.parse(await reviewResp.json());

    const todayResp = await app.request("/v1/today/summary", {
      headers: { authorization: `Bearer ${jwtToday}` },
    });
    expect(todayResp.status).toBe(200);
    const today = TodayBodySchema.parse(await todayResp.json());

    expect(today.review).toEqual({
      seed: reviewPlan.seed,
      totalDueRecall: reviewPlan.totalDueRecall,
      recall: reviewPlan.recall.map(({ cardId, subject }) => ({
        cardId,
        subject,
      })),
      rediscover: reviewPlan.rediscover.map(({ subject }) => ({ subject })),
      reflect: reviewPlan.reflect.map(({ subject }) => ({ subject })),
    });
    expect({
      recall: today.review.recall.length,
      rediscover: today.review.rediscover.length,
      reflect: today.review.reflect.length,
      totalDueRecall: today.review.totalDueRecall,
    }).toEqual({ recall: 1, rediscover: 5, reflect: 3, totalDueRecall: 1 });
    const now = new Date();
    expect(today.review.seed).toBe(
      now.getUTCFullYear() * 10000 +
        (now.getUTCMonth() + 1) * 100 +
        now.getUTCDate(),
    );
    expect(today.recentHighlights[0]?.sourceTitle).toBe("Seeing Like a State");

    const [original] = await spaceDb.client<
      { plan: string; trial_ends_at: Date | null }[]
    >`
      select plan, trial_ends_at from public.spaces where id = ${todaySpaceId}
    `;
    if (original === undefined) throw new Error("Expected Today Space row");
    await spaceDb.client`
      update public.spaces set plan = 'trial', trial_ends_at = now() - interval '1 day'
      where id = ${todaySpaceId}
    `;
    try {
      const lapsedWrite = await postJson("/v1/documents/save-url", {
        url: "https://almetia.com/notes/lapsed-today",
      });
      expect(lapsedWrite.status).toBe(402);
      const lapsedToday = await app.request("/v1/today/summary", {
        headers: { authorization: `Bearer ${jwtToday}` },
      });
      expect(lapsedToday.status).toBe(200);
      expect(TodayBodySchema.parse(await lapsedToday.json()).review).toEqual(
        today.review,
      );
    } finally {
      await spaceDb.client`
        update public.spaces
        set plan = ${original.plan}, trial_ends_at = ${original.trial_ends_at}
        where id = ${todaySpaceId}
      `;
    }
  });

  test("today.summary serves tRPC, REST, and MCP alike, keeps Space RLS, and admits owner JWT and scoped owner PAT but not Agent Grants [control:b02-today-doors-rls]", async () => {
    const todaySpaceId = await ensureUserSpace(
      USER_TODAY,
      "doors-today@almetia.test",
    );
    const jwtToday = await signUserJwt(USER_TODAY);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const uniq = crypto.randomUUID();
    const saved = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtToday}`,
      },
      body: JSON.stringify({
        url: `https://almetia.com/notes/today-doors-${uniq}`,
        title: "Today doors",
      }),
    });
    expect(saved.status).toBe(200);
    const savedId = z
      .object({ document: z.object({ id: z.string() }) })
      .parse(await saved.json()).document.id;

    const restResp = await app.request("/v1/today/summary", {
      headers: { authorization: `Bearer ${jwtToday}` },
    });
    expect(restResp.status).toBe(200);
    const rest = TodayBodySchema.parse(await restResp.json());
    expect(rest.inbox.items.map((doc) => doc.id)).toContain(savedId);

    const trpcResp = await app.request("/trpc/today.summary", {
      headers: { authorization: `Bearer ${jwtToday}` },
    });
    expect(trpcResp.status).toBe(200);
    const trpc = TodayBodySchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcResp.json()).result.data.json,
    );

    const mcpResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtToday}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "today_summary", arguments: {} },
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcp = TodayBodySchema.parse(
      z
        .object({ result: z.object({ structuredContent: z.unknown() }) })
        .parse(await mcpResp.json()).result.structuredContent,
    );

    for (const door of [trpc, mcp]) {
      expect(door.review).toEqual(rest.review);
      expect(door.inbox).toEqual(rest.inbox);
      expect(door.recentHighlights).toEqual(rest.recentHighlights);
    }

    const user2Resp = await app.request("/v1/today/summary", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
    expect(user2Resp.status).toBe(200);
    const user2 = TodayBodySchema.parse(await user2Resp.json());
    expect(user2.inbox.items.map((doc) => doc.id)).not.toContain(savedId);
    const todayHighlightIds = new Set(rest.recentHighlights.map((h) => h.id));
    expect(
      user2.recentHighlights.filter((h) => todayHighlightIds.has(h.id)),
    ).toEqual([]);

    const todayScopes = [
      "recall:read",
      "documents:read",
      "highlights:read",
      "projects:read",
      "capture:read",
    ];
    const ownerPat = `alm_pat_today_owner_${uniq}`;
    const recallOnlyPat = `alm_pat_today_recall_only_${uniq}`;
    const agentPat = `alm_pat_today_agent_${uniq}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${todaySpaceId}, ${`today-owner-${uniq}`}, ${sha256Hex(ownerPat)}, ${todayScopes}),
        (${todaySpaceId}, ${`today-recall-${uniq}`}, ${sha256Hex(recallOnlyPat)}, ${["recall:read"]})
    `;
    const [agentToken] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${todaySpaceId}, ${`today-agent-${uniq}`}, ${sha256Hex(agentPat)}, ${todayScopes})
      returning id
    `;
    const [project] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name)
      values (${todaySpaceId}, ${`Today grant ${uniq}`}) returning id
    `;
    const grantResp = await app.request("/v1/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtToday}`,
      },
      body: JSON.stringify({
        projectIds: [project?.id],
        operations: ["recall:read", "projects:read"],
        label: "Today agent",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: agentToken?.id },
      }),
    });
    expect(grantResp.status).toBe(200);

    const statusFor = async (token: string) =>
      (
        await app.request("/v1/today/summary", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status;
    expect({
      ownerPat: await statusFor(ownerPat),
      recallOnlyPat: await statusFor(recallOnlyPat),
      agentGrantPat: await statusFor(agentPat),
      patSpaceReadOnly: await statusFor(patSpaceReadOnly),
    }).toEqual({
      ownerPat: 200,
      recallOnlyPat: 403,
      agentGrantPat: 403,
      patSpaceReadOnly: 403,
    });

    const agentReviewDaily = await app.request("/v1/review/daily", {
      headers: { authorization: `Bearer ${agentPat}` },
    });
    expect(agentReviewDaily.status).toBe(200);

    const agentTools = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    expect(agentTools.status).toBe(200);
    const agentToolNames = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(await agentTools.json())
      .result.tools.map((tool) => tool.name);
    expect(agentToolNames).toContain("review_daily");
    expect(agentToolNames).not.toContain("today_summary");
  });

  test("documents.list with excludeDiscarded pages past 100 Documents with 0 duplicates, 0 skips, and 0 discarded [control:b02-library-filters]", async () => {
    const librarySpaceId = await ensureUserSpace(
      USER_LIBRARY,
      "doors-library@almetia.test",
    );
    const jwtLibrary = await signUserJwt(USER_LIBRARY);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const inserted = await spaceDb.client<
      { id: string; reading_status: string; kind: string }[]
    >`
      insert into public.documents (space_id, kind, title, reading_status)
      select ${librarySpaceId},
        case when n > 105 then 'pdf' else 'web' end,
        'Library ' || n,
        case when n <= 5 then 'discarded' when n % 3 = 0 then 'later' else 'inbox' end
      from generate_series(1, 110) as n
      returning id, reading_status, kind
    `;
    const expectedIds = inserted
      .filter((row) => row.reading_status !== "discarded")
      .map((row) => row.id)
      .sort();
    const expectedPdfIds = inserted
      .filter((row) => row.reading_status !== "discarded" && row.kind === "pdf")
      .map((row) => row.id)
      .sort();
    expect(expectedIds).toHaveLength(105);
    expect(expectedPdfIds).toHaveLength(5);

    const PageSchema = z.object({
      documents: z.array(
        z.object({ id: z.string(), readingStatus: z.string() }),
      ),
      nextCursor: z.string().nullable(),
    });
    const readAllPages = async (limit: number, excludeDiscarded: boolean) => {
      const seen: { id: string; readingStatus: string }[] = [];
      const pageSizes: number[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          excludeDiscarded: String(excludeDiscarded),
          limit: String(limit),
        });
        if (cursor !== null) params.set("cursor", cursor);
        const resp = await app.request(`/v1/documents?${params.toString()}`, {
          headers: { authorization: `Bearer ${jwtLibrary}` },
        });
        expect(resp.status).toBe(200);
        const page = PageSchema.parse(await resp.json());
        seen.push(...page.documents);
        pageSizes.push(page.documents.length);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return { seen, pageSizes };
    };

    for (const [limit, expectedPageSizes] of [
      [100, [100, 5]],
      [25, [25, 25, 25, 25, 5]],
    ] as const) {
      const { seen, pageSizes } = await readAllPages(limit, true);
      expect(pageSizes).toEqual([...expectedPageSizes]);
      expect(seen.filter((doc) => doc.readingStatus === "discarded")).toEqual(
        [],
      );
      expect(seen.map((doc) => doc.id).sort()).toEqual(expectedIds);
    }

    const unfiltered = await readAllPages(100, false);
    expect(unfiltered.pageSizes).toEqual([100, 10]);
    expect(
      unfiltered.seen.filter((doc) => doc.readingStatus === "discarded"),
    ).toHaveLength(5);

    const badCursor = await app.request("/v1/documents?cursor=not-a-cursor", {
      headers: { authorization: `Bearer ${jwtLibrary}` },
    });
    expect(badCursor.status).toBe(400);

    const impossibleDateCursor = Buffer.from(
      JSON.stringify(["2026-99-99T99:99:99Z", expectedIds[0]]),
      "utf8",
    ).toString("base64url");
    const impossibleCursorResp = await app.request(
      `/v1/documents?cursor=${impossibleDateCursor}`,
      {
        headers: { authorization: `Bearer ${jwtLibrary}` },
      },
    );
    expect(impossibleCursorResp.status).toBe(400);

    const mcpSeen: string[] = [];
    let mcpCursor: string | null = null;
    let mcpReqId = 10;
    do {
      const mcpResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtLibrary}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: mcpReqId++,
          method: "tools/call",
          params: {
            name: "documents_list",
            arguments: {
              excludeDiscarded: true,
              limit: 60,
              ...(mcpCursor !== null ? { cursor: mcpCursor } : {}),
            },
          },
        }),
      });
      expect(mcpResp.status).toBe(200);
      const rpc = z
        .object({
          result: z.object({
            isError: z.boolean().optional(),
            structuredContent: PageSchema.optional(),
          }),
        })
        .parse(await mcpResp.json());
      expect(rpc.result.isError).not.toBe(true);
      const page = PageSchema.parse(rpc.result.structuredContent);
      mcpSeen.push(...page.documents.map((doc) => doc.id));
      mcpCursor = page.nextCursor;
    } while (mcpCursor !== null);
    expect(mcpSeen.sort()).toEqual(expectedIds);

    const trpcPage1Resp = await app.request(
      `/trpc/documents.list?input=${encodeURIComponent(
        JSON.stringify({ json: { excludeDiscarded: true, limit: 60 } }),
      )}`,
      { headers: { authorization: `Bearer ${jwtLibrary}` } },
    );
    expect(trpcPage1Resp.status).toBe(200);
    const trpcPage1 = PageSchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcPage1Resp.json()).result.data.json,
    );
    expect(trpcPage1.documents).toHaveLength(60);
    expect(trpcPage1.nextCursor).not.toBeNull();
    const trpcPage2Resp = await app.request(
      `/trpc/documents.list?input=${encodeURIComponent(
        JSON.stringify({
          json: {
            excludeDiscarded: true,
            limit: 60,
            cursor: trpcPage1.nextCursor,
          },
        }),
      )}`,
      { headers: { authorization: `Bearer ${jwtLibrary}` } },
    );
    expect(trpcPage2Resp.status).toBe(200);
    const trpcPage2 = PageSchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcPage2Resp.json()).result.data.json,
    );
    expect(
      [...trpcPage1.documents, ...trpcPage2.documents]
        .map((doc) => doc.id)
        .sort(),
    ).toEqual(expectedIds);

    const pdfResp = await app.request(
      "/v1/documents?excludeDiscarded=true&kind=pdf&limit=25",
      {
        headers: { authorization: `Bearer ${jwtLibrary}` },
      },
    );
    expect(pdfResp.status).toBe(200);
    const pdfPage = PageSchema.parse(await pdfResp.json());
    expect(pdfPage.documents.map((doc) => doc.id).sort()).toEqual(
      expectedPdfIds,
    );
  });

  test("highlights.list pages past 100 tied-timestamp Highlights across tRPC, REST, and MCP with projectId, query, hydrated Document metadata, off-page lookup, and RLS [criterion:B05-HIGHLIGHTS-1] [control:b05-highlights-paging]", async () => {
    const hlSpaceId = await ensureUserSpace(
      USER_HIGHLIGHTS,
      "doors-highlights@almetia.test",
    );
    const jwtHl = await signUserJwt(USER_HIGHLIGHTS);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const [docA] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, author, reading_status)
      values (${hlSpaceId}, 'book', 'Deep Modules Handbook', 'John Ousterhout', 'later')
      returning id
    `;
    const [docB] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, author, reading_status)
      values (${hlSpaceId}, 'web', '100% Wildcard_Guide', 'Ada Lovelace', 'inbox')
      returning id
    `;
    const [docWildcardDecoy] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, author, reading_status)
      values (${hlSpaceId}, 'web', '100X WildcardXGuide', 'Decoy Author', 'inbox')
      returning id
    `;
    const [projectActive] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name, description_markdown)
      values (${hlSpaceId}, 'Architecture Focus', 'Core systems reading')
      returning id
    `;
    const [projectOther] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name, description_markdown)
      values (${hlSpaceId}, 'Private Ungranted Project', 'Not shared with agent')
      returning id
    `;
    const [projectDeleted] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name, description_markdown, deleted_at)
      values (${hlSpaceId}, 'Deleted Focus', 'Old', now())
      returning id
    `;
    if (
      docA === undefined ||
      docB === undefined ||
      docWildcardDecoy === undefined ||
      projectActive === undefined ||
      projectOther === undefined ||
      projectDeleted === undefined
    ) {
      throw new Error("Expected seed rows for highlights.list test");
    }

    const tiedTs = "2026-12-07T12:00:00.123456Z";
    const docAHighlights = await spaceDb.client<{ id: string }[]>`
      insert into public.highlights (space_id, document_id, text, note, content_hash, created_at)
      select ${hlSpaceId}, ${docA.id}, 'Module insight ' || n, 'Note ' || n, 'b05_doca_' || n, ${tiedTs}::timestamptz
      from generate_series(1, 100) as n
      returning id
    `;
    const docBHighlights = await spaceDb.client<{ id: string }[]>`
      insert into public.highlights (space_id, document_id, text, note, content_hash, created_at)
      select ${hlSpaceId}, ${docB.id}, 'Analytical engine quote ' || n, null, 'b05_docb_' || n, ${tiedTs}::timestamptz
      from generate_series(1, 2) as n
      returning id
    `;
    const decoyHighlights = await spaceDb.client<{ id: string }[]>`
      insert into public.highlights (space_id, document_id, text, note, content_hash, created_at)
      values (${hlSpaceId}, ${docWildcardDecoy.id}, '100X WildcardXGuide decoy quote', null, 'b05_decoy_1', ${tiedTs}::timestamptz)
      returning id
    `;
    const standaloneHighlights = await spaceDb.client<{ id: string }[]>`
      insert into public.highlights (
        space_id,
        document_id,
        text,
        provenance,
        attributed_to,
        attributed_work,
        content_hash,
        created_at
      )
      select
        ${hlSpaceId},
        null,
        'Stoic remark ' || n,
        'verified',
        'Seneca',
        'Moral Letters',
        'b05_standalone_' || n,
        ${tiedTs}::timestamptz
      from generate_series(1, 3) as n
      returning id
    `;
    const explicitStandaloneId = standaloneHighlights[0]?.id;
    if (explicitStandaloneId === undefined) {
      throw new Error("Expected standalone highlight seed row");
    }

    await spaceDb.client`
      insert into public.project_items (space_id, project_id, document_id, highlight_id)
      values
        (${hlSpaceId}, ${projectActive.id}, ${docB.id}, null),
        (${hlSpaceId}, ${projectActive.id}, null, ${explicitStandaloneId}),
        (${hlSpaceId}, ${projectOther.id}, ${docA.id}, null),
        (${hlSpaceId}, ${projectDeleted.id}, ${docA.id}, null)
    `;

    const allExpectedIds = [
      ...docAHighlights.map((row) => row.id),
      ...docBHighlights.map((row) => row.id),
      ...decoyHighlights.map((row) => row.id),
      ...standaloneHighlights.map((row) => row.id),
    ].sort();
    expect(allExpectedIds).toHaveLength(106);

    const expectedDescIds = [...allExpectedIds].reverse();

    const HighlightPageSchema = z.object({
      highlights: z.array(
        z.object({
          id: z.string(),
          documentId: z.string().nullable(),
          documentTitle: z.string().nullable(),
          documentAuthor: z.string().nullable(),
          text: z.string(),
        }),
      ),
      nextCursor: z.string().nullable(),
    });

    const readAllRestPages = async (
      paramsObj: Record<string, string>,
    ): Promise<{
      readonly seen: z.infer<typeof HighlightPageSchema>["highlights"];
      readonly pageSizes: number[];
    }> => {
      const seen: z.infer<typeof HighlightPageSchema>["highlights"] = [];
      const pageSizes: number[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams(paramsObj);
        if (cursor !== null) params.set("cursor", cursor);
        const resp = await app.request(`/v1/highlights?${params.toString()}`, {
          headers: { authorization: `Bearer ${jwtHl}` },
        });
        expect(resp.status).toBe(200);
        const page = HighlightPageSchema.parse(await resp.json());
        seen.push(...page.highlights);
        pageSizes.push(page.highlights.length);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return { seen, pageSizes };
    };

    for (const [limit, expectedSizes] of [
      [100, [100, 6]],
      [25, [25, 25, 25, 25, 6]],
    ] as const) {
      const { seen, pageSizes } = await readAllRestPages({
        limit: String(limit),
      });
      expect(pageSizes).toEqual([...expectedSizes]);
      expect(seen.map((row) => row.id)).toEqual(expectedDescIds);
      const docARow = seen.find((row) => row.documentId === docA.id);
      expect(docARow?.documentTitle).toBe("Deep Modules Handbook");
      expect(docARow?.documentAuthor).toBe("John Ousterhout");
      const standaloneRow = seen.find((row) => row.id === explicitStandaloneId);
      expect(standaloneRow?.documentTitle).toBeNull();
      expect(standaloneRow?.documentAuthor).toBeNull();
    }

    const projectExpectedIds = [
      ...docBHighlights.map((row) => row.id),
      explicitStandaloneId,
    ].sort();
    const projectRes = await readAllRestPages({
      projectId: projectActive.id,
      limit: "25",
    });
    expect(projectRes.seen.map((row) => row.id).sort()).toEqual(
      projectExpectedIds,
    );

    const deletedProjectRes = await readAllRestPages({
      projectId: projectDeleted.id,
      limit: "25",
    });
    expect(deletedProjectRes.seen).toEqual([]);

    const wildcardQueryRes = await readAllRestPages({
      query: "100% Wildcard_Guide",
      limit: "25",
    });
    expect(wildcardQueryRes.seen.map((row) => row.id).sort()).toEqual(
      docBHighlights.map((row) => row.id).sort(),
    );

    const authorQueryRes = await readAllRestPages({
      query: "Ousterhout",
      limit: "60",
    });
    expect(authorQueryRes.pageSizes).toEqual([60, 40]);
    expect(authorQueryRes.seen.map((row) => row.id).sort()).toEqual(
      docAHighlights.map((row) => row.id).sort(),
    );

    const workQueryRes = await readAllRestPages({
      query: "Moral Letters",
      limit: "25",
    });
    expect(workQueryRes.seen.map((row) => row.id).sort()).toEqual(
      standaloneHighlights.map((row) => row.id).sort(),
    );

    const offPageId = expectedDescIds.at(-1);
    if (offPageId === undefined) throw new Error("Expected offPageId");
    const directResp = await app.request(
      `/v1/highlights?highlightId=${encodeURIComponent(offPageId)}&limit=1`,
      { headers: { authorization: `Bearer ${jwtHl}` } },
    );
    expect(directResp.status).toBe(200);
    const directPage = HighlightPageSchema.parse(await directResp.json());
    expect(directPage.highlights.map((row) => row.id)).toEqual([offPageId]);

    const badCursorResp = await app.request(
      "/v1/highlights?cursor=not-a-cursor",
      {
        headers: { authorization: `Bearer ${jwtHl}` },
      },
    );
    expect(badCursorResp.status).toBe(400);

    const mcpSeen: string[] = [];
    let mcpCursor: string | null = null;
    let mcpId = 30;
    do {
      const mcpResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtHl}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: mcpId++,
          method: "tools/call",
          params: {
            name: "highlights_list",
            arguments: {
              limit: 60,
              ...(mcpCursor !== null ? { cursor: mcpCursor } : {}),
            },
          },
        }),
      });
      expect(mcpResp.status).toBe(200);
      const rpc = z
        .object({
          result: z.object({
            isError: z.boolean().optional(),
            structuredContent: HighlightPageSchema.optional(),
          }),
        })
        .parse(await mcpResp.json());
      expect(rpc.result.isError).not.toBe(true);
      const page = HighlightPageSchema.parse(rpc.result.structuredContent);
      mcpSeen.push(...page.highlights.map((row) => row.id));
      mcpCursor = page.nextCursor;
    } while (mcpCursor !== null);
    expect(mcpSeen).toEqual(expectedDescIds);

    const trpcPage1Resp = await app.request(
      `/trpc/highlights.list?input=${encodeURIComponent(JSON.stringify({ json: { limit: 60 } }))}`,
      { headers: { authorization: `Bearer ${jwtHl}` } },
    );
    expect(trpcPage1Resp.status).toBe(200);
    const trpcPage1 = HighlightPageSchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcPage1Resp.json()).result.data.json,
    );
    expect(trpcPage1.highlights).toHaveLength(60);
    expect(trpcPage1.nextCursor).not.toBeNull();
    const trpcPage2Resp = await app.request(
      `/trpc/highlights.list?input=${encodeURIComponent(
        JSON.stringify({ json: { limit: 60, cursor: trpcPage1.nextCursor } }),
      )}`,
      { headers: { authorization: `Bearer ${jwtHl}` } },
    );
    expect(trpcPage2Resp.status).toBe(200);
    const trpcPage2 = HighlightPageSchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcPage2Resp.json()).result.data.json,
    );
    expect(
      [...trpcPage1.highlights, ...trpcPage2.highlights].map((row) => row.id),
    ).toEqual(expectedDescIds);

    const otherSpaceResp = await app.request(
      `/v1/highlights?projectId=${encodeURIComponent(projectActive.id)}`,
      { headers: { authorization: `Bearer ${jwt2}` } },
    );
    expect(otherSpaceResp.status).toBe(200);
    expect(
      HighlightPageSchema.parse(await otherSpaceResp.json()).highlights,
    ).toEqual([]);

    const narrowHlPat = "alm_pat_highlights_read_only_b05_test_123456";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${hlSpaceId}, 'hl-only', ${sha256Hex(narrowHlPat)}, ${["highlights:read"]})
    `;
    const narrowAllowed = await app.request("/v1/highlights?limit=5", {
      headers: { authorization: `Bearer ${narrowHlPat}` },
    });
    expect(narrowAllowed.status).toBe(200);
    const narrowProjectDenied = await app.request(
      `/v1/highlights?projectId=${encodeURIComponent(projectActive.id)}`,
      { headers: { authorization: `Bearer ${narrowHlPat}` } },
    );
    expect(narrowProjectDenied.status).toBe(403);

    const agentScopedPat = "alm_pat_highlights_agent_grant_b05_123456";
    const [agentToken] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${hlSpaceId},
        'b05-agent-grant',
        ${sha256Hex(agentScopedPat)},
        ${["highlights:read", "projects:read", "documents:read"]}
      )
      returning id
    `;
    const grantCreateResp = await app.request("/v1/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtHl}`,
      },
      body: JSON.stringify({
        projectIds: [projectActive.id],
        operations: ["highlights:read", "projects:read"],
        label: "B05 highlights agent",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: agentToken?.id },
      }),
    });
    expect(grantCreateResp.status).toBe(200);

    const agentGrantedRest = await app.request(
      `/v1/highlights?projectId=${encodeURIComponent(projectActive.id)}&limit=25`,
      { headers: { authorization: `Bearer ${agentScopedPat}` } },
    );
    expect(agentGrantedRest.status).toBe(200);
    const agentRestPage = HighlightPageSchema.parse(
      await agentGrantedRest.json(),
    );
    expect(agentRestPage.highlights.map((row) => row.id).sort()).toEqual(
      projectExpectedIds,
    );
    expect(
      agentRestPage.highlights.every((row) => row.documentTitle === null),
    ).toBe(true);

    const agentHiddenDocTitleMcp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentScopedPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 98,
        method: "tools/call",
        params: {
          name: "highlights_list",
          arguments: {
            projectId: projectActive.id,
            query: "100% Wildcard_Guide",
          },
        },
      }),
    });
    expect(agentHiddenDocTitleMcp.status).toBe(200);
    expect(
      HighlightPageSchema.parse(
        z
          .object({ result: z.object({ structuredContent: z.unknown() }) })
          .parse(await agentHiddenDocTitleMcp.json()).result.structuredContent,
      ).highlights,
    ).toEqual([]);

    const agentGrantedMcp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentScopedPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "highlights_list",
          arguments: {
            projectId: projectActive.id,
            query: "Analytical engine",
          },
        },
      }),
    });
    expect(agentGrantedMcp.status).toBe(200);
    const agentMcpPage = HighlightPageSchema.parse(
      z
        .object({ result: z.object({ structuredContent: z.unknown() }) })
        .parse(await agentGrantedMcp.json()).result.structuredContent,
    );
    expect(agentMcpPage.highlights.map((row) => row.id).sort()).toEqual(
      docBHighlights.map((row) => row.id).sort(),
    );

    const agentWithDocsPat = "alm_pat_highlights_agent_with_docs_b05_123456";
    const [agentWithDocsToken] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${hlSpaceId},
        'b05-agent-with-docs',
        ${sha256Hex(agentWithDocsPat)},
        ${["highlights:read", "projects:read", "documents:read"]}
      )
      returning id
    `;
    const docsGrantResp = await app.request("/v1/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtHl}`,
      },
      body: JSON.stringify({
        projectIds: [projectActive.id],
        operations: ["highlights:read", "projects:read", "documents:read"],
        label: "B05 highlights + docs agent",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: agentWithDocsToken?.id },
      }),
    });
    expect(docsGrantResp.status).toBe(200);
    const agentWithDocsMcp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentWithDocsPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: {
          name: "highlights_list",
          arguments: {
            projectId: projectActive.id,
            query: "100% Wildcard_Guide",
          },
        },
      }),
    });
    expect(agentWithDocsMcp.status).toBe(200);
    const agentWithDocsPage = HighlightPageSchema.parse(
      z
        .object({ result: z.object({ structuredContent: z.unknown() }) })
        .parse(await agentWithDocsMcp.json()).result.structuredContent,
    );
    expect(agentWithDocsPage.highlights.map((row) => row.id).sort()).toEqual(
      docBHighlights.map((row) => row.id).sort(),
    );
    expect(agentWithDocsPage.highlights[0]?.documentTitle).toBe(
      "100% Wildcard_Guide",
    );

    const agentUngrantedProject = await app.request(
      `/v1/highlights?projectId=${encodeURIComponent(projectOther.id)}&limit=25`,
      { headers: { authorization: `Bearer ${agentScopedPat}` } },
    );
    expect(agentUngrantedProject.status).toBe(200);
    expect(
      HighlightPageSchema.parse(await agentUngrantedProject.json()).highlights,
    ).toEqual([]);

    const agentNoProjectsScopePat =
      "alm_pat_highlights_agent_noproj_b05_123456";
    const [agentNoProjToken] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${hlSpaceId},
        'b05-agent-no-projects',
        ${sha256Hex(agentNoProjectsScopePat)},
        ${["highlights:read", "projects:read"]}
      )
      returning id
    `;
    const narrowGrantResp = await app.request("/v1/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtHl}`,
      },
      body: JSON.stringify({
        projectIds: [projectActive.id],
        operations: ["highlights:read"],
        label: "B05 narrow highlights agent",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: agentNoProjToken?.id },
      }),
    });
    expect(narrowGrantResp.status).toBe(200);
    const agentNarrowDenied = await app.request(
      `/v1/highlights?projectId=${encodeURIComponent(projectActive.id)}`,
      { headers: { authorization: `Bearer ${agentNoProjectsScopePat}` } },
    );
    expect(agentNarrowDenied.status).toBe(403);

    const trpcProjectQueryResp = await app.request(
      `/trpc/highlights.list?input=${encodeURIComponent(
        JSON.stringify({
          json: {
            projectId: projectActive.id,
            query: "100% Wildcard_Guide",
            limit: 25,
          },
        }),
      )}`,
      { headers: { authorization: `Bearer ${jwtHl}` } },
    );
    expect(trpcProjectQueryResp.status).toBe(200);
    const trpcProjectQuery = HighlightPageSchema.parse(
      z
        .object({ result: z.object({ data: z.object({ json: z.unknown() }) }) })
        .parse(await trpcProjectQueryResp.json()).result.data.json,
    );
    expect(trpcProjectQuery.highlights.map((row) => row.id).sort()).toEqual(
      docBHighlights.map((row) => row.id).sort(),
    );
  });

  test("documents.rehostMedia ships across all 3 doors and gates both explicit and documents.get backfill identically [criterion:B07-ONDEMAND-1] [prop:b07-sources-rehost]", async () => {
    const USER_REHOST = "f6666666-6666-4666-8666-666666666666";
    await spaceDb.client`delete from auth.users where id = ${USER_REHOST}`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_REHOST}, 'doors-rehost-b07@almetia.test')
    `;
    try {
      const [rehostSpace] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, USER_REHOST));
      if (rehostSpace === undefined) {
        throw new Error("Expected Space for USER_REHOST");
      }
      const rehostSpaceId = rehostSpace.id;
      const jwtOwner = await signUserJwt(USER_REHOST);
      let currentNowMs = Date.now();
      const transport = createInMemoryJobTransport();
      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: transport,
        billing: { nowMs: () => currentNowMs },
      });

      const [projectRow] = await spaceDb.client<{ readonly id: string }[]>`
        insert into public.projects (space_id, name)
        values (${rehostSpaceId}, 'B07 Backfill Project')
        returning id
      `;
      if (projectRow === undefined) throw new Error("Expected Project row");

      const seedDocWithExternalImage = async (title: string) => {
        const [docRow] = await spaceDb.client<{ readonly id: string }[]>`
          insert into public.documents (
            space_id, kind, title, reading_status, brain_status, fetch_status
          ) values (
            ${rehostSpaceId}, 'web', ${title}, 'inbox', 'none', 'ready'
          )
          returning id
        `;
        if (docRow === undefined) throw new Error("Expected Document row");
        const md = `Intro text.\n\n![Mitochondria](https://substackcdn.com/image/fetch/hero-${docRow.id}.png)`;
        const [snapRow] = await spaceDb.client<{ readonly id: string }[]>`
          insert into public.document_snapshots (
            space_id, document_id, markdown_content, sanitized_html, content_hash, extracted_with
          ) values (
            ${rehostSpaceId}, ${docRow.id}, ${md}, '<p>Intro</p>', ${`hash-${docRow.id}`}, 'defuddle'
          )
          returning id
        `;
        if (snapRow === undefined) throw new Error("Expected Snapshot row");
        await spaceDb.client`
          insert into public.project_items (space_id, project_id, document_id)
          values (${rehostSpaceId}, ${projectRow.id}, ${docRow.id})
        `;
        return { documentId: docRow.id, snapshotId: snapRow.id };
      };

      const readOnlyPat = "alm_pat_b07_readonly_docs_123456";
      const agentPat = "alm_pat_b07_agent_docs_123456";
      await spaceDb.client`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${rehostSpaceId}, 'b07-readonly-pat', ${sha256Hex(readOnlyPat)}, ${["documents:read"]})
      `;
      const [agentToken] = await spaceDb.client<{ readonly id: string }[]>`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${rehostSpaceId}, 'b07-agent-pat', ${sha256Hex(agentPat)}, ${["documents:read", "documents:write", "source:read"]})
        returning id
      `;
      const grantResp = await app.request("/v1/grants", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          projectIds: [projectRow.id],
          operations: ["documents:read", "source:read"],
          label: "B07 Read Agent",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          credential: { kind: "pat", apiTokenId: agentToken?.id },
        }),
      });
      expect(grantResp.status).toBe(200);

      const docGated = await seedDocWithExternalImage("Gated Backfill Doc");
      const roGet = await app.request(
        `/v1/documents/detail?documentId=${docGated.documentId}`,
        {
          headers: { authorization: `Bearer ${readOnlyPat}` },
        },
      );
      expect(roGet.status).toBe(200);
      const agentGet = await app.request(
        `/v1/documents/detail?documentId=${docGated.documentId}`,
        {
          headers: { authorization: `Bearer ${agentPat}` },
        },
      );
      expect(agentGet.status).toBe(200);
      expect(
        transport.runs.filter((j) => j.taskId === "document.rehost_media"),
      ).toHaveLength(0);

      const roRehost = await app.request("/v1/documents/rehost-media", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${readOnlyPat}`,
        },
        body: JSON.stringify({ documentId: docGated.documentId }),
      });
      expect(roRehost.status).toBe(403);

      const agentRehost = await app.request("/v1/documents/rehost-media", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentPat}`,
        },
        body: JSON.stringify({ documentId: docGated.documentId }),
      });
      expect(agentRehost.status).toBe(403);

      currentNowMs = Date.now() + 365 * 86_400_000;
      const lapsedGet = await app.request(
        `/v1/documents/detail?documentId=${docGated.documentId}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(lapsedGet.status).toBe(200);
      expect(
        transport.runs.filter((j) => j.taskId === "document.rehost_media"),
      ).toHaveLength(0);
      const lapsedRehost = await app.request("/v1/documents/rehost-media", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ documentId: docGated.documentId }),
      });
      expect(lapsedRehost.status).toBe(402);

      currentNowMs = Date.now();
      const ownerGet1 = await app.request(
        `/v1/documents/detail?documentId=${docGated.documentId}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(ownerGet1.status).toBe(200);
      expect(
        transport.runs.filter((j) => j.taskId === "document.rehost_media"),
      ).toHaveLength(1);
      const ownerGet2 = await app.request(
        `/v1/documents/detail?documentId=${docGated.documentId}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(ownerGet2.status).toBe(200);
      expect(
        transport.runs.filter((j) => j.taskId === "document.rehost_media"),
      ).toHaveLength(1);

      const RehostResultSchema = z.object({
        queued: z.boolean(),
        reason: z.string(),
        documentId: z.uuid(),
        snapshotId: z.uuid().nullable(),
        externalImageCount: z.number(),
      });

      const docExplicit = await seedDocWithExternalImage("Explicit 3-Door Doc");
      const restRehost = await app.request("/v1/documents/rehost-media", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ documentId: docExplicit.documentId }),
      });
      expect(restRehost.status).toBe(200);
      const restData = RehostResultSchema.parse(await restRehost.json());
      expect(restData).toEqual({
        queued: true,
        reason: "queued",
        documentId: docExplicit.documentId,
        snapshotId: docExplicit.snapshotId,
        externalImageCount: 1,
      });

      const trpcRehost = await app.request("/trpc/documents.rehostMedia", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          json: { documentId: docExplicit.documentId },
        }),
      });
      expect(trpcRehost.status).toBe(200);
      const trpcData = RehostResultSchema.parse(
        z
          .object({
            result: z.object({ data: z.object({ json: z.unknown() }) }),
          })
          .parse(await trpcRehost.json()).result.data.json,
      );
      expect(trpcData.queued).toBe(false);
      expect(trpcData.reason).toBe("in_flight");

      const mcpRehostForce = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "documents_rehost_media",
            arguments: { documentId: docExplicit.documentId, force: true },
          },
        }),
      });
      expect(mcpRehostForce.status).toBe(200);
      const mcpData = RehostResultSchema.parse(
        z
          .object({ result: z.object({ structuredContent: z.unknown() }) })
          .parse(await mcpRehostForce.json()).result.structuredContent,
      );
      expect(mcpData.queued).toBe(true);
      expect(mcpData.reason).toBe("queued");

      const explicitJobs = transport.runs.filter(
        (j) =>
          j.taskId === "document.rehost_media" &&
          j.payload.documentId === docExplicit.documentId,
      );
      expect(explicitJobs).toHaveLength(2);
      expect(explicitJobs[0]?.payload.claimToken).toBeDefined();
      expect(explicitJobs[1]?.payload.claimToken).toBeDefined();
      expect(explicitJobs[0]?.payload.claimToken).not.toBe(
        explicitJobs[1]?.payload.claimToken,
      );

      const restRefreshMissing = await app.request("/v1/documents/refresh", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ documentId: docExplicit.documentId }),
      });
      expect(restRefreshMissing.status).toBe(200);
      expect(await restRefreshMissing.json()).toEqual({
        queued: false,
        reason: "missing_url",
        documentId: docExplicit.documentId,
      });

      await spaceDb.client`
        update public.documents
        set canonical_url = 'https://articles.example.invalid/refreshable',
            fetch_status = 'ready'
        where id = ${docExplicit.documentId}::uuid
      `;

      const restRefresh = await app.request("/v1/documents/refresh", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ documentId: docExplicit.documentId }),
      });
      expect(restRefresh.status).toBe(200);
      expect(await restRefresh.json()).toEqual({
        queued: true,
        reason: "queued",
        documentId: docExplicit.documentId,
      });

      const refreshJobs = transport.runs.filter(
        (j) =>
          j.taskId === "document.cache_url" &&
          j.payload.documentId === docExplicit.documentId,
      );
      expect(refreshJobs.length).toBeGreaterThanOrEqual(1);

      const mcpRefresh = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: {
            name: "documents_refresh",
            arguments: { documentId: docExplicit.documentId },
          },
        }),
      });
      expect(mcpRefresh.status).toBe(200);
      const mcpRefreshBody = z
        .object({ result: z.object({ structuredContent: z.unknown() }) })
        .parse(await mcpRefresh.json()).result.structuredContent;
      expect(mcpRefreshBody).toEqual({
        queued: true,
        reason: "queued",
        documentId: docExplicit.documentId,
      });

      await spaceDb.client`
        update public.documents
        set kind = 'book',
            fetch_status = 'ready'
        where id = ${docExplicit.documentId}::uuid
      `;
      const restRefreshNonWeb = await app.request("/v1/documents/refresh", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ documentId: docExplicit.documentId }),
      });
      expect(restRefreshNonWeb.status).toBe(200);
      expect(await restRefreshNonWeb.json()).toEqual({
        queued: false,
        reason: "not_web",
        documentId: docExplicit.documentId,
      });
    } finally {
      await spaceDb.client`delete from auth.users where id = ${USER_REHOST}`;
    }
  });

  test("serves captures.page across REST, tRPC, and MCP with atomic capture_uploads, projects:write, fallbackToInbox, 5 MB UTF-8 cap, and portalOnly isolation [control:b09-captures-page-doors] [criterion:B09-CAPTURE-1] [criterion:B09-CAPTURE-2] [criterion:B09-CAPTURE-3] [criterion:B09-CAPTURE-4] [criterion:B09-PARITY-1]", async () => {
    const USER_CLIP = "f9000001-1111-4111-8111-111111111111";
    const USER_OTHER = "f9000002-2222-4222-8222-222222222222";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_CLIP}, 'b09-clip@almetia.test'), (${USER_OTHER}, 'b09-other@almetia.test')
      on conflict (id) do nothing
    `;
    try {
      const [clipSpace] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, USER_CLIP));
      const [otherSpace] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, USER_OTHER));
      if (clipSpace === undefined || otherSpace === undefined) {
        throw new Error("Expected Spaces for B09 captures.page test");
      }

      const jwtClip = await signUserJwt(USER_CLIP);
      const patDocsOnly = "alm_pat_b09_docs_only_token_1234567890123456";
      await spaceDb.client`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${clipSpace.id}::uuid, 'b09-docs-only', ${sha256Hex(patDocsOnly)}, ${["documents:write"]})
      `;

      const [projectRow] = await spaceDb.client<{ readonly id: string }[]>`
        insert into public.projects (space_id, name)
        values (${clipSpace.id}::uuid, 'Clip Target')
        returning id::text as id
      `;
      const projectId = projectRow?.id ?? "";
      const readyMediaId = "a9000001-1111-4111-8111-111111111111";
      const foreignMediaId = "a9000002-2222-4222-8222-222222222222";
      await spaceDb.client`
        insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
        values
          (${readyMediaId}::uuid, ${clipSpace.id}::uuid, ${`${clipSpace.id}/${readyMediaId}`}, ${"a".repeat(64)}, 'image/png', 120, 10, 10, 'clip', 'ready'),
          (${foreignMediaId}::uuid, ${otherSpace.id}::uuid, ${`${otherSpace.id}/${foreignMediaId}`}, ${"b".repeat(64)}, 'image/png', 120, 10, 10, 'clip', 'ready')
      `;

      const transport = createInMemoryJobTransport();
      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: transport,
      });

      const mcpListResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtClip}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 201, method: "tools/list" }),
      });
      const mcpToolsList = z
        .object({
          result: z.object({
            tools: z.array(
              z.object({
                name: z.string(),
                inputSchema: z.object({
                  properties: z.record(z.string(), z.unknown()).optional(),
                }),
              }),
            ),
          }),
        })
        .parse(await mcpListResp.json()).result.tools;
      const mcpTools = mcpToolsList.map((t) => t.name);
      expect(mcpTools).toContain("captures_page");
      expect(mcpTools).not.toContain("extension_inspect");
      expect(mcpTools).not.toContain("extension_authorize");
      const capturesPageTool = mcpToolsList.find(
        (t) => t.name === "captures_page",
      );
      expect(
        Object.keys(capturesPageTool?.inputSchema.properties ?? {}),
      ).toEqual(
        expect.arrayContaining([
          "mode",
          "url",
          "html",
          "uploadedMedia",
          "remoteMediaUrls",
          "projectId",
        ]),
      );

      const forbiddenProj = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${patDocsOnly}`,
        },
        body: JSON.stringify({
          mode: "url_only",
          url: "https://example.invalid/no-proj-scope",
          projectId,
        }),
      });
      expect(forbiddenProj.status).toBe(403);

      const missingProjStrict = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          mode: "page_as_seen",
          url: "https://example.invalid/missing-proj",
          projectId: "00000000-0000-4000-8000-000000000000",
          fallbackToInbox: false,
          html: "<article><p>Strict project check</p></article>",
        }),
      });
      expect(missingProjStrict.status).toBe(404);

      const foreignMediaResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          mode: "page_as_seen",
          url: "https://example.invalid/foreign-media",
          html: "<article><p>Foreign media check</p></article>",
          uploadedMedia: [
            {
              sourceUrl: "https://example.invalid/a.png",
              mediaId: foreignMediaId,
            },
          ],
        }),
      });
      expect(foreignMediaResp.status).toBe(400);

      const [uploadsAfterRejects] = await spaceDb.client<
        { readonly count: number }[]
      >`
        select count(*)::integer as count
        from public.capture_uploads
        where space_id = ${clipSpace.id}::uuid
      `;
      expect(uploadsAfterRejects?.count).toBe(0);

      const clipPayload = {
        mode: "page_as_seen",
        url: "https://example.invalid/page-one/#section",
        title: "Page One",
        projectId,
        idempotencyKey: "b09-page-idem-1",
        html: '<article><h1>Page One</h1><p>Content</p><img src="a.png"></article>',
        uploadedMedia: [
          {
            sourceUrl: "https://example.invalid/page-one/a.png",
            mediaId: readyMediaId,
          },
        ],
        remoteMediaUrls: ["https://example.invalid/page-one/b.png"],
      };
      const firstClipResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify(clipPayload),
      });
      expect(firstClipResp.status).toBe(200);
      const firstClip = z
        .object({
          captureEventId: z.uuid(),
          uploadId: z.uuid(),
          duplicate: z.boolean(),
          jobQueued: z.boolean(),
          resolvedToInbox: z.boolean(),
        })
        .parse(await firstClipResp.json());
      expect(firstClip.duplicate).toBe(false);
      expect(firstClip.jobQueued).toBe(true);
      expect(firstClip.resolvedToInbox).toBe(false);

      const [storedCaptureRow] = await spaceDb.client<
        { readonly payload: Record<string, unknown> }[]
      >`
        select payload
        from public.capture_events
        where space_id = ${clipSpace.id}::uuid
          and id = ${firstClip.captureEventId}::uuid
      `;
      expect(storedCaptureRow?.payload.url).toBe(
        "https://example.invalid/page-one",
      );
      expect(storedCaptureRow?.payload.pageUrl).toBe(
        "https://example.invalid/page-one/",
      );

      const replayRuns = transport.runs.filter(
        (r) =>
          r.taskId === "capture.replay" &&
          r.payload.captureEventId === firstClip.captureEventId,
      );
      expect(replayRuns).toHaveLength(1);
      expect(Object.keys(replayRuns[0]?.payload ?? {}).sort()).toEqual([
        "captureEventId",
        "claimToken",
        "spaceId",
      ]);

      const dupClipResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify(clipPayload),
      });
      expect(dupClipResp.status).toBe(200);
      expect(
        z
          .object({ captureEventId: z.uuid(), duplicate: z.boolean() })
          .parse(await dupClipResp.json()),
      ).toEqual({
        captureEventId: firstClip.captureEventId,
        duplicate: true,
      });

      const conflictClipResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          ...clipPayload,
          html: "<article><p>Different HTML</p></article>",
        }),
      });
      expect(conflictClipResp.status).toBe(409);

      const [uploadsAfterDupAndConflict] = await spaceDb.client<
        { readonly count: number }[]
      >`
        select count(*)::integer as count
        from public.capture_uploads
        where space_id = ${clipSpace.id}::uuid
      `;
      expect(uploadsAfterDupAndConflict?.count).toBe(1);

      const fallbackResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          mode: "url_only",
          url: "https://example.invalid/fallback-inbox",
          projectId: "00000000-0000-4000-8000-000000000000",
          fallbackToInbox: true,
        }),
      });
      expect(fallbackResp.status).toBe(200);
      expect(
        z
          .object({
            resolvedToInbox: z.boolean(),
            uploadId: z.null(),
            mode: z.literal("url_only"),
          })
          .parse(await fallbackResp.json()).resolvedToInbox,
      ).toBe(true);

      const mcpCaptureResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtClip}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 202,
          method: "tools/call",
          params: {
            name: "captures_page",
            arguments: {
              mode: "url_only",
              url: "https://example.invalid/mcp-page",
            },
          },
        }),
      });
      expect(mcpCaptureResp.status).toBe(200);
      expect(
        z
          .object({
            result: z.object({
              structuredContent: z.object({
                jobQueued: z.boolean(),
                mode: z.literal("url_only"),
              }),
            }),
          })
          .parse(await mcpCaptureResp.json()).result.structuredContent,
      ).toEqual({ jobQueued: true, mode: "url_only" });

      const mcpInvalidUrlOnly = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtClip}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 203,
          method: "tools/call",
          params: {
            name: "captures_page",
            arguments: {
              mode: "url_only",
              url: "https://example.invalid/mcp-bad-url-only",
              html: "<p>Disallowed in url_only</p>",
            },
          },
        }),
      });
      expect(mcpInvalidUrlOnly.status).toBe(200);
      expect(
        z
          .object({ result: z.object({ isError: z.boolean() }) })
          .parse(await mcpInvalidUrlOnly.json()).result.isError,
      ).toBe(true);

      const trpcCaptureResp = await app.request("/trpc/captures.page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          json: {
            mode: "page_as_seen",
            url: "https://example.invalid/trpc-page",
            html: "<article><p>Saved over tRPC</p></article>",
          },
        }),
      });
      expect(trpcCaptureResp.status).toBe(200);
      expect(
        z
          .object({
            result: z.object({
              data: z.object({
                json: z.object({
                  mode: z.literal("page_as_seen"),
                  uploadId: z.uuid(),
                  jobQueued: z.boolean(),
                }),
              }),
            }),
          })
          .parse(await trpcCaptureResp.json()).result.data.json.jobQueued,
      ).toBe(true);

      const overWebClipUpload = await app.request("/v1/captures/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify({
          provider: "web_clip",
          filename: "huge.html",
          contentType: "text/html",
          contentText: "a".repeat(5 * 1024 * 1024 + 1),
        }),
      });
      expect(overWebClipUpload.status).toBe(400);

      const oversizedRawResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
          "content-length": String(13 * 1024 * 1024),
        },
        body: "{}",
      });
      expect(oversizedRawResp.status).toBe(413);

      const escaped5MbHtml = `"`.repeat(4 * 1024 * 1024);
      const escapedBody = JSON.stringify({
        mode: "page_as_seen",
        url: "https://example.invalid/escaped-4mb",
        html: escaped5MbHtml,
      });
      expect(Buffer.byteLength(escapedBody, "utf8")).toBeGreaterThan(
        5 * 1024 * 1024,
      );
      const escapedResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: escapedBody,
      });
      expect(escapedResp.status).toBe(200);

      const failingTransport = {
        trigger: async () => {
          throw new Error("trigger unavailable");
        },
      };
      const failApp = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: failingTransport,
      });
      const dispatchFailPayload = {
        mode: "page_as_seen",
        url: "https://example.invalid/dispatch-fail",
        idempotencyKey: "b09-dispatch-fail-retry",
        html: "<article><p>Keep upload for retry</p></article>",
      };
      const dispatchFailResp = await failApp.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify(dispatchFailPayload),
      });
      expect(dispatchFailResp.status).toBe(200);
      const dispatchFail = z
        .object({
          captureEventId: z.uuid(),
          uploadId: z.uuid(),
          jobQueued: z.boolean(),
        })
        .parse(await dispatchFailResp.json());
      expect(dispatchFail.jobQueued).toBe(false);
      const [failedRow] = await spaceDb.client<
        { readonly state: string; readonly error_code: string | null }[]
      >`
        select state, error_code
        from public.capture_events
        where id = ${dispatchFail.captureEventId}::uuid
      `;
      expect(failedRow).toEqual({
        state: "failed",
        error_code: "dispatch_failed",
      });

      const retryResp = await app.request("/v1/captures/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtClip}`,
        },
        body: JSON.stringify(dispatchFailPayload),
      });
      expect(retryResp.status).toBe(200);
      const retried = z
        .object({
          captureEventId: z.uuid(),
          duplicate: z.boolean(),
          jobQueued: z.boolean(),
        })
        .parse(await retryResp.json());
      expect(retried).toEqual({
        captureEventId: dispatchFail.captureEventId,
        duplicate: false,
        jobQueued: true,
      });
      const [reclaimedRow] = await spaceDb.client<
        { readonly lease_seconds: number; readonly retry_count: number }[]
      >`
        select
          extract(epoch from (lease_expires_at - now()))::integer as lease_seconds,
          retry_count
        from public.capture_events
        where id = ${dispatchFail.captureEventId}::uuid
      `;
      expect(reclaimedRow?.retry_count).toBe(1);
      expect(reclaimedRow?.lease_seconds ?? 0).toBeGreaterThan(60);
    } finally {
      await spaceDb.client`delete from auth.users where id in (${USER_CLIP}, ${USER_OTHER})`;
    }
  });

  test("filters documents.list by canonical url across REST, tRPC, and MCP while honoring RLS [criterion:B10-LOOKUP-1] [control:b10-documents-url-lookup]", async () => {
    const USER_URL = "aaaa9011-1111-4111-8111-111111111111";
    const USER_OTHER = "aaaa9012-2222-4222-8222-222222222222";
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_URL}, 'b10-url-lookup@almetia.test'),
        (${USER_OTHER}, 'b10-url-other@almetia.test')
      on conflict (id) do nothing
    `;

    try {
      const [space] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, USER_URL));
      if (space === undefined) throw new Error("Expected lookup Space");

      const jwt = await signUserJwt(USER_URL);
      const otherJwt = await signUserJwt(USER_OTHER);
      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
      });

      const saveResp = await app.request("/v1/documents/save-url", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          url: "https://lookup.example.invalid/guides/web-clipper",
          title: "Web Clipper Guide",
        }),
      });
      expect(saveResp.status).toBe(200);
      const saved = z
        .object({ document: z.object({ id: z.uuid() }) })
        .parse(await saveResp.json());

      const restHit = await app.request(
        `/v1/documents?url=${encodeURIComponent("https://lookup.example.invalid/guides/web-clipper/?utm_source=ext#intro")}`,
        { headers: { authorization: `Bearer ${jwt}` } },
      );
      expect(restHit.status).toBe(200);
      const restHitBody = z
        .object({
          documents: z.array(
            z.object({ id: z.uuid(), canonicalUrl: z.string().nullable() }),
          ),
          nextCursor: z.string().nullable(),
        })
        .parse(await restHit.json());
      expect(restHitBody.documents).toHaveLength(1);
      expect(restHitBody.documents[0]?.id).toBe(saved.document.id);
      expect(restHitBody.nextCursor).toBeNull();

      const restMiss = await app.request(
        `/v1/documents?url=${encodeURIComponent("https://lookup.example.invalid/not-saved")}`,
        { headers: { authorization: `Bearer ${jwt}` } },
      );
      expect(restMiss.status).toBe(200);
      expect(
        z
          .object({ documents: z.array(z.unknown()) })
          .parse(await restMiss.json()).documents,
      ).toEqual([]);

      const restOtherSpace = await app.request(
        `/v1/documents?url=${encodeURIComponent("https://lookup.example.invalid/guides/web-clipper")}`,
        { headers: { authorization: `Bearer ${otherJwt}` } },
      );
      expect(restOtherSpace.status).toBe(200);
      expect(
        z
          .object({ documents: z.array(z.unknown()) })
          .parse(await restOtherSpace.json()).documents,
      ).toEqual([]);

      const badUrlResp = await app.request(
        `/v1/documents?url=${encodeURIComponent("javascript:alert(1)")}`,
        { headers: { authorization: `Bearer ${jwt}` } },
      );
      expect(badUrlResp.status).toBe(400);

      const trpcInput = encodeURIComponent(
        JSON.stringify({
          json: {
            url: "https://lookup.example.invalid/guides/web-clipper/",
          },
        }),
      );
      const trpcHit = await app.request(
        `/trpc/documents.list?input=${trpcInput}`,
        {
          headers: { authorization: `Bearer ${jwt}` },
        },
      );
      expect(trpcHit.status).toBe(200);
      const trpcBody = z
        .object({
          result: z.object({
            data: z.object({
              json: z.object({
                documents: z.array(z.object({ id: z.uuid() })),
              }),
            }),
          }),
        })
        .parse(await trpcHit.json());
      expect(trpcBody.result.data.json.documents.map((d) => d.id)).toEqual([
        saved.document.id,
      ]);

      const mcpHit = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 301,
          method: "tools/call",
          params: {
            name: "documents_list",
            arguments: {
              url: "https://lookup.example.invalid/guides/web-clipper?utm_medium=social",
            },
          },
        }),
      });
      expect(mcpHit.status).toBe(200);
      const mcpBody = z
        .object({
          result: z.object({
            structuredContent: z.object({
              documents: z.array(z.object({ id: z.uuid() })),
            }),
          }),
        })
        .parse(await mcpHit.json());
      expect(
        mcpBody.result.structuredContent.documents.map((d) => d.id),
      ).toEqual([saved.document.id]);
    } finally {
      await spaceDb.client`delete from auth.users where id in (${USER_URL}, ${USER_OTHER})`;
    }
  });

  test("serves Quote of the Day across /trpc, /v1, and /mcp with owner_only, scopes, lapsed 402, expiry, and deletion [criterion:QOTD-AUTH-1] [criterion:QOTD-6] [control:daily-quote-rls-and-doors]", async () => {
    const userOwner = randomUUID();
    const userOther = randomUUID();
    const uniq = randomUUID().slice(0, 8);
    let currentNowMs = Date.parse("2026-12-13T10:00:00.000Z");

    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${userOwner}, ${`qotd-doors-owner-${uniq}@almetia.test`}),
        (${userOther}, ${`qotd-doors-other-${uniq}@almetia.test`})
    `;

    try {
      const spaceRows = await spaceDb.client<
        { id: string; owner_id: string }[]
      >`
        select id, owner_id from public.spaces where owner_id in (${userOwner}, ${userOther})
      `;
      const ownerSpaceId = spaceRows.find((r) => r.owner_id === userOwner)?.id;
      if (ownerSpaceId === undefined) {
        throw new Error("Expected owner Space for Quote of the Day doors test");
      }

      const jwtOwner = await signUserJwt(userOwner);
      const jwtOther = await signUserJwt(userOther);
      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
        billing: { nowMs: () => currentNowMs },
      });

      const hlResp = await app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          text: "Clarity precedes mastery.",
          attributedTo: "Ada",
          attributedWork: "Field Notes",
          provenance: "verified",
        }),
      });
      expect(hlResp.status).toBe(200);
      const hlId = z
        .object({ highlight: z.object({ id: z.uuid() }) })
        .parse(await hlResp.json()).highlight.id;

      const noteResp = await app.request("/v1/notes/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          title: "Daily Synthesis Note",
          bodyMarkdown: "Focus on one deep problem today.",
        }),
      });
      expect(noteResp.status).toBe(200);
      const noteId = z
        .object({ note: z.object({ id: z.uuid() }) })
        .parse(await noteResp.json()).note.id;

      const initialRest = await app.request("/v1/today/quote", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(initialRest.status).toBe(200);
      expect(
        z.object({ quote: z.null() }).parse(await initialRest.json()),
      ).toEqual({
        quote: null,
      });

      const pinRest = await app.request("/v1/today/quote", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: hlId },
        }),
      });
      expect(pinRest.status).toBe(200);
      const pinRestBody = z
        .object({
          quote: z.object({
            kind: z.literal("highlight"),
            pinnedDate: z.literal("2026-12-13"),
            expiresAt: z.literal("2026-12-14T00:00:00.000Z"),
            text: z.literal("Clarity precedes mastery."),
          }),
        })
        .parse(await pinRest.json());
      expect(pinRestBody.quote.text).toBe("Clarity precedes mastery.");

      const trpcQuoteResp = await app.request("/trpc/today.quote", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(trpcQuoteResp.status).toBe(200);
      const trpcQuote = z
        .object({
          result: z.object({
            data: z.object({
              json: z.object({
                quote: z.object({
                  kind: z.literal("highlight"),
                  subject: z.object({ highlightId: z.uuid() }),
                }),
              }),
            }),
          }),
        })
        .parse(await trpcQuoteResp.json());
      expect(trpcQuote.result.data.json.quote.subject.highlightId).toBe(hlId);

      const mcpPinNote = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 401,
          method: "tools/call",
          params: {
            name: "today_pin_quote",
            arguments: { subject: { kind: "note", noteId } },
          },
        }),
      });
      expect(mcpPinNote.status).toBe(200);
      const mcpPinBody = z
        .object({
          result: z.object({
            structuredContent: z.object({
              quote: z.object({
                kind: z.literal("note"),
                title: z.literal("Daily Synthesis Note"),
              }),
            }),
          }),
        })
        .parse(await mcpPinNote.json());
      expect(mcpPinBody.result.structuredContent.quote.title).toBe(
        "Daily Synthesis Note",
      );

      const ownerToolsResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 402,
          method: "tools/list",
          params: {},
        }),
      });
      expect(ownerToolsResp.status).toBe(200);
      const ownerTools = z
        .object({
          result: z.object({
            tools: z.array(
              z.object({
                name: z.string(),
                annotations: z
                  .object({
                    readOnlyHint: z.boolean().optional(),
                    idempotentHint: z.boolean().optional(),
                  })
                  .optional(),
              }),
            ),
          }),
        })
        .parse(await ownerToolsResp.json()).result.tools;
      const pinTool = ownerTools.find((t) => t.name === "today_pin_quote");
      const clearTool = ownerTools.find((t) => t.name === "today_clear_quote");
      expect(pinTool?.annotations?.idempotentHint).toBe(true);
      expect(clearTool?.annotations?.idempotentHint).toBe(true);

      const todayScopes = [
        "recall:read",
        "documents:read",
        "highlights:read",
        "projects:read",
        "capture:read",
      ];
      const recallReadPat = `alm_pat_qotd_rread_${uniq}`;
      const recallWritePat = `alm_pat_qotd_rwrite_${uniq}`;
      const todayScopesPat = `alm_pat_qotd_today_${uniq}`;
      const agentPat = `alm_pat_qotd_agent_${uniq}`;
      await spaceDb.client`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values
          (${ownerSpaceId}, ${`qotd-rread-${uniq}`}, ${sha256Hex(recallReadPat)}, ${["recall:read"]}),
          (${ownerSpaceId}, ${`qotd-rwrite-${uniq}`}, ${sha256Hex(recallWritePat)}, ${["recall:read", "recall:write"]}),
          (${ownerSpaceId}, ${`qotd-today-${uniq}`}, ${sha256Hex(todayScopesPat)}, ${todayScopes})
      `;
      const [agentTok] = await spaceDb.client<{ id: string }[]>`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${ownerSpaceId}, ${`qotd-agent-${uniq}`}, ${sha256Hex(agentPat)}, ${["recall:read", "recall:write", "projects:read"]})
        returning id
      `;
      const [proj] = await spaceDb.client<{ id: string }[]>`
        insert into public.projects (space_id, name)
        values (${ownerSpaceId}, ${`Qotd Agent Project ${uniq}`})
        returning id
      `;
      const grantResp = await app.request("/v1/grants", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          projectIds: [proj?.id],
          operations: ["recall:read", "recall:write", "projects:read"],
          label: "QOTD Agent",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          credential: { kind: "pat", apiTokenId: agentTok?.id },
        }),
      });
      expect(grantResp.status).toBe(200);

      const summaryWithTodayScopes = await app.request("/v1/today/summary", {
        headers: { authorization: `Bearer ${todayScopesPat}` },
      });
      expect(summaryWithTodayScopes.status).toBe(200);
      const summaryBody = z
        .object({
          quoteOfTheDay: z.object({
            kind: z.literal("note"),
            subject: z.object({ noteId: z.uuid() }),
          }),
        })
        .parse(await summaryWithTodayScopes.json());
      expect(summaryBody.quoteOfTheDay.subject.noteId).toBe(noteId);

      expect(
        (
          await app.request("/v1/today/quote", {
            headers: { authorization: `Bearer ${recallReadPat}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${recallReadPat}`,
            },
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId: hlId },
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "DELETE",
            headers: { authorization: `Bearer ${recallReadPat}` },
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await app.request("/v1/today/quote", {
            headers: { authorization: `Bearer ${agentPat}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${agentPat}`,
            },
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId: hlId },
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "DELETE",
            headers: { authorization: `Bearer ${agentPat}` },
          })
        ).status,
      ).toBe(403);

      const agentToolsResp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${agentPat}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 403,
          method: "tools/list",
          params: {},
        }),
      });
      expect(agentToolsResp.status).toBe(200);
      const agentToolNames = z
        .object({
          result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        })
        .parse(await agentToolsResp.json())
        .result.tools.map((t) => t.name);
      expect(agentToolNames).not.toContain("today_quote");
      expect(agentToolNames).not.toContain("today_pin_quote");
      expect(agentToolNames).not.toContain("today_clear_quote");

      expect(
        (
          await app.request("/v1/today/quote", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${jwtOther}`,
            },
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId: hlId },
            }),
          })
        ).status,
      ).toBe(404);
      const otherRead = await app.request("/v1/today/quote", {
        headers: { authorization: `Bearer ${jwtOther}` },
      });
      expect(otherRead.status).toBe(200);
      expect(
        z.object({ quote: z.null() }).parse(await otherRead.json()),
      ).toEqual({ quote: null });

      await spaceDb.client`
        update public.spaces
        set plan = 'trial', trial_ends_at = ${new Date(currentNowMs - 60_000).toISOString()}
        where id = ${ownerSpaceId}
      `;
      expect(
        (
          await app.request("/v1/today/quote", {
            headers: { authorization: `Bearer ${jwtOwner}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${jwtOwner}`,
            },
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId: hlId },
            }),
          })
        ).status,
      ).toBe(402);
      expect(
        (
          await app.request("/v1/today/quote", {
            method: "DELETE",
            headers: { authorization: `Bearer ${jwtOwner}` },
          })
        ).status,
      ).toBe(402);

      await spaceDb.client`
        update public.spaces
        set plan = 'pro', trial_ends_at = null
        where id = ${ownerSpaceId}
      `;

      currentNowMs = Date.parse("2026-12-14T00:00:01.000Z");
      const nextDayRest = await app.request("/v1/today/quote", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(nextDayRest.status).toBe(200);
      expect(
        z.object({ quote: z.null() }).parse(await nextDayRest.json()),
      ).toEqual({
        quote: null,
      });

      const repinWithPat = await app.request("/v1/today/quote", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${recallWritePat}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: hlId },
        }),
      });
      expect(repinWithPat.status).toBe(200);

      const staleSubjectClearRest = await app.request("/v1/today/quote", {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${recallWritePat}`,
        },
        body: JSON.stringify({
          expectedSubject: { kind: "note", noteId },
          expectedPinnedDate: "2026-12-14",
        }),
      });
      expect(staleSubjectClearRest.status).toBe(200);
      expect(
        z
          .object({ cleared: z.literal(false) })
          .parse(await staleSubjectClearRest.json()),
      ).toEqual({ cleared: false });

      const staleDateClearMcp = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 403,
          method: "tools/call",
          params: {
            name: "today_clear_quote",
            arguments: {
              expectedSubject: { kind: "highlight", highlightId: hlId },
              expectedPinnedDate: "2026-12-13",
            },
          },
        }),
      });
      expect(staleDateClearMcp.status).toBe(200);
      expect(
        z
          .object({
            result: z.object({
              structuredContent: z.object({ cleared: z.literal(false) }),
            }),
          })
          .parse(await staleDateClearMcp.json()).result.structuredContent
          .cleared,
      ).toBe(false);

      const stillPinnedRest = await app.request("/v1/today/quote", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(stillPinnedRest.status).toBe(200);
      expect(
        z
          .object({
            quote: z.object({
              kind: z.literal("highlight"),
              pinnedDate: z.literal("2026-12-14"),
            }),
          })
          .parse(await stillPinnedRest.json()).quote.pinnedDate,
      ).toBe("2026-12-14");

      const clearRest = await app.request("/v1/today/quote", {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${recallWritePat}`,
        },
        body: JSON.stringify({
          expectedSubject: { kind: "highlight", highlightId: hlId },
          expectedPinnedDate: "2026-12-14",
        }),
      });
      expect(clearRest.status).toBe(200);
      expect(
        z.object({ cleared: z.literal(true) }).parse(await clearRest.json()),
      ).toEqual({
        cleared: true,
      });

      const mcpClearAgain = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 404,
          method: "tools/call",
          params: { name: "today_clear_quote", arguments: {} },
        }),
      });
      expect(mcpClearAgain.status).toBe(200);
      const mcpCleared = z
        .object({
          result: z.object({
            structuredContent: z.object({ cleared: z.literal(false) }),
          }),
        })
        .parse(await mcpClearAgain.json());
      expect(mcpCleared.result.structuredContent.cleared).toBe(false);
    } finally {
      await spaceDb.client`delete from auth.users where id in (${userOwner}, ${userOther})`;
    }
  });

  test("exposes library.search across REST, MCP, and OpenAPI with narrow-PAT citations, auth-first cursors, and AI fallback", async () => {
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const portalBaseUrl = "https://app.almetia.test";
    const failingAiLayer = Layer.succeed(AiService, {
      enrichDocument: () =>
        Effect.fail(new AiError({ operation: "enrich", message: "offline" })),
      embedTexts: () =>
        Effect.fail(new AiError({ operation: "embed", message: "offline" })),
      draftRecallCard: () =>
        Effect.fail(
          new AiError({ operation: "draft_card", message: "offline" }),
        ),
      askGhostreader: () =>
        Effect.fail(
          new AiError({ operation: "ghostreader", message: "offline" }),
        ),
    });

    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${userId}, ${`lib-search-${userId}@almetia.test`}),
        (${otherUserId}, ${`lib-search-${otherUserId}@almetia.test`})
    `;

    try {
      const [ownerSpaceRow] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, userId));
      if (ownerSpaceRow === undefined) {
        throw new Error("Expected Space for library search test user");
      }
      const ownerSpaceId = ownerSpaceRow.id;
      const jwtOwner = await signUserJwt(userId);

      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
        portalBaseUrl,
      });
      const degradedApp = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
        portalBaseUrl,
        aiLayer: failingAiLayer,
      });

      const createProject = async (name: string) => {
        const resp = await app.request("/v1/projects", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwtOwner}`,
          },
          body: JSON.stringify({ name }),
        });
        expect(resp.status).toBe(200);
        return z
          .object({ project: z.object({ id: z.uuid() }) })
          .parse(await resp.json()).project.id;
      };

      const projectA = await createProject("Project Alpha");
      const projectB = await createProject("Project Beta");

      const docAId = randomUUID();
      const docBId = randomUUID();
      const hlAId = randomUUID();
      const noteAId = randomUUID();

      await spaceDb.client`
        insert into public.documents (id, space_id, kind, title, author, canonical_url, reading_status, brain_status, fetch_status)
        values
          (${docAId}, ${ownerSpaceId}, 'web', 'Astrolabe Navigation Primer', 'Hypatia', 'https://example.test/astrolabe', 'inbox', 'none', 'ready'),
          (${docBId}, ${ownerSpaceId}, 'web', 'Chronometer Manual', 'Harrison', 'https://example.test/chronometer', 'archived', 'evergreen', 'ready')
      `;
      await spaceDb.client`
        insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
        values
          (${ownerSpaceId}, ${docAId}, 'Astrolabe calibration relies on celestial zenith tables.', 'test', 'hash-a'),
          (${ownerSpaceId}, ${docBId}, 'Astrolabe gears align the chronometer escapement.', 'test', 'hash-b')
      `;
      await spaceDb.client`
        insert into public.chunks (space_id, document_id, chunk_index, content)
        values
          (${ownerSpaceId}, ${docAId}, 0, 'Astrolabe calibration relies on celestial zenith tables.'),
          (${ownerSpaceId}, ${docBId}, 0, 'Astrolabe gears align the chronometer escapement.')
      `;
      await spaceDb.client`
        insert into public.highlights (id, space_id, document_id, text, note, content_hash)
        values
          (${hlAId}, ${ownerSpaceId}, ${docAId}, 'Celestial zenith sighting with an astrolabe.', 'Primary sighting rule', ${`hash-${hlAId}`})
      `;
      await spaceDb.client`
        insert into public.chunks (space_id, document_id, highlight_id, chunk_index, content)
        values
          (${ownerSpaceId}, ${docAId}, ${hlAId}, 0, 'Celestial zenith sighting with an astrolabe.')
      `;
      await spaceDb.client`
        insert into public.notes (id, space_id, title, slug, body_markdown)
        values
          (${noteAId}, ${ownerSpaceId}, 'Astrolabe Field Synthesis', 'astrolabe-field-synthesis', 'Cross-bearing notes on astrolabe sighting.')
      `;
      await spaceDb.client`
        insert into public.chunks (space_id, note_id, chunk_index, content)
        values
          (${ownerSpaceId}, ${noteAId}, 0, 'Astrolabe Field Synthesis Cross-bearing notes on astrolabe sighting.')
      `;
      await spaceDb.client`
        insert into public.project_items (space_id, project_id, document_id)
        values
          (${ownerSpaceId}, ${projectA}, ${docAId}),
          (${ownerSpaceId}, ${projectB}, ${docBId})
      `;
      await spaceDb.client`
        insert into public.project_items (space_id, project_id, note_id)
        values (${ownerSpaceId}, ${projectA}, ${noteAId})
      `;

      const openapiResp = await app.request("/v1/openapi.json");
      expect(openapiResp.status).toBe(200);
      const openapiDoc = z
        .object({
          paths: z.record(
            z.string(),
            z.record(z.string(), z.record(z.string(), z.unknown())),
          ),
        })
        .parse(await openapiResp.json());
      const searchOp = openapiDoc.paths["/library/search"]?.get;
      expect(searchOp).toBeDefined();
      expect(Array.isArray(searchOp?.parameters)).toBe(true);
      expect(searchOp?.["x-almetia-examples"]).toBeDefined();

      const restComma = await app.request(
        `/v1/library/search?query=astrolabe&types=document,note&projectIds=${projectA}&limit=10`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(restComma.status).toBe(200);
      const commaParsed = LibrarySearchOutputSchema.parse(
        await restComma.json(),
      );
      expect(commaParsed.effectiveMode).toBe("hybrid");
      expect(commaParsed.hits.map((hit) => hit.id).sort()).toEqual(
        [docAId, noteAId].sort(),
      );
      const docHit = commaParsed.hits.find((hit) => hit.id === docAId);
      expect(docHit?.appUrl).toBe(`${portalBaseUrl}/documents/${docAId}`);
      expect(docHit?.citation.projectIds).toEqual([projectA]);
      const noteHit = commaParsed.hits.find((hit) => hit.id === noteAId);
      expect(noteHit?.appUrl).toBe(`${portalBaseUrl}/notes/${noteAId}`);

      const restRepeated = await app.request(
        `/v1/library/search?query=astrolabe&types=document&types=highlight&readingStatuses=inbox&readingStatuses=archived&limit=1`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(restRepeated.status).toBe(200);
      const page1 = LibrarySearchOutputSchema.parse(await restRepeated.json());
      expect(page1.hits).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();
      const hybridCursor = page1.nextCursor ?? "";

      const degradedModeShift = await degradedApp.request(
        `/v1/library/search?query=astrolabe&types=document&types=highlight&readingStatuses=inbox&readingStatuses=archived&limit=1&cursor=${encodeURIComponent(hybridCursor)}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(degradedModeShift.status).toBe(400);

      const degradedFresh = await degradedApp.request(
        "/v1/library/search?query=astrolabe&limit=10",
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(degradedFresh.status).toBe(200);
      const degradedBody = LibrarySearchOutputSchema.parse(
        await degradedFresh.json(),
      );
      expect(degradedBody.requestedMode).toBe("hybrid");
      expect(degradedBody.effectiveMode).toBe("lexical");
      expect(degradedBody.hits.length).toBeGreaterThanOrEqual(3);

      const mcpDegradedCursor = await degradedApp.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 501,
          method: "tools/call",
          params: {
            name: "library_search",
            arguments: {
              query: "astrolabe",
              types: ["document", "highlight"],
              readingStatuses: ["inbox", "archived"],
              limit: 1,
              cursor: hybridCursor,
            },
          },
        }),
      });
      expect(mcpDegradedCursor.status).toBe(200);
      const mcpDegradedRpc = z
        .object({
          result: z.object({
            isError: z.literal(true),
            content: z.array(z.object({ text: z.string() })).min(1),
          }),
        })
        .parse(await mcpDegradedCursor.json());
      expect(mcpDegradedRpc.result.content[0]?.text).toContain("-32602");
      expect(mcpDegradedRpc.result.content[0]?.text).toContain("mode_mismatch");

      const mcpOk = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtOwner}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 502,
          method: "tools/call",
          params: {
            name: "library_search",
            arguments: {
              query: "astrolabe",
              projectIds: [projectA],
              limit: 10,
            },
          },
        }),
      });
      expect(mcpOk.status).toBe(200);
      const mcpStructured = z
        .object({
          result: z.object({
            structuredContent: LibrarySearchOutputSchema,
          }),
        })
        .parse(await mcpOk.json()).result.structuredContent;
      expect(mcpStructured.hits.map((hit) => hit.id).sort()).toEqual(
        [docAId, hlAId, noteAId].sort(),
      );
      expect(mcpStructured.hits.find((hit) => hit.id === hlAId)?.appUrl).toBe(
        `${portalBaseUrl}/documents/${docAId}?highlight=${hlAId}`,
      );

      const patDocsOnly = `alm_pat_docs_only_${randomUUID().replaceAll("-", "")}`;
      const patHlSource = `alm_pat_hl_src_${randomUUID().replaceAll("-", "")}`;
      const patSourceOnly = `alm_pat_src_only_${randomUUID().replaceAll("-", "")}`;
      const patRevoked = `alm_pat_revoked_${randomUUID().replaceAll("-", "")}`;
      await spaceDb.client`
        insert into private.api_tokens (space_id, name, token_hash, scopes, revoked_at)
        values
          (${ownerSpaceId}, 'docs-only', ${sha256Hex(patDocsOnly)}, ${["documents:read"]}, null),
          (${ownerSpaceId}, 'hl-source', ${sha256Hex(patHlSource)}, ${["highlights:read", "source:read"]}, null),
          (${ownerSpaceId}, 'source-only', ${sha256Hex(patSourceOnly)}, ${["source:read"]}, null),
          (${ownerSpaceId}, 'revoked-pat', ${sha256Hex(patRevoked)}, ${["documents:read"]}, now())
      `;

      const docsOnlyRes = await app.request(
        "/v1/library/search?query=zenith&limit=10",
        {
          headers: { authorization: `Bearer ${patDocsOnly}` },
        },
      );
      expect(docsOnlyRes.status).toBe(200);
      expect(
        LibrarySearchOutputSchema.parse(await docsOnlyRes.json()).hits,
      ).toEqual([]);

      const docsOnlyTitle = await app.request(
        "/v1/library/search?query=astrolabe&limit=10",
        {
          headers: { authorization: `Bearer ${patDocsOnly}` },
        },
      );
      expect(docsOnlyTitle.status).toBe(200);
      const docsOnlyBody = LibrarySearchOutputSchema.parse(
        await docsOnlyTitle.json(),
      );
      expect(docsOnlyBody.hits.map((hit) => hit.id)).toEqual([docAId]);
      expect(docsOnlyBody.hits[0]?.snippetMasked).toBe(true);
      expect(docsOnlyBody.hits[0]?.citation.projectIds).toEqual([]);
      const docsOnlyDetail = await app.request(
        `/v1/documents/detail?documentId=${docAId}`,
        { headers: { authorization: `Bearer ${patDocsOnly}` } },
      );
      expect(await docsOnlyDetail.json()).toMatchObject({
        appUrl: `${portalBaseUrl}/documents/${docAId}`,
        sourceTextRedacted: true,
        snapshot: null,
        highlights: [],
      });

      const missingProjectsScope = await app.request(
        `/v1/library/search?query=astrolabe&projectIds=${projectA}`,
        { headers: { authorization: `Bearer ${patDocsOnly}` } },
      );
      expect(missingProjectsScope.status).toBe(403);

      const hlSourceRes = await app.request(
        "/v1/library/search?query=astrolabe&limit=10",
        {
          headers: { authorization: `Bearer ${patHlSource}` },
        },
      );
      expect(hlSourceRes.status).toBe(200);
      const hlSourceBody = LibrarySearchOutputSchema.parse(
        await hlSourceRes.json(),
      );
      expect(hlSourceBody.hits.map((hit) => hit.kind)).toEqual(["highlight"]);
      const hlOnlyHit = hlSourceBody.hits[0];
      expect(hlOnlyHit?.kind).toBe("highlight");
      if (hlOnlyHit?.kind === "highlight") {
        expect(hlOnlyHit.citation.documentId).toBeNull();
        expect(hlOnlyHit.citation.documentTitle).toBeNull();
        expect(hlOnlyHit.citation.projectIds).toEqual([]);
        expect(hlOnlyHit.appUrl).toBe(`${portalBaseUrl}/highlights/${hlAId}`);
      }

      const sourceOnlyRest = await app.request(
        "/v1/library/search?query=astrolabe",
        {
          headers: { authorization: `Bearer ${patSourceOnly}` },
        },
      );
      expect(sourceOnlyRest.status).toBe(403);

      const sourceOnlyMcpList = await app.request("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${patSourceOnly}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 503, method: "tools/list" }),
      });
      expect(sourceOnlyMcpList.status).toBe(200);
      const sourceOnlyTools = z
        .object({
          result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        })
        .parse(await sourceOnlyMcpList.json())
        .result.tools.map((tool) => tool.name);
      expect(sourceOnlyTools).not.toContain("library_search");

      const revokedPatCursor = await app.request(
        `/v1/library/search?query=astrolabe&cursor=${encodeURIComponent(hybridCursor)}`,
        { headers: { authorization: `Bearer ${patRevoked}` } },
      );
      expect(revokedPatCursor.status).toBe(401);

      const grantToken = `alm_pat_grant_${randomUUID().replaceAll("-", "")}`;
      const [grantTokenRow] = await spaceDb.client<{ id: string }[]>`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${ownerSpaceId}, 'search-grant-token', ${sha256Hex(grantToken)}, ${["documents:read", "projects:read"]})
        returning id
      `;
      if (grantTokenRow === undefined) {
        throw new Error("Expected api_tokens row for grant test");
      }
      const grantResp = await app.request("/v1/grants", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({
          label: "Search grant",
          projectIds: [projectA],
          operations: ["documents:read", "projects:read"],
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          credential: { kind: "pat", apiTokenId: grantTokenRow.id },
        }),
      });
      expect(grantResp.status).toBe(200);
      const grantData = z
        .object({ id: z.uuid() })
        .parse(await grantResp.json());

      const ungrantedProjectFilter = await app.request(
        `/v1/library/search?query=astrolabe&projectIds=${projectB}`,
        { headers: { authorization: `Bearer ${grantToken}` } },
      );
      expect(ungrantedProjectFilter.status).toBe(200);
      expect(
        LibrarySearchOutputSchema.parse(await ungrantedProjectFilter.json())
          .hits,
      ).toEqual([]);

      const revokeResp = await app.request("/v1/grants/revoke", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ id: grantData.id }),
      });
      expect(revokeResp.status).toBe(200);

      const revokedGrantCursor = await app.request(
        `/v1/library/search?query=astrolabe&cursor=${encodeURIComponent(hybridCursor)}`,
        { headers: { authorization: `Bearer ${grantToken}` } },
      );
      expect(revokedGrantCursor.status).toBe(403);
    } finally {
      await spaceDb.client`delete from auth.users where id in (${userId}, ${otherUserId})`;
    }
  });

  test("highlights.list and notes.list delegate non-empty queries to searchLibrary with ranked cursors and filters [control:library-search-list-subset]", async () => {
    const userId = randomUUID();
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}, ${`list-delegate-${userId}@almetia.test`})
    `;

    try {
      const [ownerSpaceRow] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, userId));
      if (ownerSpaceRow === undefined) {
        throw new Error("Expected Space for list delegation test");
      }
      const ownerSpaceId = ownerSpaceRow.id;
      const jwtOwner = await signUserJwt(userId);
      const app = createApiApp({
        spaceDb,
        jwks: { jwksUrl: "https://jwks.local/doors", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
      });

      const projResp = await app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtOwner}`,
        },
        body: JSON.stringify({ name: "List Project" }),
      });
      expect(projResp.status).toBe(200);
      const projectId = z
        .object({ project: z.object({ id: z.uuid() }) })
        .parse(await projResp.json()).project.id;

      const docId = randomUUID();
      await spaceDb.client`
        insert into public.documents (id, space_id, kind, title, author, reading_status, brain_status, fetch_status)
        values (${docId}, ${ownerSpaceId}, 'web', 'Archimedes Lever Treatise', 'Archimedes', 'inbox', 'none', 'ready')
      `;
      await spaceDb.client`
        insert into public.project_items (space_id, project_id, document_id)
        values (${ownerSpaceId}, ${projectId}, ${docId})
      `;

      const tiedHighlightIds: string[] = [];
      for (let i = 0; i < 105; i += 1) {
        tiedHighlightIds.push(randomUUID());
      }
      await spaceDb.client`
        insert into public.highlights (id, space_id, document_id, text, content_hash)
        select id, ${ownerSpaceId}, ${docId}, 'Fulcrum leverage principle', 'hash-' || id::text
        from unnest(${tiedHighlightIds}::uuid[]) as id
      `;
      const standaloneId = randomUUID();
      await spaceDb.client`
        insert into public.highlights (id, space_id, document_id, text, attributed_to, provenance, content_hash)
        values (${standaloneId}, ${ownerSpaceId}, null, 'Standalone fulcrum aphorism', 'Pappus', 'secondhand', ${`hash-${standaloneId}`})
      `;

      const collectedIds: string[] = [];
      let cursor: string | null = null;
      const HighlightPageSchema = z.object({
        highlights: z.array(
          z.object({
            id: z.uuid(),
            documentId: z.uuid().nullable(),
            documentTitle: z.string().nullable(),
          }),
        ),
        nextCursor: z.string().nullable(),
      });

      let firstRankedCursor = "";
      for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
        const qs = new URLSearchParams({
          query: "fulcrum",
          origin: "document",
          documentId: docId,
          projectId,
          limit: "50",
        });
        if (cursor !== null) qs.set("cursor", cursor);
        const resp = await app.request(`/v1/highlights?${qs.toString()}`, {
          headers: { authorization: `Bearer ${jwtOwner}` },
        });
        expect(resp.status).toBe(200);
        const page = HighlightPageSchema.parse(await resp.json());
        if (pageIndex === 0) {
          firstRankedCursor = page.nextCursor ?? "";
        }
        for (const item of page.highlights) {
          collectedIds.push(item.id);
        }
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      expect(collectedIds).toHaveLength(105);
      expect(new Set(collectedIds).size).toBe(105);
      expect(collectedIds).not.toContain(standaloneId);
      expect(firstRankedCursor.length).toBeGreaterThan(0);

      const byParentAuthor = await app.request(
        "/v1/highlights?query=Archimedes&limit=5",
        {
          headers: { authorization: `Bearer ${jwtOwner}` },
        },
      );
      expect(byParentAuthor.status).toBe(200);
      expect(
        HighlightPageSchema.parse(await byParentAuthor.json()).highlights
          .length,
      ).toBe(5);

      const singleHighlightFilter = await app.request(
        `/v1/highlights?query=fulcrum&highlightId=${standaloneId}&origin=standalone&provenance=secondhand&limit=10`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(singleHighlightFilter.status).toBe(200);
      expect(
        HighlightPageSchema.parse(
          await singleHighlightFilter.json(),
        ).highlights.map((item) => item.id),
      ).toEqual([standaloneId]);

      const swappedToBlank = await app.request(
        `/v1/highlights?cursor=${encodeURIComponent(firstRankedCursor)}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(swappedToBlank.status).toBe(400);

      const changedFilterCursor = await app.request(
        `/v1/highlights?query=fulcrum&origin=standalone&cursor=${encodeURIComponent(firstRankedCursor)}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(changedFilterCursor.status).toBe(400);

      const chronoPage = await app.request("/v1/highlights?limit=2", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(chronoPage.status).toBe(200);
      const chronoCursor = HighlightPageSchema.parse(
        await chronoPage.json(),
      ).nextCursor;
      expect(chronoCursor).not.toBeNull();

      const swappedToQuery = await app.request(
        `/v1/highlights?query=fulcrum&cursor=${encodeURIComponent(chronoCursor ?? "")}`,
        { headers: { authorization: `Bearer ${jwtOwner}` } },
      );
      expect(swappedToQuery.status).toBe(400);

      const patHlOnly = `alm_pat_hl_only_${randomUUID().replaceAll("-", "")}`;
      await spaceDb.client`
        insert into private.api_tokens (space_id, name, token_hash, scopes)
        values (${ownerSpaceId}, 'hl-only-list', ${sha256Hex(patHlOnly)}, ${["highlights:read"]})
      `;
      const hlOnlyList = await app.request(
        "/v1/highlights?query=fulcrum&limit=2",
        {
          headers: { authorization: `Bearer ${patHlOnly}` },
        },
      );
      expect(hlOnlyList.status).toBe(200);
      const hlOnlyItems = HighlightPageSchema.parse(
        await hlOnlyList.json(),
      ).highlights;
      expect(hlOnlyItems.length).toBeGreaterThan(0);
      for (const item of hlOnlyItems) {
        expect(item.documentId).toBeNull();
        expect(item.documentTitle).toBeNull();
      }

      const noteSlugId = randomUUID();
      const noteOlderId = randomUUID();
      await spaceDb.client`
        insert into public.notes (id, space_id, title, slug, body_markdown, updated_at)
        values
          (${noteSlugId}, ${ownerSpaceId}, 'Geometry Overview', 'euclid-postulate-slug', 'Plain body text.', now() - interval '1 hour'),
          (${noteOlderId}, ${ownerSpaceId}, 'Recent Unrelated Note', 'recent-note', 'Nothing matching here.', now())
      `;
      const NoteListSchema = z.object({
        notes: z.array(z.object({ id: z.uuid(), slug: z.string() })),
      });
      const notesBySlug = await app.request(
        "/v1/notes?query=euclid-postulate-slug&limit=10",
        {
          headers: { authorization: `Bearer ${jwtOwner}` },
        },
      );
      expect(notesBySlug.status).toBe(200);
      expect(
        NoteListSchema.parse(await notesBySlug.json()).notes.map((n) => n.id),
      ).toEqual([noteSlugId]);

      const notesBlank = await app.request("/v1/notes?limit=10", {
        headers: { authorization: `Bearer ${jwtOwner}` },
      });
      expect(notesBlank.status).toBe(200);
      expect(
        NoteListSchema.parse(await notesBlank.json()).notes.map((n) => n.id),
      ).toEqual([noteOlderId, noteSlugId]);
    } finally {
      await spaceDb.client`delete from auth.users where id = ${userId}`;
    }
  });
});
