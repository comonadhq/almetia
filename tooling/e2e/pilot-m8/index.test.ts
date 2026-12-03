import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  learningEnrolments,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  DismissSuggestionOutputSchema,
  type ProjectId,
  SuggestForItemOutputSchema,
  SuggestInboxItemsOutputSchema,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../../../apps/api/src/app";
import {
  type FetchLike,
  sha256Hex,
  type SpacePrincipal,
} from "../../../apps/api/src/auth/jwks";
import { createAgentGrant } from "../../../apps/api/src/services/grants";
import { createCompanionApp } from "../../../apps/desktop/src/companion/server";
import { buildSyncOpFromShareItem } from "../../../apps/mobile/src/lib/share-queue";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const REPO_ROOT = resolve(import.meta.dir, "../../..");

const USER_MAIN = "e8a80001-1111-4111-8111-111111111111";
const USER_LAPSED = "e8a80002-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function createKoboFixture(filePath: string): void {
  const db = new Database(filePath);
  db.run(`
    create table content (
      ContentID text primary key,
      Title text,
      Attribution text,
      BookTitle text
    );
    create table Bookmark (
      BookmarkID text primary key,
      VolumeID text,
      ContentID text,
      Text text,
      Annotation text,
      StartContainerPath text,
      Color integer,
      Hidden text,
      DateCreated text
    );
  `);
  db.run(
    `insert into content (ContentID, Title, Attribution, BookTitle) values (?, ?, ?, ?)`,
    [
      "kobo-vol-m8",
      "Designing Data-Intensive Applications",
      "Martin Kleppmann",
      "Designing Data-Intensive Applications",
    ],
  );
  db.run(
    `insert into Bookmark (BookmarkID, VolumeID, ContentID, Text, Annotation, StartContainerPath, Color, Hidden, DateCreated) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "bm-m8-1",
      "kobo-vol-m8",
      "kobo-vol-m8#ch9",
      "Consensus algorithms like Raft ensure total order broadcast across replicas.",
      "Core consensus quote",
      "span#p42",
      0,
      "false",
      "2026-12-03T08:00:00Z",
    ],
  );
  db.close();
}

describe("Milestone M8 Exit E2E: B28 gate, B29 quick picks, B30 zero-CASA adapters, and B31 non-endorsing semantic routing [control:b31-pilot-m8-e2e] [criterion:B31-M8-E2E-1]", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: FetchLike;
  let jwtMain = "";
  let jwtLapsed = "";
  let mainSpaceId = "";
  let lapsedSpaceId = "";
  let ownerPrincipal: SpacePrincipal;
  let tempDir = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    tempDir = await mkdtemp(join(tmpdir(), "almetia-m8-e2e-"));

    const kp = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(kp.publicKey)),
      kid: "m8-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    await spaceDb.client`
      delete from auth.users where id in (${USER_MAIN}::uuid, ${USER_LAPSED}::uuid)
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_MAIN}::uuid, 'm8-e2e-main@almetia.test'),
        (${USER_LAPSED}::uuid, 'm8-e2e-lapsed@almetia.test')
    `;

    jwtMain = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m8-e2e-k1" })
      .setSubject(USER_MAIN)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kp.privateKey);
    jwtLapsed = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m8-e2e-k1" })
      .setSubject(USER_LAPSED)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kp.privateKey);

    const [mainSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_MAIN));
    const [lapsedSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_LAPSED));
    if (!mainSpace || !lapsedSpace) {
      throw new Error("Expected Spaces for M8 E2E");
    }
    mainSpaceId = mainSpace.id;
    lapsedSpaceId = lapsedSpace.id;

    ownerPrincipal = {
      kind: "jwt",
      userId: USER_MAIN,
      spaceId: mainSpaceId,
      scopes: API_SCOPES,
      plan: "trial",
      trialEndsAt: new Date(Date.now() + 86_400_000),
    };
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_MAIN}::uuid, ${USER_LAPSED}::uuid)
    `;
    await spaceDb.close();
    if (tempDir.length > 0) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("Stage 1 (B28 + B29): ADR 0013 records channel gates, Swift Share Extension avoids INSendMessageIntent, and passage routing attaches to Project via sync.push", async () => {
    const adr = await readFile(
      resolve(
        REPO_ROOT,
        "docs/adr/0013-m8-p2-channel-gates-adapters-and-non-endorsing-routing.md",
      ),
      "utf8",
    );
    expect(adr).toContain("B28");
    expect(adr).toContain("INSendMessageIntent");
    expect(adr).toContain("CASA");

    const swiftView = await readFile(
      resolve(
        REPO_ROOT,
        "apps/mobile/ios-extensions/ShareExtension/ShareExtensionView.swift",
      ),
      "utf8",
    );
    expect(swiftView).not.toContain("INSendMessageIntent");
    expect(swiftView).toContain("recent-projects.json");

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m8", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const projResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        name: "M8 Distributed Systems",
        descriptionMarkdown:
          "Consensus algorithms, Raft leader election, and replicated state machines.",
      }),
    });
    expect(projResp.status).toBe(200);
    const projId = ((await projResp.json()) as { project: { id: string } })
      .project.id;

    const shareBuilt = buildSyncOpFromShareItem({
      version: 1,
      captureId: randomUUID(),
      spaceId: mainSpaceId,
      kind: "passage",
      text: "Raft decomposes consensus into leader election, log replication, and safety.",
      sourceTitle: "In Search of an Understandable Consensus Algorithm",
      sourceUrl: "https://raft.github.io/raft.pdf",
      projectId: projId,
      createdAt: "2026-12-03T08:00:00.000Z",
    });
    expect(shareBuilt.ok).toBe(true);
    if (!shareBuilt.ok) return;

    const pushResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({ ops: [shareBuilt.op] }),
    });
    expect(pushResp.status).toBe(200);
    const pushBody = (await pushResp.json()) as {
      results: { status: string; entityId?: string }[];
    };
    expect(pushBody.results[0]?.status).toBe("applied");

    const detailResp = await app.request(`/v1/projects/detail?id=${projId}`, {
      headers: { authorization: `Bearer ${jwtMain}` },
    });
    expect(detailResp.status).toBe(200);
    const detailBody = (await detailResp.json()) as {
      highlights: { text: string }[];
    };
    expect(
      detailBody.highlights.some((h) => h.text.includes("Raft decomposes")),
    ).toBe(true);
  });

  test("Stage 2 (B30): zero-CASA Play Books, Pocket, Instapaper adapters ingest idempotently with 0 bulk cache jobs and Desktop Kobo scanner stays read-only", async () => {
    const jobTransport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m8", fetchFn: jwksFetch },
      jobTransport,
    });

    // 1. Pocket unread import stays reading_status=inbox, brain_status=none, 0 document.cache_url dispatch
    const pocketHtml = `<!DOCTYPE html>
<html><body>
<h1>Unread</h1>
<ul>
  <li><a href="https://example.com/m8-raft-wal" time_added="1733100000" tags="systems">Raft Write-Ahead Log Compaction and Leader Election</a></li>
  <li><a href="javascript:alert(1)" time_added="1733100001">Unsafe Script</a></li>
</ul>
</body></html>`;
    const pocketResp1 = await app.request("/v1/ingestion/pocket", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        format: "html",
        contentText: pocketHtml,
      }),
    });
    expect(pocketResp1.status).toBe(200);
    const pocket1 = (await pocketResp1.json()) as {
      documentsCreated: number;
      documentsMatched: number;
    };
    expect(pocket1.documentsCreated).toBe(1);
    expect(
      jobTransport.runs.filter((r) => r.taskId === "document.cache_url"),
    ).toHaveLength(0);

    // Repeat Pocket import is idempotent
    const pocketResp2 = await app.request("/v1/ingestion/pocket", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        format: "html",
        contentText: pocketHtml,
      }),
    });
    expect(pocketResp2.status).toBe(200);
    const pocket2 = (await pocketResp2.json()) as {
      documentsCreated: number;
      documentsMatched: number;
    };
    expect(pocket2.documentsCreated).toBe(0);
    expect(pocket2.documentsMatched).toBe(1);

    // 2. Google Play Books Markdown import
    const gpbMd = `# Database Internals\nAlex Petrov\n\n> Write-ahead logs persist mutations sequentially before flushing memtables to SSTables.\n`;
    const gpbResp = await app.request("/v1/ingestion/google-play-books", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        format: "markdown",
        filename: "Database Internals.md",
        contentText: gpbMd,
      }),
    });
    expect(gpbResp.status).toBe(200);
    const gpbBody = (await gpbResp.json()) as { highlightsCreated: number };
    expect(gpbBody.highlightsCreated).toBe(1);

    // 3. Instapaper CSV import
    const instapaperCsv =
      "URL,Title,Selection,Folder,Timestamp\nhttps://example.com/m8-lsm,LSM Tree Compaction Notes,,Unread,1733100500\n";
    const instaResp = await app.request("/v1/ingestion/instapaper", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        format: "csv",
        contentText: instapaperCsv,
      }),
    });
    expect(instaResp.status).toBe(200);
    const instaBody = (await instaResp.json()) as { documentsCreated: number };
    expect(instaBody.documentsCreated).toBe(1);

    // 4. Desktop companion read-only Kobo SQLite scanner: unchanged SHA-256, zero -wal sidecar, 5xx hash retention, clean 2xx retry
    const koboPath = join(tempDir, "KoboReader.sqlite");
    createKoboFixture(koboPath);
    const beforeHash = sha256Buffer(await readFile(koboPath));

    const localDb = await openAutoSqlite(
      join(tempDir, "companion-local.sqlite"),
    );
    const store = createLocalSpaceStore(localDb);
    store.initSchema();
    let failOnce = true;
    const companion = createCompanionApp({
      launchToken: "m8-e2e-launch-token",
      store,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwtMain,
      koboUsbSqlitePath: koboPath,
      fetchFn: async (url, init) => {
        if (failOnce) {
          failOnce = false;
          return new Response("upstream failure", { status: 503 });
        }
        const parsed = new URL(url);
        return app.request(parsed.pathname + parsed.search, init);
      },
    });

    try {
      const unauthScan = await companion.request("/kobo/scan-usb", {
        method: "POST",
      });
      expect(unauthScan.status).toBe(401);

      const failScan = await companion.request("/kobo/scan-usb", {
        method: "POST",
        headers: { authorization: "Bearer m8-e2e-launch-token" },
      });
      expect(failScan.status).toBe(502);

      const okScan = await companion.request("/kobo/scan-usb", {
        method: "POST",
        headers: { authorization: "Bearer m8-e2e-launch-token" },
      });
      expect(okScan.status).toBe(200);
      const okScanBody = (await okScan.json()) as {
        status: string;
        extractedCount: number;
      };
      expect(okScanBody.status).toBe("synced");
      expect(okScanBody.extractedCount).toBe(1);
    } finally {
      localDb.close();
    }

    const afterHash = sha256Buffer(await readFile(koboPath));
    expect(afterHash).toBe(beforeHash);
    expect(existsSync(`${koboPath}-wal`)).toBe(false);
  });

  test("Stage 3 (B31): on-demand semantic routing works across /trpc, /v1, /mcp with hydrated citations, zero auto-endorsement, and strict almetia_agent isolation", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m8", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    let projConsensusId = "";
    let projStorageId = "";
    let projArchivedId = "";
    let projUngrantedId = "";
    let projStubOnlyId = "";
    let docInConsensusId = "";
    let pocketInboxDocId = "";
    let discardedDocId = "";
    let lapsedProjId = "";
    let lapsedDocId = "";

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_MAIN, role: "authenticated" },
      async (tx) => {
        const existingInbox = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.canonicalUrl, "https://example.com/m8-raft-wal"));
        const foundInbox = existingInbox[0];
        if (!foundInbox) {
          throw new Error("Expected Pocket unread Inbox Document from Stage 2");
        }
        pocketInboxDocId = foundInbox.id;

        const [pCons, pStor, pArch, pUngranted, pStub] = await tx
          .insert(projects)
          .values([
            {
              spaceId: mainSpaceId,
              name: "Consensus Protocols",
              descriptionMarkdown:
                "Raft leader election, Paxos quorums, and replicated log consensus.",
              status: "active",
            },
            {
              spaceId: mainSpaceId,
              name: "Storage Compaction Lab",
              descriptionMarkdown:
                "Write-ahead log durability, LSM-tree compaction, and memtable flushes.",
              status: "active",
            },
            {
              spaceId: mainSpaceId,
              name: "Archived Raft Lab",
              descriptionMarkdown:
                "Raft leader election and write-ahead log compaction notes.",
              status: "archived",
            },
            {
              spaceId: mainSpaceId,
              name: "Private Ungranted Vault",
              descriptionMarkdown:
                "Raft leader election and write-ahead log compaction secrets.",
              status: "active",
            },
            {
              spaceId: mainSpaceId,
              name: "Silent Stub Project",
              descriptionMarkdown: "Unrelated placeholder.",
              status: "active",
            },
          ])
          .returning({ id: projects.id });
        if (!pCons || !pStor || !pArch || !pUngranted || !pStub) {
          throw new Error("Expected Stage 3 projects");
        }
        projConsensusId = pCons.id;
        projStorageId = pStor.id;
        projArchivedId = pArch.id;
        projUngrantedId = pUngranted.id;
        projStubOnlyId = pStub.id;

        const [dCons, dStor, dDiscarded] = await tx
          .insert(documents)
          .values([
            {
              spaceId: mainSpaceId,
              kind: "web",
              title: "Raft Leader Election Safety Proof",
              readingStatus: "archived",
              brainStatus: "evergreen",
            },
            {
              spaceId: mainSpaceId,
              kind: "web",
              title: "Write-Ahead Log Compaction in LSM Trees",
              readingStatus: "archived",
              brainStatus: "evergreen",
            },
            {
              spaceId: mainSpaceId,
              kind: "web",
              title: "Discarded Raft Notes",
              readingStatus: "discarded",
              brainStatus: "none",
            },
          ])
          .returning({ id: documents.id });
        if (!dCons || !dStor || !dDiscarded) {
          throw new Error("Expected Stage 3 documents");
        }
        docInConsensusId = dCons.id;
        discardedDocId = dDiscarded.id;

        const [hlStub] = await tx
          .insert(highlights)
          .values({
            spaceId: mainSpaceId,
            documentId: null,
            text: "Raft leader election safety proof relies on log completeness and monotonic term checks.",
            contentHash: "m8-e2e-stub-hl",
            provenance: "unverified",
            attributedWork: "Hidden Consensus Monograph",
          })
          .returning({ id: highlights.id });
        if (!hlStub) throw new Error("Expected stub highlight");

        await tx.insert(projectItems).values([
          {
            spaceId: mainSpaceId,
            projectId: projConsensusId,
            documentId: docInConsensusId,
          },
          {
            spaceId: mainSpaceId,
            projectId: projStorageId,
            documentId: dStor.id,
          },
          {
            spaceId: mainSpaceId,
            projectId: projStubOnlyId,
            highlightId: hlStub.id,
          },
        ]);

        await tx.insert(chunks).values([
          {
            spaceId: mainSpaceId,
            documentId: docInConsensusId,
            chunkIndex: 0,
            content:
              "Raft leader election safety proof and write-ahead log durability.",
            embedding: unitVector(17),
          },
          {
            spaceId: mainSpaceId,
            documentId: dStor.id,
            chunkIndex: 0,
            content:
              "Write-ahead log compaction and Raft leader election durability.",
            embedding: unitVector(17),
          },
          {
            spaceId: mainSpaceId,
            highlightId: hlStub.id,
            chunkIndex: 0,
            content:
              "Raft leader election safety proof relies on log completeness and monotonic term checks.",
            embedding: unitVector(17),
          },
        ]);
      },
    );

    // Seed lapsed space and mark lapsed
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_LAPSED, role: "authenticated" },
      async (tx) => {
        const [p] = await tx
          .insert(projects)
          .values({
            spaceId: lapsedSpaceId,
            name: "Lapsed Consensus",
            descriptionMarkdown: "Raft leader election and log compaction.",
            status: "active",
          })
          .returning({ id: projects.id });
        const [d] = await tx
          .insert(documents)
          .values({
            spaceId: lapsedSpaceId,
            kind: "web",
            title: "Raft Leader Election Overview",
            readingStatus: "inbox",
            brainStatus: "none",
          })
          .returning({ id: documents.id });
        if (!p || !d) throw new Error("Expected lapsed fixtures");
        lapsedProjId = p.id;
        lapsedDocId = d.id;
      },
    );
    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed', trial_ends_at = now() - interval '2 days'
      where id = ${lapsedSpaceId}
    `;

    // 1. Cold-start Pocket unread Inbox Document matches active Projects over REST, tRPC, and MCP
    const restSuggest = await app.request(
      `/v1/projects/suggestions/item?documentId=${pocketInboxDocId}&limit=5`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(restSuggest.status).toBe(200);
    const parsedRest = SuggestForItemOutputSchema.parse(
      await restSuggest.json(),
    );
    const ids = parsedRest.suggestions.map((s) => s.projectId);
    expect(ids).toContain(projConsensusId);
    expect(ids).toContain(projStorageId);
    expect(ids).not.toContain(projArchivedId);
    for (const s of parsedRest.suggestions) {
      expect(s.citedSources.length).toBeGreaterThanOrEqual(1);
    }

    // tRPC batch suggestInboxItems + archived project returns []
    const trpcBatch = await app.request(
      `/trpc/projects.suggestInboxItems?input=${encodeURIComponent(JSON.stringify({ json: { documentIds: [pocketInboxDocId], limitPerItem: 3 } }))}`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(trpcBatch.status).toBe(200);
    const trpcBatchData = (await trpcBatch.json()) as {
      result: { data: { json: unknown } };
    };
    const parsedBatch = SuggestInboxItemsOutputSchema.parse(
      trpcBatchData.result.data.json,
    );
    expect(
      parsedBatch.items.some((i) => i.documentId === pocketInboxDocId),
    ).toBe(true);

    const archivedInbox = await app.request(
      `/v1/projects/suggestions/inbox?projectId=${projArchivedId}`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(archivedInbox.status).toBe(200);
    expect(
      SuggestInboxItemsOutputSchema.parse(await archivedInbox.json()).items,
    ).toEqual([]);

    // 2. Dismiss projConsensusId via MCP idempotently, confirm projStorageId via projects.addItems
    const mcpDismiss1 = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtMain}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "projects_dismiss_suggestion",
          arguments: {
            projectId: projConsensusId,
            documentId: pocketInboxDocId,
          },
        },
      }),
    });
    expect(mcpDismiss1.status).toBe(200);
    const dismiss1Body = DismissSuggestionOutputSchema.parse(
      (
        (await mcpDismiss1.json()) as {
          result: { structuredContent: unknown };
        }
      ).result.structuredContent,
    );
    expect(dismiss1Body.alreadyDismissed).toBe(false);

    const mcpDismiss2 = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtMain}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "projects_dismiss_suggestion",
          arguments: {
            projectId: projConsensusId,
            documentId: pocketInboxDocId,
          },
        },
      }),
    });
    expect(mcpDismiss2.status).toBe(200);
    const dismiss2Body = DismissSuggestionOutputSchema.parse(
      (
        (await mcpDismiss2.json()) as {
          result: { structuredContent: unknown };
        }
      ).result.structuredContent,
    );
    expect(dismiss2Body.alreadyDismissed).toBe(true);

    const confirmResp = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        projectId: projStorageId,
        items: [{ kind: "document", documentId: pocketInboxDocId }],
      }),
    });
    expect(confirmResp.status).toBe(200);

    // Zero auto-endorsement check: reading_status stays inbox, brain_status stays none, 0 enrolments/cards
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_MAIN, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .select({
            readingStatus: documents.readingStatus,
            brainStatus: documents.brainStatus,
          })
          .from(documents)
          .where(eq(documents.id, pocketInboxDocId));
        expect(doc).toEqual({ readingStatus: "inbox", brainStatus: "none" });
        const enrols = await tx
          .select({ id: learningEnrolments.id })
          .from(learningEnrolments)
          .where(eq(learningEnrolments.spaceId, mainSpaceId));
        expect(enrols).toHaveLength(0);
        const cards = await tx
          .select({ id: recallCards.id })
          .from(recallCards)
          .where(eq(recallCards.spaceId, mainSpaceId));
        expect(cards).toHaveLength(0);
      },
    );

    // Discarded returns [] on suggest and 400 on dismiss
    const discSuggest = await app.request(
      `/v1/projects/suggestions/item?documentId=${discardedDocId}`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(discSuggest.status).toBe(200);
    expect(
      SuggestForItemOutputSchema.parse(await discSuggest.json()).suggestions,
    ).toEqual([]);

    const discDismiss = await app.request("/v1/projects/suggestions/dismiss", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        projectId: projStorageId,
        documentId: discardedDocId,
      }),
    });
    expect(discDismiss.status).toBe(400);

    // Lapsed Space: 200 read, 402 write
    expect(
      (
        await app.request(
          `/v1/projects/suggestions/item?documentId=${lapsedDocId}`,
          { headers: { authorization: `Bearer ${jwtLapsed}` } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/v1/projects/suggestions/dismiss", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwtLapsed}`,
          },
          body: JSON.stringify({
            projectId: lapsedProjId,
            documentId: lapsedDocId,
          }),
        })
      ).status,
    ).toBe(402);

    // 3. almetia_agent isolation: granted Consensus + Storage + StubOnly (NO highlights:read, NO Ungranted Vault)
    const agentPat = "alm_pat_m8_e2e_agent_token_1234567890";
    const [tok] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${mainSpaceId},
        'M8 E2E Agent',
        ${sha256Hex(agentPat)},
        ${["projects:read", "documents:read", "brain:read", "source:read"]}
      )
      returning id
    `;
    if (!tok) throw new Error("Expected agent PAT");
    await createAgentGrant(spaceDb, ownerPrincipal, {
      projectIds: [
        projConsensusId as ProjectId,
        projStorageId as ProjectId,
        projStubOnlyId as ProjectId,
      ],
      operations: [
        "projects:read",
        "documents:read",
        "brain:read",
        "source:read",
      ],
      credential: { kind: "pat", apiTokenId: tok.id },
      label: "M8 E2E Scoped Agent",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const agentSuggest = await app.request(
      `/v1/projects/suggestions/item?documentId=${docInConsensusId}&limit=5`,
      { headers: { authorization: `Bearer ${agentPat}` } },
    );
    expect(agentSuggest.status).toBe(200);
    const agentBody = SuggestForItemOutputSchema.parse(
      await agentSuggest.json(),
    );
    const agentProjectIds = agentBody.suggestions.map((s) => s.projectId);
    expect(agentProjectIds).toEqual([projStorageId]);
    expect(agentProjectIds).not.toContain(projUngrantedId);
    expect(agentProjectIds).not.toContain(projStubOnlyId);

    // Owner-only doors blocked with 403 for agent
    expect(
      (
        await app.request("/v1/projects/suggestions/inbox", {
          headers: { authorization: `Bearer ${agentPat}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/v1/projects/suggestions/dismiss", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${agentPat}`,
          },
          body: JSON.stringify({
            projectId: projStorageId,
            documentId: docInConsensusId,
          }),
        })
      ).status,
    ).toBe(403);
  });
});
