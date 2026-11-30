import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "./app";
import { type FetchLike, sha256Hex } from "./auth/jwks";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "f1111111-1111-4111-8111-111111111111";
const USER_2 = "f2222222-2222-4222-8222-222222222222";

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

    jwt1 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "doors-k1" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwt2 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "doors-k1" })
      .setSubject(USER_2)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    patSpaceReadOnly = "alm_pat_space_only_scope_token_1234567890";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${space1Id}, 'space-only', ${sha256Hex(patSpaceReadOnly)}, ${["space:read"]})
    `;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_1}, ${USER_2})`;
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
      "space_me",
      "sync_pull",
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
    expect(await user2DocsResp.json()).toEqual({ documents: [] });

    // OpenAPI 3.1 includes all exposed routes
    const openApiResp = await app.request("/v1/openapi.json");
    expect(openApiResp.status).toBe(200);
    const openApi = (await openApiResp.json()) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(openApi.paths).sort()).toEqual([
      "/brain/ghostreader",
      "/brain/related-highlights",
      "/brain/search",
      "/documents",
      "/documents/detail",
      "/documents/retry-cache",
      "/documents/save-url",
      "/documents/triage",
      "/highlights",
      "/highlights/standalone",
      "/ingestion/apple-books",
      "/ingestion/kindle-clippings",
      "/ingestion/kindle-cloud",
      "/ingestion/kobo",
      "/ingestion/newsletter",
      "/ingestion/readwise",
      "/notes",
      "/projects",
      "/projects/detail",
      "/projects/items",
      "/projects/items/remove",
      "/recall/daily",
      "/recall/review",
      "/recall/upgrade",
      "/space/me",
      "/space/rotate-inbox-slug",
      "/space/tokens",
      "/space/tokens/revoke",
      "/sync/pull",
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

  test("round-trips projects across /trpc, /v1, and /mcp and enforces projects:read on brain.search projectId", async () => {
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
    ).toMatchObject({ project: { id: projectId, name: "Doors Project" } });

    const brainOnlySearch = await app.request(
      `/v1/brain/search?query=doors&projectId=${projectId}`,
      { headers: { authorization: `Bearer ${patBrainOnly}` } },
    );
    expect(brainOnlySearch.status).toBe(403);

    const scopedSearch = await app.request(
      `/v1/brain/search?query=doors&projectId=${projectId}`,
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
});
