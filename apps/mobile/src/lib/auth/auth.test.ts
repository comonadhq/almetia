import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { createClient, type Session } from "@supabase/supabase-js";
import {
  type AppGroupFileBackend,
  createInMemoryAppGroupBackend,
  drainAppGroupShareQueue,
  PENDING_CAPTURES_DIR,
  PENDING_MEDIA_DIR,
  PROJECTS_SNAPSHOT_FILE,
  QUARANTINE_DIR,
  setDefaultAppGroupBackendForTests,
  setDefaultImageShareBackendForTests,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
  writePendingCaptureAtomic,
} from "../share-queue";
import {
  clearDailyRecallWidget,
  type DailyRecallWidgetProps,
  SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
} from "../widget-props";
import {
  createChunkedSecureStorage,
  deriveSupabaseAuthKeys,
  normalizeMobileEmail,
  parseMobileAuthCallback,
  sanitizeMobileOtpCode,
  SECURE_STORE_CHUNK_SIZE,
  type SecureStoreBackend,
} from "./secure-storage";
import {
  createAuthStateChangeHandler,
  createMobileSignOutCoordinator,
  performMobileLocalWipe,
  performMobileSignOut,
  performMobileSpaceSwitch,
  recoverPendingMobileMediaPurge,
  revokeSupabaseSessionWithLocalFallback,
} from "./sign-out";

function createLimitEnforcingBackend(maxBytes = 2048): {
  readonly backend: SecureStoreBackend;
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const backend: SecureStoreBackend = {
    async getItemAsync(key) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      if (Buffer.byteLength(value, "utf8") > maxBytes) {
        throw new Error(
          `Value exceeds ${String(maxBytes)} byte Keychain limit`,
        );
      }
      map.set(key, value);
    },
    async deleteItemAsync(key) {
      map.delete(key);
    },
  };
  return { backend, map };
}

describe("@almetia/mobile auth storage and callback helpers", () => {
  test("chunks large Supabase sessions under the 2048-byte Keychain limit and cleans stale chunks on shrink or remove", async () => {
    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);

    const largeSession = JSON.stringify({
      access_token: "a".repeat(1600),
      refresh_token: "r".repeat(1600),
      user: { id: "user-1", email: "reader@almetia.com" },
    });
    expect(Buffer.byteLength(largeSession, "utf8")).toBeGreaterThan(2048);

    await storage.setItem("sb-almetia-auth-token", largeSession);
    expect(await storage.getItem("sb-almetia-auth-token")).toBe(largeSession);
    expect(map.get("sb-almetia-auth-token.__n")).toBe("2");

    const shorter = '{"access_token":"short"}';
    await storage.setItem("sb-almetia-auth-token", shorter);
    expect(await storage.getItem("sb-almetia-auth-token")).toBe(shorter);
    expect(map.has("sb-almetia-auth-token.__1")).toBe(false);

    await storage.removeItem("sb-almetia-auth-token");
    expect(await storage.getItem("sb-almetia-auth-token")).toBeNull();
    expect(map.size).toBe(0);
  });

  test("reads legacy single-key values seamlessly", async () => {
    const { backend, map } = createLimitEnforcingBackend(2048);
    map.set("legacy-key", "legacy-value");
    const storage = createChunkedSecureStorage(backend);
    expect(await storage.getItem("legacy-key")).toBe("legacy-value");
  });

  test("parses PKCE code, token_hash, error, and non-auth callback URLs", () => {
    expect(
      parseMobileAuthCallback("almetia://auth/callback?code=pkce_12345"),
    ).toEqual({ kind: "code", code: "pkce_12345" });

    expect(
      parseMobileAuthCallback(
        "almetia://auth/callback?token_hash=th_999&type=signup",
      ),
    ).toEqual({ kind: "token_hash", tokenHash: "th_999", type: "signup" });

    expect(
      parseMobileAuthCallback(
        "almetia://auth/callback#error=access_denied&error_description=User+cancelled",
      ),
    ).toEqual({ kind: "error", message: "User cancelled" });

    expect(parseMobileAuthCallback("almetia://recall")).toEqual({
      kind: "none",
    });
  });

  test("normalizes email and sanitizes pasted 6-digit OTP codes", () => {
    expect(normalizeMobileEmail("  Alex@Almetia.COM ")).toBe(
      "alex@almetia.com",
    );
    expect(sanitizeMobileOtpCode("Code: 123 456 789")).toBe("123456");
  });

  test("warns when pending changes wait and wipes synced tables, file, and session keys on sign-out and Space switch", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 1,
      nextCursor: { xid: 10, seq: 1 },
      hasMore: false,
      documents: [
        {
          id: "doc-mobile-a",
          spaceId: "space-a",
          kind: "web",
          title: "Space A Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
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
      "pending-a-1",
      "save_url",
      { url: "https://almetia.com/pending" },
      { spaceId: "space-a" },
    );

    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a"}');

    let deletedFileCount = 0;
    let remoteSignOutCount = 0;
    let unregisteredCount = 0;

    const cancelled = await performMobileSignOut({
      store,
      storage,
      deleteLocalDatabaseFile: () => {
        deletedFileCount += 1;
      },
      signOutRemote: async () => {
        remoteSignOutCount += 1;
      },
      unregisterBackgroundSync: async () => {
        unregisteredCount += 1;
      },
      confirmDiscardPending: () => false,
    });
    expect(cancelled).toEqual({
      status: "cancelled",
      pendingCount: 1,
      warned: true,
    });
    expect(store.listDocuments().length).toBe(1);
    expect(map.size).toBeGreaterThan(0);

    const signedOut = await performMobileSignOut({
      store,
      storage,
      deleteLocalDatabaseFile: () => {
        deletedFileCount += 1;
      },
      signOutRemote: async () => {
        remoteSignOutCount += 1;
      },
      unregisterBackgroundSync: async () => {
        unregisteredCount += 1;
      },
      confirmDiscardPending: (count) => count === 1,
    });
    expect(signedOut).toEqual({
      status: "signed_out",
      discardedPendingCount: 1,
      warned: true,
    });
    expect(deletedFileCount).toBe(1);
    expect(remoteSignOutCount).toBe(1);
    expect(unregisteredCount).toBe(1);
    expect(map.size).toBe(0);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });

    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 12,
      cursorSeq: 2,
      nextCursor: { xid: 12, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-mobile-a2",
          spaceId: "space-a",
          kind: "web",
          title: "Space A Doc 2",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 12,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });

    const switched = await performMobileSpaceSwitch({
      store,
      storage,
      nextSpaceId: "space-b",
    });
    expect(switched).toEqual({
      status: "switched",
      wiped: true,
      discardedPendingCount: 0,
      warned: false,
    });
    expect(store.listDocuments()).toEqual([]);
    expect(store.getActiveSpaceId()).toBe("space-b");

    store.close();
  });

  test("invokes signOutRemote while session token is still in storage and still wipes local data if remote revocation throws", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 15,
      cursorSeq: 1,
      nextCursor: { xid: 15, seq: 1 },
      hasMore: false,
      documents: [
        {
          id: "doc-revoke-1",
          spaceId: "space-a",
          kind: "web",
          title: "Revoke Test Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 15,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });

    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);
    const liveSession = '{"access_token":"jwt-live"}';
    await storage.setItem("sb-almetia-auth-token", liveSession);

    const tokensSeenOnline: (string | null)[] = [];
    let deletedFileCount = 0;
    let unregisteredCount = 0;

    const onlineResult = await performMobileSignOut({
      store,
      storage,
      deleteLocalDatabaseFile: () => {
        deletedFileCount += 1;
      },
      unregisterBackgroundSync: async () => {
        unregisteredCount += 1;
      },
      signOutRemote: async () => {
        tokensSeenOnline.push(await storage.getItem("sb-almetia-auth-token"));
      },
    });

    expect(onlineResult).toEqual({
      status: "signed_out",
      discardedPendingCount: 0,
      warned: false,
    });
    expect(tokensSeenOnline).toEqual([liveSession]);
    expect(map.size).toBe(0);
    expect(deletedFileCount).toBe(1);
    expect(unregisteredCount).toBe(1);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });

    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 16,
      cursorSeq: 2,
      nextCursor: { xid: 16, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-revoke-2",
          spaceId: "space-a",
          kind: "web",
          title: "Offline Revoke Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 16,
          updatedAt: "2026-11-30T00:01:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });

    const offlineSession = '{"access_token":"jwt-offline"}';
    await storage.setItem("sb-almetia-auth-token", offlineSession);

    const tokensSeenOffline: (string | null)[] = [];
    const remoteErrors: unknown[] = [];
    const offlineResult = await performMobileSignOut({
      store,
      storage,
      deleteLocalDatabaseFile: () => {
        deletedFileCount += 1;
      },
      unregisterBackgroundSync: async () => {
        unregisteredCount += 1;
      },
      onRemoteSignOutError: (error) => {
        remoteErrors.push(error);
      },
      signOutRemote: async () => {
        tokensSeenOffline.push(await storage.getItem("sb-almetia-auth-token"));
        throw new Error("Network offline");
      },
    });

    expect(offlineResult).toEqual({
      status: "signed_out",
      discardedPendingCount: 0,
      warned: false,
    });
    expect(tokensSeenOffline).toEqual([offlineSession]);
    expect(remoteErrors.length).toBe(1);
    expect(map.size).toBe(0);
    expect(deletedFileCount).toBe(2);
    expect(unregisteredCount).toBe(2);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });

    store.close();
  });

  test("wipes local Space data on remote SIGNED_OUT event without recursing or colliding with in-flight sign-out", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 22,
      cursorSeq: 3,
      nextCursor: { xid: 22, seq: 3 },
      hasMore: false,
      documents: [
        {
          id: "doc-remote-signout",
          spaceId: "space-a",
          kind: "web",
          title: "Remote Signout Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 3,
          syncXid: 22,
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
      "outbox-remote-signout",
      "save_url",
      { url: "https://almetia.com/stale" },
      { spaceId: "space-a" },
    );

    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a"}');

    let signOutInFlight = true;
    let deletedFileCount = 0;
    let unregisteredCount = 0;
    const seenSessionTokens: (string | null)[] = [];
    const refreshedSession: Session = {
      access_token: "jwt-a-refreshed",
      refresh_token: "refresh-a",
      expires_in: 3600,
      token_type: "bearer",
      user: {
        id: "user-a",
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: "2026-11-30T00:00:00.000Z",
        email: "user-a@almetia.test",
      },
    };

    const handleAuthChange = createAuthStateChangeHandler({
      onSessionChange: (nextSession) => {
        seenSessionTokens.push(nextSession?.access_token ?? null);
      },
      isSignOutInFlight: () => signOutInFlight,
      wipeLocalData: () =>
        performMobileLocalWipe({
          store,
          storage,
          deleteLocalDatabaseFile: () => {
            deletedFileCount += 1;
          },
          unregisterBackgroundSync: async () => {
            unregisteredCount += 1;
          },
        }),
    });

    await handleAuthChange("SIGNED_OUT", null);
    expect(seenSessionTokens).toEqual([null]);
    expect(deletedFileCount).toBe(0);
    expect(store.listDocuments().length).toBe(1);

    signOutInFlight = false;
    await handleAuthChange("TOKEN_REFRESHED", refreshedSession);
    expect(seenSessionTokens).toEqual([null, "jwt-a-refreshed"]);
    expect(deletedFileCount).toBe(0);

    await handleAuthChange("SIGNED_OUT", null);
    expect(seenSessionTokens).toEqual([null, "jwt-a-refreshed", null]);
    expect(deletedFileCount).toBe(1);
    expect(unregisteredCount).toBe(1);
    expect(map.size).toBe(0);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });

    store.close();
  });

  test("resets Daily Recall widget snapshot on sign-out, remote sign-out failure, SIGNED_OUT event, and Space switch", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    const { backend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);

    const spaceAWidget: DailyRecallWidgetProps = {
      kind: "due",
      dueCount: 3,
      nextFront: "Secret Space A card front",
      sourceTitle: "Private Space A Book",
      deepLinkUrl: "almetia://recall",
    };

    let persistedWidget: DailyRecallWidgetProps = spaceAWidget;
    const readWidget = (): DailyRecallWidgetProps => persistedWidget;
    let snapshotWrites = 0;
    const widgetTarget = {
      updateSnapshot(props: DailyRecallWidgetProps) {
        persistedWidget = props;
        snapshotWrites += 1;
      },
    };
    const resetWidget = () => {
      clearDailyRecallWidget(widgetTarget);
    };

    store.enqueueOutbox(
      "pending-widget-1",
      "save_url",
      { url: "https://almetia.com/pending" },
      { spaceId: "space-a" },
    );

    const cancelled = await performMobileSignOut({
      store,
      storage,
      confirmDiscardPending: () => false,
      resetWidget,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(readWidget()).toEqual(spaceAWidget);
    expect(snapshotWrites).toBe(0);

    await performMobileSignOut({
      store,
      storage,
      confirmDiscardPending: () => true,
      signOutRemote: async () => {
        throw new Error("Offline sign-out");
      },
      resetWidget,
    });
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    expect(readWidget().kind).toBe("clear");
    expect(snapshotWrites).toBe(1);

    widgetTarget.updateSnapshot(spaceAWidget);
    store.setActiveSpaceId("space-a");
    const handleAuthChange = createAuthStateChangeHandler({
      onSessionChange: () => {},
      wipeLocalData: () =>
        performMobileLocalWipe({
          store,
          storage,
          resetWidget,
        }),
    });
    await handleAuthChange("SIGNED_OUT", null);
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    expect(snapshotWrites).toBe(3);

    widgetTarget.updateSnapshot(spaceAWidget);
    store.setActiveSpaceId("space-a");
    const switched = await performMobileSpaceSwitch({
      store,
      storage,
      nextSpaceId: "space-b",
      resetWidget,
    });
    expect(switched.status).toBe("switched");
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    expect(snapshotWrites).toBe(5);

    const spaceBWidget: DailyRecallWidgetProps = {
      kind: "due",
      dueCount: 1,
      nextFront: "Space B card front",
      sourceTitle: "Space B Book",
      deepLinkUrl: "almetia://recall",
    };
    widgetTarget.updateSnapshot(spaceBWidget);
    const unchanged = await performMobileSpaceSwitch({
      store,
      storage,
      nextSpaceId: "space-b",
      resetWidget,
    });
    expect(unchanged.status).toBe("unchanged");
    expect(readWidget()).toEqual(spaceBWidget);
    expect(snapshotWrites).toBe(6);

    store.close();
  });

  test("falls back to local Supabase sign-out on offline or 5xx error so GoTrueClient clears session and emits SIGNED_OUT", async () => {
    const { backend } = createLimitEnforcingBackend(2048);
    const supabaseUrl = "https://almetia.supabase.co";
    const storage = createChunkedSecureStorage(
      backend,
      SECURE_STORE_CHUNK_SIZE,
      deriveSupabaseAuthKeys(supabaseUrl),
    );
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const storedSession = JSON.stringify({
      access_token: "jwt-offline-user-a",
      refresh_token: "refresh-offline-user-a",
      expires_in: 3600,
      expires_at: futureExpiry,
      token_type: "bearer",
      user: {
        id: "user-offline-a",
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: "2026-11-30T00:00:00.000Z",
        email: "offline-a@almetia.test",
      },
    });
    await storage.setItem("sb-almetia-auth-token", storedSession);

    const logoutScopes: string[] = [];
    const offlineFetch: typeof fetch = Object.assign(
      async (input: string | URL | Request): Promise<Response> => {
        const rawUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const scope = new URL(rawUrl).searchParams.get("scope") ?? "global";
        logoutScopes.push(scope);
        return new Response(JSON.stringify({ message: "Gateway error" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
      { preconnect: fetch.preconnect },
    );
    const client = createClient(supabaseUrl, "publishable-key", {
      auth: {
        storage,
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: offlineFetch,
      },
    });

    const events: string[] = [];
    const { data: sub } = client.auth.onAuthStateChange((event) => {
      events.push(event);
    });

    const before = await client.auth.getSession();
    expect(before.data.session?.access_token).toBe("jwt-offline-user-a");

    await revokeSupabaseSessionWithLocalFallback(client.auth);

    const after = await client.auth.getSession();
    expect(after.data.session).toBeNull();
    expect(events).toContain("SIGNED_OUT");
    expect(logoutScopes).toEqual(["global", "local"]);

    sub.subscription.unsubscribe();

    const onlineScopes: string[] = [];
    await revokeSupabaseSessionWithLocalFallback({
      signOut: async (options) => {
        onlineScopes.push(options?.scope ?? "global");
        return { error: null };
      },
    });
    expect(onlineScopes).toEqual(["global"]);

    const thrownScopes: string[] = [];
    await revokeSupabaseSessionWithLocalFallback({
      signOut: async (options) => {
        const scope = options?.scope ?? "global";
        thrownScopes.push(scope);
        if (scope === "global") {
          throw new Error("Network offline");
        }
        return { error: null };
      },
    });
    expect(thrownScopes).toEqual(["global", "local"]);
  });

  test("clearAll removes pre-PR untracked Supabase session chunks and legacy single keys", async () => {
    const { backend, map } = createLimitEnforcingBackend(2048);
    const supabaseUrl = "https://almetia.supabase.co";
    const storageKey = "sb-almetia-auth-token";

    map.set(`${storageKey}.__n`, "2");
    map.set(`${storageKey}.__0`, '{"access_token":"legacy-chunk-0"');
    map.set(`${storageKey}.__1`, ',"refresh_token":"legacy-chunk-1"}');
    map.set(`${storageKey}-user`, '{"id":"legacy-user"}');
    map.set(`${storageKey}-code-verifier`, "legacy-verifier");

    const storage = createChunkedSecureStorage(
      backend,
      SECURE_STORE_CHUNK_SIZE,
      deriveSupabaseAuthKeys(supabaseUrl),
    );
    expect(await storage.getItem(storageKey)).toBe(
      '{"access_token":"legacy-chunk-0","refresh_token":"legacy-chunk-1"}',
    );

    await storage.clearAll();

    expect(await storage.getItem(storageKey)).toBeNull();
    expect(map.size).toBe(0);
  });

  test("wipes SQLite, outbox, and widget when remote SIGNED_OUT fires during manual sign-out confirmation and user cancels", async () => {
    const driver = await openAutoSqlite(":memory:");
    let openStore: ReturnType<typeof createLocalSpaceStore> | null =
      createLocalSpaceStore(driver);
    openStore.initSchema();
    openStore.setActiveSpaceId("space-a");
    openStore.applyDelta({
      cursorXid: 30,
      cursorSeq: 4,
      nextCursor: { xid: 30, seq: 4 },
      hasMore: false,
      documents: [
        {
          id: "doc-confirm-race",
          spaceId: "space-a",
          kind: "web",
          title: "Space A Pending Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 4,
          syncXid: 30,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    openStore.enqueueOutbox(
      "pending-confirm-race",
      "save_url",
      { url: "https://almetia.com/pending-race" },
      { spaceId: "space-a" },
    );

    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a"}');

    let persistedWidget: DailyRecallWidgetProps = {
      kind: "due",
      dueCount: 1,
      nextFront: "Space A card during prompt",
      sourceTitle: "Space A Pending Doc",
      deepLinkUrl: "almetia://recall",
    };
    const readWidget = (): DailyRecallWidgetProps => persistedWidget;
    const widgetTarget = {
      updateSnapshot(props: DailyRecallWidgetProps) {
        persistedWidget = props;
      },
    };
    const resetWidget = () => {
      clearDailyRecallWidget(widgetTarget);
    };

    const coordinator = createMobileSignOutCoordinator();
    let wipeCount = 0;
    const seenSessions: (string | null)[] = [];
    const handleAuthChange = coordinator.createAuthStateChangeHandler({
      onSessionChange: (nextSession) => {
        seenSessions.push(nextSession?.access_token ?? null);
      },
      wipeLocalData: async () => {
        wipeCount += 1;
        await performMobileLocalWipe({
          getStore: () => openStore,
          storage,
          resetWidget,
        });
      },
    });

    let resolveConfirm: (confirmed: boolean) => void = () => {};
    let promptOpened: () => void = () => {};
    const promptReady = new Promise<void>((resolve) => {
      promptOpened = resolve;
    });
    const confirmPromise = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve;
    });

    let remoteSignOutCalls = 0;
    const manualSignOut = coordinator.signOut({
      getPendingCount: () => openStore?.countPendingOutbox() ?? 0,
      getStore: () => openStore,
      storage,
      resetWidget,
      confirmDiscardPending: async () => {
        promptOpened();
        return confirmPromise;
      },
      signOutRemote: async () => {
        remoteSignOutCalls += 1;
        await handleAuthChange("SIGNED_OUT", null);
      },
    });

    await promptReady;
    expect(coordinator.isSignOutInFlight()).toBe(false);

    await handleAuthChange("SIGNED_OUT", null);
    expect(seenSessions).toEqual([null]);
    expect(wipeCount).toBe(1);
    expect(openStore.listDocuments()).toEqual([]);
    expect(openStore.listOutbox()).toEqual([]);
    expect(map.size).toBe(0);
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    resolveConfirm(false);
    const cancelledOutcome = await manualSignOut;
    expect(cancelledOutcome).toEqual({
      status: "cancelled",
      pendingCount: 1,
      warned: true,
    });
    expect(remoteSignOutCalls).toBe(0);
    expect(openStore.listDocuments()).toEqual([]);
    expect(openStore.listOutbox()).toEqual([]);
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    openStore.setActiveSpaceId("space-a");
    openStore.enqueueOutbox(
      "pending-confirmed-path",
      "save_url",
      { url: "https://almetia.com/confirmed" },
      { spaceId: "space-a" },
    );
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a2"}');
    widgetTarget.updateSnapshot({
      kind: "due",
      dueCount: 1,
      nextFront: "Space A confirmed card",
      sourceTitle: "Space A Confirmed Doc",
      deepLinkUrl: "almetia://recall",
    });

    let confirmedPromptInFlightDuringRemote = false;
    const confirmedOutcome = await coordinator.signOut({
      getPendingCount: () => openStore?.countPendingOutbox() ?? 0,
      getStore: () => openStore,
      storage,
      resetWidget,
      confirmDiscardPending: async () => true,
      signOutRemote: async () => {
        confirmedPromptInFlightDuringRemote = coordinator.isSignOutInFlight();
        await handleAuthChange("SIGNED_OUT", null);
      },
    });

    expect(confirmedOutcome).toEqual({
      status: "signed_out",
      discardedPendingCount: 1,
      warned: true,
    });
    expect(confirmedPromptInFlightDuringRemote).toBe(true);
    expect(coordinator.isSignOutInFlight()).toBe(false);
    expect(wipeCount).toBe(1);
    expect(openStore.listOutbox()).toEqual([]);
    expect(map.size).toBe(0);
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    openStore.close();
    openStore = null;
  });

  test("[criterion:B12-SNAPSHOT-1] [control:b12-signout-wipe] wipes App Group projects-snapshot, pending-captures, and quarantine on local wipe, sign-out, remote SIGNED_OUT, and Space switch", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const projectA = "33333333-3333-4333-8333-333333333331";
    const captureId = "44444444-4444-4444-8444-444444444441";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    const appGroup = createInMemoryAppGroupBackend();
    setDefaultAppGroupBackendForTests(appGroup);

    const seedAppGroup = async () => {
      store.setActiveSpaceId(spaceA);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        nextCursor: { xid: 1, seq: 1 },
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [
          {
            id: projectA,
            spaceId: spaceA,
            name: "Space A Project",
            descriptionMarkdown: "",
            status: "active",
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-01T00:00:00.000Z",
            deletedAt: null,
          },
        ],
        projectItems: [],
      });
      await syncProjectsSnapshot({ store, spaceId: spaceA, backend: appGroup });
      await writePendingCaptureAtomic(appGroup, {
        version: 1,
        captureId,
        spaceId: spaceA,
        kind: "url",
        url: "https://example.com/queued-share",
        projectId: projectA,
        createdAt: "2026-12-01T00:01:00.000Z",
      });
      await appGroup.writeFileAtomic(
        `${QUARANTINE_DIR}/corrupt.json`,
        "{broken",
      );
      appGroup.writeBinaryFile(
        `${PENDING_MEDIA_DIR}/${captureId}.jpg`,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).not.toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toHaveLength(1);
      expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toHaveLength(1);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toHaveLength(1);
    };

    try {
      await seedAppGroup();
      await performMobileLocalWipe({ store, storage });
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toEqual([]);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toEqual([]);

      await seedAppGroup();
      await storage.setItem(
        "sb-almetia-auth-token",
        '{"access_token":"jwt-a"}',
      );
      const signedOut = await performMobileSignOut({
        store,
        storage,
        force: true,
      });
      expect(signedOut.status).toBe("signed_out");
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toEqual([]);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toEqual([]);

      await seedAppGroup();
      store.enqueueOutbox(
        "pending-before-switch",
        "save_url",
        { url: "https://example.com/hold" },
        { spaceId: spaceA },
      );
      const cancelledSwitch = await performMobileSpaceSwitch({
        store,
        storage,
        nextSpaceId: spaceB,
        confirmDiscardPending: () => false,
      });
      expect(cancelledSwitch.status).toBe("cancelled");
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toHaveLength(1);
      expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toHaveLength(1);

      const confirmedSwitch = await performMobileSpaceSwitch({
        store,
        storage,
        nextSpaceId: spaceB,
        confirmDiscardPending: () => true,
      });
      expect(confirmedSwitch.status).toBe("switched");
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toEqual([]);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toEqual([]);
    } finally {
      setDefaultAppGroupBackendForTests(undefined);
      store.close();
    }
  });

  test("counts undrained App Group pending captures in sign-out and Space-switch discard warnings", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(spaceA);

    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a"}');

    const appGroup = createInMemoryAppGroupBackend();
    setDefaultAppGroupBackendForTests(appGroup);

    try {
      await writePendingCaptureAtomic(appGroup, {
        version: 1,
        captureId: "44444444-4444-4444-8444-444444444411",
        spaceId: spaceA,
        kind: "url",
        url: "https://example.com/undrained-1",
        createdAt: "2026-12-01T10:00:00.000Z",
      });
      await writePendingCaptureAtomic(appGroup, {
        version: 1,
        captureId: "44444444-4444-4444-8444-444444444412",
        spaceId: spaceA,
        kind: "passage",
        text: "Undrained passage before sign-out",
        createdAt: "2026-12-01T10:01:00.000Z",
      });
      await appGroup.writeFileAtomic(
        `${PENDING_CAPTURES_DIR}/in-progress.json.tmp`,
        "{}",
      );

      expect(store.countPendingOutbox()).toBe(0);

      let warnedSignOutCount = 0;
      const cancelledSignOut = await performMobileSignOut({
        store,
        storage,
        confirmDiscardPending: (count) => {
          warnedSignOutCount = count;
          return false;
        },
      });
      expect(warnedSignOutCount).toBe(2);
      expect(cancelledSignOut).toEqual({
        status: "cancelled",
        pendingCount: 2,
        warned: true,
      });
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toHaveLength(3);

      let warnedSwitchCount = 0;
      const cancelledSwitch = await performMobileSpaceSwitch({
        store,
        storage,
        nextSpaceId: spaceB,
        confirmDiscardPending: (count) => {
          warnedSwitchCount = count;
          return false;
        },
      });
      expect(warnedSwitchCount).toBe(2);
      expect(cancelledSwitch).toEqual({
        status: "cancelled",
        pendingCount: 2,
        warned: true,
      });
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toHaveLength(3);

      const confirmedSignOut = await performMobileSignOut({
        store,
        storage,
        confirmDiscardPending: (count) => count === 2,
      });
      expect(confirmedSignOut).toEqual({
        status: "signed_out",
        discardedPendingCount: 2,
        warned: true,
      });
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
    } finally {
      setDefaultAppGroupBackendForTests(undefined);
      store.close();
    }
  });

  test("never misses or double-counts a capture moving from App Group to SQLite outbox during sign-out or Space-switch pending check", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const captureId = "44444444-4444-4444-8444-444444444491";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(spaceA);

    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-a"}');

    const baseAppGroup = createInMemoryAppGroupBackend();
    await writePendingCaptureAtomic(baseAppGroup, {
      version: 1,
      captureId,
      spaceId: spaceA,
      kind: "url",
      url: "https://example.com/in-flight-drain-capture",
      createdAt: "2026-12-01T10:35:00.000Z",
    });

    let drainedDuringCount = false;
    const racingAppGroup: AppGroupFileBackend = {
      writeFileAtomic: (p, c) => baseAppGroup.writeFileAtomic(p, c),
      readFile: (p) => baseAppGroup.readFile(p),
      readFileBase64: (p) => baseAppGroup.readFileBase64(p),
      deleteFile: (p) => baseAppGroup.deleteFile(p),
      moveFileAtomic: (f, t) => baseAppGroup.moveFileAtomic(f, t),
      wipeQueue: () => baseAppGroup.wipeQueue(),
      async listFiles(dir) {
        if (!drainedDuringCount && dir === PENDING_CAPTURES_DIR) {
          drainedDuringCount = true;
          await drainAppGroupShareQueue({
            store,
            authorizedSpaceId: spaceA,
            backend: baseAppGroup,
          });
        }
        return baseAppGroup.listFiles(dir);
      },
    };
    setDefaultAppGroupBackendForTests(racingAppGroup);

    try {
      let warnedCount = 0;
      const outcome = await performMobileSignOut({
        store,
        storage,
        confirmDiscardPending: (count) => {
          warnedCount = count;
          return false;
        },
      });
      expect(warnedCount).toBe(1);
      expect(outcome).toEqual({
        status: "cancelled",
        pendingCount: 1,
        warned: true,
      });
      expect(store.countPendingOutbox()).toBe(1);

      await writePendingCaptureAtomic(baseAppGroup, {
        version: 1,
        captureId,
        spaceId: spaceA,
        kind: "url",
        url: "https://example.com/in-flight-drain-capture",
        createdAt: "2026-12-01T10:35:00.000Z",
      });
      let dedupedWarnedCount = 0;
      const dedupedOutcome = await performMobileSignOut({
        store,
        storage,
        confirmDiscardPending: (count) => {
          dedupedWarnedCount = count;
          return false;
        },
      });
      expect(dedupedWarnedCount).toBe(1);
      expect(dedupedOutcome).toEqual({
        status: "cancelled",
        pendingCount: 1,
        warned: true,
      });
    } finally {
      setDefaultAppGroupBackendForTests(undefined);
      store.close();
    }
  });

  test("marks recoverable wipe across both storage roots when sign-out purge fails mid-way and sweeps leftovers on restart [criterion:CACHE-5] [prop:reading-s1-local] [control:signout-both-roots-recovery]", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111155";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(spaceA);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: "22222222-2222-4222-8222-222222222255",
          spaceId: spaceA,
          kind: "web",
          title: "Pinned Before Signout",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-10T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });
    store.pinDocumentOffline("22222222-2222-4222-8222-222222222255", spaceA);

    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-5"}');

    const cacheRootFiles = new Set(["cache/a.png"]);
    const documentRootFiles = new Set(["document/a.png", "staging/tmp-1.jpg"]);
    let pendingMarker = false;
    let shouldFailPurge = true;

    const wipeMedia = async () => {
      if (shouldFailPurge) {
        cacheRootFiles.clear();
        throw new Error("Simulated crash before Paths.document delete");
      }
      cacheRootFiles.clear();
      documentRootFiles.clear();
    };

    const result = await performMobileSignOut({
      store,
      storage,
      force: true,
      markPendingMediaPurge: () => {
        pendingMarker = true;
      },
      clearPendingMediaPurge: () => {
        pendingMarker = false;
      },
      purgeLocalMedia: wipeMedia,
    });

    expect(result.status).toBe("signed_out");
    expect(store.listPinnedOfflineDocumentIds()).toEqual([]);
    expect(store.listDocuments()).toEqual([]);
    expect(pendingMarker).toBe(true);
    expect(documentRootFiles.size).toBe(2);

    shouldFailPurge = false;
    const recovered = await recoverPendingMobileMediaPurge({
      hasPendingMediaPurge: () => pendingMarker,
      purgeLocalMedia: wipeMedia,
      clearPendingMediaPurge: () => {
        pendingMarker = false;
      },
    });
    expect(recovered).toBe(true);
    expect(pendingMarker).toBe(false);
    expect(cacheRootFiles.size).toBe(0);
    expect(documentRootFiles.size).toBe(0);

    const secondRecovery = await recoverPendingMobileMediaPurge({
      hasPendingMediaPurge: () => pendingMarker,
      purgeLocalMedia: wipeMedia,
      clearPendingMediaPurge: () => {
        pendingMarker = false;
      },
    });
    expect(secondRecovery).toBe(false);

    store.close();
  });

  test("[criterion:CACHE-5] surfaces media purge errors on wipe and sign-out when no durable purge marker is configured", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceId("11111111-1111-4111-8111-111111111111");
    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-6"}');

    await expect(
      performMobileSignOut({
        store,
        storage,
        force: true,
        getPendingCount: () => 0,
        getPendingAppGroupCount: () => 0,
        purgeLocalMedia: async () => {
          throw new Error("Disk busy during purge");
        },
        wipeAppGroup: async () => true,
      }),
    ).rejects.toThrow("Disk busy during purge");
    expect(await storage.getItem("sb-almetia-auth-token")).toBeNull();
    store.close();
  });

  test("[criterion:CACHE-5] rejects sign-out and Space switch when pending capture wipe returns false", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const nativeBackend = createInMemoryAppGroupBackend();
    const documentBackend = createInMemoryAppGroupBackend();
    const failingNativeBackend: AppGroupFileBackend = {
      ...nativeBackend,
      async wipeQueue() {
        return false;
      },
    };
    const nativeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const docId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    await writePendingCaptureAtomic(nativeBackend, {
      version: 1,
      captureId: nativeId,
      spaceId: spaceA,
      kind: "url",
      url: "https://example.com/native",
      createdAt: "2026-12-10T00:00:00.000Z",
    });
    await writePendingCaptureAtomic(documentBackend, {
      version: 1,
      captureId: docId,
      spaceId: spaceA,
      kind: "url",
      url: "https://example.com/document",
      createdAt: "2026-12-10T00:00:01.000Z",
    });

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceId(spaceA);
    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-7"}');

    setDefaultAppGroupBackendForTests(failingNativeBackend);
    setDefaultImageShareBackendForTests({
      ...documentBackend,
      writeBinaryFile: documentBackend.writeBinaryFile,
    });
    try {
      await expect(
        performMobileSignOut({
          store,
          storage,
          force: true,
          wipeAppGroup: wipeAppGroupQueue,
        }),
      ).rejects.toThrow("Failed to wipe pending shared capture queue.");
      expect(await documentBackend.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await nativeBackend.listFiles(PENDING_CAPTURES_DIR)).toEqual([
        `${nativeId}.json`,
      ]);

      store.setActiveSpaceId(spaceA);
      await expect(
        performMobileSpaceSwitch({
          store,
          nextSpaceId: spaceB,
          force: true,
          clearSessionKeys: false,
          clearProjectsSnapshot: async () => true,
          wipeAppGroup: wipeAppGroupQueue,
        }),
      ).rejects.toThrow("Failed to wipe pending shared capture queue.");
      expect(store.getActiveSpaceId()).not.toBe(spaceB);

      const retriedWithoutForce = await performMobileSpaceSwitch({
        store,
        nextSpaceId: spaceB,
        clearSessionKeys: false,
        clearProjectsSnapshot: async () => true,
        wipeAppGroup: wipeAppGroupQueue,
      });
      expect(retriedWithoutForce).toEqual({
        status: "cancelled",
        pendingCount: 1,
        warned: true,
      });
      expect(store.getActiveSpaceId()).not.toBe(spaceB);
      expect(await nativeBackend.listFiles(PENDING_CAPTURES_DIR)).toEqual([
        `${nativeId}.json`,
      ]);
    } finally {
      setDefaultAppGroupBackendForTests(undefined);
      setDefaultImageShareBackendForTests(undefined);
      store.close();
    }
  });

  test("[criterion:CACHE-5] clears durable share payloads on local wipe, sign-out, and Space switch and wires Expo kv-store cleanup", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const {
      buildShareIntentFingerprint,
      clearShareKeyNamespace,
      createPrefixedShareKeyStore,
      createShareIntentGuard,
    } = await import("../share-intent-guard");

    const kv = new Map<string, string>([["unrelated:pref", "keep"]]);
    const kvBackend = {
      getAllKeysSync: () => [...kv.keys()],
      getItemSync: (key: string) => kv.get(key) ?? null,
      setItemSync: (key: string, value: string) => {
        kv.set(key, value);
      },
      removeItemSync: (key: string) => kv.delete(key),
    };
    const shareStore = createPrefixedShareKeyStore(kvBackend);
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const fp1 = buildShareIntentFingerprint({ text: "Private quote one" });
    const fp2 = buildShareIntentFingerprint({ text: "Private quote two" });

    const seedShareEntries = () => {
      const guard = createShareIntentGuard(shareStore);
      guard.beginSubmit(
        fp1,
        () => "op-done",
        { title: "Done Title", note: "Done secret", projectId: null },
        spaceA,
      );
      guard.finishSubmit("succeeded");
      guard.beginSubmit(
        fp2,
        () => "op-pending",
        { title: "Pending Title", note: "Pending secret", projectId: null },
        spaceA,
      );
    };

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);

    seedShareEntries();
    expect([...kv.keys()].filter((k) => k.startsWith("share:")).length).toBe(2);
    await performMobileLocalWipe({
      store,
      storage,
      clearShareKeys: () => {
        clearShareKeyNamespace(kvBackend);
      },
    });
    expect([...kv.keys()]).toEqual(["unrelated:pref"]);

    seedShareEntries();
    store.setActiveSpaceId(spaceA);
    await performMobileSignOut({
      store,
      storage,
      force: true,
      clearShareKeys: () => {
        clearShareKeyNamespace(kvBackend);
      },
    });
    expect([...kv.keys()]).toEqual(["unrelated:pref"]);

    seedShareEntries();
    store.setActiveSpaceId(spaceA);
    await performMobileSpaceSwitch({
      store,
      nextSpaceId: spaceB,
      force: true,
      clearSessionKeys: false,
      clearProjectsSnapshot: async () => true,
      clearShareKeys: () => {
        clearShareKeyNamespace(kvBackend);
      },
    });
    expect([...kv.keys()]).toEqual(["unrelated:pref"]);

    const supabaseSource = readFileSync(
      join(import.meta.dir, "supabase.ts"),
      "utf8",
    );
    expect(
      supabaseSource.match(/clearShareKeys:\s*clearExpoShareKeyStore/g)?.length,
    ).toBe(3);
    store.close();
  });

  test("[criterion:CACHE-5] completes SQLite, media, and auth cleanup even when markPendingMediaPurge throws", async () => {
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceA, "owner-1");

    const { backend: secBackend } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(secBackend);
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-8"}');

    let mediaPurged = false;
    const okSignOut = await performMobileSignOut({
      store,
      storage,
      force: true,
      markPendingMediaPurge: async () => {
        throw new Error("ENOSPC writing purge marker");
      },
      purgeLocalMedia: async () => {
        mediaPurged = true;
      },
      wipeAppGroup: async () => true,
    });
    expect(okSignOut.status).toBe("signed_out");
    expect(mediaPurged).toBe(true);
    expect(store.getVerifiedUserId()).toBeNull();
    expect(await storage.getItem("sb-almetia-auth-token")).toBeNull();

    store.setActiveSpaceOwner(spaceA, "owner-2");
    await storage.setItem("sb-almetia-auth-token", '{"access_token":"jwt-9"}');
    await expect(
      performMobileSignOut({
        store,
        storage,
        force: true,
        markPendingMediaPurge: async () => {
          throw new Error("ENOSPC writing purge marker");
        },
        purgeLocalMedia: async () => {
          throw new Error("ENOSPC deleting media");
        },
        wipeAppGroup: async () => true,
      }),
    ).rejects.toThrow("ENOSPC deleting media");
    expect(store.getVerifiedUserId()).toBeNull();
    expect(await storage.getItem("sb-almetia-auth-token")).toBeNull();
    store.close();
  });

  test("[criterion:CACHE-5] deleteMobileSpaceDatabase prevents getMobileSpaceStore from opening a second handle before deleteDatabaseSync and completes local wipe", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r33-f4-local-db-"));
    try {
      const localDbPath = join(import.meta.dir, "..", "local-db.ts");
      const signOutPath = join(import.meta.dir, "sign-out.ts");
      const scriptPath = join(tmpDir, "probe-local-db.ts");
      writeFileSync(
        scriptPath,
        `import { Database } from "bun:sqlite";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const tmpDir = ${JSON.stringify(tmpDir)};
let openHandles = 0;
let openCallCount = 0;
const kv = new Map<string, string>();

Bun.plugin({
  name: "expo-sqlite-open-handle-rule",
  setup(build) {
    build.module("expo-sqlite", () => ({
      loader: "object",
      exports: {
        openDatabaseSync(name: string) {
          openCallCount += 1;
          openHandles += 1;
          let closed = false;
          const raw = new Database(join(tmpDir, name));
          return {
            execSync(sql: string) {
              raw.exec(sql);
            },
            runSync(sql: string, ...params: unknown[]) {
              return raw.query(sql).run(...(params as never[]));
            },
            getAllSync(sql: string, ...params: unknown[]) {
              return raw.query(sql).all(...(params as never[]));
            },
            withTransactionSync(fn: () => void) {
              raw.transaction(fn).immediate();
            },
            closeSync() {
              if (closed) return;
              closed = true;
              openHandles -= 1;
              raw.close();
            },
          };
        },
        deleteDatabaseSync(name: string) {
          if (openHandles > 0) {
            throw new Error(\`Cannot delete database \${name} with \${openHandles} open handle(s)\`);
          }
          const filePath = join(tmpDir, name);
          for (const candidate of [filePath, \`\${filePath}-wal\`, \`\${filePath}-shm\`]) {
            if (existsSync(candidate)) {
              unlinkSync(candidate);
            }
          }
        },
      },
    }));
    build.module("expo-sqlite/kv-store", () => ({
      loader: "object",
      exports: {
        default: {
          getAllKeysSync: () => [...kv.keys()],
          getItemSync: (key: string) => kv.get(key) ?? null,
          setItemSync: (key: string, value: string) => {
            kv.set(key, value);
          },
          removeItemSync: (key: string) => {
            kv.delete(key);
          },
        },
      },
    }));
  },
});

const localDb = await import(${JSON.stringify(localDbPath)});
const signOut = await import(${JSON.stringify(signOutPath)});

const spaceA = "11111111-1111-4111-8111-111111111111";
await localDb.deleteMobileSpaceDatabase();

const store1 = localDb.getMobileSpaceStore();
store1.setActiveSpaceOwner(spaceA, "user-r33-f4");
const dbFile = join(tmpDir, localDb.MOBILE_SQLITE_DB_NAME);

let releaseLock: () => void = () => {};
const lockEntered = new Promise<void>((resolve) => {
  void store1.withMediaWriteLock(async () => {
    resolve();
    await new Promise<void>((done) => {
      releaseLock = done;
    });
  });
});
await lockEntered;

const deleteA = localDb.deleteMobileSpaceDatabase();
const deleteB = localDb.deleteMobileSpaceDatabase();
const duringDeleteStore = localDb.getMobileSpaceStore();
if (duringDeleteStore !== store1) {
  throw new Error("getMobileSpaceStore opened a replacement handle during delete");
}
if (openCallCount !== 1) {
  throw new Error(\`Expected openCallCount=1 during delete, got \${openCallCount}\`);
}

releaseLock();
await Promise.all([deleteA, deleteB]);
if (openHandles !== 0) {
  throw new Error(\`Expected 0 open handles after delete, got \${openHandles}\`);
}
if (existsSync(dbFile)) {
  throw new Error("Expected DB file deleted after first delete");
}

const store2 = localDb.getMobileSpaceStore();
if (openCallCount !== 2 || openHandles !== 1) {
  throw new Error(\`Expected fresh second handle, got calls=\${openCallCount} handles=\${openHandles}\`);
}
store2.setActiveSpaceOwner(spaceA, "user-r33-f4-2");

let releaseWipeLock: () => void = () => {};
const wipeLockEntered = new Promise<void>((resolve) => {
  void store2.withMediaWriteLock(async () => {
    resolve();
    await new Promise<void>((done) => {
      releaseWipeLock = done;
    });
  });
});
await wipeLockEntered;

let mediaPurged = false;
let credentialsCleared = false;
let reopenDuringDeleteCount = 0;
const wipePromise = signOut.performMobileLocalWipe({
  getStore: localDb.getOpenMobileSpaceStore,
  storage: {
    getItem: async () => "token",
    setItem: async () => {},
    removeItem: async () => {},
    clearAll: async () => {
      credentialsCleared = true;
    },
  },
  deleteLocalDatabaseFile: async () => {
    const p = localDb.deleteMobileSpaceDatabase();
    const reopened = localDb.getMobileSpaceStore();
    if (reopened === store2) {
      reopenDuringDeleteCount += 1;
    }
    await p;
  },
  purgeLocalMedia: async () => {
    mediaPurged = true;
  },
  wipeAppGroup: async () => true,
});

await new Promise((r) => setTimeout(r, 15));
releaseWipeLock();
await wipePromise;

if (!mediaPurged || !credentialsCleared || openHandles !== 0 || existsSync(dbFile) || reopenDuringDeleteCount !== 1) {
  throw new Error(
    JSON.stringify({
      mediaPurged,
      credentialsCleared,
      openHandles,
      dbExists: existsSync(dbFile),
      reopenDuringDeleteCount,
      openCallCount,
    }),
  );
}
console.log("LOCAL_DB_DELETE_OK");
`,
      );
      const proc = Bun.spawnSync(["bun", scriptPath], {
        cwd: join(import.meta.dir, "..", "..", ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new TextDecoder().decode(proc.stdout);
      const stderr = new TextDecoder().decode(proc.stderr);
      expect({
        exitCode: proc.exitCode,
        stdout: stdout.trim(),
        stderr,
      }).toEqual({
        exitCode: 0,
        stdout: "LOCAL_DB_DELETE_OK",
        stderr: "",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
