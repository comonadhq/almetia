import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  createChunkedSecureStorage,
  performMobileLocalWipe,
  type SecureStoreBackend,
} from "./auth/sign-out";
import {
  readAuthorizedRecallCards,
  readVerifiedLibraryView,
  refreshLibraryView,
  resetMobileSpaceVerificationState,
  subscribeMobileSpaceView,
} from "./mobile-space-view";
import { syncMobileSpace } from "./mobile-sync";

function createMemoryStorage() {
  const entries = new Map<string, string>();
  const backend: SecureStoreBackend = {
    async getItemAsync(key) {
      return entries.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      entries.set(key, value);
    },
    async deleteItemAsync(key) {
      entries.delete(key);
    },
  };
  return createChunkedSecureStorage(backend);
}

async function createPopulatedSpaceAStore(dbPath = ":memory:") {
  const driver = await openAutoSqlite(dbPath);
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.applyDelta({
    cursorXid: 40,
    cursorSeq: 3,
    nextCursor: { xid: 40, seq: 3 },
    hasMore: false,
    documents: [
      {
        id: "doc-space-a",
        spaceId: "space-a",
        kind: "web",
        title: "Secret Space A Title",
        author: "User A",
        canonicalUrl: "https://almetia.com/space-a",
        readingStatus: "archived",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 0,
        syncSeq: 1,
        syncXid: 40,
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
        text: "Space A private highlight",
        note: null,
        color: null,
        locationStart: null,
        contentHash: "hash-a",
        syncSeq: 2,
        syncXid: 40,
        updatedAt: "2026-11-30T00:00:01.000Z",
        deletedAt: null,
      },
    ],
    recallCards: [
      {
        id: "card-space-a",
        spaceId: "space-a",
        highlightId: "hl-space-a",
        mode: "cloze",
        front: "Secret Space A card text",
        back: "Secret",
        dueAt: "2026-11-30T00:00:00.000Z",
        reps: 0,
        muted: false,
        syncSeq: 3,
        syncXid: 40,
        updatedAt: "2026-11-30T00:00:02.000Z",
        deletedAt: null,
      },
    ],
    notes: [],
  });
  store.enqueueOutbox(
    "failed-a-1",
    "save_url",
    { url: "https://almetia.com/failed-a" },
    { spaceId: "space-a" },
  );
  store.markFailed("failed-a-1", "HTTP 400: Bad link");
  return store;
}

describe("@almetia/mobile Library and Daily Recall Space isolation", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
  });

  test("never exposes Space A cached documents or failed ops to User B after HTTP 401 or failed /v1/space/me lookup", async () => {
    const store = await createPopulatedSpaceAStore();

    const unverifiedBeforeSync = readVerifiedLibraryView({
      sessionUserId: "user-b",
      getStore: () => store,
    });
    expect(unverifiedBeforeSync).toEqual({ docs: [], failedItems: [] });

    const outcome401 = await refreshLibraryView({
      sessionUserId: "user-b",
      getStore: () => store,
      sync: async () => ({
        ok: true,
        result: await syncMobileSpace({
          store,
          apiBaseUrl: "http://api.local",
          authToken: "expired-b",
          fetchFn: async () =>
            new Response(JSON.stringify({ message: "Unauthorized" }), {
              status: 401,
            }),
        }),
      }),
    });
    expect(outcome401.verified).toBe(false);
    expect(outcome401.docs).toEqual([]);
    expect(outcome401.failedItems).toEqual([]);
    expect(outcome401.syncError).toBe("Sign in to sync your Space.");
    expect(
      readVerifiedLibraryView({
        sessionUserId: "user-b",
        getStore: () => store,
      }),
    ).toEqual({ docs: [], failedItems: [] });

    const outcome500 = await refreshLibraryView({
      sessionUserId: "user-b",
      getStore: () => store,
      sync: async () => ({
        ok: true,
        result: await syncMobileSpace({
          store,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-b",
          fetchFn: async () => new Response("upstream down", { status: 500 }),
        }),
      }),
    });
    expect(outcome500.verified).toBe(false);
    expect(outcome500.docs).toEqual([]);
    expect(outcome500.failedItems).toEqual([]);
    expect(outcome500.syncError).toContain("500");

    const recallAfterFailedLookup = readAuthorizedRecallCards({
      sessionUserId: "user-b",
      getStore: () => store,
      nowIso: "2026-11-30T01:00:00.000Z",
    });
    expect(recallAfterFailedLookup).toEqual([]);

    const outcomeCancelledSwitch = await refreshLibraryView({
      sessionUserId: "user-b",
      getStore: () => store,
      sync: async () => ({
        ok: false,
        reason: "pending_space_switch_confirmation",
        pendingCount: 1,
      }),
    });
    expect(outcomeCancelledSwitch.verified).toBe(false);
    expect(outcomeCancelledSwitch.docs).toEqual([]);
    expect(outcomeCancelledSwitch.failedItems).toEqual([]);
    expect(outcomeCancelledSwitch.syncError).toContain("1 pending change");

    const outcomeB = await refreshLibraryView({
      sessionUserId: "user-b",
      getStore: () => store,
      sync: async () => ({
        ok: true,
        result: await syncMobileSpace({
          store,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-b",
          nowIso: "2026-11-30T01:00:00.000Z",
          confirmPendingChanges: () => true,
          fetchFn: async (url) => {
            if (url.endsWith("/v1/space/me")) {
              return new Response(JSON.stringify({ id: "space-b" }), {
                status: 200,
              });
            }
            return new Response(
              JSON.stringify({
                cursorXid: 1,
                cursorSeq: 1,
                nextCursor: { xid: 1, seq: 1 },
                hasMore: false,
                documents: [
                  {
                    id: "doc-space-b",
                    spaceId: "space-b",
                    kind: "web",
                    title: "User B Doc",
                    author: null,
                    canonicalUrl: null,
                    readingStatus: "inbox",
                    brainStatus: "none",
                    fetchStatus: "ready",
                    readingProgress: 0,
                    syncSeq: 1,
                    syncXid: 1,
                    updatedAt: "2026-11-30T01:00:00.000Z",
                    deletedAt: null,
                  },
                ],
                snapshots: [],
                highlights: [],
                recallCards: [],
                notes: [],
              }),
              { status: 200 },
            );
          },
        }),
      }),
    });
    expect(outcomeB.verified).toBe(true);
    expect(outcomeB.docs.map((d) => d.title)).toEqual(["User B Doc"]);
    expect(outcomeB.failedItems).toEqual([]);
    expect(outcomeB.syncError).toBeNull();

    store.close();
  });

  test("clears Daily Recall cards and Library state immediately when session clears or local SQLite is wiped", async () => {
    const store = await createPopulatedSpaceAStore();
    let getStoreCallsAfterSignOut = 0;

    expect(
      readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso: "2026-11-30T01:00:00.000Z",
      }),
    ).toEqual([]);
    expect(
      readVerifiedLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
      }),
    ).toEqual({ docs: [], failedItems: [] });

    store.setActiveSpaceOwner("space-a", "user-a");

    const initialCards = readAuthorizedRecallCards({
      sessionUserId: "user-a",
      getStore: () => store,
      nowIso: "2026-11-30T01:00:00.000Z",
    });
    expect(initialCards.map((c) => c.front)).toEqual([
      "Secret Space A card text",
    ]);

    const afterSessionCleared = readAuthorizedRecallCards({
      sessionUserId: null,
      getStore: () => {
        getStoreCallsAfterSignOut += 1;
        return store;
      },
      nowIso: "2026-11-30T01:00:00.000Z",
    });
    expect(afterSessionCleared).toEqual([]);
    expect(getStoreCallsAfterSignOut).toBe(0);

    const switchedUserCards = readAuthorizedRecallCards({
      sessionUserId: "user-b",
      previousUserId: "user-a",
      getStore: () => store,
      nowIso: "2026-11-30T01:00:00.000Z",
    });
    expect(switchedUserCards).toEqual([]);

    let renderedCards = readAuthorizedRecallCards({
      sessionUserId: "user-a",
      getStore: () => store,
      nowIso: "2026-11-30T01:00:00.000Z",
    });
    expect(renderedCards.length).toBe(1);

    let notifications = 0;
    const unsubscribe = subscribeMobileSpaceView(() => {
      notifications += 1;
      renderedCards = readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso: "2026-11-30T01:00:00.000Z",
      });
    });

    await performMobileLocalWipe({
      store,
      storage: createMemoryStorage(),
    });

    expect(notifications).toBeGreaterThan(0);
    expect(renderedCards).toEqual([]);
    expect(
      readVerifiedLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
      }),
    ).toEqual({ docs: [], failedItems: [] });

    unsubscribe();
    store.close();
  });

  test("keeps Library and Daily Recall empty on restart when User B opens Space A disk SQLite after cancelling a Space switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-view-restart-"));
    const dbPath = join(dir, "mobile.db");
    try {
      const storeA = await createPopulatedSpaceAStore(dbPath);
      storeA.enqueueOutbox(
        "pending-a-1",
        "save_url",
        { url: "https://almetia.com/pending-a" },
        { spaceId: "space-a" },
      );

      const verifiedA = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => storeA,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store: storeA,
            apiBaseUrl: "http://api.local",
            authToken: "jwt-a",
            nowIso: "2026-11-30T01:00:00.000Z",
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(JSON.stringify({ id: "space-a" }), {
                  status: 200,
                });
              }
              if (url.includes("/v1/documents/save-url")) {
                return new Response("down", { status: 503 });
              }
              return new Response(
                JSON.stringify({
                  cursorXid: 40,
                  cursorSeq: 3,
                  nextCursor: { xid: 40, seq: 3 },
                  hasMore: false,
                  documents: [],
                  snapshots: [],
                  highlights: [],
                  recallCards: [],
                  notes: [],
                }),
                { status: 200 },
              );
            },
          }),
        }),
      });
      expect(verifiedA.verified).toBe(true);
      expect(verifiedA.docs.map((d) => d.title)).toEqual([
        "Secret Space A Title",
      ]);

      const cancelledSwitch = await refreshLibraryView({
        sessionUserId: "user-b",
        getStore: () => storeA,
        sync: async () => ({
          ok: false,
          reason: "pending_space_switch_confirmation",
          pendingCount: 2,
        }),
      });
      expect(cancelledSwitch.verified).toBe(false);
      expect(cancelledSwitch.docs).toEqual([]);
      expect(cancelledSwitch.failedItems).toEqual([]);

      storeA.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-b",
          getStore: () => reopenedStore,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-b",
          getStore: () => reopenedStore,
          nowIso: "2026-11-30T01:05:00.000Z",
        }),
      ).toEqual([]);

      reopenedStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves verified User A Library and Daily Recall on network and HTTP 503 failures in-session and after restart, and clears immediately on HTTP 401, 403, or sign-out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-view-offline-"));
    const dbPath = join(dir, "mobile.db");
    try {
      const store = await createPopulatedSpaceAStore(dbPath);
      const emptyDelta = {
        cursorXid: 40,
        cursorSeq: 3,
        nextCursor: { xid: 40, seq: 3 },
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
      };

      const verifyUserA = (targetStore: typeof store) =>
        refreshLibraryView({
          sessionUserId: "user-a",
          getStore: () => targetStore,
          sync: async () => ({
            ok: true,
            result: await syncMobileSpace({
              store: targetStore,
              apiBaseUrl: "http://api.local",
              authToken: "jwt-a",
              nowIso: "2026-11-30T01:00:00.000Z",
              fetchFn: async (url) => {
                if (url.endsWith("/v1/space/me")) {
                  return new Response(JSON.stringify({ id: "space-a" }), {
                    status: 200,
                  });
                }
                return new Response(JSON.stringify(emptyDelta), {
                  status: 200,
                });
              },
            }),
          }),
        });

      const initial = await verifyUserA(store);
      expect(initial.verified).toBe(true);
      expect(initial.docs.map((d) => d.title)).toEqual([
        "Secret Space A Title",
      ]);
      expect(initial.failedItems.map((i) => i.id)).toEqual(["failed-a-1"]);

      const networkErrorOutcome = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => {
          throw new Error("Network request failed");
        },
      });
      expect(networkErrorOutcome.verified).toBe(true);
      expect(networkErrorOutcome.syncError).toBe("Network request failed");
      expect(networkErrorOutcome.docs.map((d) => d.title)).toEqual([
        "Secret Space A Title",
      ]);
      expect(networkErrorOutcome.failedItems.map((i) => i.id)).toEqual([
        "failed-a-1",
      ]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:05:00.000Z",
        }).map((c) => c.front),
      ).toEqual(["Secret Space A card text"]);

      const http503Outcome = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store,
            apiBaseUrl: "http://api.local",
            authToken: "jwt-a",
            nowIso: "2026-11-30T01:05:00.000Z",
            fetchFn: async () => new Response("unavailable", { status: 503 }),
          }),
        }),
      });
      expect(http503Outcome.verified).toBe(true);
      expect(http503Outcome.syncError).toContain("503");
      expect(http503Outcome.docs.map((d) => d.title)).toEqual([
        "Secret Space A Title",
      ]);
      expect(http503Outcome.failedItems.map((i) => i.id)).toEqual([
        "failed-a-1",
      ]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:05:00.000Z",
        }).map((c) => c.front),
      ).toEqual(["Secret Space A card text"]);

      store.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => reopenedStore,
        }).docs.map((d) => d.title),
      ).toEqual(["Secret Space A Title"]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => reopenedStore,
          nowIso: "2026-11-30T01:05:00.000Z",
        }).map((c) => c.front),
      ).toEqual(["Secret Space A card text"]);

      const offlineAfterRestart = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => reopenedStore,
        sync: async () => {
          throw new Error("Offline after restart");
        },
      });
      expect(offlineAfterRestart.verified).toBe(true);
      expect(offlineAfterRestart.syncError).toBe("Offline after restart");
      expect(offlineAfterRestart.docs.map((d) => d.title)).toEqual([
        "Secret Space A Title",
      ]);
      expect(offlineAfterRestart.failedItems.map((i) => i.id)).toEqual([
        "failed-a-1",
      ]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => reopenedStore,
          nowIso: "2026-11-30T01:05:00.000Z",
        }).map((c) => c.front),
      ).toEqual(["Secret Space A card text"]);

      const outcome401 = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => reopenedStore,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store: reopenedStore,
            apiBaseUrl: "http://api.local",
            authToken: "expired-a",
            fetchFn: async () =>
              new Response(JSON.stringify({ message: "Unauthorized" }), {
                status: 401,
              }),
          }),
        }),
      });
      expect(outcome401.verified).toBe(false);
      expect(outcome401.docs).toEqual([]);
      expect(outcome401.failedItems).toEqual([]);
      expect(outcome401.syncError).toBe("Sign in to sync your Space.");
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => reopenedStore,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => reopenedStore,
          nowIso: "2026-11-30T01:05:00.000Z",
        }),
      ).toEqual([]);

      reopenedStore.close();
      resetMobileSpaceVerificationState();

      const after401Driver = await openAutoSqlite(dbPath);
      const after401Store = createLocalSpaceStore(after401Driver);
      after401Store.initSchema();
      expect(after401Store.getVerifiedUserId()).toBeNull();
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => after401Store,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => after401Store,
          nowIso: "2026-11-30T01:05:00.000Z",
        }),
      ).toEqual([]);

      await verifyUserA(after401Store);
      const outcome403 = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => after401Store,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store: after401Store,
            apiBaseUrl: "http://api.local",
            authToken: "forbidden-a",
            fetchFn: async () =>
              new Response(JSON.stringify({ message: "Forbidden" }), {
                status: 403,
              }),
          }),
        }),
      });
      expect(outcome403.verified).toBe(false);
      expect(outcome403.docs).toEqual([]);
      expect(outcome403.failedItems).toEqual([]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => after401Store,
          nowIso: "2026-11-30T01:05:00.000Z",
        }),
      ).toEqual([]);

      await verifyUserA(after401Store);
      await performMobileLocalWipe({
        store: after401Store,
        storage: createMemoryStorage(),
      });
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => after401Store,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => after401Store,
          nowIso: "2026-11-30T01:05:00.000Z",
        }),
      ).toEqual([]);

      after401Store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
