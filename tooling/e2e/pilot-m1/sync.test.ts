import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  highlights,
  learningEnrolments,
  notes,
  recallCards,
  reviewEvents,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { pullDelta } from "@almetia/desktop/companion";
import { spaceGuard } from "@almetia/desktop/main";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createChunkedSecureStorage,
  performMobileSignOut,
  type SecureStoreBackend,
} from "@almetia/mobile/auth";
import { saveShare } from "@almetia/mobile/share";
import { resetMobileSpaceVerificationState } from "@almetia/mobile/space-view";
import {
  flushOutbox,
  pullMobileDelta,
  queueOfflineReview,
} from "@almetia/mobile/sync";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "dd111111-1111-4111-8111-111111111111";
const USER_B = "dd222222-2222-4222-8222-222222222222";

function createMemorySecureStore(): {
  readonly backend: SecureStoreBackend;
  readonly entries: Map<string, string>;
} {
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
  return { backend, entries };
}

describe("Almetia B02 pilot-m1 sync journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let jwtA = "";
  let jwtB = "";
  let jwksFetch: (url: string) => Promise<Response>;
  let tempDir = "";

  beforeAll(async () => {
    resetMobileSpaceVerificationState();
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'pilot-sync-a@almetia.test'),
        (${USER_B}, 'pilot-sync-b@almetia.test')
      on conflict (id) do nothing
    `;

    const rowsA = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A));
    const rowsB = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B));
    const firstA = rowsA[0];
    const firstB = rowsB[0];
    if (firstA === undefined || firstB === undefined) {
      throw new Error("Expected Spaces for USER_A and USER_B");
    }
    spaceAId = firstA.id;
    spaceBId = firstB.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "pilot-b02-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "pilot-b02-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    jwtB = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "pilot-b02-k1" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    tempDir = await mkdtemp(join(tmpdir(), "almetia-b02-sync-"));
  });

  afterAll(async () => {
    resetMobileSpaceVerificationState();
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("delivers open-transaction row N once after commit and pages 1,000 rows across 5 tables with page size 50 [control:paged-pull]", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b02-race", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });

    const apiFetch = async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    const mobileDriver = await openAutoSqlite(":memory:");
    const mobileStore = createLocalSpaceStore(mobileDriver);
    mobileStore.initSchema();

    const rowNId = "dd111111-0001-4111-8111-000000000001";
    const rowNPlus1Id = "dd111111-0002-4111-8111-000000000002";

    let releaseTx1: (() => void) | undefined;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });
    let markTx1Inserted: (() => void) | undefined;
    const tx1Inserted = new Promise<void>((resolve) => {
      markTx1Inserted = resolve;
    });

    const tx1Promise = withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values({
          id: rowNId,
          spaceId: spaceAId,
          kind: "web",
          title: "Open Transaction Row N",
        });
        markTx1Inserted?.();
        await tx1Gate;
      },
    );

    let tx1Released = false;
    const ensureReleaseTx1 = () => {
      if (!tx1Released) {
        tx1Released = true;
        releaseTx1?.();
      }
    };

    try {
      await tx1Inserted;

      await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.insert(documents).values({
            id: rowNPlus1Id,
            spaceId: spaceAId,
            kind: "web",
            title: "Committed Transaction Row N+1",
          });
        },
      );

      const deliveredIds: string[] = [];
      const trackingFetch = async (url: string, init?: RequestInit) => {
        const resp = await apiFetch(url, init);
        const payloadText = await resp.text();
        if (new URL(url).pathname === "/v1/sync/pull") {
          const body = z
            .object({ documents: z.array(z.object({ id: z.string() })) })
            .parse(JSON.parse(payloadText));
          for (const d of body.documents) deliveredIds.push(d.id);
        }
        return new Response(payloadText, {
          status: resp.status,
          headers: resp.headers,
        });
      };

      const firstPull = await pullMobileDelta({
        store: mobileStore,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        limit: 50,
        fetchFn: trackingFetch,
      });
      expect(firstPull.stats.documentsCount).toBe(0);

      ensureReleaseTx1();
      await tx1Promise;

      const secondPull = await pullMobileDelta({
        store: mobileStore,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        limit: 50,
        fetchFn: trackingFetch,
      });
      expect(secondPull.stats.documentsCount).toBe(2);

      const thirdPull = await pullMobileDelta({
        store: mobileStore,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        limit: 50,
        fetchFn: trackingFetch,
      });
      expect(thirdPull.stats.documentsCount).toBe(2);
      expect(deliveredIds.filter((id) => id === rowNId).length).toBe(1);
      expect(deliveredIds.filter((id) => id === rowNPlus1Id).length).toBe(1);
    } finally {
      ensureReleaseTx1();
      await tx1Promise;
    }

    mobileStore.close();

    const docBatch: {
      id: string;
      spaceId: string;
      kind: string;
      title: string;
    }[] = [];
    const snapBatch: {
      spaceId: string;
      documentId: string;
      markdownContent: string;
      extractedWith: string;
      contentHash: string;
    }[] = [];
    const hlBatch: {
      id: string;
      spaceId: string;
      documentId: string;
      text: string;
      contentHash: string;
    }[] = [];
    const cardBatch: {
      spaceId: string;
      highlightId: string;
      mode: string;
      front: string;
    }[] = [];
    const noteBatch: {
      spaceId: string;
      title: string;
      slug: string;
      bodyMarkdown: string;
    }[] = [];

    for (let i = 0; i < 200; i += 1) {
      const hex = i.toString(16).padStart(4, "0");
      const docId = `dd222222-${hex}-4222-8222-000000000001`;
      const hlId = `dd222222-${hex}-4222-8222-000000000002`;
      docBatch.push({
        id: docId,
        spaceId: spaceBId,
        kind: "web",
        title: `Bulk Doc ${String(i)}`,
      });
      snapBatch.push({
        spaceId: spaceBId,
        documentId: docId,
        markdownContent: `# Bulk ${String(i)}`,
        extractedWith: "defuddle",
        contentHash: `bulk-snap-${String(i)}`,
      });
      hlBatch.push({
        id: hlId,
        spaceId: spaceBId,
        documentId: docId,
        text: `Bulk passage ${String(i)}`,
        contentHash: `bulk-hl-${String(i)}`,
      });
      cardBatch.push({
        spaceId: spaceBId,
        highlightId: hlId,
        mode: "cloze",
        front: `Bulk front ${String(i)}`,
      });
      noteBatch.push({
        spaceId: spaceBId,
        title: `Bulk Note ${String(i)}`,
        slug: `bulk-note-${String(i)}`,
        bodyMarkdown: `Body ${String(i)}`,
      });
    }

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values(docBatch);
        await tx.insert(documentSnapshots).values(snapBatch);
        await tx.insert(highlights).values(hlBatch);
        await tx.insert(recallCards).values(cardBatch);
        await tx.insert(notes).values(noteBatch);
      },
    );

    const bulkDriver = await openAutoSqlite(":memory:");
    const bulkStore = createLocalSpaceStore(bulkDriver);
    bulkStore.initSchema();

    const seenRowKeys = new Set<string>();
    let pageCalls = 0;

    const BulkPageSchema = z.object({
      documents: z.array(z.object({ id: z.string() })),
      snapshots: z.array(z.object({ id: z.string() })),
      highlights: z.array(z.object({ id: z.string() })),
      recallCards: z.array(z.object({ id: z.string() })),
      notes: z.array(z.object({ id: z.string() })),
    });

    await pullDelta({
      store: bulkStore,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwtB,
      limit: 50,
      fetchFn: async (url, init) => {
        pageCalls += 1;
        const resp = await apiFetch(url, init);
        const text = await resp.text();
        const page = BulkPageSchema.parse(JSON.parse(text));
        for (const r of page.documents) {
          const key = `doc:${r.id}`;
          expect(seenRowKeys.has(key)).toBe(false);
          seenRowKeys.add(key);
        }
        for (const r of page.snapshots) {
          const key = `snap:${r.id}`;
          expect(seenRowKeys.has(key)).toBe(false);
          seenRowKeys.add(key);
        }
        for (const r of page.highlights) {
          const key = `hl:${r.id}`;
          expect(seenRowKeys.has(key)).toBe(false);
          seenRowKeys.add(key);
        }
        for (const r of page.recallCards) {
          const key = `card:${r.id}`;
          expect(seenRowKeys.has(key)).toBe(false);
          seenRowKeys.add(key);
        }
        for (const r of page.notes) {
          const key = `note:${r.id}`;
          expect(seenRowKeys.has(key)).toBe(false);
          seenRowKeys.add(key);
        }
        return new Response(text, {
          status: resp.status,
          headers: resp.headers,
        });
      },
    });

    expect(pageCalls).toBe(20);
    expect(seenRowKeys.size).toBe(1_000);
    expect(bulkStore.getTableRowCounts()).toMatchObject({
      documents: 200,
      documentSnapshots: 200,
      highlights: 200,
      recallCards: 200,
      notes: 200,
    });

    bulkStore.close();
  });

  test("handles 400/401/408/429/503 outbox replies and sends zero Space A items while signed into Space B", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const nowIso = "2026-11-30T12:00:00.000Z";
    const statusByUrl: Record<string, number> = {
      "https://almetia.com/e2e-400": 400,
      "https://almetia.com/e2e-401": 401,
      "https://almetia.com/e2e-408": 408,
      "https://almetia.com/e2e-429": 429,
      "https://almetia.com/e2e-503": 503,
    };

    for (const [idx, url] of Object.keys(statusByUrl).entries()) {
      store.enqueueOutbox(
        `e2e-a-${String(idx)}`,
        "save_url",
        { url },
        {
          spaceId: spaceAId,
          createdAtIso: `2026-11-30T11:0${String(idx)}:00.000Z`,
        },
      );
    }

    store.setActiveSpaceId(spaceAId);

    const PushUrlBatchSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("capture.create"),
          url: z.string(),
        }),
      ),
    });

    const flushA = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: spaceAId }), {
            status: 200,
          });
        }
        const body =
          typeof init?.body === "string"
            ? PushUrlBatchSchema.parse(JSON.parse(init.body))
            : { ops: [] };
        return new Response(
          JSON.stringify({
            results: body.ops.map((op) =>
              op.url === "https://almetia.com/e2e-400"
                ? {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "rejected",
                    replayed: false,
                    reason: "bad_request",
                    message: "Reply 400",
                  }
                : {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "rejected",
                    replayed: false,
                    reason: "forbidden_scope",
                    message: "Reply 403",
                  },
            ),
            serverTime: nowIso,
          }),
          { status: 200 },
        );
      },
    });
    expect(flushA).toEqual({
      flushedCount: 0,
      failedCount: 1,
      queuedCount: 4,
      requiresSignIn: true,
    });
    expect(
      store
        .listOutbox({ spaceId: spaceAId, status: "failed" })
        .map((i) => i.id),
    ).toEqual(["e2e-a-0"]);
    expect(
      store
        .listOutbox({ spaceId: spaceAId, status: "queued" })
        .map((i) => i.id),
    ).toEqual(["e2e-a-1", "e2e-a-2", "e2e-a-3", "e2e-a-4"]);

    for (const [offsetMin, code] of [
      [1, 401],
      [2, 408],
      [3, 429],
      [4, 503],
    ] as const) {
      const retryReport = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: `2026-11-30T12:0${String(offsetMin)}:00.000Z`,
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: spaceAId }), {
              status: 200,
            });
          }
          return new Response(
            JSON.stringify({ message: `Reply ${String(code)}` }),
            { status: code },
          );
        },
      });
      expect(retryReport.flushedCount).toBe(0);
      expect(retryReport.queuedCount).toBe(4);
      expect(retryReport.requiresSignIn).toBe(code === 401);
    }

    const share401 = await saveShare({
      rawText: "Auth Needed https://almetia.com/e2e-share-401",
      store,
      spaceId: spaceAId,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Sign in required" }), {
          status: 401,
        }),
    });
    expect(share401.mode).toBe("sign_in_required");

    store.retry("e2e-a-0");
    expect(store.getOutboxItem("e2e-a-0")?.status).toBe("queued");
    store.discard("e2e-a-0");
    expect(store.getOutboxItem("e2e-a-0")).toBeNull();

    const sentForB: string[] = [];
    const fetchForB = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: spaceBId }), {
          status: 200,
        });
      }
      if (typeof init?.body === "string") {
        const parsed = PushUrlBatchSchema.parse(JSON.parse(init.body));
        for (const op of parsed.ops) {
          sentForB.push(op.url);
        }
      }
      return new Response(JSON.stringify({ results: [], serverTime: nowIso }), {
        status: 200,
      });
    };

    const deferredFlushB = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtB,
      nowIso,
      fetchFn: fetchForB,
    });
    expect(sentForB).toEqual([]);
    expect(deferredFlushB.flushedCount).toBe(0);
    expect(store.getActiveSpaceId()).toBe(spaceAId);

    const flushB = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtB,
      nowIso,
      confirmPendingChanges: () => true,
      fetchFn: fetchForB,
    });
    expect(sentForB).toEqual([]);
    expect(flushB.flushedCount).toBe(0);
    expect(store.getActiveSpaceId()).toBe(spaceBId);
    expect(store.listOutbox()).toEqual([]);

    store.close();
  });

  test("wipes mobile data on sign-out and desktop data on Space switch leaving zero rows", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b02-wipe", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });
    const apiFetch = async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    const mobileDbPath = join(tempDir, "mobile-wipe.sqlite");
    const mobileDriver = await openAutoSqlite(mobileDbPath);
    const mobileStore = createLocalSpaceStore(mobileDriver);
    mobileStore.initSchema();

    await pullMobileDelta({
      store: mobileStore,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      limit: 50,
      fetchFn: apiFetch,
    });
    expect(mobileStore.listDocuments().length).toBeGreaterThan(0);

    mobileStore.enqueueOutbox(
      "mobile-pending-1",
      "save_url",
      { url: "https://almetia.com/unsynced" },
      { spaceId: spaceAId },
    );

    const { backend, entries } = createMemorySecureStore();
    const storage = createChunkedSecureStorage(backend);
    await storage.setItem("sb-session", '{"access_token":"token-a"}');

    const declined = await performMobileSignOut({
      store: mobileStore,
      storage,
      confirmDiscardPending: () => false,
    });
    expect(declined).toEqual({
      status: "cancelled",
      pendingCount: 1,
      warned: true,
    });
    expect(mobileStore.listDocuments().length).toBeGreaterThan(0);

    const accepted = await performMobileSignOut({
      store: mobileStore,
      storage,
      confirmDiscardPending: () => true,
      deleteLocalDatabaseFile: async () => {
        mobileStore.close();
        await rm(mobileDbPath, { force: true });
        await rm(`${mobileDbPath}-wal`, { force: true });
        await rm(`${mobileDbPath}-shm`, { force: true });
      },
    });
    expect(accepted).toEqual({
      status: "signed_out",
      discardedPendingCount: 1,
      warned: true,
    });
    expect(entries.size).toBe(0);
    expect(existsSync(mobileDbPath)).toBe(false);

    const reopenedMobileDriver = await openAutoSqlite(mobileDbPath);
    const reopenedMobileStore = createLocalSpaceStore(reopenedMobileDriver);
    reopenedMobileStore.initSchema();
    expect(reopenedMobileStore.getTableRowCounts()).toEqual({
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
    reopenedMobileStore.close();

    const desktopDbPath = join(tempDir, "desktop-wipe.sqlite");
    const desktopDriver = await openAutoSqlite(desktopDbPath);
    const desktopStore = createLocalSpaceStore(desktopDriver);
    desktopStore.initSchema();

    const guardA = await spaceGuard({
      store: desktopStore,
      dbPath: desktopDbPath,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(guardA.status).toBe("kept");
    await pullDelta({
      store: guardA.store,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwtA,
      limit: 50,
      fetchFn: apiFetch,
    });
    expect(guardA.store.listDocuments().length).toBeGreaterThan(0);

    const guardB = await spaceGuard({
      store: guardA.store,
      dbPath: desktopDbPath,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwtB,
      fetchFn: apiFetch,
    });
    expect(guardB.status).toBe("wiped");
    expect(guardB.spaceId).toBe(spaceBId);
    expect(guardB.store.getTableRowCounts()).toEqual({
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
      syncMeta: 1,
      syncOutbox: 0,
    });
    guardB.store.close();
  });

  test("keeps an acknowledged Recall review hidden while an open writer holds back Postgres xmin until the updated card pulls", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b02-ack-review",
        fetchFn: jwksFetch,
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });
    const apiFetch = async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    const docId = "dd111111-9001-4111-8111-000000000001";
    const hlId = "dd111111-9002-4111-8111-000000000002";
    const cardId = "dd111111-9003-4111-8111-000000000003";
    const unrelatedDocId = "dd111111-9004-4111-8111-000000000004";
    const pastDue = new Date(Date.now() - 60_000);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values({
          id: docId,
          spaceId: spaceAId,
          kind: "web",
          title: "Evergreen Recall Doc",
          readingStatus: "archived",
          brainStatus: "evergreen",
        });
        await tx.insert(highlights).values({
          id: hlId,
          spaceId: spaceAId,
          documentId: docId,
          text: "Acknowledged reviews must stay hidden across xmin lag.",
          contentHash: "ack-review-xmin-hash",
        });
        await tx.insert(recallCards).values({
          id: cardId,
          spaceId: spaceAId,
          highlightId: hlId,
          mode: "cloze",
          front: "Acknowledged reviews stay {{c1::hidden}} until pulled.",
          back: "hidden",
          dueAt: pastDue,
        });
        await tx.insert(learningEnrolments).values({
          spaceId: spaceAId,
          highlightId: hlId,
          status: "active",
        });
      },
    );

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      limit: 50,
      fetchFn: apiFetch,
    });

    const reviewNowIso = new Date().toISOString();
    expect(
      store.listDueRecallCards(reviewNowIso, 15).map((card) => card.id),
    ).toContain(cardId);

    queueOfflineReview(store, {
      id: `review:${cardId}:ack-1`,
      cardId,
      rating: 3,
      spaceId: spaceAId,
    });

    let releaseHolder: (() => void) | undefined;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let markHolderOpen: (() => void) | undefined;
    const holderOpen = new Promise<void>((resolve) => {
      markHolderOpen = resolve;
    });

    const holderTx = withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values({
          id: unrelatedDocId,
          spaceId: spaceBId,
          kind: "web",
          title: "Unrelated Open Writer",
        });
        markHolderOpen?.();
        await holderGate;
      },
    );

    let holderReleased = false;
    const releaseHolderOnce = () => {
      if (!holderReleased) {
        holderReleased = true;
        releaseHolder?.();
      }
    };

    try {
      await holderOpen;

      const flushed = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: reviewNowIso,
        fetchFn: apiFetch,
      });
      expect(flushed).toEqual({
        flushedCount: 1,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
      });
      expect(store.countPendingOutbox()).toBe(0);
      expect(store.listOutbox()).toEqual([]);

      const pulledCardIdsWhileHeld: string[] = [];
      await pullMobileDelta({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        limit: 50,
        fetchFn: async (url, init) => {
          const resp = await apiFetch(url, init);
          const text = await resp.text();
          if (new URL(url).pathname === "/v1/sync/pull") {
            const body = z
              .object({
                recallCards: z.array(z.object({ id: z.string() })),
              })
              .parse(JSON.parse(text));
            for (const c of body.recallCards) {
              pulledCardIdsWhileHeld.push(c.id);
            }
          }
          return new Response(text, {
            status: resp.status,
            headers: resp.headers,
          });
        },
      });
      expect(pulledCardIdsWhileHeld).not.toContain(cardId);
      expect(
        store.listDueRecallCards(reviewNowIso, 15).map((card) => card.id),
      ).not.toContain(cardId);

      releaseHolderOnce();
      await holderTx;

      const pulledCardsAfterCommit: {
        readonly id: string;
        readonly dueAt: string;
        readonly reps: number;
      }[] = [];
      await pullMobileDelta({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        limit: 50,
        fetchFn: async (url, init) => {
          const resp = await apiFetch(url, init);
          const text = await resp.text();
          if (new URL(url).pathname === "/v1/sync/pull") {
            const body = z
              .object({
                recallCards: z.array(
                  z.object({
                    id: z.string(),
                    dueAt: z.string(),
                    reps: z.number(),
                  }),
                ),
              })
              .parse(JSON.parse(text));
            for (const c of body.recallCards) {
              pulledCardsAfterCommit.push(c);
            }
          }
          return new Response(text, {
            status: resp.status,
            headers: resp.headers,
          });
        },
      });

      const updatedCard = pulledCardsAfterCommit.find((c) => c.id === cardId);
      expect(updatedCard).toBeDefined();
      expect(updatedCard?.reps).toBe(1);
      expect(
        store.listDueRecallCards(reviewNowIso, 15).map((card) => card.id),
      ).not.toContain(cardId);

      const futureIso = new Date(
        Date.parse(updatedCard?.dueAt ?? reviewNowIso) + 60_000,
      ).toISOString();
      const dueInFuture = store
        .listDueRecallCards(futureIso, 15)
        .find((card) => card.id === cardId);
      expect(dueInFuture?.reps).toBe(1);

      const serverLogs = await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          tx
            .select({ id: reviewEvents.id })
            .from(reviewEvents)
            .where(eq(reviewEvents.cardId, cardId)),
      );
      expect(serverLogs.length).toBe(1);
    } finally {
      releaseHolderOnce();
      await holderTx;
      store.close();
    }
  });
});
