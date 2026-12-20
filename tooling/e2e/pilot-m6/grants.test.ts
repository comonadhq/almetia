import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { API_SCOPES, HighlightProjectMembershipSchema } from "@almetia/schemas";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { inspectDoorInventory } from "../../../apps/api/src/api/registry";
import { appRouter } from "../../../apps/api/src/trpc/router";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const A = randomUUID();
const B = randomUUID();
const pat = `alm_pat_${randomUUID()}`;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const liveExpiry = () => new Date(Date.now() + 86_400_000).toISOString();
const issuer = "https://api.almetia.test";
const portal = "https://portal.almetia.test";
const mcpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};
const ids = {
  projectA: randomUUID(),
  projectB: randomUUID(),
  foreignProject: randomUUID(),
  documentA: randomUUID(),
  documentB: randomUUID(),
  secondDocumentA: randomUUID(),
  highlightA: randomUUID(),
  highlightB: randomUUID(),
  noteA: randomUUID(),
  noteB: randomUUID(),
  tokenA: randomUUID(),
  tokenB: randomUUID(),
};
const baseOperations = [
  "projects:write",
  "documents:read",
  "highlights:write",
  "brain:write",
  "recall:read",
];
const idOutput = z.object({ id: z.uuid() });

describe("B19 Agent Grant lifecycle", () => {
  let db: SpaceDb;
  let app: ReturnType<typeof createApiApp>;
  let ownerJwt: string;
  let space: string;
  let otherSpace: string;
  let grantId: string;

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await db.client`insert into auth.users (id, email) values (${A}, ${A + "@almetia.test"}), (${B}, ${B + "@almetia.test"})`;
    const spaces = await db.client<
      { id: string; owner_id: string }[]
    >`select id, owner_id from public.spaces where owner_id in (${A}, ${B})`;
    space = idOutput.parse(spaces.find((row) => row.owner_id === A)).id;
    otherSpace = idOutput.parse(spaces.find((row) => row.owner_id === B)).id;
    await db.client`insert into public.projects (id, space_id, name) values
      (${ids.projectA}, ${space}, 'Project A'), (${ids.projectB}, ${space}, 'Project B'), (${ids.foreignProject}, ${otherSpace}, 'Other Space')`;
    await db.client`insert into public.documents (id, space_id, kind, title, reading_status, brain_status) values
      (${ids.documentA}, ${space}, 'web', 'Atlatl Research A', 'later', 'evergreen'),
      (${ids.secondDocumentA}, ${space}, 'web', 'Atlatl Research A2', 'later', 'evergreen'),
      (${ids.documentB}, ${space}, 'web', 'Atlatl Research B', 'later', 'evergreen')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, content_hash) values
      (${ids.highlightA}, ${space}, ${ids.secondDocumentA}, 'Atlatl shared passage', 'b19-e2e-shared'),
      (${ids.highlightB}, ${space}, ${ids.documentB}, 'Atlatl private passage', 'b19-e2e-private')`;
    await db.client`insert into public.notes (id, space_id, title, slug, body_markdown) values
      (${ids.noteA}, ${space}, 'Atlatl Note A', 'atlatl-note-a', 'Atlatl shared Note'),
      (${ids.noteB}, ${space}, 'Atlatl Note B', 'atlatl-note-b', 'Atlatl private Note')`;
    await db.client`insert into public.project_items (space_id, project_id, document_id, note_id) values
      (${space}, ${ids.projectA}, ${ids.documentA}, null),
      (${space}, ${ids.projectA}, ${ids.secondDocumentA}, null),
      (${space}, ${ids.projectA}, null, ${ids.noteA}),
      (${space}, ${ids.projectB}, ${ids.documentB}, null),
      (${space}, ${ids.projectB}, null, ${ids.noteB})`;
    await db.client`insert into public.chunks (space_id, document_id, highlight_id, note_id, content) values
      (${space}, ${ids.secondDocumentA}, ${ids.highlightA}, null, 'Atlatl shared passage'),
      (${space}, ${ids.documentB}, ${ids.highlightB}, null, 'Atlatl private passage'),
      (${space}, ${ids.documentA}, null, null, 'Atlatl full shared source'),
      (${space}, ${ids.documentB}, null, null, 'Atlatl full private source'),
      (${space}, null, null, ${ids.noteA}, 'Atlatl shared Note')`;
    await db.client`insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
      values (${space}, ${ids.documentA}, 'Atlatl full shared source', 'defuddle', 'a-archive'),
             (${space}, ${ids.documentB}, 'Atlatl full private source', 'defuddle', 'b-archive')`;
    await db.client`insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation) values
      (${space}, 'note', ${ids.noteA}, 'highlight', ${ids.highlightA}, 'supports'),
      (${space}, 'note', ${ids.noteA}, 'highlight', ${ids.highlightB}, 'supports'),
      (${space}, 'note', ${ids.noteB}, 'note', ${ids.noteA}, 'backlink')`;
    await db.client`insert into public.recall_cards (space_id, highlight_id, mode, front, back) values
      (${space}, ${ids.highlightA}, 'qa', 'Shared question', 'Shared answer'),
      (${space}, ${ids.highlightB}, 'qa', 'Private question', 'Private answer')`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${ids.tokenA}, ${space}, 'Project PAT', ${hash(pat)}, ${API_SCOPES}),
             (${ids.tokenB}, ${otherSpace}, 'Foreign PAT', ${hash(B)}, ${API_SCOPES})`;
    const keys = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(keys.publicKey)),
      kid: "b19",
      alg: "ES256",
    };
    ownerJwt = await new SignJWT({ role: "authenticated" })
      .setSubject(A)
      .setProtectedHeader({ alg: "ES256", kid: "b19" })
      .setExpirationTime("30m")
      .sign(keys.privateKey);
    app = createApiApp({
      spaceDb: db,
      issuerBaseUrl: issuer,
      portalBaseUrl: portal,
      jobTransport: createInMemoryJobTransport(),
      jwks: {
        jwksUrl: "https://jwks.almetia.test",
        fetchFn: async () => Response.json({ keys: [jwk] }),
      },
    });
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id in (${A}, ${B})`;
    await db.client`delete from private.oauth_clients where name = ${"B19 client " + A}`;
    await db.close();
  });

  function rest(path: string, token: string, body?: unknown, method = "POST") {
    return app.request(
      "/v1" + path,
      body === undefined
        ? { headers: auth(token) }
        : {
            method,
            headers: { ...auth(token), "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
  }

  async function createGrant(operations: readonly string[]) {
    const response = await rest("/grants", ownerJwt, {
      label: "Research access",
      projectIds: [ids.projectA],
      operations,
      credential: { kind: "pat", apiTokenId: ids.tokenA },
      expiresAt: liveExpiry(),
    });
    expect(response.status).toBe(200);
    return idOutput.parse(await response.json()).id;
  }

  test("keeps SQL privileges closed and checks Space tenancy and calendar expiry [criterion:B19-SQL-1] [control:b19-grant-sql] [prop:b19-grant-rls-isolation]", async () => {
    await expect(db.client`insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
      values (${space}, ${ids.tokenB}, 'Wrong Space', array['projects:read'], now() + interval '1 day')`).rejects.toMatchObject(
      { code: "23503" },
    );
    await expect(db.client`insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
      values (${space}, ${ids.tokenA}, 'Too far', array['projects:read'], now() + interval '366 days')`).rejects.toMatchObject(
      { code: "23514" },
    );
    const [privileges] = await db.client`select
      has_table_privilege('almetia_agent', 'public.sources', 'select') as sources_read,
      has_table_privilege('almetia_agent', 'public.projects', 'insert') as projects_insert,
      has_table_privilege('almetia_agent', 'public.learning_enrolments', 'insert') as learning_insert`;
    expect(privileges).toMatchObject({
      sources_read: false,
      projects_insert: false,
      learning_insert: false,
    });
    expect(await (await rest("/projects", pat)).json()).toMatchObject({
      projects: expect.arrayContaining(
        [
          { id: ids.projectB, name: "Project B", documentCount: 1 },
          { id: ids.projectA, name: "Project A", documentCount: 2 },
        ].map((row) => expect.objectContaining(row)),
      ),
    });
    grantId = await createGrant(baseOperations);
    await expect(db.client`insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${space}, ${grantId}, ${ids.foreignProject})`).rejects.toMatchObject(
      { code: "23503" },
    );
  });

  test("scopes IDs, counts, search, related Highlights, Notes, and Snapshots [criterion:B19-ISOLATION-1] [control:b19-source-gate] [prop:b19-source-read-gate]", async () => {
    const projectList = await rest("/projects", pat);
    expect(projectList.status).toBe(200);
    expect(await projectList.json()).toMatchObject({
      projects: [
        { id: ids.projectA, documentCount: 2, highlightCount: 1, noteCount: 1 },
      ],
    });
    expect(
      (await rest(`/projects/detail?id=${ids.projectB}`, pat)).status,
    ).toBe(404);
    expect(
      (await rest(`/documents/detail?documentId=${ids.documentB}`, pat)).status,
    ).toBe(404);
    expect(
      await (
        await rest(`/documents/detail?documentId=${ids.documentA}`, pat)
      ).json(),
    ).toMatchObject({ document: { id: ids.documentA }, snapshot: null });
    const search = z
      .object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            snippet: z.string(),
          }),
        ),
      })
      .parse(await (await rest("/library/search?query=Atlatl", pat)).json());
    expect(
      search.hits.some(
        (hit) =>
          hit.kind === "highlight" &&
          hit.id === ids.highlightA &&
          hit.snippet
            .replaceAll(/<\/?mark>/g, "")
            .includes("Atlatl shared passage"),
      ),
    ).toBe(true);
    expect(
      search.hits.every(
        ({ snippet }) => !/private|full shared source/i.test(snippet),
      ),
    ).toBe(true);
    expect(
      await (
        await rest("/library/search?query=Atlatl%20full%20shared%20source", pat)
      ).json(),
    ).toMatchObject({ hits: [] });
    expect(
      await (
        await rest(
          `/library/search?query=Atlatl&projectIds=${ids.projectB}`,
          pat,
        )
      ).json(),
    ).toMatchObject({ hits: [] });
    const related = await rest(
      `/brain/related-highlights?documentId=${ids.documentA}&query=Atlatl`,
      pat,
    );
    expect(related.status).toBe(200);
    expect(await related.json()).toMatchObject({
      related: [{ highlightId: ids.highlightA, sourceKind: null }],
    });
    const note = await rest(`/notes/detail?id=${ids.noteA}`, pat);
    expect(note.status).toBe(200);
    expect(await note.json()).toMatchObject({
      note: { id: ids.noteA },
      outgoingLinks: [{ toId: ids.highlightA }],
      backlinks: [],
    });
    expect(await (await rest("/notes", pat)).json()).toMatchObject({
      notes: [{ id: ids.noteA, outgoingLinkCount: 1, backlinkCount: 0 }],
    });
    expect((await rest(`/notes/detail?id=${ids.noteB}`, pat)).status).toBe(404);
    const preview = await rest(
      `/grants/preview?projectIds=${ids.projectA}&operations=${baseOperations.join(",")}`,
      ownerJwt,
    );
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      projectCount: 1,
      documentCount: 2,
      highlightCount: 1,
      noteCount: 1,
      recallCardCount: 1,
      snapshotsShared: false,
    });
    await db.client`update public.agent_grants set operations = array_append(operations, 'source:read') where id = ${grantId}`;
    expect(
      await (
        await rest(`/documents/detail?documentId=${ids.documentA}`, pat)
      ).json(),
    ).toMatchObject({
      snapshot: { markdownContent: "Atlatl full shared source" },
    });
    const withSourceSearch = z
      .object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            snippet: z.string(),
            matchedIn: z.array(z.string()),
          }),
        ),
      })
      .parse(
        await (
          await rest(
            "/library/search?query=Atlatl%20full%20shared%20source",
            pat,
          )
        ).json(),
      );
    expect(
      withSourceSearch.hits.some(
        (hit) =>
          hit.kind === "document" &&
          hit.id === ids.documentA &&
          hit.matchedIn.includes("body") &&
          hit.snippet
            .replaceAll(/<\/?mark>/g, "")
            .includes("Atlatl full shared source"),
      ),
    ).toBe(true);
  });

  test("keeps call audit after failure and denies a revoked grant immediately [criterion:B19-AUDIT-1] [control:b19-audit-revoke] [prop:b19-audit-revoke]", async () => {
    expect((await rest("/space/me", pat)).status).toBe(403);
    expect((await rest("/export", pat, {})).status).toBe(403);
    expect(
      (
        await rest("/projects/items", pat, {
          projectId: ids.projectA,
          items: [{ kind: "highlight", highlightId: ids.highlightB }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await rest("/projects/items", pat, {
          projectId: ids.projectB,
          items: [{ kind: "highlight", highlightId: ids.highlightA }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await rest("/projects/items", pat, {
          projectId: ids.projectA,
          items: [{ kind: "highlight", highlightId: ids.highlightA }],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rest(
          "/highlights",
          pat,
          { id: ids.highlightA, note: "Audited annotation" },
          "PATCH",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await rest(
          "/notes",
          pat,
          { id: ids.noteA, bodyMarkdown: "Atlatl audited Note" },
          "PATCH",
        )
      ).status,
    ).toBe(200);
    const audit = await rest(`/grants/events?id=${grantId}`, ownerJwt);
    expect(audit.status).toBe(200);
    const events = await audit.json();
    expect(JSON.stringify(events)).not.toContain("Atlatl shared passage");
    expect(JSON.stringify(events)).not.toContain("Atlatl audited Note");
    expect(events).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({
          kind: "call",
          door: "space.me",
          outcome: "denied",
        }),
        expect.objectContaining({
          kind: "call",
          door: "export.create",
          outcome: "denied",
        }),
        expect.objectContaining({
          kind: "call",
          door: "projects.addItems",
          outcome: "denied",
        }),
        expect.objectContaining({
          kind: "call",
          door: "projects.addItems",
          outcome: "allowed",
        }),
        expect.objectContaining({
          kind: "write",
          tableName: "highlights",
          rowId: ids.highlightA,
          targetTitle: "Atlatl Research A2",
          operation: "update",
        }),
        expect.objectContaining({
          kind: "write",
          tableName: "notes",
          rowId: ids.noteA,
          targetTitle: "Atlatl Note A",
          operation: "update",
        }),
      ]),
    });
    await db.client`update public.documents set reading_status='discarded' where id=${ids.secondDocumentA}`;
    const hidden = await rest(`/grants/events?id=${grantId}`, ownerJwt);
    expect(await hidden.json()).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({ rowId: ids.highlightA, targetTitle: null }),
        expect.objectContaining({
          rowId: ids.noteA,
          targetTitle: "Atlatl Note A",
        }),
      ]),
    });
    await db.client`update public.documents set reading_status='later' where id=${ids.secondDocumentA}`;
    await db.client`update public.spaces set plan = 'trial', trial_ends_at = now() - interval '1 hour' where id = ${space}`;
    expect(
      (
        await rest(
          "/highlights",
          pat,
          { id: ids.highlightA, note: "Should fail" },
          "PATCH",
        )
      ).status,
    ).toBe(402);
    expect((await rest("/export", ownerJwt, {})).status).toBe(200);
    expect(
      (await rest("/grants/revoke", ownerJwt, { id: grantId })).status,
    ).toBe(200);
    const denied = await rest("/projects", pat);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "grant_inactive" });
    await db.client`update public.spaces set trial_ends_at = now() + interval '1 day' where id = ${space}`;
  });

  test("negotiates MCP OAuth, binds consent atomically, and filters tools [criterion:B19-OAUTH-PARITY-1] [control:b19-oauth-parity] [prop:b19-oauth-parity]", async () => {
    const inventory = inspectDoorInventory(appRouter);
    expect(inventory.unannotated).toEqual([]);
    expect(
      inventory.exposed.every((door) => door.agentPolicy !== undefined),
    ).toBe(true);
    const unauth = await app.request("/mcp", { method: "POST" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
    );
    const redirectUri = "http://127.0.0.1:4777/callback";
    const registered = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "B19 client " + A,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const registration = z
      .object({ client_id: z.string(), redirect_uris: z.array(z.string()) })
      .parse(await registered.json());
    expect(registration.redirect_uris).toEqual([redirectUri]);
    const clientId = registration.client_id;
    const codeVerifier = "V".repeat(48);
    const password = {
      codeChallenge: createHash("sha256")
        .update(codeVerifier)
        .digest("base64url"),
      codeChallengeMethod: "S256",
    };
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      code_challenge: password.codeChallenge,
      code_challenge_method: "S256",
      state: "preserve-this-state",
    });
    const redirect = await app.request("/oauth/authorize?" + query.toString());
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe(
      portal + "/oauth/authorize?" + query.toString(),
    );
    const consent = {
      clientId,
      redirectUri,
      ...password,
      operations: ["documents:read"],
      expiresAt: liveExpiry(),
      label: "Reader",
      state: "preserve-this-state",
    };
    const authorize = (projectId: string) =>
      app.request("/oauth/authorize", {
        method: "POST",
        headers: { ...auth(ownerJwt), "content-type": "application/json" },
        body: JSON.stringify({ ...consent, projectIds: [projectId] }),
      });
    expect((await authorize(ids.foreignProject)).status).toBe(400);
    expect(
      await db.client`select id from public.agent_grants where oauth_client_id = ${clientId}`,
    ).toHaveLength(0);
    expect(
      await db.client`select code_hash from private.oauth_codes where client_id = ${clientId}`,
    ).toHaveLength(0);

    const issued = await authorize(ids.projectA);
    expect(issued.status).toBe(201);
    const { code, redirectUrl } = z
      .object({ code: z.string(), redirectUrl: z.url() })
      .parse(await issued.json());
    expect(new URL(redirectUrl).searchParams.get("state")).toBe(
      "preserve-this-state",
    );
    const exchange = (verifier: string) =>
      app.request("/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
          resource: issuer + "/mcp",
        }),
      });
    expect((await exchange("X".repeat(48))).status).toBe(400);
    const oauth = await exchange(codeVerifier);
    expect(oauth.status).toBe(200);
    const { access_token: token } = z
      .object({ access_token: z.string() })
      .parse(await oauth.json());
    expect((await exchange(codeVerifier)).status).toBe(400);
    expect(await (await rest("/documents", token)).json()).toMatchObject({
      documents: expect.arrayContaining([
        expect.objectContaining({ id: ids.documentA }),
      ]),
    });
    expect(
      (await rest(`/documents/detail?documentId=${ids.documentB}`, token))
        .status,
    ).toBe(404);
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, ...auth(token) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(200);
    const tools = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(await response.json());
    expect(tools.result.tools.map(({ name }) => name).sort()).toEqual([
      "documents_get",
      "documents_list",
      "library_search",
    ]);
    expect((await authorize(ids.foreignProject)).status).toBe(400);
    expect((await rest("/documents", token)).status).toBe(200);
  });

  test("excludes unread none Documents from agent daily review and recall even without documents:read", async () => {
    const unreadDocId = randomUUID();
    const unreadHighlightId = randomUUID();
    const unreadCardId = randomUUID();
    const inheritedHighlightId = randomUUID();
    const inheritedCardId = randomUUID();
    const recallTokenId = randomUUID();
    const recallPat = `alm_pat_${randomUUID()}`;
    await db.client`insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${unreadDocId}, ${space}, 'web', 'Unread Inbox Draft', 'inbox', 'none')`;
    await db.client`insert into public.project_items (space_id, project_id, document_id)
      values (${space}, ${ids.projectA}, ${unreadDocId})`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, content_hash) values
      (${unreadHighlightId}, ${space}, ${unreadDocId}, 'Unread passage never due', 'b19-unread-none'),
      (${inheritedHighlightId}, ${space}, ${ids.documentA}, 'Inherited passage without direct membership', 'b19-inherited-doc-only')`;
    await db.client`insert into public.learning_enrolments (space_id, highlight_id, status)
      values (${space}, ${ids.highlightA}, 'active'), (${space}, ${unreadHighlightId}, 'active'), (${space}, ${inheritedHighlightId}, 'active')
      on conflict do nothing`;
    await db.client`insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at) values
      (${unreadCardId}, ${space}, ${unreadHighlightId}, 'qa', 'Unread question', 'Unread answer', now() - interval '1 hour'),
      (${inheritedCardId}, ${space}, ${inheritedHighlightId}, 'qa', 'Inherited question', 'Inherited answer', now() - interval '1 hour')`;
    await db.client`update public.recall_cards set due_at = now() - interval '1 hour' where space_id = ${space} and highlight_id = ${ids.highlightA}`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${recallTokenId}, ${space}, 'Recall Only PAT', ${hash(recallPat)}, array['recall:read', 'highlights:read'])`;
    const createdGrant = await rest("/grants", ownerJwt, {
      label: "Recall without documents:read",
      projectIds: [ids.projectA],
      operations: ["recall:read", "highlights:read"],
      credential: { kind: "pat", apiTokenId: recallTokenId },
      expiresAt: liveExpiry(),
    });
    expect(createdGrant.status).toBe(200);

    try {
      const dailySchema = z.object({
        recall: z.array(
          z.object({
            cardId: z.string(),
            documentId: z.string().nullable(),
            documentTitle: z.string().nullable(),
            subject: z.object({
              kind: z.string(),
              highlightId: z.string().optional(),
            }),
          }),
        ),
        rediscover: z.array(
          z.object({
            subject: z.object({
              kind: z.string(),
              highlightId: z.string().optional(),
            }),
          }),
        ),
        reflect: z.array(
          z.object({
            subject: z.object({
              kind: z.string(),
              highlightId: z.string().optional(),
            }),
          }),
        ),
      });
      const recallQueueSchema = z.object({
        cards: z.array(
          z.object({
            id: z.string(),
            highlightId: z.string().nullable(),
          }),
        ),
      });

      const ownerDaily = dailySchema.parse(
        await (await rest("/review/daily", ownerJwt)).json(),
      );
      expect(ownerDaily.recall.map((item) => item.cardId)).not.toContain(
        unreadCardId,
      );

      const agentDailyRes = await rest("/review/daily", recallPat);
      expect(agentDailyRes.status).toBe(200);
      const agentDaily = dailySchema.parse(await agentDailyRes.json());
      expect(
        agentDaily.recall.some(
          (item) =>
            item.subject.kind === "highlight" &&
            item.subject.highlightId === ids.highlightA &&
            item.documentTitle === null,
        ),
      ).toBe(true);
      expect(agentDaily.recall.map((item) => item.cardId)).not.toContain(
        unreadCardId,
      );
      expect(
        agentDaily.rediscover.map((item) => item.subject.highlightId),
      ).not.toContain(unreadHighlightId);
      expect(
        agentDaily.reflect.map((item) => item.subject.highlightId),
      ).not.toContain(unreadHighlightId);

      await db.client`update private.api_tokens set scopes = array['projects:read', 'recall:read', 'highlights:read'] where id = ${recallTokenId}`;
      await db.client`update public.agent_grants set operations = array['projects:read', 'recall:read', 'highlights:read'] where api_token_id = ${recallTokenId}`;
      const projectFilteredRes = await rest(
        `/review/daily?projectId=${ids.projectA}`,
        recallPat,
      );
      expect(projectFilteredRes.status).toBe(200);
      const projectFiltered = dailySchema.parse(
        await projectFilteredRes.json(),
      );
      expect(
        projectFiltered.recall.some(
          (item) =>
            item.cardId === inheritedCardId &&
            item.subject.kind === "highlight" &&
            item.subject.highlightId === inheritedHighlightId &&
            item.documentTitle === null,
        ),
      ).toBe(true);
      expect(projectFiltered.recall.map((item) => item.cardId)).not.toContain(
        unreadCardId,
      );

      const enrolmentsSchema = z.object({
        enrolments: z.array(z.object({ highlightId: z.string().nullable() })),
      });
      const projectEnrolmentsRes = await rest(
        `/learning/enrolments?projectId=${ids.projectA}`,
        recallPat,
      );
      expect(projectEnrolmentsRes.status).toBe(200);
      expect(
        enrolmentsSchema
          .parse(await projectEnrolmentsRes.json())
          .enrolments.map((row) => row.highlightId),
      ).toContain(inheritedHighlightId);

      await db.client`update private.api_tokens set scopes = array['projects:read', 'recall:read'] where id = ${recallTokenId}`;
      await db.client`update public.agent_grants set operations = array['projects:read', 'recall:read'] where api_token_id = ${recallTokenId}`;
      const recallOnlyEnrolmentsRes = await rest(
        `/learning/enrolments?projectId=${ids.projectA}`,
        recallPat,
      );
      expect(recallOnlyEnrolmentsRes.status).toBe(200);
      expect(
        enrolmentsSchema
          .parse(await recallOnlyEnrolmentsRes.json())
          .enrolments.map((row) => row.highlightId),
      ).toContain(inheritedHighlightId);

      const recallOnlyProjectReviewRes = await rest(
        `/review/daily?projectId=${ids.projectA}`,
        recallPat,
      );
      expect(recallOnlyProjectReviewRes.status).toBe(200);
      const recallOnlyProjectReview = dailySchema.parse(
        await recallOnlyProjectReviewRes.json(),
      );
      expect(
        recallOnlyProjectReview.recall.some(
          (item) =>
            item.cardId === inheritedCardId &&
            item.subject.kind === "highlight" &&
            item.subject.highlightId === inheritedHighlightId &&
            item.documentTitle === null,
        ),
      ).toBe(true);
      expect(
        recallOnlyProjectReview.recall.map((item) => item.cardId),
      ).not.toContain(unreadCardId);
      expect(recallOnlyProjectReview.rediscover).toEqual([]);
      expect(recallOnlyProjectReview.reflect).toEqual([]);

      await db.client`update private.api_tokens set scopes = array['recall:read'] where id = ${recallTokenId}`;
      await db.client`update public.agent_grants set operations = array['recall:read'] where api_token_id = ${recallTokenId}`;
      const recallOnlyReviewRes = await rest("/review/daily", recallPat);
      expect(recallOnlyReviewRes.status).toBe(200);
      const recallOnlyReview = dailySchema.parse(
        await recallOnlyReviewRes.json(),
      );
      expect(
        recallOnlyReview.recall.some(
          (item) =>
            item.cardId === inheritedCardId &&
            item.subject.kind === "highlight" &&
            item.subject.highlightId === inheritedHighlightId &&
            item.documentTitle === null,
        ),
      ).toBe(true);
      expect(recallOnlyReview.recall.map((item) => item.cardId)).not.toContain(
        unreadCardId,
      );
      expect(recallOnlyReview.rediscover).toEqual([]);
      expect(recallOnlyReview.reflect).toEqual([]);

      const agentQueueRes = await rest("/recall/daily", recallPat);
      expect(agentQueueRes.status).toBe(200);
      const agentQueue = recallQueueSchema.parse(await agentQueueRes.json());
      expect(agentQueue.cards.map((card) => card.highlightId)).toContain(
        ids.highlightA,
      );
      expect(agentQueue.cards.map((card) => card.id)).not.toContain(
        unreadCardId,
      );
    } finally {
      await db.client`delete from public.recall_cards where id in (${unreadCardId}, ${inheritedCardId})`;
      await db.client`delete from public.learning_enrolments where highlight_id in (${unreadHighlightId}, ${inheritedHighlightId})`;
      await db.client`delete from public.highlights where id in (${unreadHighlightId}, ${inheritedHighlightId})`;
      await db.client`delete from public.project_items where document_id = ${unreadDocId}`;
      await db.client`delete from public.documents where id = ${unreadDocId}`;
      await db.client`delete from public.agent_grants where api_token_id = ${recallTokenId}`;
      await db.client`delete from private.api_tokens where id = ${recallTokenId}`;
    }
  });

  test("regenerates Note and Highlight chunk embeddings after agent content edits", async () => {
    const embedTokenId = randomUUID();
    const embedPat = `alm_pat_${randomUUID()}`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${embedTokenId}, ${space}, 'Embed Write PAT', ${hash(embedPat)}, array['documents:read', 'brain:read', 'brain:write', 'highlights:read', 'highlights:write'])`;
    const created = await rest("/grants", ownerJwt, {
      label: "Agent edit embeddings",
      projectIds: [ids.projectA],
      operations: ["documents:read", "brain:write", "highlights:write"],
      credential: { kind: "pat", apiTokenId: embedTokenId },
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);

    try {
      const staleVector = `[${Array.from({ length: 1536 }, () => 0.01).join(",")}]`;
      await db.client`
        update public.chunks
        set embedding = ${staleVector}::extensions.vector(1536)
        where space_id = ${space}
          and deleted_at is null
          and (note_id = ${ids.noteA} or highlight_id = ${ids.highlightA})
      `;

      const patchNote = await rest(
        "/notes",
        embedPat,
        {
          id: ids.noteA,
          title: "Atlatl Note A",
          bodyMarkdown: "Agent refreshed evergreen body",
        },
        "PATCH",
      );
      expect(patchNote.status).toBe(200);

      const patchHighlight = await rest(
        "/highlights",
        embedPat,
        {
          id: ids.highlightA,
          note: "Agent refreshed highlight annotation",
        },
        "PATCH",
      );
      expect(patchHighlight.status).toBe(200);

      const rows = await db.client<
        {
          note_id: string | null;
          highlight_id: string | null;
          content: string;
          has_embedding: boolean;
          matches_stale: boolean;
        }[]
      >`
        select
          note_id,
          highlight_id,
          content,
          (embedding is not null) as has_embedding,
          (embedding = ${staleVector}::extensions.vector(1536)) as matches_stale
        from public.chunks
        where space_id = ${space}
          and deleted_at is null
          and (note_id = ${ids.noteA} or highlight_id = ${ids.highlightA})
      `;
      const noteChunk = rows.find((row) => row.note_id === ids.noteA);
      const highlightChunk = rows.find(
        (row) => row.highlight_id === ids.highlightA,
      );
      expect(noteChunk).toMatchObject({
        content: "Atlatl Note A\n\nAgent refreshed evergreen body",
        has_embedding: true,
        matches_stale: false,
      });
      expect(highlightChunk).toMatchObject({
        content:
          "Atlatl shared passage\n\nNote: Agent refreshed highlight annotation",
        has_embedding: true,
        matches_stale: false,
      });

      const searchSchema = z.object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            sources: z.array(z.string()),
          }),
        ),
      });
      const noteQuery = encodeURIComponent(
        "Atlatl Note A\n\nAgent refreshed evergreen body",
      );
      const highlightQuery = encodeURIComponent(
        "Atlatl shared passage\n\nNote: Agent refreshed highlight annotation",
      );
      for (const token of [ownerJwt, embedPat]) {
        const noteSearch = searchSchema.parse(
          await (
            await rest(`/library/search?query=${noteQuery}`, token)
          ).json(),
        );
        expect(
          noteSearch.hits.some(
            (hit) =>
              hit.kind === "note" &&
              hit.id === ids.noteA &&
              hit.sources.includes("vector"),
          ),
        ).toBe(true);
        const highlightSearch = searchSchema.parse(
          await (
            await rest(`/library/search?query=${highlightQuery}`, token)
          ).json(),
        );
        expect(
          highlightSearch.hits.some(
            (hit) =>
              hit.kind === "highlight" &&
              hit.id === ids.highlightA &&
              hit.sources.includes("vector"),
          ),
        ).toBe(true);
      }
    } finally {
      await db.client`delete from public.agent_grants where api_token_id = ${embedTokenId}`;
      await db.client`delete from private.api_tokens where id = ${embedTokenId}`;
    }
  });

  test("searches directly shared Highlights and Highlights without documents:read while hiding unshared parent metadata", async () => {
    const unsharedDocId = randomUUID();
    const discardedDocId = randomUUID();
    const directHighlightId = randomUUID();
    const discardedHighlightId = randomUUID();
    const searchTokenId = randomUUID();
    const searchPat = `alm_pat_${randomUUID()}`;

    await db.client`insert into public.documents (id, space_id, kind, title, reading_status, brain_status) values
      (${unsharedDocId}, ${space}, 'web', 'Unshared Parent Title', 'later', 'evergreen'),
      (${discardedDocId}, ${space}, 'web', 'Discarded Parent Title', 'discarded', 'none')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, content_hash) values
      (${directHighlightId}, ${space}, ${unsharedDocId}, 'DirectSharedHighlightToken passage', 'b19-direct-shared'),
      (${discardedHighlightId}, ${space}, ${discardedDocId}, 'DiscardedDirectHighlightToken passage', 'b19-direct-discarded')`;
    await db.client`insert into public.project_items (space_id, project_id, highlight_id) values
      (${space}, ${ids.projectA}, ${directHighlightId}),
      (${space}, ${ids.projectA}, ${discardedHighlightId})`;
    await db.client`insert into public.chunks (space_id, document_id, highlight_id, content) values
      (${space}, ${unsharedDocId}, ${directHighlightId}, 'DirectSharedHighlightToken passage'),
      (${space}, ${discardedDocId}, ${discardedHighlightId}, 'DiscardedDirectHighlightToken passage')`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${searchTokenId}, ${space}, 'Brain No Docs PAT', ${hash(searchPat)}, array['brain:read', 'highlights:read'])`;
    const created = await rest("/grants", ownerJwt, {
      label: "Search without documents:read",
      projectIds: [ids.projectA],
      operations: ["brain:read", "highlights:read"],
      credential: { kind: "pat", apiTokenId: searchTokenId },
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);

    try {
      const searchSchema = z.object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            title: z.string().nullable(),
            snippet: z.string(),
          }),
        ),
      });
      for (const extra of ["&brainStatuses=evergreen", ""] as const) {
        const directRes = await rest(
          `/library/search?query=DirectSharedHighlightToken${extra}`,
          searchPat,
        );
        expect(directRes.status).toBe(200);
        const directParsed = searchSchema.parse(await directRes.json());
        expect(directParsed.hits).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "highlight",
              id: directHighlightId,
              title: null,
            }),
          ]),
        );
      }

      const inheritedRes = await rest(
        "/library/search?query=Atlatl&brainStatuses=evergreen",
        searchPat,
      );
      expect(inheritedRes.status).toBe(200);
      const inheritedParsed = searchSchema.parse(await inheritedRes.json());
      expect(inheritedParsed.hits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "highlight",
            id: ids.highlightA,
            title: null,
          }),
        ]),
      );

      const discardedRes = await rest(
        "/library/search?query=DiscardedDirectHighlightToken",
        searchPat,
      );
      expect(discardedRes.status).toBe(200);
      expect(
        searchSchema.parse(await discardedRes.json()).hits.map((hit) => hit.id),
      ).toContain(discardedHighlightId);

      await db.client`update private.api_tokens set scopes = array['brain:read'] where id = ${searchTokenId}`;
      await db.client`update public.agent_grants set operations = array['brain:read'] where api_token_id = ${searchTokenId}`;
      for (const extra of ["&brainStatuses=evergreen", ""] as const) {
        const brainOnlyRes = await rest(
          `/library/search?query=DirectSharedHighlightToken${extra}`,
          searchPat,
        );
        expect(brainOnlyRes.status).toBe(200);
        expect(searchSchema.parse(await brainOnlyRes.json()).hits).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "highlight",
              id: directHighlightId,
              title: null,
            }),
          ]),
        );
      }

      await db.client`insert into public.project_items (space_id, project_id, document_id)
        values (${space}, ${ids.projectA}, ${discardedDocId})`;
      await db.client`insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
        values (${space}, ${discardedDocId}, 'DiscardedDocSourceToken passage', 'test', 'b19-discarded-source-snap')`;
      await db.client`insert into public.chunks (space_id, document_id, highlight_id, note_id, content)
        values (${space}, ${discardedDocId}, null, null, 'DiscardedDocSourceToken passage')`;
      await db.client`update private.api_tokens set scopes = array['brain:read', 'source:read'] where id = ${searchTokenId}`;
      await db.client`update public.agent_grants set operations = array['brain:read', 'source:read'] where api_token_id = ${searchTokenId}`;
      for (const extra of ["&brainStatuses=evergreen", ""] as const) {
        const sourceRes = await rest(
          `/library/search?query=Atlatl%20full%20shared%20source${extra}`,
          searchPat,
        );
        expect(sourceRes.status).toBe(200);
        const sourceParsed = searchSchema.parse(await sourceRes.json());
        expect(
          sourceParsed.hits.some(
            (hit) =>
              hit.kind === "document" &&
              hit.id === ids.documentA &&
              hit.title === null &&
              hit.snippet
                .replaceAll(/<\/?mark>/g, "")
                .includes("Atlatl full shared source"),
          ),
        ).toBe(true);
      }
      const discardedSourceRes = await rest(
        "/library/search?query=DiscardedDocSourceToken",
        searchPat,
      );
      expect(discardedSourceRes.status).toBe(200);
      expect(
        searchSchema
          .parse(await discardedSourceRes.json())
          .hits.map((hit) => hit.id),
      ).not.toContain(discardedDocId);
    } finally {
      await db.client`delete from public.chunks where highlight_id in (${directHighlightId}, ${discardedHighlightId}) or document_id = ${discardedDocId}`;
      await db.client`delete from public.project_items where highlight_id in (${directHighlightId}, ${discardedHighlightId}) or document_id = ${discardedDocId}`;
      await db.client`delete from public.highlights where id in (${directHighlightId}, ${discardedHighlightId})`;
      await db.client`delete from public.documents where id in (${unsharedDocId}, ${discardedDocId})`;
      await db.client`delete from public.agent_grants where api_token_id = ${searchTokenId}`;
      await db.client`delete from private.api_tokens where id = ${searchTokenId}`;
    }
  });

  test("suppresses learning-paused Project subjects in agent review and recall without projects:read", async () => {
    const pausedProjectId = randomUUID();
    const pausedDocId = randomUUID();
    const pausedHighlightId = randomUUID();
    const pausedCardId = randomUUID();
    const pauseTokenId = randomUUID();
    const pausePat = `alm_pat_${randomUUID()}`;

    await db.client`insert into public.projects (id, space_id, name, learning_paused)
      values (${pausedProjectId}, ${space}, 'Paused Project', true)`;
    await db.client`insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${pausedDocId}, ${space}, 'web', 'Paused Project Doc', 'later', 'evergreen')`;
    await db.client`insert into public.project_items (space_id, project_id, document_id)
      values (${space}, ${pausedProjectId}, ${pausedDocId})`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, content_hash)
      values (${pausedHighlightId}, ${space}, ${pausedDocId}, 'Paused passage suppressed', 'b19-paused-only')`;
    await db.client`insert into public.learning_enrolments (space_id, highlight_id, status)
      values (${space}, ${pausedHighlightId}, 'active')`;
    await db.client`insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at)
      values (${pausedCardId}, ${space}, ${pausedHighlightId}, 'qa', 'Paused question', 'Paused answer', now() - interval '1 hour')`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${pauseTokenId}, ${space}, 'Pause No Projects PAT', ${hash(pausePat)}, array['recall:read', 'highlights:read'])`;
    const created = await rest("/grants", ownerJwt, {
      label: "Recall without projects:read",
      projectIds: [pausedProjectId],
      operations: ["recall:read", "highlights:read"],
      credential: { kind: "pat", apiTokenId: pauseTokenId },
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);

    try {
      const dailySchema = z.object({
        recall: z.array(z.object({ cardId: z.string() })),
        rediscover: z.array(
          z.object({
            subject: z.object({ highlightId: z.string().optional() }),
          }),
        ),
        reflect: z.array(
          z.object({
            subject: z.object({ highlightId: z.string().optional() }),
          }),
        ),
      });
      const queueSchema = z.object({
        cards: z.array(z.object({ id: z.string() })),
      });

      const ownerDaily = dailySchema.parse(
        await (await rest("/review/daily", ownerJwt)).json(),
      );
      expect(ownerDaily.recall.map((item) => item.cardId)).not.toContain(
        pausedCardId,
      );

      const agentDailyRes = await rest("/review/daily", pausePat);
      expect(agentDailyRes.status).toBe(200);
      const agentDaily = dailySchema.parse(await agentDailyRes.json());
      expect(agentDaily.recall.map((item) => item.cardId)).not.toContain(
        pausedCardId,
      );
      expect(
        agentDaily.rediscover.map((item) => item.subject.highlightId),
      ).not.toContain(pausedHighlightId);
      expect(
        agentDaily.reflect.map((item) => item.subject.highlightId),
      ).not.toContain(pausedHighlightId);

      const agentQueueRes = await rest("/recall/daily", pausePat);
      expect(agentQueueRes.status).toBe(200);
      const agentQueue = queueSchema.parse(await agentQueueRes.json());
      expect(agentQueue.cards.map((card) => card.id)).not.toContain(
        pausedCardId,
      );

      await db.client`insert into public.project_items (space_id, project_id, highlight_id)
        values (${space}, ${ids.projectA}, ${pausedHighlightId})`;
      const resumedDaily = dailySchema.parse(
        await (await rest("/review/daily", pausePat)).json(),
      );
      expect(resumedDaily.recall.map((item) => item.cardId)).toContain(
        pausedCardId,
      );
      const resumedQueue = queueSchema.parse(
        await (await rest("/recall/daily", pausePat)).json(),
      );
      expect(resumedQueue.cards.map((card) => card.id)).toContain(pausedCardId);
    } finally {
      await db.client`delete from public.recall_cards where id = ${pausedCardId}`;
      await db.client`delete from public.learning_enrolments where highlight_id = ${pausedHighlightId}`;
      await db.client`delete from public.project_items where highlight_id = ${pausedHighlightId} or document_id = ${pausedDocId}`;
      await db.client`delete from public.highlights where id = ${pausedHighlightId}`;
      await db.client`delete from public.documents where id = ${pausedDocId}`;
      await db.client`delete from public.agent_grants where api_token_id = ${pauseTokenId}`;
      await db.client`delete from public.projects where id = ${pausedProjectId}`;
      await db.client`delete from private.api_tokens where id = ${pauseTokenId}`;
    }
  });

  test("preserves inherited Highlights in agent Project detail and list counts without documents:read", async () => {
    const projectTokenId = randomUUID();
    const projectPat = `alm_pat_${randomUUID()}`;
    const inheritedOnlyHighlightId = randomUUID();
    await db.client`insert into public.highlights (id, space_id, document_id, text, content_hash)
      values (${inheritedOnlyHighlightId}, ${space}, ${ids.documentA}, 'Inherited without documents read', 'b19-project-detail-inherited')`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${projectTokenId}, ${space}, 'Project Highlights PAT', ${hash(projectPat)}, array['projects:read', 'highlights:read'])`;
    const created = await rest("/grants", ownerJwt, {
      label: "Projects and Highlights without documents:read",
      projectIds: [ids.projectA],
      operations: ["projects:read", "highlights:read"],
      credential: { kind: "pat", apiTokenId: projectTokenId },
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);

    try {
      const detailSchema = z.object({
        project: z.object({
          id: z.string(),
          documentCount: z.number().int(),
          highlightCount: z.number().int(),
        }),
        documents: z.array(z.object({ id: z.string() })),
        highlights: z.array(
          z.object({
            id: z.string(),
            documentId: z.null(),
            documentTitle: z.string().nullable(),
            membership: HighlightProjectMembershipSchema,
          }),
        ),
      });
      const listSchema = z.object({
        projects: z.array(
          z.object({
            id: z.string(),
            documentCount: z.number().int(),
            highlightCount: z.number().int(),
          }),
        ),
      });

      const detailRes = await rest(
        `/projects/detail?id=${ids.projectA}`,
        projectPat,
      );
      expect(detailRes.status).toBe(200);
      const detail = detailSchema.parse(await detailRes.json());
      expect(detail.documents).toEqual([]);
      expect(detail.project.documentCount).toBe(0);
      expect(detail.project.highlightCount).toBe(2);
      expect(detail.highlights).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: inheritedOnlyHighlightId,
            documentTitle: null,
            membership: "inherited",
          }),
          expect.objectContaining({
            id: ids.highlightA,
            documentTitle: null,
          }),
        ]),
      );

      const listRes = await rest("/projects", projectPat);
      expect(listRes.status).toBe(200);
      expect(listSchema.parse(await listRes.json()).projects).toEqual([
        expect.objectContaining({
          id: ids.projectA,
          documentCount: 0,
          highlightCount: 2,
        }),
      ]);
    } finally {
      await db.client`delete from public.highlights where id = ${inheritedOnlyHighlightId}`;
      await db.client`delete from public.agent_grants where api_token_id = ${projectTokenId}`;
      await db.client`delete from private.api_tokens where id = ${projectTokenId}`;
    }
  });

  test("mounts Settings and OAuth consent over tRPC using the shared controls [criterion:B19-UI-1] [control:b19-portal-grants]", async () => {
    const result = Bun.spawnSync(
      [
        "bun",
        "test",
        "apps/app/src/test/agent-grants.test.tsx",
        "tooling/ui-controls.test.ts",
      ],
      {
        cwd: new URL("../../..", import.meta.url).pathname,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect({
      status: result.exitCode,
      errors: result.exitCode === 0 ? "" : result.stderr.toString(),
    }).toEqual({ status: 0, errors: "" });
  });

  test("Custom grants list only tools with a readable target [control:custom-tools]", async () => {
    const tokenId = randomUUID();
    const token = `alm_pat_${tokenId}`;
    const operations = ["projects:write", "brain:read", "documents:read"];
    await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values(${tokenId},${space},'Tools',${hash(token)},${operations})`;
    const created = await rest("/grants", ownerJwt, {
      scopeKind: "entire_library",
      operations,
      credential: { kind: "pat", apiTokenId: tokenId },
      label: "Custom",
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);
    async function tools(scopes: string[]) {
      await db.client`update private.api_tokens set scopes=${scopes} where id=${tokenId}`;
      const response = await app.request("/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, ...auth(token) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(200);
      return z
        .object({
          result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        })
        .parse(await response.json())
        .result.tools.map(({ name }) => name);
    }
    expect(await tools(operations)).toEqual(
      expect.arrayContaining([
        "brain_related_highlights",
        "projects_add_items",
        "projects_suggest_for_item",
      ]),
    );
    const notes = await tools(["brain:read", "projects:write"]);
    expect(notes).toContain("projects_add_items");
    expect(notes).toContain("notes_get");
    expect(notes).not.toContain("brain_related_highlights");
    expect(notes).not.toContain("projects_suggest_for_item");
    expect(
      (
        await rest(
          `/brain/related-highlights?documentId=${ids.documentA}`,
          token,
        )
      ).status,
    ).toBe(403);
    expect((await tools(["projects:write"])).sort()).toEqual([
      "projects_get",
      "projects_list",
    ]);
  });

  test("Highlight edits retain only visible source context before and after conversion [control:edit-source-mask]", async () => {
    const document = randomUUID();
    const passage = randomUUID();
    const project = randomUUID();
    const anchor = {
      snapshotId: randomUUID(),
      exact: "Shared excerpt",
      prefix: "Nearby text",
      suffix: "More source",
      startOffset: 11,
      endOffset: 25,
    };
    await db.client`insert into public.projects(id,space_id,name) values(${project},${space},'Editorial')`;
    await db.client`insert into public.documents(id,space_id,kind,title) values(${document},${space},'web','Original')`;
    await db.client`insert into public.highlights(id,space_id,document_id,text,content_hash,anchor)
      values(${passage},${space},${document},${anchor.exact},${passage},${JSON.stringify(anchor)}::jsonb)`;
    await db.client`insert into public.project_items(space_id,project_id,highlight_id) values(${space},${project},${passage})`;
    const tokenId = randomUUID();
    const token = `alm_pat_${tokenId}`;
    const rights = ["documents:read", "highlights:read", "highlights:write"];
    const operations = [...rights, "source:read"];
    await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values(${tokenId},${space},'Editor',${hash(token)},${operations})`;
    const created = await rest("/grants", ownerJwt, {
      scopeKind: "selected_projects",
      projectIds: [project],
      operations,
      credential: { kind: "pat", apiTokenId: tokenId },
      label: "Editorial",
      expiresAt: liveExpiry(),
    });
    expect(created.status).toBe(200);
    const edit = async (isFavorite: boolean) => {
      const response = await rest(
        "/highlights",
        token,
        { id: passage, isFavorite },
        "PATCH",
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const hidden = {
      highlight: {
        id: passage,
        documentId: null,
        convertedFromDocumentId: null,
        anchor: null,
      },
    };
    expect(await edit(true)).toMatchObject(hidden);
    await db.client`insert into public.project_items(space_id,project_id,document_id) values(${space},${project},${document})`;
    expect(await edit(false)).toMatchObject({
      highlight: { documentId: document, anchor },
    });
    await db.client`update private.api_tokens set scopes=${rights} where id=${tokenId}`;
    expect(await edit(true)).toMatchObject({
      highlight: {
        documentId: document,
        anchor: { ...anchor, prefix: "", suffix: "" },
      },
    });
    expect(
      (await rest("/documents", ownerJwt, { documentId: document }, "DELETE"))
        .status,
    ).toBe(200);
    expect(await edit(false)).toMatchObject(hidden);
  });

  test("converting a Document keeps direct membership and removes inherited access [control:grant-conversion]", async () => {
    const document = randomUUID();
    const direct = randomUUID();
    const inherited = randomUUID();
    const project = randomUUID();
    const allId = randomUUID();
    const selectedId = randomUUID();
    const all = `alm_pat_${allId}`;
    const selected = `alm_pat_${selectedId}`;
    const operations = ["projects:read", "documents:read", "highlights:read"];
    const list = async (token: string) => {
      const response = await rest("/highlights?limit=50", token);
      expect(response.status).toBe(200);
      const rows = z
        .object({
          highlights: z.array(
            z.object({
              id: z.uuid(),
              convertedFromDocumentId: z.uuid().nullable(),
              citation: z.object({
                documentId: z.uuid().nullable(),
                projectIds: z.array(z.uuid()),
              }),
            }),
          ),
        })
        .parse(await response.json());
      return rows.highlights.filter(
        (item) => item.id === direct || item.id === inherited,
      );
    };
    await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes) values
        (${allId},${space},'Personal',${hash(all)},${operations}),
        (${selectedId},${space},'Project',${hash(selected)},${operations})`;
    await db.client`insert into public.projects(id,space_id,name) values(${project},${space},'Passage research')`;
    await db.client`insert into public.documents(id,space_id,kind,title) values(${document},${space},'web','Keep the passages')`;
    await db.client`insert into public.highlights(id,space_id,document_id,text,content_hash) values
        (${direct},${space},${document},'Direct membership',${direct}),
        (${inherited},${space},${document},'Inherited membership',${inherited})`;
    await db.client`insert into public.project_items(space_id,project_id,document_id,highlight_id) values
        (${space},${project},${document},null),(${space},${project},null,${direct})`;
    for (const [apiTokenId, content] of [
      [allId, { scopeKind: "entire_library" }],
      [selectedId, { scopeKind: "selected_projects", projectIds: [project] }],
    ] as const) {
      const created = await rest("/grants", ownerJwt, {
        ...content,
        operations,
        credential: { kind: "pat", apiTokenId },
        label: "Passages",
        expiresAt: liveExpiry(),
      });
      expect(created.status).toBe(200);
    }
    const both = [direct, inherited].sort();
    for (const token of [all, selected])
      expect((await list(token)).map((item) => item.id).sort()).toEqual(both);
    expect(
      (await rest("/documents", ownerJwt, { documentId: document }, "DELETE"))
        .status,
    ).toBe(200);
    expect((await list(all)).map((item) => item.id).sort()).toEqual(both);
    expect(await list(selected)).toEqual([
      {
        id: direct,
        convertedFromDocumentId: null,
        citation: { documentId: null, projectIds: [project] },
      },
    ]);
  });

  test("REST describes both consent choices and previews the live credential [control:rest-consent]", async () => {
    const tokenId = randomUUID();
    await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values(${tokenId},${space},'Limited',${hash(tokenId)},array['documents:read'])`;
    const schema = await rest("/openapi.json", ownerJwt);
    expect(await schema.json()).toMatchObject({
      paths: {
        "/grants/preview": {
          get: {
            parameters: expect.arrayContaining([
              expect.objectContaining({ name: "scopeKind" }),
              expect.objectContaining({
                name: "projectIds",
                required: false,
                explode: true,
              }),
              expect.objectContaining({
                name: "operations",
                required: true,
                explode: true,
              }),
              expect.objectContaining({
                name: "credential",
                content: expect.objectContaining({
                  "application/json": expect.any(Object),
                }),
              }),
            ]),
          },
        },
      },
    });
    const params = new URLSearchParams({
      scopeKind: "entire_library",
      operations: "documents:read,highlights:read",
      credential: JSON.stringify({ kind: "pat", apiTokenId: tokenId }),
      expiresAt: liveExpiry(),
    });
    params.append("operations", "source:read");
    const preview = () =>
      rest("/grants/preview?" + params.toString(), ownerJwt);
    const response = await preview();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      operations: ["documents:read"],
      snapshotsShared: false,
      highlightCount: 0,
      previewKey: expect.any(String),
    });
    params.set("projectIds", ids.projectA);
    expect((await preview()).status).toBe(400);
    params.delete("projectIds");
    params.set("credential", "{");
    expect((await preview()).status).toBe(400);
  });

  test("the fiftieth Project can be shared and the last removal denies reads [control:grant-boundaries]", async () => {
    const tokenId = randomUUID();
    const token = `alm_pat_${tokenId}`;
    const projectIds = Array.from({ length: 101 }, () => randomUUID());
    const operations = ["projects:read"];
    await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values(${tokenId},${space},'Selections',${hash(token)},${operations})`;
    await db.client`insert into public.projects(space_id,id,name)
      select ${space},p,p::text from unnest(${projectIds}::uuid[]) p`;
    const page = async (offset: number) => {
      const result = await rest(
        `/projects?limit=100&offset=${offset}`,
        ownerJwt,
      );
      expect(result.status).toBe(200);
      return z
        .object({
          projects: z.array(idOutput),
          nextOffset: z.number().nullable(),
        })
        .parse(await result.json());
    };
    const first = await page(0);
    expect(first.nextOffset).toBe(100);
    const last = await page(100);
    expect(last.nextOffset).toBeNull();
    const allProjects = [...first.projects, ...last.projects].map(
      (item) => item.id,
    );
    expect(new Set(allProjects).size).toBe(allProjects.length);
    expect(allProjects).toEqual(expect.arrayContaining(projectIds));
    const create = (items: string[]) =>
      rest("/grants", ownerJwt, {
        scopeKind: "selected_projects",
        projectIds: items,
        operations,
        credential: { kind: "pat", apiTokenId: tokenId },
        label: "Selected",
        expiresAt: liveExpiry(),
      });
    expect((await create([])).status).toBe(400);
    expect((await create(projectIds.slice(0, 51))).status).toBe(400);
    const allowed = projectIds.slice(0, 50);
    const saved = await create(allowed);
    expect(saved.status).toBe(200);
    const grant = idOutput.parse(await saved.json());
    const visible = async () => {
      const res = await rest("/projects?limit=50", token);
      expect(res.status).toBe(200);
      return z
        .object({ projects: z.array(idOutput) })
        .parse(await res.json())
        .projects.map((p) => p.id)
        .sort();
    };
    expect(await visible()).toEqual(allowed.sort());
    await db.client`delete from public.agent_grant_projects where grant_id=${grant.id}`;
    expect(await visible()).toEqual([]);
  });
});
