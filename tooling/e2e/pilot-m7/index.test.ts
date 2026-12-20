import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  bootSpaceDb,
  digestDeliveries,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
  type SpaceDb,
  spaces,
  users,
  withSpaceTransaction,
} from "@almetia/db";
import {
  buildDigestPlan,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "@almetia/domain-recall";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { readVerifiedMobileReviewSession } from "@almetia/mobile/review";
import { resetMobileSpaceVerificationState } from "@almetia/mobile/space-view";
import {
  DEFAULT_DIGEST_SETTINGS,
  DigestPreviewResultSchema,
  DigestSendTestResultSchema,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../../../apps/api/src/app";
import {
  executeDailyDigest,
  executeScheduledDigests,
} from "../../../apps/tasks/src/trigger/digests";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const USER_MAIN = "d2790001-1111-4111-8111-111111111111";
const USER_LAPSED = "d2790002-2222-4222-8222-222222222222";
const USER_NULL_EMAIL = "d2790003-3333-4333-8333-333333333333";

describe("M7 B27 Study Digests, Exposure Isolation, and Milestone Exit E2E", () => {
  const nowIso = "2026-12-03T13:05:00.000Z";
  let spaceDb: SpaceDb;
  let privateKey: CryptoKey;
  let jwksFetch: typeof fetch;
  let jwtMain: string;
  let jwtLapsed: string;
  let mainSpaceId: string;
  let lapsedSpaceId: string;
  let nullEmailSpaceId: string;

  async function signUserJwt(userId: string): Promise<string> {
    return new SignJWT({ sub: userId, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b27-e2e-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  beforeAll(async () => {
    setSystemTime(new Date(nowIso));
    resetMobileSpaceVerificationState();
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const kp = await generateKeyPair("ES256");
    privateKey = kp.privateKey;
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b27-e2e-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    for (const userId of [USER_MAIN, USER_LAPSED, USER_NULL_EMAIL]) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.client`
      insert into auth.users (id, email) values
        (${USER_MAIN}::uuid, 'b27-e2e-main@almetia.test'),
        (${USER_LAPSED}::uuid, 'b27-e2e-lapsed@almetia.test'),
        (${USER_NULL_EMAIL}::uuid, 'b27-e2e-nullemail@almetia.test')
    `;

    jwtMain = await signUserJwt(USER_MAIN);
    jwtLapsed = await signUserJwt(USER_LAPSED);

    const bootstrapApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b27-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const meMain = await bootstrapApp.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwtMain}` },
    });
    expect(meMain.status).toBe(200);
    mainSpaceId = z.object({ id: z.uuid() }).parse(await meMain.json()).id;

    const meLapsed = await bootstrapApp.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwtLapsed}` },
    });
    expect(meLapsed.status).toBe(200);
    lapsedSpaceId = z.object({ id: z.uuid() }).parse(await meLapsed.json()).id;

    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_NULL_EMAIL));
    nullEmailSpaceId = spaceRows[0]?.id ?? "";
    expect(nullEmailSpaceId.length).toBeGreaterThan(0);

    await spaceDb.db
      .update(spaces)
      .set({ plan: "lapsed" })
      .where(eq(spaces.id, lapsedSpaceId));
    await spaceDb.db
      .update(users)
      .set({ email: null })
      .where(eq(users.id, USER_NULL_EMAIL));
  });

  afterAll(async () => {
    setSystemTime();
    resetMobileSpaceVerificationState();
    for (const userId of [USER_MAIN, USER_LAPSED, USER_NULL_EMAIL]) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.close();
  });

  test("[criterion:B27-ISOLATION-1] [criterion:B27-DELIVERY-1] [prop:b27-digest-selection] [prop:b27-digest-idempotent] [prop:b27-digest-zero-learning-drift] [control:b27-digest-isolation] [control:b27-digest-delivery] delivers idempotent email and Telegram digests with surface=digest exposure while preserving API and mobile rediscover and FSRS state", async () => {
    const purePlan = buildDigestPlan({
      preferences: { ...DEFAULT_DIGEST_SETTINGS, enabled: true, maxItems: 5 },
      candidates: [],
      digestDate: "2026-12-03",
      now: new Date("2026-12-03T13:00:00.000Z"),
    });
    expect(purePlan.items).toEqual([]);
    expect(purePlan.telegramText.length).toBeLessThanOrEqual(
      TELEGRAM_MAX_MESSAGE_LENGTH,
    );

    const projectId = randomUUID();
    const readyDocId = randomUUID();
    const unreadDocId = randomUUID();
    const hlNeverSeenId = randomUUID();
    const hlSeenAgoId = randomUUID();
    const hlUnreadNoneId = randomUUID();
    const noteId = randomUUID();
    const cardId = randomUUID();
    const seenThirtyDaysAgo = new Date("2026-11-03T12:00:00.000Z");
    const createdAt = new Date("2026-10-01T12:00:00.000Z");
    const cardDueAt = new Date("2026-12-20T08:00:00.000Z");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_MAIN, role: "authenticated" },
      async (tx) => {
        await tx.insert(projects).values({
          id: projectId,
          spaceId: mainSpaceId,
          name: "M7 Digest Project",
        });
        await tx.insert(documents).values([
          {
            id: readyDocId,
            spaceId: mainSpaceId,
            kind: "web",
            title: "Memory Consolidation Notes",
            author: "A. Researcher",
            readingStatus: "later",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: unreadDocId,
            spaceId: mainSpaceId,
            kind: "web",
            title: "Unread Feed Article",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            createdAt,
            updatedAt: createdAt,
          },
        ]);
        await tx.insert(highlights).values([
          {
            id: hlNeverSeenId,
            spaceId: mainSpaceId,
            documentId: readyDocId,
            text: "<b>Retrieval</b> cues outperform passive rereading.",
            contentHash: `hash-${hlNeverSeenId}`,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: hlSeenAgoId,
            spaceId: mainSpaceId,
            documentId: readyDocId,
            text: "Spacing strengthens long-term retention across domains.",
            contentHash: `hash-${hlSeenAgoId}`,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: hlUnreadNoneId,
            spaceId: mainSpaceId,
            documentId: unreadDocId,
            text: "Unread none highlight must never leak into digests.",
            contentHash: `hash-${hlUnreadNoneId}`,
            createdAt,
            updatedAt: createdAt,
          },
        ]);
        await tx.insert(notes).values({
          id: noteId,
          spaceId: mainSpaceId,
          title: "Evergreen Synthesis",
          slug: `evergreen-synthesis-${noteId.slice(0, 8)}`,
          bodyMarkdown: "Link atomic concepts back to primary passages.",
          createdAt,
          updatedAt: createdAt,
        });
        await tx.insert(learningEnrolments).values([
          {
            spaceId: mainSpaceId,
            highlightId: hlNeverSeenId,
            status: "active",
          },
          { spaceId: mainSpaceId, highlightId: hlSeenAgoId, status: "active" },
          {
            spaceId: mainSpaceId,
            highlightId: hlUnreadNoneId,
            status: "active",
          },
          { spaceId: mainSpaceId, noteId, status: "active" },
        ]);
        await tx.insert(projectItems).values([
          { spaceId: mainSpaceId, projectId, highlightId: hlNeverSeenId },
          { spaceId: mainSpaceId, projectId, highlightId: hlSeenAgoId },
          { spaceId: mainSpaceId, projectId, highlightId: hlUnreadNoneId },
        ]);
        await tx.insert(reviewEvents).values({
          spaceId: mainSpaceId,
          clientEventId: randomUUID(),
          mode: "rediscover",
          highlightId: hlSeenAgoId,
          reviewedAt: seenThirtyDaysAgo,
          clientReviewedAt: seenThirtyDaysAgo,
        });
        await tx.insert(recallCards).values({
          id: cardId,
          spaceId: mainSpaceId,
          highlightId: hlNeverSeenId,
          mode: "qa",
          front: "What outperforms passive rereading?",
          back: "Retrieval cues.",
          dueAt: cardDueAt,
          stability: 18.5,
          difficulty: 4.2,
          reps: 4,
          lapses: 0,
          state: 2,
        });
      },
    );

    await spaceDb.client`
      insert into private.telegram_links (space_id, telegram_chat_id, telegram_username, telegram_first_name)
      values (${mainSpaceId}::uuid, 6600112233, 'm7_e2e_tg', 'M7Reader')
    `;

    const testEmails: string[] = [];
    const testTelegrams: string[] = [];
    const nowMs = () => Date.parse(nowIso);

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b27-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      digests: {
        appBaseUrl: "https://app.almetia.test",
        nowMs,
        sendEmail: async (input) => {
          testEmails.push(input.subject);
          return { messageId: `re_e2e_test_${String(testEmails.length)}` };
        },
        sendTelegram: async (input) => {
          testTelegrams.push(input.text);
          return { messageId: `tg_e2e_test_${String(testTelegrams.length)}` };
        },
      },
    });

    const settingsRes = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({
        digest: {
          enabled: true,
          cadence: "daily",
          localSendHour: 8,
          weeklyDay: 4,
          timezone: "America/New_York",
          maxItems: 5,
          projectId,
          channels: { email: true, telegram: true },
        },
      }),
    });
    expect(settingsRes.status).toBe(200);

    const DailySchema = z.object({
      rediscover: z.array(
        z.object({
          subject: z.object({
            kind: z.literal("highlight"),
            highlightId: z.uuid(),
          }),
        }),
      ),
    });

    const dailyBeforeRes = await app.request(
      `/v1/review/daily?projectId=${projectId}&rediscoverLimit=5&seed=20261203`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(dailyBeforeRes.status).toBe(200);
    const apiOrderBefore = DailySchema.parse(
      await dailyBeforeRes.json(),
    ).rediscover.map((item) => item.subject.highlightId);
    expect(apiOrderBefore).toEqual([hlNeverSeenId, hlSeenAgoId]);

    const mobileDriver = await openAutoSqlite(":memory:");
    const mobileStore = createLocalSpaceStore(mobileDriver);
    mobileStore.initSchema();
    mobileStore.setActiveSpaceOwner(mainSpaceId, USER_MAIN);
    mobileStore.applyDelta({
      cursorSeq: 10,
      nextCursor: { xid: 1, seq: 10 },
      hasMore: false,
      documents: [
        {
          id: readyDocId,
          spaceId: mainSpaceId,
          kind: "web",
          title: "Memory Consolidation Notes",
          author: "A. Researcher",
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.5,
          syncSeq: 1,
          updatedAt: createdAt.toISOString(),
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: hlNeverSeenId,
          spaceId: mainSpaceId,
          documentId: readyDocId,
          text: "<b>Retrieval</b> cues outperform passive rereading.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: `hash-${hlNeverSeenId}`,
          syncSeq: 2,
          updatedAt: createdAt.toISOString(),
          deletedAt: null,
        },
        {
          id: hlSeenAgoId,
          spaceId: mainSpaceId,
          documentId: readyDocId,
          text: "Spacing strengthens long-term retention across domains.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: `hash-${hlSeenAgoId}`,
          syncSeq: 3,
          updatedAt: createdAt.toISOString(),
          deletedAt: null,
        },
      ],
      notes: [],
      recallCards: [],
      learningEnrolments: [
        {
          id: randomUUID(),
          spaceId: mainSpaceId,
          highlightId: hlNeverSeenId,
          noteId: null,
          status: "active",
          enrolledAt: createdAt.toISOString(),
          syncSeq: 4,
          syncXid: 1,
          updatedAt: createdAt.toISOString(),
          deletedAt: null,
        },
        {
          id: randomUUID(),
          spaceId: mainSpaceId,
          highlightId: hlSeenAgoId,
          noteId: null,
          status: "active",
          enrolledAt: createdAt.toISOString(),
          syncSeq: 5,
          syncXid: 1,
          updatedAt: createdAt.toISOString(),
          deletedAt: null,
        },
      ],
      reviewEvents: [
        {
          id: randomUUID(),
          spaceId: mainSpaceId,
          clientEventId: randomUUID(),
          mode: "rediscover",
          highlightId: hlSeenAgoId,
          noteId: null,
          cardId: null,
          rating: null,
          surface: null,
          reviewedAt: seenThirtyDaysAgo.toISOString(),
          clientReviewedAt: seenThirtyDaysAgo.toISOString(),
          receivedAt: seenThirtyDaysAgo.toISOString(),
          durationMs: 500,
          syncSeq: 6,
          syncXid: 1,
          createdAt: seenThirtyDaysAgo.toISOString(),
        },
      ],
    });

    const mobileBefore = readVerifiedMobileReviewSession({
      sessionUserId: USER_MAIN,
      getStore: () => mobileStore,
      nowIso,
      seed: 20261203,
      limits: { recall: 5, rediscover: 5, reflect: 2 },
    }).rediscover.map((item) => item.key);
    expect(mobileBefore).toEqual([
      `rediscover:highlight:${hlNeverSeenId}`,
      `rediscover:highlight:${hlSeenAgoId}`,
    ]);

    const previewRes = await app.request(
      "/v1/digests/preview?date=2026-12-03",
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(previewRes.status).toBe(200);
    const preview = DigestPreviewResultSchema.parse(await previewRes.json());
    expect(preview.items.map((item) => item.id).sort()).toEqual(
      [hlNeverSeenId, hlSeenAgoId].sort(),
    );
    expect(preview.html).toContain("&lt;b&gt;Retrieval&lt;/b&gt;");
    expect(preview.html).not.toContain("Unread none highlight");
    expect(preview.telegramText.length).toBeLessThanOrEqual(
      TELEGRAM_MAX_MESSAGE_LENGTH,
    );

    const testEmailRes = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtMain}`,
      },
      body: JSON.stringify({ channel: "email", date: "2026-12-03" }),
    });
    expect(testEmailRes.status).toBe(200);
    expect(
      DigestSendTestResultSchema.parse(await testEmailRes.json()).status,
    ).toBe("sent");

    const scheduleTransport = createInMemoryJobTransport();
    const scheduled = await executeScheduledDigests({
      spaceDb,
      jobTransport: scheduleTransport,
      spaceId: mainSpaceId,
      nowMs,
    });
    expect(scheduled.dispatchedJobs).toBe(1);
    expect(scheduleTransport.runs[0]?.taskId).toBe("recall.daily_digest");
    expect(scheduleTransport.runs[0]?.payload).toEqual({
      spaceId: mainSpaceId,
    });

    const prodEmails: string[] = [];
    const prodTelegrams: string[] = [];
    let failEmailFirst = true;

    const firstProd = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          if (failEmailFirst) {
            failEmailFirst = false;
            throw new Error("Resend HTTP 500");
          }
          prodEmails.push(input.subject);
          return { messageId: `re_prod_${String(prodEmails.length)}` };
        },
        sendTelegram: async (input) => {
          prodTelegrams.push(input.text);
          return { messageId: `tg_prod_${String(prodTelegrams.length)}` };
        },
      },
    );
    expect(firstProd.channels[0]?.status).toBe("failed");
    expect(firstProd.channels[1]?.status).toBe("sent");

    const secondProd = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          prodEmails.push(input.subject);
          return { messageId: `re_prod_${String(prodEmails.length)}` };
        },
        sendTelegram: async (input) => {
          prodTelegrams.push(input.text);
          return { messageId: `tg_prod_${String(prodTelegrams.length)}` };
        },
      },
    );
    expect(secondProd.channels[0]?.status).toBe("sent");
    expect(secondProd.channels[1]?.reason).toBe("already_sent");
    expect(prodEmails).toHaveLength(1);
    expect(prodTelegrams).toHaveLength(1);

    const thirdProd = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          prodEmails.push(input.subject);
          return { messageId: "never" };
        },
        sendTelegram: async (input) => {
          prodTelegrams.push(input.text);
          return { messageId: "never" };
        },
      },
    );
    expect(thirdProd.channels.every((c) => c.reason === "already_sent")).toBe(
      true,
    );
    expect(prodEmails).toHaveLength(1);
    expect(prodTelegrams).toHaveLength(1);

    const exposureRows = await spaceDb.db
      .select({
        id: reviewEvents.id,
        clientEventId: reviewEvents.clientEventId,
        mode: reviewEvents.mode,
        surface: reviewEvents.surface,
        highlightId: reviewEvents.highlightId,
        noteId: reviewEvents.noteId,
        reviewedAt: reviewEvents.reviewedAt,
        syncSeq: reviewEvents.syncSeq,
        syncXid: reviewEvents.syncXid,
      })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, mainSpaceId),
          eq(reviewEvents.mode, "exposure"),
        ),
      );
    expect(exposureRows).toHaveLength(4);
    expect(exposureRows.every((row) => row.surface === "digest")).toBe(true);

    const [cardAfter] = await spaceDb.db
      .select({
        dueAt: recallCards.dueAt,
        stability: recallCards.stability,
        difficulty: recallCards.difficulty,
        reps: recallCards.reps,
        lapses: recallCards.lapses,
        state: recallCards.state,
      })
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(cardAfter).toEqual({
      dueAt: cardDueAt,
      stability: 18.5,
      difficulty: 4.2,
      reps: 4,
      lapses: 0,
      state: 2,
    });

    const dailyAfterRes = await app.request(
      `/v1/review/daily?projectId=${projectId}&rediscoverLimit=5&seed=20261203`,
      { headers: { authorization: `Bearer ${jwtMain}` } },
    );
    expect(dailyAfterRes.status).toBe(200);
    const apiOrderAfter = DailySchema.parse(
      await dailyAfterRes.json(),
    ).rediscover.map((item) => item.subject.highlightId);
    expect(apiOrderAfter).toEqual(apiOrderBefore);

    mobileStore.applyDelta({
      cursorSeq: 20,
      nextCursor: { xid: 1, seq: 20 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [],
      reviewEvents: exposureRows.map((row, idx) => ({
        id: row.id,
        spaceId: mainSpaceId,
        clientEventId: row.clientEventId,
        mode: "exposure" as const,
        highlightId: row.highlightId,
        noteId: row.noteId,
        cardId: null,
        rating: null,
        surface: "digest" as const,
        reviewedAt: row.reviewedAt.toISOString(),
        clientReviewedAt: row.reviewedAt.toISOString(),
        receivedAt: row.reviewedAt.toISOString(),
        durationMs: null,
        syncSeq: 11 + idx,
        syncXid: 1,
        createdAt: row.reviewedAt.toISOString(),
      })),
    });

    const mobileAfter = readVerifiedMobileReviewSession({
      sessionUserId: USER_MAIN,
      getStore: () => mobileStore,
      nowIso,
      seed: 20261203,
      limits: { recall: 5, rediscover: 5, reflect: 2 },
    }).rediscover.map((item) => item.key);
    expect(mobileAfter).toEqual(mobileBefore);

    mobileStore.close();

    const deliveryRows = await spaceDb.db
      .select({ status: digestDeliveries.status })
      .from(digestDeliveries)
      .where(eq(digestDeliveries.spaceId, mainSpaceId));
    expect(deliveryRows).toHaveLength(2);
    expect(deliveryRows.every((r) => r.status === "sent")).toBe(true);

    const lapsedPreview = await app.request(
      "/v1/digests/preview?date=2026-12-03",
      { headers: { authorization: `Bearer ${jwtLapsed}` } },
    );
    expect(lapsedPreview.status).toBe(200);

    const lapsedTest = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtLapsed}`,
      },
      body: JSON.stringify({ channel: "email", date: "2026-12-03" }),
    });
    expect(lapsedTest.status).toBe(402);

    const lapsedRun = await executeDailyDigest(
      { spaceId: lapsedSpaceId },
      { spaceDb, nowMs },
    );
    expect(lapsedRun.reason).toBe("space_lapsed");

    const disabledRun = await executeDailyDigest(
      { spaceId: nullEmailSpaceId },
      { spaceDb, nowMs },
    );
    expect(disabledRun.reason).toBe("disabled");
  });

  test("[criterion:B27-SQL-1] [criterion:B27-M7-E2E-1] [prop:b27-pilot-m7-e2e] [control:b27-m7-e2e] verifies Settings DigestPreferencesCard uses @almetia/ui over /trpc and all five M7 suites are wired", async () => {
    const cardPath = resolve(
      REPO_ROOT,
      "apps/app/src/components/settings/digest-preferences-card.tsx",
    );
    const settingsPath = resolve(
      REPO_ROOT,
      "apps/app/src/app/(portal)/settings/page.tsx",
    );
    const pkgPath = resolve(REPO_ROOT, "package.json");
    const sqlPath = resolve(
      REPO_ROOT,
      "packages/supabase/supabase/schemas/15_digests.sql",
    );

    const [cardSrc, settingsSrc, pkgSrc, sqlSrc] = await Promise.all([
      readFile(cardPath, "utf8"),
      readFile(settingsPath, "utf8"),
      readFile(pkgPath, "utf8"),
      readFile(sqlPath, "utf8"),
    ]);

    expect(cardSrc).toContain('from "@almetia/ui"');
    expect(cardSrc).not.toContain("/v1/");
    expect(cardSrc).not.toMatch(/<(?:button|input|select|textarea)\b/);
    expect(settingsSrc).toContain("DigestPreferencesCard");
    expect(pkgSrc).toContain(
      '"test:e2e:pilot-m7": "bun test tooling/e2e/pilot-m7"',
    );
    expect(sqlSrc).toContain("force row level security");
    expect(sqlSrc).toContain("almetia_agent");

    for (const suite of [
      "tooling/e2e/pilot-m7/feeds.test.ts",
      "tooling/e2e/pilot-m7/email.test.ts",
      "tooling/e2e/pilot-m7/telegram.test.ts",
      "tooling/e2e/pilot-m7/youtube.test.ts",
      "tooling/e2e/pilot-m7/index.test.ts",
    ]) {
      expect(existsSync(resolve(REPO_ROOT, suite))).toBe(true);
    }
  });
});
