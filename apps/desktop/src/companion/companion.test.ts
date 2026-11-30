import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import { createCompanionApp, generateLaunchToken, pullDelta } from "./server";

const ErrorResponseSchema = z.object({ error: z.string() });
const StatusResponseSchema = z.object({
  cloudSyncEnabled: z.boolean(),
  cloudSyncDisabledReason: z.string().nullable(),
});

const SAMPLE_CLIPPINGS = `Cunning Intelligence (Detienne & Vernant)
- Your Highlight on Location 101-104 | Added on Friday, November 29, 2026 10:00:00 AM

Metis operates on shifting, uncertain terrain where craft outpaces brute force.
==========
`;

const SAMPLE_CLOUD_LIBRARY_HTML = `
<div class="kp-notebook-library-each-book" id="B000METIS1">
  <h2>The Odyssey</h2>
  <p>By: Homer</p>
  <input name="lastAnnotatedDate" value="2026-11-29" />
</div>
`;

const SAMPLE_CLOUD_ANNOTATIONS_HTML = `
<div id="kp-notebook-annotations">
  <div class="a-row a-spacing-base">
    <span id="annotationHighlightHeader">Yellow highlight | Location: 412</span>
    <span id="highlight">Tell me, Muse, of the man of many turns.</span>
    <span id="note">Polytropos — resourceful mind</span>
  </div>
</div>
`;

describe("@almetia/desktop loopback companion", () => {
  let tempDir = "";
  let clippingsFile = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "almetia-desktop-"));
    clippingsFile = join(tempDir, "My Clippings.txt");
    await writeFile(clippingsFile, SAMPLE_CLIPPINGS, "utf8");
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("enforces per-launch Bearer token, deduplicates USB Kindle scans, syncs Cloud HTML, and populates SQLite [control:companion-auth-guard]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const token = generateLaunchToken();
    const cloudCalls: string[] = [];

    const app = createCompanionApp({
      launchToken: token,
      store,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "cloud-jwt-123",
      kindleUsbPath: clippingsFile,
      fetchFn: async (url) => {
        cloudCalls.push(url);
        if (url.includes("/v1/ingestion/kindle-clippings")) {
          return new Response(
            JSON.stringify({
              documentsCreated: 1,
              highlightsCreated: 1,
              highlightsSkipped: 0,
            }),
            { status: 200 },
          );
        }
        if (url.includes("/v1/ingestion/kindle-cloud")) {
          return new Response(
            JSON.stringify({
              documentsCreated: 1,
              highlightsCreated: 1,
              highlightsSkipped: 0,
            }),
            { status: 200 },
          );
        }
        if (url.includes("/v1/sync/pull")) {
          return new Response(
            JSON.stringify({
              cursorSeq: 42,
              hasMore: false,
              documents: [
                {
                  id: "doc-odyssey",
                  spaceId: "space-1",
                  kind: "book",
                  title: "The Odyssey",
                  author: "Homer",
                  canonicalUrl: null,
                  readingStatus: "archived",
                  brainStatus: "evergreen",
                  fetchStatus: "ready",
                  readingProgress: 0.5,
                  syncSeq: 41,
                  updatedAt: "2026-11-29T12:00:00.000Z",
                  deletedAt: null,
                },
              ],
              snapshots: [],
              highlights: [
                {
                  id: "hl-odyssey-1",
                  spaceId: "space-1",
                  documentId: "doc-odyssey",
                  text: "Tell me, Muse, of the man of many turns.",
                  note: "Polytropos",
                  color: "yellow",
                  locationStart: "412",
                  contentHash: "hash-odyssey-1",
                  syncSeq: 42,
                  updatedAt: "2026-11-29T12:00:00.000Z",
                  deletedAt: null,
                },
              ],
              recallCards: [],
              notes: [],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Unauthenticated & wrong token both return 401
    expect((await app.request("/status")).status).toBe(401);
    expect(
      (
        await app.request("/status", {
          headers: { authorization: "Bearer wrong-token" },
        })
      ).status,
    ).toBe(401);

    // Health endpoint stays reachable
    expect((await app.request("/health")).status).toBe(200);

    // First USB scan uploads and syncs; second identical scan skips upload
    const scan1 = await app.request("/kindle/scan-usb", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(scan1.status).toBe(200);
    expect(((await scan1.json()) as { status: string }).status).toBe("synced");

    const scan2 = await app.request("/kindle/scan-usb", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(scan2.status).toBe(200);
    expect(((await scan2.json()) as { status: string }).status).toBe(
      "unchanged",
    );

    // Cloud HTML import forwards book annotations and updates local SQLite
    const cloudSync = await app.request("/kindle/import-cloud-html", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        libraryHtml: SAMPLE_CLOUD_LIBRARY_HTML,
        books: [
          {
            asin: "B000METIS1",
            title: "The Odyssey",
            author: "Homer",
            annotationsHtml: SAMPLE_CLOUD_ANNOTATIONS_HTML,
          },
        ],
      }),
    });
    expect(cloudSync.status).toBe(200);
    const cloudBody = (await cloudSync.json()) as {
      discoveredBooksCount: number;
      syncedBooksCount: number;
      stats: { cursorSeq: number; documentsCount: number };
    };
    expect(cloudBody.discoveredBooksCount).toBe(1);
    expect(cloudBody.syncedBooksCount).toBe(1);
    expect(cloudBody.stats.cursorSeq).toBe(42);

    // Offline local documents endpoint reads from local SQLite
    const localDocs = await app.request("/local/documents", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(localDocs.status).toBe(200);
    const docsBody = (await localDocs.json()) as {
      documents: { title: string }[];
    };
    expect(docsBody.documents.map((d) => d.title)).toEqual(["The Odyssey"]);
    expect(
      cloudCalls.filter((u) => u.includes("/v1/ingestion/kindle-clippings"))
        .length,
    ).toBe(1);

    store.close();
  });

  test("loops pullDelta across pages using (sinceXid, sinceSeq) until hasMore is false", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const requestedUrls: string[] = [];
    const pages = [
      {
        cursorXid: 50,
        cursorSeq: 10,
        nextCursor: { xid: 50, seq: 10 },
        hasMore: true,
        documents: [
          {
            id: "desk-doc-1",
            spaceId: "space-desk",
            kind: "web",
            title: "Desktop Page 1",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 10,
            syncXid: 50,
            updatedAt: "2026-11-30T00:00:01.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
      },
      {
        cursorXid: 51,
        cursorSeq: 11,
        nextCursor: { xid: 51, seq: 11 },
        hasMore: false,
        documents: [
          {
            id: "desk-doc-2",
            spaceId: "space-desk",
            kind: "web",
            title: "Desktop Page 2",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 11,
            syncXid: 51,
            updatedAt: "2026-11-30T00:00:02.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
      },
    ];

    let idx = 0;
    const stats = await pullDelta({
      store,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-desk",
      limit: 1,
      fetchFn: async (url) => {
        requestedUrls.push(url);
        const page = pages[idx];
        idx += 1;
        return new Response(JSON.stringify(page), { status: 200 });
      },
    });

    expect(requestedUrls).toEqual([
      "http://cloud.local/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=1",
      "http://cloud.local/v1/sync/pull?sinceXid=50&sinceSeq=10&limit=1",
    ]);
    expect(stats.documentsCount).toBe(2);
    expect(store.getSyncCursor()).toEqual({ xid: 51, seq: 11 });

    await expect(
      pullDelta({
        store,
        cloudApiBaseUrl: "http://cloud.local",
        cloudAuthToken: "expired-desk",
        fetchFn: async () => new Response("Unauthorized", { status: 401 }),
      }),
    ).rejects.toThrow("Sync pull failed with HTTP 401");

    await expect(
      pullDelta({
        store,
        cloudApiBaseUrl: "http://cloud.local",
        cloudAuthToken: "forbidden-desk",
        fetchFn: async () => new Response("Forbidden", { status: 403 }),
      }),
    ).rejects.toThrow("Sync pull failed with HTTP 403");

    store.close();
  });

  test("rejects cloud-backed routes with 409 when cloudSyncEnabled is false while keeping local reads available", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const token = generateLaunchToken();
    const cloudCalls: string[] = [];
    const app = createCompanionApp({
      launchToken: token,
      store,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "",
      cloudSyncEnabled: false,
      cloudSyncDisabledReason: "Space switch was cancelled.",
      kindleUsbPath: clippingsFile,
      fetchFn: async (url) => {
        cloudCalls.push(url);
        return new Response("{}", { status: 200 });
      },
    });

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const statusResp = await app.request("/status", { headers });
    expect(statusResp.status).toBe(200);
    expect(StatusResponseSchema.parse(await statusResp.json())).toEqual({
      cloudSyncEnabled: false,
      cloudSyncDisabledReason: "Space switch was cancelled.",
    });

    const blockedRequests = [
      app.request("/sync/now", { method: "POST", headers }),
      app.request("/kindle/scan-usb", { method: "POST", headers }),
      app.request("/kindle/import-clippings", {
        method: "POST",
        headers,
        body: JSON.stringify({ clippingsText: SAMPLE_CLIPPINGS }),
      }),
      app.request("/kindle/import-cloud-html", {
        method: "POST",
        headers,
        body: JSON.stringify({ books: [] }),
      }),
      app.request("/quick-capture", {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "https://almetia.com/blocked" }),
      }),
    ];

    for (const resp of await Promise.all(blockedRequests)) {
      expect(resp.status).toBe(409);
      expect(ErrorResponseSchema.parse(await resp.json())).toEqual({
        error: "Space switch was cancelled.",
      });
    }

    expect(cloudCalls).toEqual([]);
    expect(
      (
        await app.request("/local/documents", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(200);

    store.close();
  });
});
