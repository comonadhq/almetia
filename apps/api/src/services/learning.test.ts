import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  recallCards,
  reviewEvents,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { ClientEventIdSchema, SyncPushInputSchema } from "@almetia/schemas";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { waitForSyncVisibility } from "../../../../tooling/e2e/sync-visibility";
import { createApiApp } from "../app";
import { API_SCOPES } from "@almetia/schemas";
import { type SpacePrincipal } from "../auth/jwks";
import { pullSpaceDelta, pushSpaceOps } from "./sync";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "d3130001-1111-4111-8111-111111111111";

const RecordEventsResponseSchema = z.object({
  outcomes: z.array(
    z.object({
      clientEventId: z.uuid(),
      status: z.enum(["recorded", "duplicate", "conflict", "rejected"]),
      eventId: z.uuid().optional(),
      reason: z.string().optional(),
      card: z
        .object({
          id: z.uuid(),
          dueAt: z.iso.datetime(),
          stability: z.number(),
          difficulty: z.number(),
          reps: z.number().int(),
          lapses: z.number().int(),
          state: z.number().int(),
          lastReviewAt: z.iso.datetime().nullable(),
        })
        .optional(),
    }),
  ),
});

describe("B13 learning enrolments, review events, project pause, scopes, and sync", () => {
  let spaceDb: SpaceDb;
  let privateKey: CryptoKey;
  let jwksFetch: typeof fetch;
  let jwt: string;
  let spaceId: string;
  let recallReadOnlyPat: string;
  let highlightPreviewPat: string;
  let recallWriteOnlyPat: string;
  let fullPat: string;

  async function signUserJwt(userId: string): Promise<string> {
    return new SignJWT({ sub: userId, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b13-test-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const kp = await generateKeyPair("ES256");
    privateKey = kp.privateKey;
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b13-test-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    await spaceDb.client`
      delete from auth.users where id = ${USER_ID}::uuid
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}::uuid, 'b13-learning@almetia.test')
    `;

    jwt = await signUserJwt(USER_ID);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const spaceResp = await app.request("/v1/space/me", {
      headers: {
        authorization: `Bearer ${jwt}`,
      },
    });
    expect(spaceResp.status).toBe(200);
    spaceId = z.object({ id: z.uuid() }).parse(await spaceResp.json()).id;

    const createPat = async (name: string, scopes: readonly string[]) => {
      const resp = await app.request("/v1/space/tokens", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ name, scopes }),
      });
      expect(resp.status).toBe(200);
      const parsed = z
        .object({ rawToken: z.string() })
        .parse(await resp.json());
      return parsed.rawToken;
    };

    recallReadOnlyPat = await createPat("recall-read-only", ["recall:read"]);
    highlightPreviewPat = await createPat("highlight-preview", [
      "recall:read",
      "highlights:read",
    ]);
    recallWriteOnlyPat = await createPat("recall-write-only", ["recall:write"]);
    fullPat = await createPat("b13-full", [...API_SCOPES]);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id = ${USER_ID}::uuid
    `;
    await spaceDb.close();
  });

  test("starts new evergreen Highlights unenrolled, isolates Project pause for shared Highlights, and enforces PAT scopes [prop:learning-project-pause]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const saveDoc = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.test/b13-project-pause",
        title: "Project Pause Architecture",
      }),
    });
    expect(saveDoc.status).toBe(200);
    const docId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await saveDoc.json()).document.id;

    await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: docId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });

    const createHighlight = async (text: string) => {
      const resp = await app.request("/v1/highlights", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ documentId: docId, text }),
      });
      expect(resp.status).toBe(200);
      return z
        .object({
          highlight: z.object({ id: z.uuid() }),
          recallCardCreated: z.boolean(),
        })
        .parse(await resp.json());
    };

    const hOnlyA = await createHighlight("Highlight exclusive to Project A.");
    const hShared = await createHighlight(
      "Highlight shared between Project A and Project B.",
    );
    expect(hOnlyA.recallCardCreated).toBe(false);
    expect(hShared.recallCardCreated).toBe(false);

    const autoEnrolments = await spaceDb.db
      .select({ id: learningEnrolments.id })
      .from(learningEnrolments)
      .where(eq(learningEnrolments.spaceId, spaceId));
    expect(autoEnrolments).toHaveLength(0);

    const createProject = async (name: string) => {
      const resp = await app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ name, descriptionMarkdown: "" }),
      });
      expect(resp.status).toBe(200);
      return z
        .object({
          project: z.object({ id: z.uuid(), learningPaused: z.boolean() }),
        })
        .parse(await resp.json()).project;
    };

    const projectA = await createProject("Paused Scope Project A");
    const projectB = await createProject("Active Scope Project B");
    expect(projectA.learningPaused).toBe(false);
    expect(projectB.learningPaused).toBe(false);

    await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        projectId: projectA.id,
        items: [
          { kind: "highlight", highlightId: hOnlyA.highlight.id },
          { kind: "highlight", highlightId: hShared.highlight.id },
        ],
      }),
    });
    await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        projectId: projectB.id,
        items: [{ kind: "highlight", highlightId: hShared.highlight.id }],
      }),
    });

    for (const hlId of [hOnlyA.highlight.id, hShared.highlight.id]) {
      const cardResp = await app.request("/v1/recall/cards", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: hlId },
          mode: "cloze",
          front: `Cloze for {{c1::${hlId.slice(0, 8)}}}`,
        }),
      });
      expect(cardResp.status).toBe(200);
    }

    const pauseResp = await app.request("/v1/projects/learning-paused", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ projectId: projectA.id, learningPaused: true }),
    });
    expect(pauseResp.status).toBe(200);
    const pausedProject = z
      .object({ project: z.object({ learningPaused: z.boolean() }) })
      .parse(await pauseResp.json()).project;
    expect(pausedProject.learningPaused).toBe(true);

    // Paused Project A scope returns 0 items and projectPaused = true
    const reviewA = await app.request(
      `/v1/review/daily?projectId=${projectA.id}`,
      { headers: { authorization: `Bearer ${fullPat}` } },
    );
    expect(reviewA.status).toBe(200);
    const planA = z
      .object({
        projectPaused: z.boolean(),
        recall: z.array(z.unknown()),
        rediscover: z.array(z.unknown()),
        reflect: z.array(z.unknown()),
      })
      .parse(await reviewA.json());
    expect(planA.projectPaused).toBe(true);
    expect(planA.recall).toHaveLength(0);
    expect(planA.rediscover).toHaveLength(0);

    // Active Project B scope STILL returns shared Highlight
    const reviewB = await app.request(
      `/v1/review/daily?projectId=${projectB.id}`,
      { headers: { authorization: `Bearer ${fullPat}` } },
    );
    expect(reviewB.status).toBe(200);
    const planB = z
      .object({
        projectPaused: z.boolean(),
        recall: z.array(
          z.object({
            subject: z.object({ kind: z.string(), highlightId: z.uuid() }),
          }),
        ),
      })
      .parse(await reviewB.json());
    expect(planB.projectPaused).toBe(false);
    expect(planB.recall.map((r) => r.subject.highlightId)).toEqual([
      hShared.highlight.id,
    ]);

    // Space-wide review excludes Project-A-only Highlight while keeping shared Highlight active
    const reviewSpace = await app.request("/v1/review/daily", {
      headers: { authorization: `Bearer ${recallReadOnlyPat}` },
    });
    expect(reviewSpace.status).toBe(200);
    const planSpace = z
      .object({
        recall: z.array(
          z.object({
            subject: z.object({ kind: z.string(), highlightId: z.uuid() }),
          }),
        ),
      })
      .parse(await reviewSpace.json());
    expect(planSpace.recall.map((r) => r.subject.highlightId)).toEqual([
      hShared.highlight.id,
    ]);

    // PAT scope checks: recall:read without projects:read cannot filter review.daily by projectId
    const forbiddenProjectReview = await app.request(
      `/v1/review/daily?projectId=${projectB.id}`,
      { headers: { authorization: `Bearer ${recallReadOnlyPat}` } },
    );
    expect(forbiddenProjectReview.status).toBe(403);

    const forbiddenProjectEnrolments = await app.request(
      `/v1/learning/enrolments?projectId=${projectB.id}`,
      { headers: { authorization: `Bearer ${recallReadOnlyPat}` } },
    );
    expect(forbiddenProjectEnrolments.status).toBe(403);

    // PAT with recall:write only cannot run learning.bulkPauseProject (needs projects:write too)
    const forbiddenBulkPause = await app.request(
      "/v1/learning/bulk-pause-project",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${recallWriteOnlyPat}`,
        },
        body: JSON.stringify({ projectId: projectB.id, status: "paused" }),
      },
    );
    expect(forbiddenBulkPause.status).toBe(403);

    // Full PAT succeeds on bulkPauseProject
    const okBulkPause = await app.request("/v1/learning/bulk-pause-project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fullPat}`,
      },
      body: JSON.stringify({ projectId: projectB.id, status: "paused" }),
    });
    expect(okBulkPause.status).toBe(200);
    const bulkBody = z
      .object({ updatedCount: z.number().int() })
      .parse(await okBulkPause.json());
    expect(bulkBody.updatedCount).toBe(1);
  });

  test("records deterministic Recall folds, non-recall no-ops, conflict detection, and sync round-trip [prop:learning-non-recall-noop]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const createdHl = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        text: "Deterministic fold proof highlight.",
        provenance: "unverified",
      }),
    });
    expect(createdHl.status).toBe(200);
    const highlightId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await createdHl.json()).highlight.id;

    // Create two identical cards seeded with the same createdAt so we can verify arrival-order invariance
    const seededAt = new Date("2026-11-15T08:00:00.000Z");
    const [cardAB, cardBA] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx
          .insert(learningEnrolments)
          .values({
            spaceId,
            highlightId,
            status: "active",
            enrolledAt: seededAt,
          })
          .onConflictDoNothing();
        const inserted = await tx
          .insert(recallCards)
          .values([
            {
              spaceId,
              highlightId,
              mode: "cloze",
              front: "Fold order A-B",
              dueAt: seededAt,
              createdAt: seededAt,
            },
            {
              spaceId,
              highlightId,
              mode: "cloze",
              front: "Fold order B-A",
              dueAt: seededAt,
              createdAt: seededAt,
            },
          ])
          .returning({ id: recallCards.id });
        const first = inserted[0]?.id;
        const second = inserted[1]?.id;
        if (!first || !second) throw new Error("Failed to seed fold cards");
        return [first, second] as const;
      },
    );

    const t1 = "2026-11-16T09:00:00.000Z";
    const t2 = "2026-11-18T11:30:00.000Z";

    // Card AB receives t1 then t2; Card BA receives t2 then t1
    const ab1 = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: cardAB,
            rating: 3,
            reviewedAt: t1,
          },
          {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: cardAB,
            rating: 4,
            reviewedAt: t2,
          },
        ],
      }),
    });
    expect(ab1.status).toBe(200);
    const abParsed = RecordEventsResponseSchema.parse(await ab1.json());

    const baEventLate = randomUUID();
    const ba1 = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: baEventLate,
            cardId: cardBA,
            rating: 4,
            reviewedAt: t2,
          },
        ],
      }),
    });
    expect(ba1.status).toBe(200);

    const ba2 = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: cardBA,
            rating: 3,
            reviewedAt: t1,
          },
        ],
      }),
    });
    expect(ba2.status).toBe(200);
    const baParsed = RecordEventsResponseSchema.parse(await ba2.json());

    const finalAB = abParsed.outcomes[1]?.card;
    const finalBA = baParsed.outcomes[0]?.card;
    expect(finalAB).toBeDefined();
    expect(finalBA).toBeDefined();
    expect(finalBA?.dueAt).toBe(finalAB?.dueAt);
    expect(finalBA?.stability).toBe(finalAB?.stability);
    expect(finalBA?.difficulty).toBe(finalAB?.difficulty);
    expect(finalBA?.reps).toBe(2);
    expect(finalBA?.lastReviewAt).toBe(finalAB?.lastReviewAt);

    // Duplicate replay vs conflict on same clientEventId
    const replayAndConflict = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: baEventLate,
            cardId: cardBA,
            rating: 4,
            reviewedAt: t2,
          },
          {
            mode: "recall",
            clientEventId: baEventLate,
            cardId: cardBA,
            rating: 1,
            reviewedAt: t2,
          },
        ],
      }),
    });
    expect(replayAndConflict.status).toBe(200);
    const rcParsed = RecordEventsResponseSchema.parse(
      await replayAndConflict.json(),
    );
    expect(rcParsed.outcomes[0]?.status).toBe("duplicate");
    expect(rcParsed.outcomes[1]?.status).toBe("conflict");

    // Non-recall events (rediscover, reflect, exposure) persist immutably without altering recall_cards
    const nonRecallResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "rediscover",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId },
            reviewedAt: "2026-11-19T08:00:00.000Z",
          },
          {
            mode: "reflect",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId },
            reviewedAt: "2026-11-19T08:05:00.000Z",
            durationMs: 4200,
          },
          {
            mode: "exposure",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId },
            reviewedAt: "2026-11-19T08:10:00.000Z",
            surface: "widget",
          },
        ],
      }),
    });
    expect(nonRecallResp.status).toBe(200);
    const nonRecallParsed = RecordEventsResponseSchema.parse(
      await nonRecallResp.json(),
    );
    expect(nonRecallParsed.outcomes.map((o) => o.status)).toEqual([
      "recorded",
      "recorded",
      "recorded",
    ]);

    const cardAfterNonRecall = await spaceDb.db
      .select()
      .from(recallCards)
      .where(and(eq(recallCards.spaceId, spaceId), eq(recallCards.id, cardAB)))
      .limit(1);
    expect(cardAfterNonRecall[0]?.dueAt.toISOString()).toBe(finalAB?.dueAt);
    expect(cardAfterNonRecall[0]?.reps).toBe(2);

    const nonRecallRows = await spaceDb.db
      .select({
        mode: reviewEvents.mode,
        cardId: reviewEvents.cardId,
        rating: reviewEvents.rating,
        surface: reviewEvents.surface,
      })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, spaceId),
          eq(reviewEvents.highlightId, highlightId),
        ),
      );
    const exposureRow = nonRecallRows.find((r) => r.mode === "exposure");
    expect(exposureRow).toEqual({
      mode: "exposure",
      cardId: null,
      rating: null,
      surface: "widget",
    });

    // Push & pull sync round-trip for new learning/review ops
    const fullPrincipal: SpacePrincipal = {
      kind: "jwt",
      userId: USER_ID,
      spaceId,
      scopes: [...API_SCOPES],
      plan: "beta",
      trialEndsAt: null,
    };
    const pushRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b13-enrol-${Date.now()}`,
            kind: "learning.enrolment.set",
            subject: { kind: "highlight", highlightId },
            status: "paused",
          },
          {
            clientOpId: `b13-evt-${Date.now()}`,
            kind: "review.event.record",
            event: {
              mode: "recall",
              clientEventId: ClientEventIdSchema.parse(randomUUID()),
              cardId: cardAB,
              rating: 3,
              reviewedAt: "2026-11-20T09:00:00.000Z",
            },
          },
        ],
      }),
    );
    expect(pushRes.results[0]?.status).toBe("applied");
    expect(pushRes.results[1]?.status).toBe("rejected");
    if (pushRes.results[1]?.status === "rejected") {
      expect(pushRes.results[1].reason).toBe("not_enrolled");
    }

    await waitForSyncVisibility(spaceDb);
    const pulled = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) =>
        pullSpaceDelta(tx, spaceId, { sinceXid: 0, sinceSeq: 0, limit: 500 }),
    );
    expect(pulled.learningEnrolments.length).toBeGreaterThanOrEqual(1);
    expect(pulled.reviewEvents.length).toBeGreaterThanOrEqual(7);
    const pulledCard = pulled.recallCards.find((c) => c.id === cardAB);
    expect(pulledCard?.stability).toBeCloseTo(finalAB?.stability ?? 0, 4);
    expect(pulledCard?.difficulty).toBeCloseTo(finalAB?.difficulty ?? 0, 4);
    expect(pulledCard?.createdAt).toBe(seededAt.toISOString());
  });

  test("excludes Highlights on unread none Documents from recall.dailyGet and review.daily until triaged out of unread none", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const saveDoc = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.test/b13-unread-none-doc",
        title: "Unread Inbox None Document",
      }),
    });
    expect(saveDoc.status).toBe(200);
    const docId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await saveDoc.json()).document.id;

    const hlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: docId,
        text: "Highlight inside an unread inbox none document.",
      }),
    });
    expect(hlResp.status).toBe(200);
    const hlId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await hlResp.json()).highlight.id;

    const cardResp = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlId },
        mode: "cloze",
        front: "Unread {{c1::none}} card",
      }),
    });
    expect(cardResp.status).toBe(200);
    const cardId = z
      .object({ card: z.object({ id: z.uuid() }) })
      .parse(await cardResp.json()).card.id;

    const dailyRecallWhileUnread = await app.request(
      "/v1/recall/daily?limit=50",
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    expect(dailyRecallWhileUnread.status).toBe(200);
    const dailyRecallCards = z
      .object({ cards: z.array(z.object({ id: z.uuid() })) })
      .parse(await dailyRecallWhileUnread.json()).cards;
    expect(dailyRecallCards.some((card) => card.id === cardId)).toBe(false);

    const dailyReviewWhileUnread = await app.request(
      "/v1/review/daily?recallLimit=50&rediscoverLimit=50&reflectLimit=20",
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(dailyReviewWhileUnread.status).toBe(200);
    const dailyPlanWhileUnread = z
      .object({
        recall: z.array(z.object({ cardId: z.uuid() })),
        rediscover: z.array(
          z.object({
            subject: z.union([
              z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
              z.object({ kind: z.literal("note"), noteId: z.uuid() }),
            ]),
          }),
        ),
        reflect: z.array(
          z.object({
            subject: z.union([
              z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
              z.object({ kind: z.literal("note"), noteId: z.uuid() }),
            ]),
          }),
        ),
      })
      .parse(await dailyReviewWhileUnread.json());
    expect(dailyPlanWhileUnread.recall.some((c) => c.cardId === cardId)).toBe(
      false,
    );
    expect(
      dailyPlanWhileUnread.rediscover.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === hlId,
      ),
    ).toBe(false);
    expect(
      dailyPlanWhileUnread.reflect.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === hlId,
      ),
    ).toBe(false);

    const triageResp = await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: docId,
        readingStatus: "archived",
        brainStatus: "none",
      }),
    });
    expect(triageResp.status).toBe(200);

    const dailyRecallAfterArchive = await app.request(
      "/v1/recall/daily?limit=50",
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(dailyRecallAfterArchive.status).toBe(200);
    const cardsAfterArchive = z
      .object({ cards: z.array(z.object({ id: z.uuid() })) })
      .parse(await dailyRecallAfterArchive.json()).cards;
    expect(cardsAfterArchive.some((card) => card.id === cardId)).toBe(true);
  });

  test("returns stale_base conflict on learning.enrolment.set when baseSyncSeq or baseUpdatedAt is stale", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const hlResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        text: "Stale base enrolment guard highlight",
        provenance: "unverified",
      }),
    });
    expect(hlResp.status).toBe(200);
    const highlightId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await hlResp.json()).highlight.id;

    const activeResp = await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId },
        status: "active",
      }),
    });
    expect(activeResp.status).toBe(200);
    const v1 = z
      .object({
        enrolment: z.object({
          id: z.uuid(),
          syncSeq: z.number(),
          updatedAt: z.string(),
        }),
      })
      .parse(await activeResp.json()).enrolment;

    const pauseResp = await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId },
        status: "paused",
      }),
    });
    expect(pauseResp.status).toBe(200);
    const v2 = z
      .object({
        enrolment: z.object({
          id: z.uuid(),
          syncSeq: z.number(),
          updatedAt: z.string(),
        }),
      })
      .parse(await pauseResp.json()).enrolment;
    expect(v2.syncSeq).toBeGreaterThan(v1.syncSeq);

    const principal: SpacePrincipal = {
      kind: "jwt",
      userId: USER_ID,
      spaceId,
      scopes: [...API_SCOPES],
      plan: "beta",
      trialEndsAt: null,
    };

    const stalePush = await pushSpaceOps(
      spaceDb,
      principal,
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b13-stale-seq-${randomUUID()}`,
            kind: "learning.enrolment.set",
            subject: { kind: "highlight", highlightId },
            status: "active",
            baseSyncSeq: v1.syncSeq,
          },
          {
            clientOpId: `b13-stale-ts-${randomUUID()}`,
            kind: "learning.enrolment.set",
            subject: { kind: "highlight", highlightId },
            status: "active",
            baseUpdatedAt: "2020-01-01T00:00:00.000Z",
          },
        ],
      }),
    );

    expect(stalePush.results[0]?.status).toBe("conflict");
    if (stalePush.results[0]?.status === "conflict") {
      expect(stalePush.results[0].reason).toBe("stale_base");
      expect(stalePush.results[0].serverRecord?.status).toBe("paused");
    }
    expect(stalePush.results[1]?.status).toBe("conflict");
    if (stalePush.results[1]?.status === "conflict") {
      expect(stalePush.results[1].reason).toBe("stale_base");
    }

    const [rowAfterStale] = await spaceDb.db
      .select()
      .from(learningEnrolments)
      .where(
        and(
          eq(learningEnrolments.spaceId, spaceId),
          eq(learningEnrolments.highlightId, highlightId),
        ),
      );
    expect(rowAfterStale?.status).toBe("paused");

    const freshPush = await pushSpaceOps(
      spaceDb,
      principal,
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b13-fresh-seq-${randomUUID()}`,
            kind: "learning.enrolment.set",
            subject: { kind: "highlight", highlightId },
            status: "active",
            baseSyncSeq: v2.syncSeq,
          },
        ],
      }),
    );
    expect(freshPush.results[0]?.status).toBe("applied");
  });

  test("an old Resume cannot create an enrolment after removal [control:retired-learning]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const noteId = randomUUID();
    const subject = { kind: "note", noteId };
    const enrolmentId = randomUUID();
    const sql = spaceDb.client;
    await sql`insert into public.notes (space_id,id,slug,title,body_markdown)
      values (${spaceId},${noteId},${noteId},'Keep this','Saved text')`;
    await sql`insert into public.learning_enrolments (id,space_id,note_id,status,deleted_at)
      values (${enrolmentId},${spaceId},${noteId},'paused',now())`;
    const set = (input: object) =>
      app.request("/v1/learning/enrolment", {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ subject, status: "active", ...input }),
      });
    expect((await set({})).status).toBe(404);
    expect((await set({ enrolmentId })).status).toBe(404);
    expect(
      await sql`select id from public.learning_enrolments where note_id=${noteId} and deleted_at is null`,
    ).toHaveLength(0);
    const sync = await pushSpaceOps(
      spaceDb,
      {
        kind: "jwt",
        userId: USER_ID,
        spaceId,
        scopes: [...API_SCOPES],
        plan: "beta",
        trialEndsAt: null,
      },
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: randomUUID(),
            kind: "learning.enrolment.set",
            subject,
            status: "active",
            baseSyncSeq: 1,
          },
        ],
      }),
    );
    expect(sync.results[0]?.status).toBe("rejected");
    const freshId = randomUUID();
    await sql`insert into public.learning_enrolments (space_id,id,note_id,status)
      values (${spaceId},${freshId},${noteId},'paused')`;
    expect((await set({ enrolmentId })).status).toBe(404);
    expect((await set({})).status).toBe(404);
    expect(
      z
        .array(z.object({ id: z.uuid(), status: z.string() }))
        .parse(
          await sql`select id,status from public.learning_enrolments where note_id=${noteId} and deleted_at is null`,
        ),
    ).toEqual([{ id: freshId, status: "paused" }]);
    expect((await set({ enrolmentId: freshId })).status).toBe(200);
  });

  test("filters learning.listEnrolments by highlightIds and noteIds past the 200-row cap", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const oldHighlightId = randomUUID();
    const oldNoteId = randomUUID();
    const olderTs = new Date("2025-01-01T00:00:00.000Z");
    const newerTs = new Date("2026-12-01T12:00:00.000Z");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const fillerHighlightIds = Array.from({ length: 205 }, () =>
          randomUUID(),
        );
        await tx.insert(highlights).values([
          {
            id: oldHighlightId,
            spaceId,
            text: "Older enrolled highlight outside top 200.",
            provenance: "unverified",
            contentHash: `hash-old-${oldHighlightId}`,
            createdAt: olderTs,
            updatedAt: olderTs,
          },
          ...fillerHighlightIds.map((id, idx) => ({
            id,
            spaceId,
            text: `Newer filler highlight ${String(idx)}`,
            provenance: "unverified",
            contentHash: `hash-filler-${id}`,
            createdAt: newerTs,
            updatedAt: newerTs,
          })),
        ]);
        await tx.insert(notes).values({
          id: oldNoteId,
          spaceId,
          title: "Older Enrolled Note",
          slug: `older-enrolled-note-${oldNoteId.slice(0, 8)}`,
          bodyMarkdown: "Body text.",
          createdAt: olderTs,
          updatedAt: olderTs,
        });
        await tx.insert(learningEnrolments).values([
          {
            spaceId,
            highlightId: oldHighlightId,
            status: "active",
            enrolledAt: olderTs,
            updatedAt: olderTs,
          },
          {
            spaceId,
            noteId: oldNoteId,
            status: "active",
            enrolledAt: olderTs,
            updatedAt: olderTs,
          },
          ...fillerHighlightIds.map((id) => ({
            spaceId,
            highlightId: id,
            status: "active",
            enrolledAt: newerTs,
            updatedAt: newerTs,
          })),
        ]);
      },
    );

    const restRes = await app.request(
      `/v1/learning/enrolments?status=active&highlightIds=${oldHighlightId}&noteIds=${oldNoteId}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(restRes.status).toBe(200);
    const body = z
      .object({
        enrolments: z.array(
          z.object({
            highlightId: z.string().nullable(),
            noteId: z.string().nullable(),
            status: z.string(),
          }),
        ),
      })
      .parse(await restRes.json());
    expect(body.enrolments).toHaveLength(2);
    expect(
      body.enrolments.some((row) => row.highlightId === oldHighlightId),
    ).toBe(true);
    expect(body.enrolments.some((row) => row.noteId === oldNoteId)).toBe(true);
  });

  test("excludes mode=exposure review events from API rediscover lastSeenByKey ordering [criterion:B27-ISOLATION-1] [prop:b27-digest-zero-learning-drift]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const projectRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ name: "B27 Exposure Isolation Project" }),
    });
    expect(projectRes.status).toBe(200);
    const projectId = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await projectRes.json()).project.id;

    const hlAId = randomUUID();
    const hlBId = randomUUID();
    const seenThirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);
    const createdAt = new Date(Date.now() - 60 * 86_400_000);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.insert(highlights).values([
          {
            id: hlAId,
            spaceId,
            text: "Exposure-isolated highlight A never seen in review.",
            provenance: "unverified",
            contentHash: `hash-b27-a-${hlAId}`,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: hlBId,
            spaceId,
            text: "Highlight B seen in rediscover thirty days ago.",
            provenance: "unverified",
            contentHash: `hash-b27-b-${hlBId}`,
            createdAt,
            updatedAt: createdAt,
          },
        ]);
        await tx.insert(learningEnrolments).values([
          { spaceId, highlightId: hlAId, status: "active" },
          { spaceId, highlightId: hlBId, status: "active" },
        ]);
        await tx.insert(reviewEvents).values({
          spaceId,
          clientEventId: randomUUID(),
          mode: "rediscover",
          highlightId: hlBId,
          reviewedAt: seenThirtyDaysAgo,
          clientReviewedAt: seenThirtyDaysAgo,
        });
        await tx.insert(projectItems).values([
          { spaceId, projectId, highlightId: hlAId },
          { spaceId, projectId, highlightId: hlBId },
        ]);
      },
    );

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

    const beforeRes = await app.request(
      `/v1/review/daily?projectId=${projectId}&rediscoverLimit=2&seed=20261203`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(beforeRes.status).toBe(200);
    const beforeIds = DailySchema.parse(await beforeRes.json()).rediscover.map(
      (item) => item.subject.highlightId,
    );
    expect(beforeIds).toEqual([hlAId, hlBId]);

    const recordRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            clientEventId: randomUUID(),
            mode: "exposure",
            surface: "digest",
            subject: { kind: "highlight", highlightId: hlAId },
            reviewedAt: new Date().toISOString(),
          },
        ],
      }),
    });
    expect(recordRes.status).toBe(200);

    const afterRes = await app.request(
      `/v1/review/daily?projectId=${projectId}&rediscoverLimit=2&seed=20261203`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(afterRes.status).toBe(200);
    const afterIds = DailySchema.parse(await afterRes.json()).rediscover.map(
      (item) => item.subject.highlightId,
    );
    expect(afterIds).toEqual(beforeIds);
  });
  test("confirms one selection across concurrent retries, keeps the original and rejects stale drafts [control:memorise-replay]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const post = (route: string, input: unknown, token = jwt) =>
      app.request("/v1/recall/" + route, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
    const documentId = randomUUID();
    const snapshotId = randomUUID();
    const exact = "A small change can have a large effect.";
    await spaceDb.client`insert into public.documents (id, space_id, kind, title, author)
      values (${documentId}, ${spaceId}, 'web', 'Systems', 'Private author')`;
    await spaceDb.client`insert into public.document_snapshots
      (id, space_id, document_id, markdown_content, extracted_with, content_hash)
      values (${snapshotId}, ${spaceId}, ${documentId}, ${exact}, 'test', ${randomUUID()})`;
    const anchor = {
      snapshotId,
      exact,
      prefix: "",
      suffix: "",
      startOffset: 0,
      endOffset: exact.length,
    };
    const source = {
      kind: "selection",
      documentId,
      anchor,
      note: "Keep this note",
    };
    const preview = { source, mode: "qa" };
    expect((await post("preview", preview, recallReadOnlyPat)).status).toBe(
      403,
    );
    expect(
      (
        await post("preview", {
          ...preview,
          source: { ...source, anchor: { ...anchor, exact: "stale" } },
        })
      ).status,
    ).toBe(409);
    const response = await post("preview", preview);
    expect(response.status).toBe(200);
    const shown = z
      .object({
        version: z.string(),
        text: z.string(),
        eligible: z.boolean(),
        paused: z.boolean(),
      })
      .parse(await response.json());
    expect(shown).toEqual({
      version: shown.version,
      text: exact,
      eligible: false,
      paused: false,
    });
    const operationId = randomUUID();
    const draft = {
      mode: "qa",
      front: "What can change a system?",
      back: "A small change.",
    };
    const input = { source, operationId, version: shown.version, draft };
    const counts = async () =>
      (
        await spaceDb.client`select
      (select count(*)::int from public.capture_events where space_id = ${spaceId} and idempotency_key = ${"memorise:" + operationId}) as events,
      count(distinct h.id)::int as highlights, count(distinct c.id)::int as cards,
      count(distinct l.id)::int as enrolments
      from public.highlights h left join public.recall_cards c on c.highlight_id = h.id
      left join public.learning_enrolments l on l.highlight_id = h.id where h.document_id = ${documentId}`
      )[0];
    expect((await post("memorise", input, recallWriteOnlyPat)).status).toBe(
      403,
    );
    for (const invalid of [
      { ...draft, back: " " },
      { mode: "cloze", front: "{{c1:: }}" },
      { mode: "cloze", front: "{{c1::not in the passage}}" },
      { mode: "cloze", front: "Bad {{c2::answer}}" },
    ]) {
      expect(
        (await post("memorise", { ...input, draft: invalid })).status,
      ).toBe(400);
    }
    expect(await counts()).toEqual({
      events: 0,
      highlights: 0,
      cards: 0,
      enrolments: 0,
    });
    const replies = await Promise.all([
      post("memorise", input),
      post("memorise", input),
    ]);
    const receipt = z
      .object({
        cardId: z.uuid(),
        subject: z.object({
          kind: z.literal("highlight"),
          highlightId: z.uuid(),
        }),
      })
      .parse(await replies[0].json());
    expect(await replies[1].json()).toEqual(receipt);
    expect(await counts()).toEqual({
      events: 1,
      highlights: 1,
      cards: 1,
      enrolments: 1,
    });
    const rows =
      await spaceDb.client`select payload, result_summary from public.capture_events where space_id = ${spaceId} and idempotency_key = ${"memorise:" + operationId}`;
    expect(rows[0]?.payload).toEqual({
      kind: "memorise",
      requestDigest: expect.any(String),
    });
    expect(rows[0]?.result_summary).toEqual(receipt);
    await spaceDb.client`update public.learning_enrolments set status = 'paused' where highlight_id = ${receipt.subject.highlightId}`;
    expect(await (await post("memorise", input)).json()).toEqual(receipt);
    expect(
      (
        await post("memorise", {
          ...input,
          draft: { ...draft, front: "Different" },
        })
      ).status,
    ).toBe(409);
    const saved = { source: receipt.subject, mode: "cloze" };
    const limited = await post("preview", saved, highlightPreviewPat);
    expect(limited.status).toBe(200);
    expect(await limited.json()).toMatchObject({
      title: "Highlight",
      author: null,
      text: exact,
    });
    const next = z
      .object({
        version: z.string(),
        paused: z.boolean(),
        title: z.literal("Systems"),
        author: z.literal("Private author"),
      })
      .parse(await (await post("preview", saved)).json());
    expect(next.paused).toBe(true);
    const second = {
      source: saved.source,
      operationId: randomUUID(),
      version: next.version,
      draft: { mode: "cloze", front: "A {{c1::small}} change." },
    };
    await spaceDb.client`update public.highlights set note = 'My revision' where id = ${receipt.subject.highlightId}`;
    expect((await post("memorise", second)).status).toBe(409);
    const duplicate = { ...source, note: "Do not overwrite" };
    const fresh = z
      .object({ version: z.string(), paused: z.boolean() })
      .parse(
        await (
          await post("preview", { source: duplicate, mode: "cloze" })
        ).json(),
      );
    expect(fresh.paused).toBe(true);
    expect(
      (
        await post("memorise", {
          ...second,
          source: duplicate,
          version: fresh.version,
        })
      ).status,
    ).toBe(200);
    expect(await counts()).toEqual({
      events: 1,
      highlights: 1,
      cards: 2,
      enrolments: 1,
    });
    expect(
      Array.from(
        await spaceDb.client`select h.note, l.status from public.highlights h join public.learning_enrolments l on l.highlight_id=h.id where h.document_id=${documentId}`,
      ),
    ).toEqual([{ note: "My revision", status: "active" }]);
  });

  test("rolls back the Capture Event and card if the enrolment cannot commit [control:memorise-rollback]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const noteId = randomUUID();
    const operationId = randomUUID();
    await spaceDb.client`insert into public.notes (id,space_id,title,slug,body_markdown) values (${noteId},${spaceId},'First principles',${noteId},'Start with facts.')`;
    const source = { kind: "note", noteId };
    const post = (route: string, input: unknown) =>
      app.request("/v1/recall/" + route, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fullPat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
    const { version } = z
      .object({ version: z.string() })
      .parse(await (await post("preview", { source, mode: "qa" })).json());
    const input = {
      source,
      version,
      operationId,
      draft: { mode: "qa", front: "Start with what?", back: "Facts." },
    };
    const sql = spaceDb.client;
    const documentId = randomUUID();
    const snapshotId = randomUUID();
    const exact = "Start with facts.";
    await sql`insert into public.documents (id,space_id,kind,title)
      values (${documentId},${spaceId},'web','Principles')`;
    await sql`insert into public.document_snapshots (id,space_id,document_id,markdown_content,extracted_with,content_hash)
      values (${snapshotId},${spaceId},${documentId},${exact},'test',${randomUUID()})`;
    const selection = {
      kind: "selection",
      documentId,
      anchor: {
        snapshotId,
        exact,
        prefix: "",
        suffix: "",
        startOffset: 0,
        endOffset: exact.length,
      },
    };
    const preview = z
      .object({ version: z.string() })
      .parse(
        await (await post("preview", { source: selection, mode: "qa" })).json(),
      );
    const passage = {
      ...input,
      operationId: randomUUID(),
      source: selection,
      version: preview.version,
    };
    await sql`create function public.reject_test_enrolment() returns trigger language plpgsql as $$
      begin
        if exists (
          select 1 from public.recall_cards c
          where c.space_id=new.space_id and c.front='Start with what?'
          and (c.note_id=new.note_id or c.highlight_id=new.highlight_id)
        ) then raise exception 'test enrolment failure';
        end if;
        return new;
      end $$`;
    try {
      await sql`create trigger reject_test before insert on public.learning_enrolments for each row execute function public.reject_test_enrolment()`;
      expect((await post("memorise", input)).status).toBe(500);
      expect((await post("memorise", passage)).status).toBe(500);
      expect(
        await sql`select id from public.highlights where document_id=${documentId}`,
      ).toHaveLength(0);
      expect(
        await sql`select id from public.capture_events where space_id=${spaceId} and idempotency_key=${"memorise:" + passage.operationId}`,
      ).toHaveLength(0);
      expect(
        await sql`select id from public.recall_cards where note_id = ${noteId}`,
      ).toHaveLength(0);
      expect(
        await sql`select id from public.capture_events where idempotency_key = ${"memorise:" + operationId}`,
      ).toHaveLength(0);
    } finally {
      await sql`drop trigger if exists reject_test on public.learning_enrolments`;
      await sql`drop function public.reject_test_enrolment()`;
    }
    expect((await post("memorise", input)).status).toBe(200);
    expect((await post("memorise", passage)).status).toBe(200);
    expect(
      await sql`select c.id from public.recall_cards c join public.highlights h on h.id=c.highlight_id where h.document_id=${documentId}`,
    ).toHaveLength(1);
    expect(
      await sql`select id from public.recall_cards where note_id = ${noteId}`,
    ).toHaveLength(1);
  });
  test("two different questions can join one active Note concurrently [control:memorise-concurrent]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const noteId = randomUUID();
    const sql = spaceDb.client;
    await sql`insert into public.notes (id,space_id,title,slug,body_markdown) values (${noteId},${spaceId},'Ocean',${noteId},'Tides reflect gravity.')`;
    await sql`insert into public.learning_enrolments (space_id,note_id,status) values (${spaceId},${noteId},'active')`;
    const source = { kind: "note", noteId };
    const post = (route: string, input: unknown) =>
      app.request("/v1/recall/" + route, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fullPat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
    const { version } = z
      .object({ version: z.string() })
      .parse(await (await post("preview", { source, mode: "qa" })).json());
    const drafts = [
      { front: "What shapes tides?", back: "Gravity." },
      { front: "What does gravity shape?", back: "Tides." },
    ];
    const { pending } = await sql.begin(async (reader) => {
      await reader`select id from public.learning_enrolments where note_id=${noteId} for share`;
      const pending = Promise.all(
        drafts.map((draft) =>
          post("memorise", {
            operationId: randomUUID(),
            source,
            version,
            draft: { mode: "qa", ...draft },
          }),
        ),
      );
      const blocked = z.object({ sessions: z.number().int() });
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        const [row] = await reader`
          with recursive blocked(pid) as (
            select pg_backend_pid()
            union
            select l.pid from pg_locks l join blocked b on b.pid=any(pg_blocking_pids(l.pid))
            where not l.granted
          ) select count(*)::int as sessions from blocked`;
        if (blocked.parse(row).sessions === drafts.length + 1)
          return { pending };
      }
      throw new Error("Both confirmations must reach the enrolment lock.");
    });
    const replies = await pending;
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(
      Array.from(
        await sql`select front,back from public.recall_cards where note_id=${noteId} order by front desc`,
      ),
    ).toEqual(drafts);
  });

  test("finds the 51st due card after 50 skips, then practises recent misses without writes [control:practice-schedule]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b13", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const get = (url: string, token = jwt) =>
      app.request("/v1/review/" + url, {
        headers: { authorization: `Bearer ${token}` },
      });
    const sql = spaceDb.client;
    const projectId = randomUUID();
    const noteId = randomUUID();
    await sql`insert into public.projects (id,space_id,name) values (${projectId},${spaceId},'Flight school')`;
    await sql`insert into public.notes (id,space_id,title,slug,body_markdown) values (${noteId},${spaceId},'Flight',${noteId},'Flight mechanics')`;
    await sql`insert into public.project_items (space_id,project_id,note_id) values (${spaceId},${projectId},${noteId})`;
    await sql`insert into public.learning_enrolments (space_id,note_id,status) values (${spaceId},${noteId},'active')`;
    await sql`insert into public.recall_cards (space_id,note_id,mode,front,back,due_at,muted)
      select ${spaceId},${noteId},'qa','Flight '||n,'Answer '||n,
        now() + case when n <= 51 then interval '-1 hour' else interval '1 day' end,n=53
        from generate_series(1,53) as n`;
    const future = z
      .object({ id: z.uuid() })
      .parse(
        (
          await sql`select id from public.recall_cards where note_id=${noteId} and front='Flight 52'`
        )[0],
      );
    await sql`insert into public.review_events (space_id,client_event_id,mode,note_id,card_id,rating,reviewed_at)
      values (${spaceId},gen_random_uuid(),'recall',${noteId},${future.id},1,now()-interval '1 day')`;
    const snapshot = async () => ({
      cards: Array.from(
        await sql`select * from public.recall_cards where note_id=${noteId} order by id`,
      ),
      events: Array.from(
        await sql`select * from public.review_events where note_id=${noteId} order by id`,
      ),
    });
    const before = await snapshot();
    const page = z.object({
      totalDueRecall: z.number(),
      recall: z.array(z.object({ cardId: z.uuid() })),
      nextRecallCursor: z.string().optional(),
    });
    const url = "daily?recallLimit=50&projectId=" + projectId;
    const first = page.parse(await (await get(url)).json());
    expect(first.totalDueRecall).toBe(51);
    expect(first.recall.length).toBe(50);
    expect(first.nextRecallCursor).toBeDefined();
    const last = page.parse(
      await (await get(url + "&recallCursor=" + first.nextRecallCursor)).json(),
    );
    expect(last.totalDueRecall).toBe(51);
    expect(last.recall).toHaveLength(1);
    expect(last.nextRecallCursor).toBeUndefined();
    expect(
      new Set([...first.recall, ...last.recall].map((card) => card.cardId))
        .size,
    ).toBe(51);
    expect((await get(url + "&recallCursor=bad")).status).toBe(400);
    const ids = [...first.recall, ...last.recall].map(({ cardId }) => cardId);
    const index = z.object({ dueRecallIds: z.array(z.uuid()) });
    expect(await (await get(url)).json()).not.toHaveProperty("dueRecallIds");
    for (const cursor of ["", "&recallCursor=" + first.nextRecallCursor]) {
      const response = await get(url + "&recallIndex=ids" + cursor);
      expect(response.status).toBe(200);
      expect(index.parse(await response.json()).dueRecallIds).toEqual(ids);
    }
    const today = await app.request("/v1/today/summary?recallIndex=ids", {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(today.status).toBe(200);
    const summary = z
      .object({ review: index.extend({ totalDueRecall: z.number() }) })
      .parse(await today.json());
    expect(summary.review.dueRecallIds).toHaveLength(
      summary.review.totalDueRecall,
    );
    expect(
      summary.review.dueRecallIds.filter((id) => ids.includes(id)),
    ).toEqual(ids);
    expect(summary.review.dueRecallIds).not.toContain(future.id);
    const practice = "practice?projectId=" + projectId;
    const result = z.object({
      questions: z.array(z.object({ cardId: z.uuid(), front: z.string() })),
    });
    const read = async (extra: string) =>
      result.parse(await (await get(practice + extra)).json()).questions;
    const questions = await read("");
    expect(questions).toHaveLength(5);
    expect(questions[0]?.cardId).toBe(future.id);
    expect(new Set(questions.map((q) => q.cardId)).size).toBe(5);
    expect(await read("&topic=flight%2052")).toEqual([
      { cardId: future.id, front: "Flight 52" },
    ]);
    expect(await read("&topic=Flight%2053")).toEqual([]);
    expect((await get(practice, recallReadOnlyPat)).status).toBe(403);
    expect(await snapshot()).toEqual(before);
    await sql`update public.projects set learning_paused=true where id=${projectId}`;
    expect(await read("")).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });
});
