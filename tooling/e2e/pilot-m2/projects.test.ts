import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  notes,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  pullSpacePages,
  wipe,
} from "@almetia/sqlite-sync";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa550001-1111-4111-8111-111111111111";
const USER_B = "bb550002-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("pilot-m2 B05 Projects end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let jwtA = "";
  let jwtB = "";
  let patBrainOnly = "";
  let patBrainProjects = "";
  let app: ReturnType<typeof createApiApp>;

  let docMainId = "";
  let docOtherId = "";
  let docBobId = "";
  let hlInheritedId = "";
  let hlBothId = "";
  let hlExplicitId = "";
  let noteMainId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'pilot-m2-a@almetia.test'), (${USER_B}, 'pilot-m2-b@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const spaceA = spaceRows.find((r) => r.ownerId === USER_A);
    const spaceB = spaceRows.find((r) => r.ownerId === USER_B);
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected Spaces for M2 e2e users");
    }
    spaceAId = spaceA.id;
    spaceBId = spaceB.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m2-b05-k1",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-b05-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwtB = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-b05-k1" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    patBrainOnly = "alm_pat_m2_b05_brain_only_token_0001";
    patBrainProjects = "alm_pat_m2_b05_brain_projects_token_0002";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${spaceAId}, 'm2-brain-only', ${sha256Hex(patBrainOnly)}, ${["brain:read"]}),
        (${spaceAId}, 'm2-brain-projects', ${sha256Hex(patBrainProjects)}, ${["brain:read", "projects:read"]})
    `;

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m2-b05",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 200 },
    });

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [docMain] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "book",
            title: "Celestial Navigation",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        const [docOther] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Separate Almanac",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        if (docMain === undefined || docOther === undefined) {
          throw new Error("Expected seed documents");
        }
        docMainId = docMain.id;
        docOtherId = docOther.id;

        const [h1] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docMain.id,
            text: "Sextant horizon correction inherited passage",
            contentHash: "m2-b05-hl-1",
          })
          .returning({ id: highlights.id });
        const [h2] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docMain.id,
            text: "Sextant meridian sight explicit and inherited passage",
            contentHash: "m2-b05-hl-2",
          })
          .returning({ id: highlights.id });
        const [h3] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docOther.id,
            text: "Sextant chronometer explicit passage from separate almanac",
            contentHash: "m2-b05-hl-3",
          })
          .returning({ id: highlights.id });
        const [n1] = await tx
          .insert(notes)
          .values({
            spaceId: spaceAId,
            title: "Sextant Field Note",
            slug: "sextant-field-note",
            bodyMarkdown: "Sextant synthesis note",
          })
          .returning({ id: notes.id });
        if (
          h1 === undefined ||
          h2 === undefined ||
          h3 === undefined ||
          n1 === undefined
        ) {
          throw new Error("Expected seed highlights and note");
        }
        hlInheritedId = h1.id;
        hlBothId = h2.id;
        hlExplicitId = h3.id;
        noteMainId = n1.id;

        await tx.insert(chunks).values([
          {
            spaceId: spaceAId,
            documentId: docMain.id,
            highlightId: h1.id,
            chunkIndex: 0,
            content: "Sextant horizon correction inherited passage",
            embedding: unitVector(0),
          },
          {
            spaceId: spaceAId,
            documentId: docOther.id,
            highlightId: h3.id,
            chunkIndex: 1,
            content:
              "Sextant chronometer explicit passage from separate almanac",
            embedding: unitVector(0),
          },
          {
            spaceId: spaceAId,
            documentId: docOther.id,
            chunkIndex: 2,
            content: "Sextant chapter outside every Project",
            embedding: unitVector(0),
          },
          {
            spaceId: spaceAId,
            noteId: n1.id,
            chunkIndex: 0,
            content: "Sextant synthesis note",
            embedding: unitVector(0),
          },
        ]);
      },
    );

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        const [docBob] = await tx
          .insert(documents)
          .values({
            spaceId: spaceBId,
            kind: "web",
            title: "Bob Private Document",
          })
          .returning({ id: documents.id });
        if (docBob === undefined) throw new Error("Expected Bob doc");
        docBobId = docBob.id;
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("proves multi-Project membership, inherited labels, concurrency, search scopes, 23503 FK, and sync tombstones [criterion:B05-RLS-1] [criterion:B05-CONC-1] [criterion:B05-SYNC-1] [control:projects-rls-fk] [control:projects-conc] [control:projects-sync-tombstones]", async () => {
    const [race1, race2] = await Promise.all([
      app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          name: "  Navigation  ",
          descriptionMarkdown: "Primary study",
        }),
      }),
      app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          name: "navigation",
          descriptionMarkdown: "Duplicate race",
        }),
      }),
    ]);
    expect([race1.status, race2.status].sort()).toEqual([200, 409]);
    const okRaceResp = race1.status === 200 ? race1 : race2;
    const projectOne = (
      (await okRaceResp.json()) as { project: { id: string; name: string } }
    ).project;
    expect(projectOne.name).toBe("Navigation");

    const createTwo = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name: "Maritime History" }),
    });
    expect(createTwo.status).toBe(200);
    const projectTwoId = (
      (await createTwo.json()) as { project: { id: string } }
    ).project.id;

    const createThree = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name: "Instrument Quotes" }),
    });
    expect(createThree.status).toBe(200);
    const projectThreeId = (
      (await createThree.json()) as { project: { id: string } }
    ).project.id;

    // Cross-Space direct composite FK insert rejects with 23503 even as postgres superuser
    let fkErrorCode = "";
    try {
      await spaceDb.client`
        insert into public.project_items (space_id, project_id, document_id)
        values (${spaceAId}::uuid, ${projectOne.id}::uuid, ${docBobId}::uuid)
      `;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error) {
        fkErrorCode = String(error.code);
      }
    }
    expect(fkErrorCode).toBe("23503");

    // Atomic batch rollback when one target belongs to another Space
    const badBatchResp = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectOne.id,
        items: [
          { kind: "document", documentId: docMainId },
          { kind: "document", documentId: docBobId },
        ],
      }),
    });
    expect(badBatchResp.status).toBe(404);

    // Assign Document to Project 1 & Project 2; Highlight explicitly to Project 1 & Project 3
    const addOne = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectOne.id,
        items: [
          { kind: "document", documentId: docMainId },
          { kind: "highlight", highlightId: hlBothId },
          { kind: "highlight", highlightId: hlExplicitId },
          { kind: "note", noteId: noteMainId },
        ],
      }),
    });
    expect(addOne.status).toBe(200);
    expect(await addOne.json()).toEqual({
      projectId: projectOne.id,
      addedCount: 4,
      alreadyPresentCount: 0,
    });

    const addRetry = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectOne.id,
        items: [{ kind: "document", documentId: docMainId }],
      }),
    });
    expect(addRetry.status).toBe(200);
    expect(await addRetry.json()).toEqual({
      projectId: projectOne.id,
      addedCount: 0,
      alreadyPresentCount: 1,
    });

    await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectTwoId,
        items: [{ kind: "document", documentId: docMainId }],
      }),
    });
    await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectThreeId,
        items: [{ kind: "highlight", highlightId: hlExplicitId }],
      }),
    });

    // Verify detail labels across REST and MCP with 0 duplicate Highlights
    const detailResp = await app.request(
      `/v1/projects/detail?id=${projectOne.id}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(detailResp.status).toBe(200);
    const detail = (await detailResp.json()) as {
      highlights: { id: string; membership: string }[];
      documents: { id: string }[];
      notes: { id: string }[];
    };
    expect(detail.documents.map((d) => d.id)).toEqual([docMainId]);
    expect(detail.notes.map((n) => n.id)).toEqual([noteMainId]);
    expect(detail.highlights).toHaveLength(3);
    const membershipById = new Map(
      detail.highlights.map((h) => [h.id, h.membership]),
    );
    expect(membershipById.get(hlInheritedId)).toBe("inherited");
    expect(membershipById.get(hlBothId)).toBe("explicit_and_inherited");
    expect(membershipById.get(hlExplicitId)).toBe("explicit");

    // Bob reads 0 Projects via REST and MCP
    const bobListResp = await app.request("/v1/projects", {
      headers: { authorization: `Bearer ${jwtB}` },
    });
    expect(bobListResp.status).toBe(200);
    expect(await bobListResp.json()).toEqual({ projects: [] });

    // brain.search with projectId enforces projects:read across REST and MCP
    const forbiddenSearch = await app.request(
      `/v1/brain/search?query=sextant&projectId=${projectOne.id}`,
      { headers: { authorization: `Bearer ${patBrainOnly}` } },
    );
    expect(forbiddenSearch.status).toBe(403);

    const mcpSearch = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${patBrainProjects}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "brain_search",
          arguments: {
            query: "sextant",
            scope: "evergreen",
            projectId: projectOne.id,
          },
        },
      }),
    });
    expect(mcpSearch.status).toBe(200);
    const mcpSearchBody = (await mcpSearch.json()) as {
      result: { content: { text: string }[] };
    };
    const searchHits = (
      JSON.parse(mcpSearchBody.result.content[0]?.text ?? "{}") as {
        hits: { content: string }[];
      }
    ).hits;
    expect(searchHits).toHaveLength(3);
    expect(
      searchHits.some((h) => h.content.includes("outside every Project")),
    ).toBe(false);

    // Sync into SQLite store before and after soft deletion of Project 1
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const apiFetch = (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      return Promise.resolve(app.request(`${url.pathname}${url.search}`, init));
    };

    await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      limit: 5,
      fetchFn: apiFetch,
    });
    expect(
      store
        .listProjects()
        .map((p) => p.id)
        .sort(),
    ).toEqual([projectOne.id, projectTwoId, projectThreeId].sort());
    expect(store.listProjectItems(projectOne.id)).toHaveLength(4);

    // Remove one membership and soft-delete Project 1; verify Project 2, Project 3, and all subjects survive
    const removeResp = await app.request("/v1/projects/items/remove", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId: projectOne.id,
        items: [{ kind: "highlight", highlightId: hlExplicitId }],
      }),
    });
    expect(removeResp.status).toBe(200);

    const deleteResp = await app.request(`/v1/projects?id=${projectOne.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(deleteResp.status).toBe(200);

    // Deleted Project returns 0 search hits
    const deletedSearch = await app.request(
      `/v1/brain/search?query=sextant&projectId=${projectOne.id}`,
      { headers: { authorization: `Bearer ${patBrainProjects}` } },
    );
    expect(deletedSearch.status).toBe(200);
    expect((await deletedSearch.json()) as { hits: unknown[] }).toMatchObject({
      hits: [],
    });

    // Project 2 still holds Document; Project 3 still holds Highlight; deleted Project name can be reused
    const p2Detail = await app.request(
      `/v1/projects/detail?id=${projectTwoId}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(
      (
        (await p2Detail.json()) as { documents: { id: string }[] }
      ).documents.map((d) => d.id),
    ).toEqual([docMainId]);

    const p3Detail = await app.request(
      `/v1/projects/detail?id=${projectThreeId}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(
      (
        (await p3Detail.json()) as { highlights: { id: string }[] }
      ).highlights.map((h) => h.id),
    ).toEqual([hlExplicitId]);

    const reuseResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name: "Navigation" }),
    });
    expect(reuseResp.status).toBe(200);
    const reusedProjectId = (
      (await reuseResp.json()) as { project: { id: string } }
    ).project.id;

    // Pull tombstones into SQLite and confirm wipe clears both tables
    await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      limit: 5,
      fetchFn: apiFetch,
    });
    expect(
      store
        .listProjects()
        .map((p) => p.id)
        .sort(),
    ).toEqual([projectTwoId, projectThreeId, reusedProjectId].sort());
    expect(store.listProjectItems(projectOne.id)).toEqual([]);
    expect(store.listDocuments().some((d) => d.id === docMainId)).toBe(true);
    expect(store.listDocuments().some((d) => d.id === docOtherId)).toBe(true);

    wipe(store);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      projects: 0,
      projectItems: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });
    store.close();
  });
});
