import { beforeEach, describe, expect, test } from "bun:test";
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

async function createPopulatedSpaceAStore() {
  const driver = await openAutoSqlite(":memory:");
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
});
