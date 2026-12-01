import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documentSnapshots,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { captureSharedLink } from "@almetia/mobile/share";
import { queueOfflineHighlight, syncMobileSpace } from "@almetia/mobile/sync";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const MOBILE_USER = "bb222222-2222-4222-8222-222222222222";

describe("Almetia M2 Mobile Offline End-to-End Journey", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let jwt = "";
  let jwksFetch: (url: string) => Promise<Response>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${MOBILE_USER}, 'mobile-m2@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, MOBILE_USER));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for mobile user");
    spaceId = row.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m2-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-e2e-k1" })
      .setSubject(MOBILE_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${MOBILE_USER}`;
    await spaceDb.close();
  });

  test("shares a Safari link, caches Snapshot for offline reading, captures Highlight offline, flushes on reconnect, and populates Daily Recall widget", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m2", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    let syncPullRequests = 0;
    const apiFetch = async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/sync/pull") {
        syncPullRequests += 1;
      }
      return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    const driver = await openAutoSqlite(":memory:");
    const mobileStore = createLocalSpaceStore(driver);
    mobileStore.initSchema();

    // 1. User shares a link from mobile Safari
    const shareRes = await captureSharedLink({
      rawText: "Cunning Craft https://almetia.com/mobile/cunning-craft",
      store: mobileStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      fetchFn: apiFetch,
    });
    expect(shareRes.mode).toBe("uploaded");
    if (shareRes.mode !== "uploaded") {
      throw new Error("Expected shareRes to upload");
    }
    expect(shareRes.documentId).toBeDefined();
    const documentId = shareRes.documentId ?? "";

    // 2. Backend archives Snapshot and user promotes Document to evergreen
    await withSpaceTransaction(
      spaceDb,
      { userId: MOBILE_USER, role: "authenticated" },
      async (tx) => {
        await tx.insert(documentSnapshots).values({
          spaceId,
          documentId,
          markdownContent:
            "# Cunning Craft\n\nMetis adapts to shifting currents on every voyage.",
          extractedWith: "defuddle",
          contentHash: "snap-hash-m2-1",
        });
      },
    );

    const promoteResp = await apiApp.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(promoteResp.status).toBe(200);

    const syncBeforeOffline = await syncMobileSpace({
      store: mobileStore,
      spaceId,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      limit: 1,
      fetchFn: apiFetch,
    });
    expect(syncBeforeOffline.stats.documentsCount).toBe(1);

    const cachedSnapshot = mobileStore.getLatestSnapshot(documentId);
    expect(cachedSnapshot?.markdown_content).toContain("Metis adapts");

    queueOfflineHighlight(mobileStore, {
      id: "offline-hl-m2-1",
      spaceId,
      documentId,
      text: "Metis adapts to shifting currents on every voyage.",
      note: "Saved offline on a flight",
      color: "amber",
    });
    expect(mobileStore.listOutbox().length).toBe(1);

    const syncAfterReconnect = await syncMobileSpace({
      store: mobileStore,
      spaceId,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      limit: 1,
      fetchFn: apiFetch,
      nowIso: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(syncAfterReconnect.flushedCount).toBe(1);
    expect(mobileStore.listOutbox().length).toBe(0);
    expect(syncAfterReconnect.stats.highlightsCount).toBe(1);
    expect(syncAfterReconnect.widgetProps.kind).toBe("clear");

    const syncedHighlights = mobileStore.listHighlights(documentId);
    const createdHighlightId = syncedHighlights[0]?.id;
    expect(createdHighlightId).toBeDefined();
    if (createdHighlightId !== undefined) {
      const cardResp = await apiApp.request("/v1/recall/cards", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: createdHighlightId },
          mode: "cloze",
          front: "Metis adapts to shifting currents on every voyage.",
        }),
      });
      expect(cardResp.status).toBe(200);
    }

    const syncAfterEnrol = await syncMobileSpace({
      store: mobileStore,
      spaceId,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      limit: 5,
      fetchFn: apiFetch,
      nowIso: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(syncAfterEnrol.widgetProps).toEqual({
      kind: "due",
      dueCount: 1,
      nextFront: "Metis adapts to shifting currents on every voyage.",
      sourceTitle: "Cunning Craft",
      deepLinkUrl: `almetia://recall?source=widget&subjectKind=highlight&subjectId=${createdHighlightId}`,
    });
    expect(syncPullRequests).toBeGreaterThanOrEqual(4);

    mobileStore.close();
  });
});
