import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  createChunkedSecureStorage,
  performMobileLocalWipe,
  performMobileSpaceSwitch,
  type SecureStoreBackend,
} from "./auth/sign-out";
import { discardFailedOutboxEntry } from "./failed-outbox";
import {
  executeActiveMobileSpaceSync,
  readAuthorizedRecallCards,
  readVerifiedLibraryView,
  refreshLibraryView,
  resetMobileSpaceVerificationState,
  subscribeMobileSpaceView,
} from "./mobile-space-view";
import {
  queueOfflineReview,
  runActiveMobileSpaceSync,
  syncMobileSpace,
} from "./mobile-sync";
import { syncMobileSessionUser } from "./sync-lifecycle";
import {
  clearDailyRecallWidget,
  type DailyRecallWidgetProps,
  SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
} from "./widget-props";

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
    learningEnrolments: [
      {
        id: "enr-space-a",
        spaceId: "space-a",
        highlightId: "hl-space-a",
        noteId: null,
        status: "active",
        enrolledAt: "2026-11-30T00:00:02.000Z",
        syncSeq: 3,
        syncXid: 40,
        updatedAt: "2026-11-30T00:00:02.000Z",
        deletedAt: null,
      },
    ],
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
  beforeEach(resetMobileSpaceVerificationState);
  afterEach(resetMobileSpaceVerificationState);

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

  test("prevents a stale Library refresh from overwriting active_user_id when the account switches to User B", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-stale-refresh-"));
    const dbPath = join(dir, "mobile.db");
    try {
      const store = await createPopulatedSpaceAStore(dbPath);
      store.setActiveSpaceOwner("space-a", "user-a");

      const spaceBDelta = {
        cursorXid: 60,
        cursorSeq: 3,
        nextCursor: { xid: 60, seq: 3 },
        hasMore: false,
        documents: [
          {
            id: "doc-space-b",
            spaceId: "space-b",
            kind: "web",
            title: "Secret Space B Title",
            author: "User B",
            canonicalUrl: "https://almetia.com/space-b",
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 60,
            updatedAt: "2026-11-30T02:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [
          {
            id: "hl-space-b",
            spaceId: "space-b",
            documentId: "doc-space-b",
            text: "Space B private highlight",
            note: null,
            color: null,
            locationStart: null,
            contentHash: "hash-b",
            syncSeq: 2,
            syncXid: 60,
            updatedAt: "2026-11-30T02:00:01.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [
          {
            id: "card-space-b",
            spaceId: "space-b",
            highlightId: "hl-space-b",
            mode: "cloze",
            front: "Space B Recall prompt",
            back: "Secret Space B answer",
            dueAt: "2026-11-30T00:00:00.000Z",
            reps: 0,
            muted: false,
            syncSeq: 3,
            syncXid: 60,
            updatedAt: "2026-11-30T02:00:02.000Z",
            deletedAt: null,
          },
        ],
        notes: [],
        learningEnrolments: [
          {
            id: "enr-space-b",
            spaceId: "space-b",
            highlightId: "hl-space-b",
            noteId: null,
            status: "active",
            enrolledAt: "2026-11-30T02:00:02.000Z",
            syncSeq: 3,
            syncXid: 60,
            updatedAt: "2026-11-30T02:00:02.000Z",
            deletedAt: null,
          },
        ],
      };

      const staleRefreshA = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store,
            userId: "user-b",
            apiBaseUrl: "http://api.local",
            authToken: "jwt-b",
            nowIso: "2026-11-30T02:05:00.000Z",
            confirmPendingChanges: () => true,
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(JSON.stringify({ id: "space-b" }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify(spaceBDelta), { status: 200 });
            },
          }),
        }),
      });

      expect(staleRefreshA).toEqual({
        docs: [],
        failedItems: [],
        syncError: null,
        verified: false,
      });
      expect(store.getActiveSpaceId()).toBe("space-b");
      expect(store.getVerifiedUserId()).toBe("user-b");

      let releaseStaleSync: (() => void) | undefined;
      const staleSyncGate = new Promise<void>((resolve) => {
        releaseStaleSync = resolve;
      });
      syncMobileSessionUser("user-a");
      const concurrentRefreshA = refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => {
          await staleSyncGate;
          return {
            ok: true,
            result: {
              flushedCount: 0,
              failedCount: 0,
              queuedCount: 0,
              requiresSignIn: false,
              spaceId: "space-b",
              userId: "user-a",
              stats: store.getStats(),
              widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
            },
          };
        },
      });
      syncMobileSessionUser("user-b");
      releaseStaleSync?.();
      expect(await concurrentRefreshA).toEqual({
        docs: [],
        failedItems: [],
        syncError: null,
        verified: false,
      });
      expect(store.getActiveSpaceId()).toBe("space-b");
      expect(store.getVerifiedUserId()).toBe("user-b");

      store.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      expect(reopenedStore.getActiveSpaceId()).toBe("space-b");
      expect(reopenedStore.getVerifiedUserId()).toBe("user-b");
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
          nowIso: "2026-11-30T02:10:00.000Z",
        }),
      ).toEqual([]);
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-b",
          getStore: () => reopenedStore,
        }).docs.map((d) => d.title),
      ).toEqual(["Secret Space B Title"]);
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-b",
          getStore: () => reopenedStore,
          nowIso: "2026-11-30T02:10:00.000Z",
        }).map((c) => c.back),
      ).toEqual(["Secret Space B answer"]);

      reopenedStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clears active_user_id and both views immediately on HTTP 403 from sync pull and outbox flush", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-403-pull-"));
    const dbPath = join(dir, "mobile.db");
    let unsubscribe = () => {};
    try {
      const store = await createPopulatedSpaceAStore(dbPath);
      store.setActiveSpaceOwner("space-a", "user-a");

      let liveDocs = readVerifiedLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
      }).docs;
      let liveCards = readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso: "2026-11-30T01:00:00.000Z",
      });
      expect(liveDocs.map((d) => d.title)).toEqual(["Secret Space A Title"]);
      expect(liveCards.map((c) => c.front)).toEqual([
        "Secret Space A card text",
      ]);

      unsubscribe = subscribeMobileSpaceView(() => {
        liveDocs = readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => store,
        }).docs;
        liveCards = readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:00:00.000Z",
        });
      });

      const outcome403Pull = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store,
            userId: "user-a",
            apiBaseUrl: "http://api.local",
            authToken: "revoked-on-pull",
            nowIso: "2026-11-30T01:00:00.000Z",
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(JSON.stringify({ id: "space-a" }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify({ message: "Forbidden" }), {
                status: 403,
              });
            },
          }),
        }),
      });

      expect(outcome403Pull.verified).toBe(false);
      expect(outcome403Pull.docs).toEqual([]);
      expect(outcome403Pull.failedItems).toEqual([]);
      expect(outcome403Pull.syncError).toBe("Sign in to sync your Space.");
      expect(liveDocs).toEqual([]);
      expect(liveCards).toEqual([]);
      expect(store.getVerifiedUserId()).toBeNull();

      unsubscribe();
      unsubscribe = () => {};
      store.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();
      expect(reopenedStore.getVerifiedUserId()).toBeNull();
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

      reopenedStore.setActiveSpaceOwner("space-a", "user-a");
      reopenedStore.enqueueOutbox(
        "pending-403-flush",
        "save_url",
        { url: "https://almetia.com/flush-403" },
        { spaceId: "space-a", createdAtIso: "2026-11-30T01:00:00.000Z" },
      );

      const outcome403Flush = await refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => reopenedStore,
        sync: async () => ({
          ok: true,
          result: await syncMobileSpace({
            store: reopenedStore,
            userId: "user-a",
            apiBaseUrl: "http://api.local",
            authToken: "revoked-on-flush",
            nowIso: "2026-11-30T01:05:00.000Z",
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(JSON.stringify({ id: "space-a" }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify({ message: "Forbidden" }), {
                status: 403,
              });
            },
          }),
        }),
      });

      expect(outcome403Flush.verified).toBe(false);
      expect(outcome403Flush.docs).toEqual([]);
      expect(outcome403Flush.syncError).toBe("Sign in to sync your Space.");
      expect(reopenedStore.getVerifiedUserId()).toBeNull();
      expect(reopenedStore.getOutboxItem("pending-403-flush")?.status).toBe(
        "queued",
      );

      reopenedStore.close();
    } finally {
      unsubscribe();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clears active_user_id and both views before confirmation on Space mismatch and keeps obsolete Space closed after Cancel and restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-space-mismatch-"));
    const dbPath = join(dir, "mobile.db");
    let unsubscribe = () => {};
    try {
      const store = await createPopulatedSpaceAStore(dbPath);
      store.setActiveSpaceOwner("space-a", "user-a");
      store.enqueueOutbox(
        "pending-a-keep",
        "save_url",
        { url: "https://almetia.com/keep-pending" },
        { spaceId: "space-a" },
      );

      let liveDocs = readVerifiedLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
      }).docs;
      let liveCards = readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso: "2026-11-30T01:00:00.000Z",
      });
      expect(liveDocs.map((d) => d.title)).toEqual(["Secret Space A Title"]);
      expect(liveCards.map((c) => c.front)).toEqual([
        "Secret Space A card text",
      ]);

      unsubscribe = subscribeMobileSpaceView(() => {
        liveDocs = readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => store,
        }).docs;
        liveCards = readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:00:00.000Z",
        });
      });

      let markPromptOpened: (() => void) | undefined;
      const promptOpened = new Promise<void>((resolve) => {
        markPromptOpened = resolve;
      });
      let resolvePrompt: ((confirmed: boolean) => void) | undefined;
      const promptDecision = new Promise<boolean>((resolve) => {
        resolvePrompt = resolve;
      });

      const refreshPromise = refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        sync: async () => {
          const result = await syncMobileSpace({
            store,
            userId: "user-a",
            apiBaseUrl: "http://api.local",
            authToken: "jwt-a-reassigned",
            nowIso: "2026-11-30T01:10:00.000Z",
            confirmPendingChanges: () => {
              markPromptOpened?.();
              return promptDecision;
            },
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(
                  JSON.stringify({ id: "space-a-reassigned" }),
                  { status: 200 },
                );
              }
              return new Response("unexpected", { status: 500 });
            },
          });
          if (result.pendingSpaceSwitchCount !== undefined) {
            return {
              ok: false,
              reason: "pending_space_switch_confirmation",
              pendingCount: result.pendingSpaceSwitchCount,
            };
          }
          return { ok: true, result };
        },
      });

      await promptOpened;

      expect(store.getVerifiedUserId()).toBeNull();
      expect(liveDocs).toEqual([]);
      expect(liveCards).toEqual([]);
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => store,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:10:00.000Z",
        }),
      ).toEqual([]);
      expect(store.getActiveSpaceId()).toBe("space-a");
      expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-space-a"]);
      expect(store.getOutboxItem("pending-a-keep")).not.toBeNull();

      resolvePrompt?.(false);
      const outcome = await refreshPromise;
      expect(outcome.verified).toBe(false);
      expect(outcome.docs).toEqual([]);
      expect(outcome.failedItems).toEqual([]);
      expect(store.getVerifiedUserId()).toBeNull();

      unsubscribe();
      unsubscribe = () => {};
      store.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      expect(reopenedStore.getActiveSpaceId()).toBe("space-a");
      expect(reopenedStore.getVerifiedUserId()).toBeNull();
      expect(reopenedStore.getOutboxItem("pending-a-keep")).not.toBeNull();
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
          nowIso: "2026-11-30T01:15:00.000Z",
        }),
      ).toEqual([]);

      reopenedStore.close();
    } finally {
      unsubscribe();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("excludes cards with queued or failed offline reviews from focus-triggered Recall reloads and restores them on discard", async () => {
    const store = await createPopulatedSpaceAStore();
    store.setActiveSpaceOwner("space-a", "user-a");
    store.applyDelta({
      cursorXid: 41,
      cursorSeq: 4,
      nextCursor: { xid: 41, seq: 4 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: "card-space-a-2",
          spaceId: "space-a",
          highlightId: "hl-space-a",
          mode: "cloze",
          front: "Second due card",
          back: "Second answer",
          dueAt: "2026-11-30T00:05:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 4,
          syncXid: 41,
          updatedAt: "2026-11-30T00:05:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
    });

    const nowIso = "2026-11-30T01:00:00.000Z";
    expect(
      readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso,
      }).map((c) => c.id),
    ).toEqual(["card-space-a", "card-space-a-2"]);

    queueOfflineReview(store, {
      id: "review:card-space-a:1",
      cardId: "card-space-a",
      rating: 3,
      spaceId: "space-a",
    });

    expect(
      readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso,
        limit: 1,
      }).map((c) => c.id),
    ).toEqual(["card-space-a-2"]);

    store.markFailed("review:card-space-a:1", "HTTP 422: Invalid card state");
    expect(
      readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso,
      }).map((c) => c.id),
    ).toEqual(["card-space-a-2"]);

    discardFailedOutboxEntry(store, "review:card-space-a:1", "space-a");
    expect(
      readAuthorizedRecallCards({
        sessionUserId: "user-a",
        getStore: () => store,
        nowIso,
      }).map((c) => c.id),
    ).toEqual(["card-space-a", "card-space-a-2"]);

    store.close();
  });

  test("prevents an older Library sync paused at its final session read from restoring active_user_id and views after a newer HTTP 403", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-stale-403-"));
    const dbPath = join(dir, "mobile.db");
    try {
      const store = await createPopulatedSpaceAStore(dbPath);
      store.setActiveSpaceOwner("space-a", "user-a");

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

      let markFinalReadPaused: (() => void) | undefined;
      const finalReadPaused = new Promise<void>((resolve) => {
        markFinalReadPaused = resolve;
      });
      let releaseFinalRead: ((userId: string | null) => void) | undefined;
      const finalReadGate = new Promise<string | null>((resolve) => {
        releaseFinalRead = resolve;
      });

      let sync1NetworkDone = false;
      const sync1Promise = refreshLibraryView({
        sessionUserId: "user-a",
        getStore: () => store,
        getCurrentSessionUserId: () => {
          if (sync1NetworkDone) {
            markFinalReadPaused?.();
            return finalReadGate;
          }
          return "user-a";
        },
        sync: async () => {
          const result = await syncMobileSpace({
            store,
            userId: "user-a",
            apiBaseUrl: "http://api.local",
            authToken: "jwt-a-ok",
            nowIso: "2026-11-30T01:00:00.000Z",
            fetchFn: async (url) => {
              if (url.endsWith("/v1/space/me")) {
                return new Response(JSON.stringify({ id: "space-a" }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify(emptyDelta), { status: 200 });
            },
          });
          sync1NetworkDone = true;
          return { ok: true, result };
        },
      });

      await finalReadPaused;

      const sync2Result = await syncMobileSpace({
        store,
        userId: "user-a",
        apiBaseUrl: "http://api.local",
        authToken: "jwt-a-revoked",
        nowIso: "2026-11-30T01:01:00.000Z",
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-a" }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ message: "Forbidden" }), {
            status: 403,
          });
        },
      });
      expect(sync2Result.requiresSignIn).toBe(true);
      expect(store.getVerifiedUserId()).toBeNull();

      releaseFinalRead?.("user-a");
      const sync1Outcome = await sync1Promise;

      expect(sync1Outcome).toEqual({
        docs: [],
        failedItems: [],
        syncError: null,
        verified: false,
      });
      expect(store.getVerifiedUserId()).toBeNull();
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => store,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => store,
          nowIso: "2026-11-30T01:02:00.000Z",
        }),
      ).toEqual([]);

      store.close();
      resetMobileSpaceVerificationState();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      expect(reopenedStore.getVerifiedUserId()).toBeNull();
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
          nowIso: "2026-11-30T01:03:00.000Z",
        }),
      ).toEqual([]);

      reopenedStore.setActiveSpaceOwner("space-a", "user-a");

      let markActiveFinalReadPaused: (() => void) | undefined;
      const activeFinalReadPaused = new Promise<void>((resolve) => {
        markActiveFinalReadPaused = resolve;
      });
      let releaseActiveFinalRead: (() => void) | undefined;
      const activeFinalReadGate = new Promise<void>((resolve) => {
        releaseActiveFinalRead = resolve;
      });
      let sync1SessionCalls = 0;

      const activeSync1Promise = executeActiveMobileSpaceSync({
        getSession: async () => {
          sync1SessionCalls += 1;
          if (sync1SessionCalls === 3) {
            markActiveFinalReadPaused?.();
            await activeFinalReadGate;
          }
          return {
            access_token: "jwt-a-ok",
            user: { id: "user-a" },
          };
        },
        getStore: () => reopenedStore,
        getOpenStore: () => reopenedStore,
        apiBaseUrl: "http://api.local",
        nowIso: "2026-11-30T01:05:00.000Z",
        switchSpace: async () => ({ status: "unchanged" }),
        updateWidget: () => {},
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-a" }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify(emptyDelta), { status: 200 });
        },
      });

      await activeFinalReadPaused;

      const activeSync2Outcome = await executeActiveMobileSpaceSync({
        getSession: async () => ({
          access_token: "jwt-a-revoked",
          user: { id: "user-a" },
        }),
        getStore: () => reopenedStore,
        getOpenStore: () => reopenedStore,
        apiBaseUrl: "http://api.local",
        nowIso: "2026-11-30T01:06:00.000Z",
        switchSpace: async () => ({ status: "unchanged" }),
        updateWidget: () => {},
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-a" }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ message: "Forbidden" }), {
            status: 403,
          });
        },
      });
      expect(activeSync2Outcome.ok).toBe(true);
      if (activeSync2Outcome.ok) {
        expect(activeSync2Outcome.result.requiresSignIn).toBe(true);
      }
      expect(reopenedStore.getVerifiedUserId()).toBeNull();

      releaseActiveFinalRead?.();
      const activeSync1Outcome = await activeSync1Promise;
      expect(activeSync1Outcome).toEqual({ ok: false, reason: "cancelled" });
      expect(reopenedStore.getVerifiedUserId()).toBeNull();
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
          nowIso: "2026-11-30T01:07:00.000Z",
        }),
      ).toEqual([]);

      reopenedStore.close();
      resetMobileSpaceVerificationState();

      const restartedDriver = await openAutoSqlite(dbPath);
      const restartedStore = createLocalSpaceStore(restartedDriver);
      restartedStore.initSchema();
      expect(restartedStore.getVerifiedUserId()).toBeNull();
      expect(
        readVerifiedLibraryView({
          sessionUserId: "user-a",
          getStore: () => restartedStore,
        }),
      ).toEqual({ docs: [], failedItems: [] });
      expect(
        readAuthorizedRecallCards({
          sessionUserId: "user-a",
          getStore: () => restartedStore,
          nowIso: "2026-11-30T01:08:00.000Z",
        }),
      ).toEqual([]);

      restartedStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clears Daily Recall widget snapshot before Space switch prompt, keeps it cleared on Cancel, and clears it on pull or auth HTTP 403", async () => {
    const store = await createPopulatedSpaceAStore();
    store.setActiveSpaceOwner("space-a", "user-a");
    store.enqueueOutbox(
      "pending-widget-switch",
      "save_url",
      { url: "https://almetia.com/pending-widget" },
      { spaceId: "space-a" },
    );

    const spaceASnapshot: DailyRecallWidgetProps = {
      kind: "due",
      dueCount: 1,
      nextFront: "Secret Space A card text",
      sourceTitle: "Secret Space A Title",
      deepLinkUrl: "almetia://recall",
    };
    const recordedSnapshots: DailyRecallWidgetProps[] = [];
    let currentSnapshot: DailyRecallWidgetProps = spaceASnapshot;
    const readSnapshot = (): DailyRecallWidgetProps => currentSnapshot;
    const widgetTarget = {
      updateSnapshot(props: DailyRecallWidgetProps) {
        currentSnapshot = props;
        recordedSnapshots.push(props);
      },
    };
    const resetWidget = () => {
      clearDailyRecallWidget(widgetTarget);
    };

    let markPromptOpened: (() => void) | undefined;
    const promptOpened = new Promise<void>((resolve) => {
      markPromptOpened = resolve;
    });
    let resolvePrompt: ((confirmed: boolean) => void) | undefined;
    const promptDecision = new Promise<boolean>((resolve) => {
      resolvePrompt = resolve;
    });

    const switchPromise = executeActiveMobileSpaceSync(
      {
        getSession: async () => ({
          access_token: "jwt-b",
          user: { id: "user-b" },
        }),
        getStore: () => store,
        getOpenStore: () => store,
        apiBaseUrl: "http://api.local",
        nowIso: "2026-11-30T01:00:00.000Z",
        switchSpace: async (nextSpaceId, switchOptions) => {
          const outcome = await performMobileSpaceSwitch({
            store,
            nextSpaceId,
            clearSessionKeys: false,
            signal: switchOptions.signal,
            resetWidget,
            ...(switchOptions.confirmPendingChanges !== undefined
              ? { confirmDiscardPending: switchOptions.confirmPendingChanges }
              : {}),
          });
          if (outcome.status === "cancelled") {
            return { status: "cancelled", pendingCount: outcome.pendingCount };
          }
          return { status: outcome.status };
        },
        updateWidget: (props) => {
          widgetTarget.updateSnapshot(props);
        },
        resetWidget,
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-b" }), {
              status: 200,
            });
          }
          return new Response("unexpected", { status: 500 });
        },
      },
      {
        confirmPendingChanges: () => {
          markPromptOpened?.();
          return promptDecision;
        },
      },
    );

    await promptOpened;
    expect(readSnapshot()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    expect(recordedSnapshots).toEqual([SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS]);

    resolvePrompt?.(false);
    const switchOutcome = await switchPromise;
    expect(switchOutcome).toEqual({
      ok: false,
      reason: "pending_space_switch_confirmation",
      pendingCount: 2,
    });
    expect(readSnapshot()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    widgetTarget.updateSnapshot(spaceASnapshot);
    store.setActiveSpaceOwner("space-a", "user-a");

    const pull403Outcome = await executeActiveMobileSpaceSync({
      getSession: async () => ({
        access_token: "jwt-a-revoked-pull",
        user: { id: "user-a" },
      }),
      getStore: () => store,
      getOpenStore: () => store,
      apiBaseUrl: "http://api.local",
      nowIso: "2026-11-30T01:05:00.000Z",
      switchSpace: async () => ({ status: "unchanged" }),
      updateWidget: (props) => {
        widgetTarget.updateSnapshot(props);
      },
      resetWidget,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/documents/save-url")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "Forbidden" }), {
          status: 403,
        });
      },
    });
    expect(pull403Outcome.ok).toBe(true);
    if (pull403Outcome.ok) {
      expect(pull403Outcome.result.requiresSignIn).toBe(true);
      expect(pull403Outcome.result.widgetProps).toEqual(
        SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
      );
    }
    expect(readSnapshot()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    widgetTarget.updateSnapshot(spaceASnapshot);
    store.setActiveSpaceOwner("space-a", "user-a");
    store.enqueueOutbox(
      "pending-flush-403-widget",
      "save_url",
      { url: "https://almetia.com/flush-403-widget" },
      { spaceId: "space-a", createdAtIso: "2026-11-30T01:05:30.000Z" },
    );

    const flush403Outcome = await executeActiveMobileSpaceSync({
      getSession: async () => ({
        access_token: "jwt-a-revoked-flush",
        user: { id: "user-a" },
      }),
      getStore: () => store,
      getOpenStore: () => store,
      apiBaseUrl: "http://api.local",
      nowIso: "2026-11-30T01:05:45.000Z",
      switchSpace: async () => ({ status: "unchanged" }),
      updateWidget: (props) => {
        widgetTarget.updateSnapshot(props);
      },
      resetWidget,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ message: "Forbidden" }), {
          status: 403,
        });
      },
    });
    expect(flush403Outcome.ok).toBe(true);
    if (flush403Outcome.ok) {
      expect(flush403Outcome.result.requiresSignIn).toBe(true);
    }
    expect(readSnapshot()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    widgetTarget.updateSnapshot(spaceASnapshot);
    store.setActiveSpaceOwner("space-a", "user-a");

    const spaceMe401Outcome = await runActiveMobileSpaceSync({
      getAccessToken: async () => "jwt-a-expired",
      getStore: () => store,
      apiBaseUrl: "http://api.local",
      userId: "user-a",
      nowIso: "2026-11-30T01:06:00.000Z",
      switchSpace: async () => ({ status: "unchanged" }),
      updateWidget: (props) => {
        widgetTarget.updateSnapshot(props);
      },
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unauthorized" }), {
          status: 401,
        }),
    });
    expect(spaceMe401Outcome.ok).toBe(true);
    if (spaceMe401Outcome.ok) {
      expect(spaceMe401Outcome.result.requiresSignIn).toBe(true);
    }
    expect(readSnapshot()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    widgetTarget.updateSnapshot(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    const untrustedWrites: DailyRecallWidgetProps[] = [];
    const untrustedOutcome = await runActiveMobileSpaceSync({
      getAccessToken: async () => "jwt-a",
      getStore: () => store,
      apiBaseUrl: "http://api.local",
      userId: "user-a",
      nowIso: "2026-11-30T01:07:00.000Z",
      switchSpace: async () => ({ status: "unchanged" }),
      updateWidget: (props) => {
        untrustedWrites.push(props);
      },
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        store.clearVerifiedUserId();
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
    });
    expect(untrustedOutcome.ok).toBe(true);
    expect(untrustedWrites).toEqual([]);

    store.close();
  });
});
