import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, documents, type SpaceDb, spaces } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import type { LearningSubject } from "@almetia/schemas";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import {
  addProjectItems,
  ApiClientError,
  createApiClient,
  createHighlight,
  createProject,
  createStandaloneHighlight,
  deleteProject,
  fetchDailyRecall,
  fetchRelatedHighlights,
  fetchTriageQueue,
  getDocumentDetail,
  listHighlights,
  listProjects,
  loadProjectDetail,
  memorise,
  previewRecall,
  removeProjectItems,
  saveUrl,
  searchLibrary,
  triageDocument,
  updateProject,
  updateStandaloneHighlight,
} from "../../../apps/app/src/lib/api";
import {
  createLatestRequestGuard,
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "../../../apps/app/src/lib/latest-request";
import { parseTargetConflict } from "../../../apps/app/src/lib/portal-m2";
import { scanRawControls } from "../../ui-controls-scan";

const ROOT = resolve(import.meta.dir, "../../..");
const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const PORTAL_USER = "aa770001-1111-4111-8111-111111111111";

function collectTsxFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (
      entry === "node_modules" ||
      entry === ".next" ||
      entry === "dist" ||
      entry === ".turbo"
    ) {
      continue;
    }
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectTsxFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
}

describe("pilot-m2 B07 Portal M2 end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let jwt = "";
  let app: ReturnType<typeof createApiApp>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${PORTAL_USER}, 'pilot-m2-b07@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    if (!spaceRows.some((row) => row.ownerId === PORTAL_USER)) {
      throw new Error("Expected Space for B07 portal test user");
    }

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m2-b07-k1",
      alg: "ES256",
      use: "sig",
    };

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-b07-k1" })
      .setSubject(PORTAL_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m2-b07",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 500 },
    });
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id = ${PORTAL_USER}
    `;
    await spaceDb.close();
  });

  test("raw-control scan returns 0 hits across apps and portal source contains zero /v1/ calls [control:b07-ui-smoke]", () => {
    const appHits = scanRawControls([
      "apps/app/src",
      "apps/web/src",
      "apps/extension/src",
      "apps/extension/public",
    ]);
    expect(appHits).toEqual([]);

    const fixtureHits = scanRawControls(["tooling/fixtures/raw-controls.tsx"]);
    expect(fixtureHits.length).toBe(2);

    const files: string[] = [];
    collectTsxFiles(join(ROOT, "apps/app/src"), files);
    const v1Violations: string[] = [];
    for (const file of files) {
      if (file.endsWith(".test.ts") || file.endsWith(".test.tsx")) continue;
      const content = readFileSync(file, "utf8");
      if (content.includes('"/v1/') || content.includes("`/v1/")) {
        v1Violations.push(file);
      }
    }
    expect(v1Violations).toEqual([]);
  });

  test("portal Today, Highlights, Projects, Reader, and Search run over /trpc with 0 /v1 calls and clean 409/404 recovery [control:b07-trpc-only] [control:pilot-m2-ui-journey]", async () => {
    const requestedPaths: string[] = [];
    const client = createApiClient({
      baseUrl: "http://almetia.test",
      token: jwt,
      fetchFn: async (url, init) => {
        const parsedUrl = new URL(url);
        requestedPaths.push(parsedUrl.pathname);
        return app.request(new Request(url, init));
      },
    });

    const savedDoc = await saveUrl(client, {
      url: "https://almetia.com/b07-portal-essay",
      title: "Metis and Commonplace Architecture",
    });
    const docId = savedDoc.document.id;

    await triageDocument(client, {
      documentId: docId,
      readingStatus: "inbox",
      brainStatus: "evergreen",
    });

    const docHighlight = await createHighlight(client, {
      documentId: docId,
      text: "Local practical craft outlasts brittle centralized blueprints.",
      note: "Key thesis passage",
    });

    const standalone = await createStandaloneHighlight(client, {
      text: "Commonplace books preserve passages independent of their original container.",
      note: "Initial standalone note",
      provenance: "unverified",
      attributedTo: "Michel de Montaigne",
      attributedWork: "Essays",
    });
    expect(standalone.highlight.documentId).toBeNull();
    expect(standalone.highlight.provenance).toBe("unverified");

    let conflictErr: unknown;
    try {
      await createStandaloneHighlight(client, {
        text: "Commonplace books preserve passages independent of their original container.",
        note: "Conflicting attribution attempt",
        provenance: "secondhand",
      });
    } catch (error) {
      conflictErr = error;
    }
    const conflictInfo = parseTargetConflict(conflictErr);
    expect(conflictInfo).not.toBeNull();
    expect(conflictInfo?.existingHighlightId).toBe(standalone.highlight.id);

    const updatedStandalone = await updateStandaloneHighlight(client, {
      id: standalone.highlight.id,
      provenance: "verified",
      note: "Verified from primary edition",
    });
    expect(updatedStandalone.highlight.provenance).toBe("verified");

    const projectA = await createProject(client, {
      name: "Portal Project Alpha",
      descriptionMarkdown: "Primary research dossier.",
    });
    const projectB = await createProject(client, {
      name: "Portal Project Beta",
      descriptionMarkdown: "Secondary cross-reference dossier.",
    });
    const projectC = await createProject(client, {
      name: "Portal Project Gamma",
      descriptionMarkdown: "Standalone passages only.",
    });

    await addProjectItems(client, {
      projectId: projectA.project.id,
      items: [
        { kind: "document", documentId: docId },
        { kind: "highlight", highlightId: docHighlight.highlight.id },
      ],
    });
    await addProjectItems(client, {
      projectId: projectB.project.id,
      items: [{ kind: "document", documentId: docId }],
    });
    await addProjectItems(client, {
      projectId: projectC.project.id,
      items: [{ kind: "highlight", highlightId: standalone.highlight.id }],
    });

    const [detailA, detailB, detailC] = await Promise.all([
      loadProjectDetail(client, projectA.project.id),
      loadProjectDetail(client, projectB.project.id),
      loadProjectDetail(client, projectC.project.id),
    ]);

    expect(detailA.highlights[0]?.membership).toBe("explicit_and_inherited");
    expect(detailB.highlights[0]?.membership).toBe("inherited");
    expect(detailC.highlights[0]?.membership).toBe("explicit");
    expect(detailC.highlights[0]?.documentId).toBeNull();

    await removeProjectItems(client, {
      projectId: projectA.project.id,
      items: [{ kind: "document", documentId: docId }],
    });

    const afterRemoveA = await loadProjectDetail(client, projectA.project.id);
    expect(afterRemoveA.documents).toEqual([]);
    expect(afterRemoveA.highlights[0]?.id).toBe(docHighlight.highlight.id);
    expect(afterRemoveA.highlights[0]?.membership).toBe("explicit");

    const stillInB = await loadProjectDetail(client, projectB.project.id);
    expect(stillInB.documents.map((doc) => doc.id)).toEqual([docId]);

    const docDetail = await getDocumentDetail(client, docId);
    expect(docDetail.projectIds).toEqual([projectB.project.id]);

    const libraryDocs = await fetchTriageQueue(client, {
      readingStatus: "inbox",
    });
    expect(libraryDocs.documents.some((doc) => doc.id === docId)).toBe(true);

    await updateProject(client, {
      id: projectB.project.id,
      status: "archived",
    });
    const archivedList = await listProjects(client, { status: "archived" });
    expect(
      archivedList.projects.some(
        (project) => project.id === projectB.project.id,
      ),
    ).toBe(true);

    await deleteProject(client, projectC.project.id);
    let notFoundErr: unknown;
    try {
      await loadProjectDetail(client, projectC.project.id);
    } catch (error) {
      notFoundErr = error;
    }
    expect(notFoundErr).toBeInstanceOf(ApiClientError);
    if (notFoundErr instanceof ApiClientError) {
      expect(notFoundErr.status).toBe(404);
    }

    const standaloneStillAlive = await listHighlights(client, {
      origin: "standalone",
      provenance: "verified",
    });
    expect(
      standaloneStillAlive.highlights.some(
        (item) => item.id === standalone.highlight.id,
      ),
    ).toBe(true);

    const directLookup = await listHighlights(client, {
      highlightId: standalone.highlight.id,
      origin: "standalone",
      limit: 1,
    });
    expect(directLookup.highlights.map((item) => item.id)).toEqual([
      standalone.highlight.id,
    ]);

    const source: LearningSubject = {
      kind: "highlight",
      highlightId: standalone.highlight.id,
    };
    const preview = await previewRecall(client, { source, mode: "cloze" });
    expect(preview.text).toBe(standalone.highlight.text);
    expect((await fetchDailyRecall(client, 5)).cards).toEqual([]);
    const front =
      "Commonplace books preserve {{c1::passages}} independent of their original container.";
    const receipt = await memorise(client, {
      operationId: randomUUID(),
      source,
      version: preview.version,
      draft: { mode: "cloze", front },
    });

    const todayRecall = await fetchDailyRecall(client, 5);
    expect(todayRecall.cards).toMatchObject([
      {
        id: receipt.cardId,
        front,
        back: "passages",
        highlightId: standalone.highlight.id,
      },
    ]);
    expect(todayRecall.cards.length).toBeGreaterThanOrEqual(1);
    expect(todayRecall.totalDue).toBeGreaterThanOrEqual(
      todayRecall.cards.length,
    );

    const scopedSearch = await searchLibrary(client, {
      query: "practical craft",
      brainStatuses: ["evergreen"],
      projectIds: [projectB.project.id],
    });
    expect(scopedSearch.hits.length).toBeGreaterThanOrEqual(1);
    expect(
      scopedSearch.hits.every(
        (hit) => hit.kind !== "highlight" || hit.id !== standalone.highlight.id,
      ),
    ).toBe(true);

    const related = await fetchRelatedHighlights(client, {
      documentId: docId,
      query: "commonplace books preserve passages",
      limit: 5,
    });
    const relatedStandalone = related.related.find(
      (item) => item.highlightId === standalone.highlight.id,
    );
    expect(relatedStandalone).toBeDefined();
    expect(relatedStandalone?.documentId).toBeNull();

    const filterGuard = createLatestRequestGuard<string>("all:all");
    let viewState: ViewItems<string, string> = { view: "all:all", items: [] };
    const staleToken = filterGuard.begin("all:all");
    filterGuard.setActiveView("standalone:verified");
    viewState = switchViewItems(viewState, "standalone:verified");
    const freshToken = filterGuard.begin("standalone:verified");
    if (filterGuard.isCurrent(freshToken, "standalone:verified")) {
      viewState = {
        view: "standalone:verified",
        items: [standalone.highlight.id],
      };
    }
    if (filterGuard.isCurrent(staleToken, "all:all")) {
      viewState = { view: "all:all", items: [docHighlight.highlight.id] };
    }
    expect(selectViewItems(viewState, "standalone:verified")).toEqual([
      standalone.highlight.id,
    ]);

    const docRows = await spaceDb.db
      .select({ id: documents.id })
      .from(documents);
    expect(docRows.some((row) => row.id === docId)).toBe(true);

    expect(requestedPaths.length).toBeGreaterThan(10);
    expect(requestedPaths.every((path) => path.startsWith("/trpc/"))).toBe(
      true,
    );
    expect(requestedPaths.some((path) => path.startsWith("/v1/"))).toBe(false);
  });

  test("documents.get gates Project memberships on projects:read scope across REST and tRPC", async () => {
    const jwtClient = createApiClient({
      baseUrl: "http://almetia.test",
      token: jwt,
      fetchFn: async (url, init) => app.request(new Request(url, init)),
    });

    const saved = await saveUrl(jwtClient, {
      url: "https://example.com/m2-b07-pat-scope-doc",
      title: "Scoped Document",
    });
    const docId = saved.document.id;
    const project = await createProject(jwtClient, {
      name: "Secret Scope Project",
      descriptionMarkdown: "Must stay hidden without projects:read",
    });
    await addProjectItems(jwtClient, {
      projectId: project.project.id,
      items: [{ kind: "document", documentId: docId }],
    });

    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const spaceRow = spaceRows.find((row) => row.ownerId === PORTAL_USER);
    if (spaceRow === undefined) {
      throw new Error("Expected Space for B07 portal test user");
    }

    const patDocsOnly = `alm_pat_docs_only_${Date.now()}`;
    const patDocsAndProjects = `alm_pat_docs_projects_${Date.now()}`;
    const sha256Hex = (value: string) =>
      createHash("sha256").update(value).digest("hex");

    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values
        (${spaceRow.id}, 'b07-docs-only', ${sha256Hex(patDocsOnly)}, ${["documents:read"]}),
        (${spaceRow.id}, 'b07-docs-projects', ${sha256Hex(patDocsAndProjects)}, ${["documents:read", "projects:read"]})
    `;

    const restDocsOnlyRes = await app.fetch(
      new Request(
        `http://api.local/v1/documents/detail?documentId=${encodeURIComponent(docId)}`,
        {
          headers: { authorization: `Bearer ${patDocsOnly}` },
        },
      ),
    );
    expect(restDocsOnlyRes.status).toBe(200);
    const restDocsOnlyBody = z
      .record(z.string(), z.unknown())
      .parse(await restDocsOnlyRes.json());
    expect(restDocsOnlyBody.document).toBeDefined();
    expect("projectIds" in restDocsOnlyBody).toBe(false);
    expect("projects" in restDocsOnlyBody).toBe(false);

    const trpcInput = encodeURIComponent(
      JSON.stringify({ json: { documentId: docId } }),
    );
    const trpcDocsOnlyRes = await app.fetch(
      new Request(`http://api.local/trpc/documents.get?input=${trpcInput}`, {
        headers: { authorization: `Bearer ${patDocsOnly}` },
      }),
    );
    expect(trpcDocsOnlyRes.status).toBe(200);
    const trpcDocsOnlyJson = z
      .object({
        result: z.object({
          data: z.object({ json: z.record(z.string(), z.unknown()) }),
        }),
      })
      .parse(await trpcDocsOnlyRes.json());
    expect("projectIds" in trpcDocsOnlyJson.result.data.json).toBe(false);
    expect("projects" in trpcDocsOnlyJson.result.data.json).toBe(false);

    const restBothRes = await app.fetch(
      new Request(
        `http://api.local/v1/documents/detail?documentId=${encodeURIComponent(docId)}`,
        {
          headers: { authorization: `Bearer ${patDocsAndProjects}` },
        },
      ),
    );
    expect(restBothRes.status).toBe(200);
    const restBothBody = z
      .object({
        projectIds: z.array(z.string()),
        projects: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            status: z.string(),
          }),
        ),
      })
      .parse(await restBothRes.json());
    expect(restBothBody.projectIds).toEqual([project.project.id]);
    expect(restBothBody.projects).toEqual([
      {
        id: project.project.id,
        name: "Secret Scope Project",
        status: "active",
      },
    ]);
  });
});
