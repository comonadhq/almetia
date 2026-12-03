import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import { scanAppleBooksLocal } from "./apple-books-local";
import { scanKoboUsb } from "./kobo-usb";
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
      app.request("/apple-books/scan-local", { method: "POST", headers }),
      app.request("/kobo/scan-usb", { method: "POST", headers }),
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

  test("opens Apple Books and Kobo SQLite databases read-only without mutating files and handles missing, permission, and corrupt states [control:b30-local-sqlite-readonly]", async () => {
    const scanDir = await mkdtemp(join(tmpdir(), "almetia-b30-ro-"));
    try {
      const missingAb = await scanAppleBooksLocal({
        libraryPath: join(scanDir, "no-lib"),
        annotationPath: join(scanDir, "no-ann"),
        previousSha256: null,
      });
      expect(missingAb).toEqual({ status: "missing", sha256: null });

      const missingKobo = await scanKoboUsb({
        sqlitePath: join(scanDir, "no-kobo.sqlite"),
        previousSha256: null,
      });
      expect(missingKobo).toEqual({ status: "missing", sha256: null });

      const libDir = join(scanDir, "BKLibrary");
      const annDir = join(scanDir, "AEAnnotation");
      await mkdir(libDir, { recursive: true });
      await mkdir(annDir, { recursive: true });
      const libPath = join(libDir, "BKLibrary-1.sqlite");
      const annPath = join(annDir, "AEAnnotation-1.sqlite");
      const koboPath = join(scanDir, "KoboReader.sqlite");

      const libDb = new Database(libPath);
      libDb.exec(`
        CREATE TABLE ZBKLIBRARYASSET (
          ZASSETID TEXT,
          ZTITLE TEXT,
          ZAUTHOR TEXT
        );
        INSERT INTO ZBKLIBRARYASSET VALUES ('asset-ro-1', 'Read Only Book', 'Ada Lovelace');
      `);
      libDb.close();

      const annDb = new Database(annPath);
      annDb.exec(`
        CREATE TABLE ZAEANNOTATION (
          ZANNOTATIONASSETID TEXT,
          ZANNOTATIONSELECTEDTEXT TEXT,
          ZANNOTATIONNOTE TEXT,
          ZANNOTATIONSTYLE INTEGER,
          ZANNOTATIONLOCATION TEXT,
          ZFUTUREPROOFING5 TEXT,
          ZANNOTATIONCREATIONDATE REAL,
          ZANNOTATIONDELETED INTEGER
        );
        INSERT INTO ZAEANNOTATION VALUES (
          'asset-ro-1',
          'Read-only scans must never alter local e-reader files.',
          'Check bytes and mtime',
          1,
          'epubcfi(/6/2!/4/2)',
          'Chapter 1',
          780000000,
          0
        );
      `);
      annDb.close();

      const koboDb = new Database(koboPath);
      koboDb.exec(`
        CREATE TABLE content (ContentID TEXT, Title TEXT, Attribution TEXT);
        CREATE TABLE Bookmark (
          BookmarkID TEXT,
          VolumeID TEXT,
          ContentID TEXT,
          Text TEXT,
          Annotation TEXT,
          StartContainerPath TEXT,
          Color INTEGER,
          Hidden TEXT,
          DateCreated TEXT
        );
        INSERT INTO content VALUES ('vol-ro-1', 'Kobo Read Only', 'Alan Turing');
        INSERT INTO content VALUES ('ch-ro-1', 'Chapter 1', NULL);
        INSERT INTO Bookmark VALUES (
          'bm-ro-1',
          'vol-ro-1',
          'ch-ro-1',
          'Computing machinery must remain untouched by read-only scanners.',
          'Verified read-only',
          'span#kobo.1.1',
          0,
          'false',
          '2026-11-01T10:00:00Z'
        );
      `);
      koboDb.close();

      const beforeLib = await readFile(libPath);
      const beforeAnn = await readFile(annPath);
      const beforeKobo = await readFile(koboPath);
      const beforeLibStat = await stat(libPath);
      const beforeAnnStat = await stat(annPath);
      const beforeKoboStat = await stat(koboPath);

      const abScan = await scanAppleBooksLocal({
        libraryPath: libDir,
        annotationPath: annDir,
        previousSha256: null,
      });
      expect(abScan.status).toBe("changed");
      if (abScan.status === "changed") {
        expect(abScan.annotations).toHaveLength(1);
        expect(abScan.annotations[0]?.title).toBe("Read Only Book");
      }

      const koboScan = await scanKoboUsb({
        sqlitePath: koboPath,
        previousSha256: null,
      });
      expect(koboScan.status).toBe("changed");
      if (koboScan.status === "changed") {
        expect(koboScan.bookmarks).toHaveLength(1);
        expect(koboScan.bookmarks[0]?.title).toBe("Kobo Read Only");
      }

      expect(await readFile(libPath)).toEqual(beforeLib);
      expect(await readFile(annPath)).toEqual(beforeAnn);
      expect(await readFile(koboPath)).toEqual(beforeKobo);
      expect((await stat(libPath)).mtimeMs).toBe(beforeLibStat.mtimeMs);
      expect((await stat(annPath)).mtimeMs).toBe(beforeAnnStat.mtimeMs);
      expect((await stat(koboPath)).mtimeMs).toBe(beforeKoboStat.mtimeMs);

      const deniedOpener = async () => {
        const err = Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        });
        throw err;
      };
      const deniedAb = await scanAppleBooksLocal({
        libraryPath: libPath,
        annotationPath: annPath,
        previousSha256: null,
        openReadOnlySqliteFn: deniedOpener,
      });
      expect(deniedAb.status).toBe("permission_denied");

      const deniedKobo = await scanKoboUsb({
        sqlitePath: koboPath,
        previousSha256: null,
        openReadOnlySqliteFn: deniedOpener,
      });
      expect(deniedKobo.status).toBe("permission_denied");

      const corruptPath = join(scanDir, "corrupt.sqlite");
      await writeFile(corruptPath, "not-a-valid-sqlite-database", "utf8");
      const corruptKobo = await scanKoboUsb({
        sqlitePath: corruptPath,
        previousSha256: null,
      });
      expect(corruptKobo.status).toBe("corrupt");
    } finally {
      await rm(scanDir, { recursive: true, force: true });
    }
  });

  test("scans Apple Books and Kobo SQLite via companion routes with bearer auth, -wal change detection, hash retention on 5xx, and 403/500 mapping [control:b30-desktop-sqlite-scanners] [criterion:B30-DESKTOP-UI-1]", async () => {
    const scanDir = await mkdtemp(join(tmpdir(), "almetia-b30-wal-"));
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    let abWriter: Database | null = null;
    let koboWriter: Database | null = null;

    try {
      const libPath = join(scanDir, "BKLibrary.sqlite");
      const annPath = join(scanDir, "AEAnnotation.sqlite");
      const koboPath = join(scanDir, "KoboReader.sqlite");

      const libDb = new Database(libPath);
      libDb.exec(`
        CREATE TABLE ZBKLIBRARYASSET (ZASSETID TEXT, ZTITLE TEXT, ZAUTHOR TEXT);
        INSERT INTO ZBKLIBRARYASSET VALUES ('asset-wal-1', 'WAL Book', 'Author One');
      `);
      libDb.close();

      abWriter = new Database(annPath);
      abWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      abWriter.exec(`
        CREATE TABLE ZAEANNOTATION (
          ZANNOTATIONASSETID TEXT,
          ZANNOTATIONSELECTEDTEXT TEXT,
          ZANNOTATIONNOTE TEXT,
          ZANNOTATIONSTYLE INTEGER,
          ZANNOTATIONLOCATION TEXT,
          ZFUTUREPROOFING5 TEXT,
          ZANNOTATIONCREATIONDATE REAL,
          ZANNOTATIONDELETED INTEGER
        );
        INSERT INTO ZAEANNOTATION VALUES (
          'asset-wal-1',
          'Initial Apple Books highlight.',
          'First note',
          1,
          'loc-1',
          'Ch 1',
          780000000,
          0
        );
      `);
      abWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      koboWriter = new Database(koboPath);
      koboWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      koboWriter.exec(`
        CREATE TABLE content (ContentID TEXT, Title TEXT, Attribution TEXT);
        CREATE TABLE Bookmark (
          BookmarkID TEXT,
          VolumeID TEXT,
          ContentID TEXT,
          Text TEXT,
          Annotation TEXT,
          StartContainerPath TEXT,
          Color INTEGER,
          Hidden TEXT,
          DateCreated TEXT
        );
        INSERT INTO content VALUES ('vol-wal-1', 'Kobo WAL Book', 'Author Two');
        INSERT INTO content VALUES ('ch-wal-1', 'Chapter 1', NULL);
        INSERT INTO Bookmark VALUES (
          'bm-wal-1',
          'vol-wal-1',
          'ch-wal-1',
          'Initial Kobo highlight.',
          'First kobo note',
          'span#kobo.1.1',
          0,
          'false',
          '2026-11-01T10:00:00Z'
        );
      `);
      koboWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      const token = generateLaunchToken();
      let failAppleBooksOnce = true;
      let failKoboOnce = true;
      const uploadedAppleBooksCounts: number[] = [];
      const uploadedKoboCounts: number[] = [];

      const app = createCompanionApp({
        launchToken: token,
        store,
        cloudApiBaseUrl: "http://cloud.local",
        cloudAuthToken: "cloud-jwt-b30",
        appleBooksLibraryPath: libPath,
        appleBooksAnnotationPath: annPath,
        koboUsbSqlitePath: koboPath,
        fetchFn: async (url, init) => {
          if (url.includes("/v1/ingestion/apple-books")) {
            if (failAppleBooksOnce) {
              failAppleBooksOnce = false;
              return new Response("Upstream unavailable", { status: 503 });
            }
            const parsed = z
              .object({ annotations: z.array(z.unknown()) })
              .parse(JSON.parse(String(init?.body ?? "{}")));
            uploadedAppleBooksCounts.push(parsed.annotations.length);
            return new Response(
              JSON.stringify({
                documentsCreated: 1,
                highlightsCreated: parsed.annotations.length,
                highlightsSkipped: 0,
              }),
              { status: 200 },
            );
          }
          if (url.includes("/v1/ingestion/kobo")) {
            if (failKoboOnce) {
              failKoboOnce = false;
              return new Response("Upstream unavailable", { status: 503 });
            }
            const parsed = z
              .object({ bookmarks: z.array(z.unknown()) })
              .parse(JSON.parse(String(init?.body ?? "{}")));
            uploadedKoboCounts.push(parsed.bookmarks.length);
            return new Response(
              JSON.stringify({
                documentsCreated: 1,
                highlightsCreated: parsed.bookmarks.length,
                highlightsSkipped: 0,
              }),
              { status: 200 },
            );
          }
          if (url.includes("/v1/sync/pull")) {
            return new Response(
              JSON.stringify({
                cursorSeq: 1,
                hasMore: false,
                documents: [],
                snapshots: [],
                highlights: [],
                recallCards: [],
                notes: [],
              }),
              { status: 200 },
            );
          }
          return new Response("Not found", { status: 404 });
        },
      });

      expect(
        (await app.request("/apple-books/scan-local", { method: "POST" }))
          .status,
      ).toBe(401);
      expect(
        (await app.request("/kobo/scan-usb", { method: "POST" })).status,
      ).toBe(401);

      const authHeaders = { authorization: `Bearer ${token}` };

      const abFail = await app.request("/apple-books/scan-local", {
        method: "POST",
        headers: authHeaders,
      });
      expect(abFail.status).toBe(502);

      const abRetry = await app.request("/apple-books/scan-local", {
        method: "POST",
        headers: authHeaders,
      });
      expect(abRetry.status).toBe(200);
      expect(await abRetry.json()).toMatchObject({
        status: "synced",
        extractedCount: 1,
      });

      const abUnchanged = await app.request("/apple-books/scan-local", {
        method: "POST",
        headers: authHeaders,
      });
      expect(abUnchanged.status).toBe(200);
      expect(await abUnchanged.json()).toMatchObject({ status: "unchanged" });

      abWriter.exec(`
        INSERT INTO ZAEANNOTATION VALUES (
          'asset-wal-1',
          'Uncheckpointed WAL Apple Books highlight.',
          'Added in WAL',
          2,
          'loc-2',
          'Ch 2',
          780000100,
          0
        );
      `);

      const abWalChanged = await app.request("/apple-books/scan-local", {
        method: "POST",
        headers: authHeaders,
      });
      expect(abWalChanged.status).toBe(200);
      expect(await abWalChanged.json()).toMatchObject({
        status: "synced",
        extractedCount: 2,
      });
      expect(uploadedAppleBooksCounts).toEqual([1, 2]);

      const koboFail = await app.request("/kobo/scan-usb", {
        method: "POST",
        headers: authHeaders,
      });
      expect(koboFail.status).toBe(502);

      const koboRetry = await app.request("/kobo/scan-usb", {
        method: "POST",
        headers: authHeaders,
      });
      expect(koboRetry.status).toBe(200);
      expect(await koboRetry.json()).toMatchObject({
        status: "synced",
        extractedCount: 1,
      });

      const koboUnchanged = await app.request("/kobo/scan-usb", {
        method: "POST",
        headers: authHeaders,
      });
      expect(koboUnchanged.status).toBe(200);
      expect(await koboUnchanged.json()).toMatchObject({ status: "unchanged" });

      koboWriter.exec(`
        INSERT INTO Bookmark VALUES (
          'bm-wal-2',
          'vol-wal-1',
          'ch-wal-1',
          'Uncheckpointed WAL Kobo highlight.',
          'Added in WAL',
          'span#kobo.2.1',
          1,
          'false',
          '2026-11-02T10:00:00Z'
        );
      `);

      const koboWalChanged = await app.request("/kobo/scan-usb", {
        method: "POST",
        headers: authHeaders,
      });
      expect(koboWalChanged.status).toBe(200);
      expect(await koboWalChanged.json()).toMatchObject({
        status: "synced",
        extractedCount: 2,
      });
      expect(uploadedKoboCounts).toEqual([1, 2]);

      const deniedApp = createCompanionApp({
        launchToken: token,
        store,
        cloudApiBaseUrl: "http://cloud.local",
        cloudAuthToken: "cloud-jwt-b30",
        appleBooksLibraryPath: libPath,
        appleBooksAnnotationPath: annPath,
        koboUsbSqlitePath: koboPath,
        openReadOnlySqliteFn: async () => {
          throw Object.assign(new Error("EPERM: operation not permitted"), {
            code: "EPERM",
          });
        },
      });
      expect(
        (
          await deniedApp.request("/apple-books/scan-local", {
            method: "POST",
            headers: authHeaders,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await deniedApp.request("/kobo/scan-usb", {
            method: "POST",
            headers: authHeaders,
          })
        ).status,
      ).toBe(403);

      const corruptFile = join(scanDir, "bad-kobo.sqlite");
      await writeFile(corruptFile, "corrupt-bytes", "utf8");
      const corruptApp = createCompanionApp({
        launchToken: token,
        store,
        cloudApiBaseUrl: "http://cloud.local",
        cloudAuthToken: "cloud-jwt-b30",
        koboUsbSqlitePath: corruptFile,
      });
      expect(
        (
          await corruptApp.request("/kobo/scan-usb", {
            method: "POST",
            headers: authHeaders,
          })
        ).status,
      ).toBe(500);
    } finally {
      abWriter?.close();
      koboWriter?.close();
      store.close();
      await rm(scanDir, { recursive: true, force: true });
    }
  });
});
