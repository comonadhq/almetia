import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import { generateLaunchToken } from "../companion/server";
import { initializeDesktopCompanion, spaceGuard } from "./index";

const LocalDocsResponseSchema = z.object({
  documents: z.array(z.object({ id: z.string(), title: z.string() })),
});

describe("@almetia/desktop spaceGuard", () => {
  let tempDir = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "almetia-desktop-guard-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("keeps local data for the same Space, warns when pending changes wait, and wipes SQLite file when token names a new Space", async () => {
    const dbPath = join(tempDir, "almetia-local.sqlite");
    const driver = await openAutoSqlite(dbPath);
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 2,
      nextCursor: { xid: 10, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-space-a",
          spaceId: "space-a",
          kind: "book",
          title: "Space A Book",
          author: "Homer",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.5,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-space-a",
          spaceId: "space-a",
          documentId: "doc-space-a",
          text: "Space A highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-a",
          syncSeq: 2,
          syncXid: 10,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
    });

    const sameSpace = await spaceGuard({
      store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-a",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-a" }), { status: 200 }),
    });
    expect(sameSpace.status).toBe("kept");
    expect(sameSpace.wiped).toBe(false);
    expect(sameSpace.store.listDocuments().length).toBe(1);

    sameSpace.store.enqueueOutbox(
      "desktop-pending-a",
      "save_url",
      { url: "https://almetia.com/pending" },
      { spaceId: "space-a" },
    );

    const cancelled = await spaceGuard({
      store: sameSpace.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-b" }), { status: 200 }),
      confirmDiscardPending: () => false,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.warned).toBe(true);
    expect(cancelled.store.listDocuments().length).toBe(1);

    let clearedKeys = 0;
    const switched = await spaceGuard({
      store: cancelled.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-b" }), { status: 200 }),
      confirmDiscardPending: (count) => count === 1,
      clearSessionKeys: () => {
        clearedKeys += 1;
      },
    });
    expect(switched.status).toBe("wiped");
    expect(switched.wiped).toBe(true);
    expect(switched.spaceId).toBe("space-b");
    expect(clearedKeys).toBe(1);
    expect(existsSync(dbPath)).toBe(true);
    expect(switched.store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      syncMeta: 1,
      syncOutbox: 0,
    });
    expect(switched.store.getActiveSpaceId()).toBe("space-b");
    expect(switched.store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });

    switched.store.close();
  });

  test("blocks companion cloud operations and does not start USB watcher when Space switch is cancelled or guard fails", async () => {
    const dbPath = join(tempDir, "almetia-blocked.sqlite");
    const driver = await openAutoSqlite(dbPath);
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 1,
      nextCursor: { xid: 10, seq: 1 },
      hasMore: false,
      documents: [
        {
          id: "doc-space-a",
          spaceId: "space-a",
          kind: "book",
          title: "Space A Book",
          author: "Homer",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.5,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    store.enqueueOutbox(
      "pending-space-a",
      "save_url",
      { url: "https://almetia.com/space-a" },
      { spaceId: "space-a" },
    );

    const launchToken = generateLaunchToken();
    const cloudRequests: string[] = [];
    let watcherStarts = 0;

    const spaceBDelta = {
      cursorXid: 20,
      cursorSeq: 2,
      nextCursor: { xid: 20, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-space-b",
          spaceId: "space-b",
          kind: "web",
          title: "Space B Article",
          author: null,
          canonicalUrl: "https://almetia.com/space-b",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 20,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    };

    const fetchForSpaceB = async (url: string): Promise<Response> => {
      cloudRequests.push(url);
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: "space-b" }), { status: 200 });
      }
      if (url.includes("/v1/sync/pull")) {
        return new Response(JSON.stringify(spaceBDelta), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const cancelledBoot = await initializeDesktopCompanion({
      launchToken,
      store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: fetchForSpaceB,
      confirmDiscardPending: () => false,
      startWatcher: () => {
        watcherStarts += 1;
        return { stop: () => {} };
      },
    });

    expect(cancelledBoot.cloudSyncState).toEqual({
      status: "disabled",
      reason: "space_switch_cancelled",
      message:
        "Space switch was cancelled; cloud sync is disabled until the Space guard succeeds.",
    });
    expect(cancelledBoot.startupSync).toBeNull();
    expect(cancelledBoot.usbWatcherStarted).toBe(false);
    expect(watcherStarts).toBe(0);
    expect(cloudRequests).toEqual(["http://cloud.local/v1/space/me"]);

    const authHeaders = {
      authorization: `Bearer ${launchToken}`,
      "content-type": "application/json",
    };

    const syncResp = await cancelledBoot.companion.request("/sync/now", {
      method: "POST",
      headers: authHeaders,
    });
    expect(syncResp.status).toBe(409);

    const captureResp = await cancelledBoot.companion.request(
      "/quick-capture",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "https://almetia.com/captured" }),
      },
    );
    expect(captureResp.status).toBe(409);

    const clippingsResp = await cancelledBoot.companion.request(
      "/kindle/import-clippings",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ clippingsText: "Sample clipping" }),
      },
    );
    expect(clippingsResp.status).toBe(409);

    const cloudHtmlResp = await cancelledBoot.companion.request(
      "/kindle/import-cloud-html",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ books: [] }),
      },
    );
    expect(cloudHtmlResp.status).toBe(409);

    const scanResp = await cancelledBoot.companion.request("/kindle/scan-usb", {
      method: "POST",
      headers: authHeaders,
    });
    expect(scanResp.status).toBe(409);

    expect(cloudRequests).toEqual(["http://cloud.local/v1/space/me"]);
    expect(cancelledBoot.store.listDocuments().map((d) => d.id)).toEqual([
      "doc-space-a",
    ]);

    const localDocsResp = await cancelledBoot.companion.request(
      "/local/documents",
      { headers: { authorization: `Bearer ${launchToken}` } },
    );
    expect(localDocsResp.status).toBe(200);
    expect(
      LocalDocsResponseSchema.parse(await localDocsResp.json()).documents.map(
        (d) => d.id,
      ),
    ).toEqual(["doc-space-a"]);
    cancelledBoot.stopWatcher();

    let guardErrors = 0;
    const failedGuardRequests: string[] = [];
    const failedGuardBoot = await initializeDesktopCompanion({
      launchToken,
      store: cancelledBoot.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: async (url) => {
        failedGuardRequests.push(url);
        return new Response("upstream error", { status: 500 });
      },
      startWatcher: () => {
        watcherStarts += 1;
        return { stop: () => {} };
      },
      onGuardError: () => {
        guardErrors += 1;
      },
    });
    expect(guardErrors).toBe(1);
    expect(failedGuardBoot.cloudSyncState.status).toBe("disabled");
    expect(failedGuardBoot.usbWatcherStarted).toBe(false);
    expect(watcherStarts).toBe(0);
    const blockedAfterError = await failedGuardBoot.companion.request(
      "/sync/now",
      { method: "POST", headers: authHeaders },
    );
    expect(blockedAfterError.status).toBe(409);
    expect(failedGuardRequests).toEqual(["http://cloud.local/v1/space/me"]);
    failedGuardBoot.stopWatcher();

    const approvedBoot = await initializeDesktopCompanion({
      launchToken,
      store: failedGuardBoot.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: fetchForSpaceB,
      confirmDiscardPending: () => true,
      startWatcher: () => {
        watcherStarts += 1;
        return { stop: () => {} };
      },
    });
    expect(approvedBoot.cloudSyncState).toEqual({
      status: "enabled",
      spaceId: "space-b",
      guardStatus: "wiped",
    });
    expect(approvedBoot.usbWatcherStarted).toBe(true);
    expect(watcherStarts).toBe(1);
    expect(approvedBoot.store.listDocuments().map((d) => d.id)).toEqual([
      "doc-space-b",
    ]);
    const allowedSync = await approvedBoot.companion.request("/sync/now", {
      method: "POST",
      headers: authHeaders,
    });
    expect(allowedSync.status).toBe(200);
    approvedBoot.stopWatcher();
    approvedBoot.store.close();
  });
});
