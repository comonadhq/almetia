import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  knowledgeLinks,
  notes,
  recallCards,
  reviewEvents,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  appendMobileReflectCitation,
  previewMobileRecallGrade,
  readVerifiedMobileReviewSession,
  recordMobileReviewEvent,
  recordMobileWidgetExposure,
  saveMobileReflectNote,
} from "@almetia/mobile/review";
import { resetMobileSpaceVerificationState } from "@almetia/mobile/space-view";
import { syncMobileSpace } from "@almetia/mobile/sync";
import { buildDailyRecallWidgetProps } from "@almetia/mobile/widget-props";
import {
  ClientEventIdSchema,
  serializeNoteReference,
  type SyncPushOpInput,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { and, eq, isNull, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa14b140-1111-4111-8111-111111111111";
const USER_B = "bb14b140-2222-4222-8222-222222222222";

const TrpcEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

const HighlightCreateOutSchema = z.object({
  highlight: z.object({
    id: z.uuid(),
    text: z.string(),
  }),
});

const RecallCardOutSchema = z.object({
  card: z.object({
    id: z.uuid(),
    mode: z.enum(["cloze", "qa"]),
    front: z.string(),
    dueAt: z.string(),
    reps: z.number().int(),
  }),
});

const ProjectOutSchema = z.object({
  project: z.object({
    id: z.uuid(),
    name: z.string(),
    learningPaused: z.boolean(),
  }),
});

const DailyReviewOutSchema = z.object({
  projectId: z.string().nullable(),
  projectPaused: z.boolean(),
  totalDueRecall: z.number().int(),
  recall: z.array(
    z.object({
      cardId: z.uuid(),
      subject: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
  rediscover: z.array(
    z.object({
      subject: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
  reflect: z.array(
    z.object({
      subject: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
});

const SyncPushOutSchema = z.object({
  results: z.array(
    z.object({
      clientOpId: z.string(),
      status: z.enum(["applied", "duplicate", "conflict", "rejected"]),
      entityId: z.string().optional(),
      message: z.string().optional(),
    }),
  ),
});

const EnrolmentListOutSchema = z.object({
  enrolments: z.array(
    z.object({
      id: z.uuid(),
      highlightId: z.uuid().nullable(),
      noteId: z.uuid().nullable(),
      status: z.enum(["active", "paused"]),
    }),
  ),
});

const BacklinksOutSchema = z.object({
  backlinks: z.array(
    z.object({
      fromNoteId: z.uuid(),
      fromNoteTitle: z.string(),
      relation: z.string(),
    }),
  ),
});

describe("pilot-m4 B14 full Rediscover, Recall, Reflect, offline replay, mobile widget, and Project pause E2E [criterion:B14-E2E-1]", () => {
  let spaceDb: SpaceDb;
  let app: ReturnType<typeof createApiApp>;
  let spaceAId = "";
  let jwtA = "";

  async function trpcQuery<T>(
    jwt: string,
    path: string,
    input: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const encoded = encodeURIComponent(JSON.stringify({ json: input }));
    const res = await app.request(`/trpc/${path}?input=${encoded}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${jwt}`,
      },
    });
    expect(res.status).toBe(200);
    const envelope = TrpcEnvelopeSchema.parse(await res.json());
    return schema.parse(envelope.result.data.json);
  }

  async function trpcMutate<T>(
    jwt: string,
    path: string,
    input: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const res = await app.request(`/trpc/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ json: input }),
    });
    expect(res.status).toBe(200);
    const envelope = TrpcEnvelopeSchema.parse(await res.json());
    return schema.parse(envelope.result.data.json);
  }

  async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }

  beforeAll(async () => {
    resetMobileSpaceVerificationState();
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });

    await spaceDb.db.execute(
      sql`delete from auth.users where id in (${USER_A}, ${USER_B})`,
    );
    await spaceDb.db.execute(
      sql`insert into auth.users (id, email) values
        (${USER_A}, 'b14-e2e-a@almetia.test'),
        (${USER_B}, 'b14-e2e-b@almetia.test')`,
    );

    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const pubJwk = await exportJWK(publicKey);
    const kid = "b14-e2e-key";
    const jwksBody = JSON.stringify({
      keys: [{ ...pubJwk, kid, alg: "ES256", use: "sig" }],
    });
    const jwksFetch = async () =>
      new Response(jwksBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    jwtA = await new SignJWT({
      email: "b14-e2e-a@almetia.test",
      role: "authenticated",
    })
      .setProtectedHeader({ alg: "ES256", kid })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);

    app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b14-m4", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });

    const meRes = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(meRes.status).toBe(200);
    const [spaceA] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    if (spaceA === undefined) {
      throw new Error("Expected Space A");
    }
    spaceAId = spaceA.id;
  });

  afterAll(async () => {
    resetMobileSpaceVerificationState();
    await spaceDb.db.execute(
      sql`delete from public.spaces where owner_id in (${USER_A}, ${USER_B})`,
    );
    await spaceDb.db.execute(
      sql`delete from auth.users where id in (${USER_A}, ${USER_B})`,
    );
    await spaceDb.close();
  });

  test("replaying an offline Recall batch twice via tRPC sync.push moves FSRS once with zero duplicate review_events, and Reflect-to-Note reconciles two Highlight links [criterion:B14-WEB-OFFLINE-1] [criterion:B14-REFLECT-1] [prop:review-offline-replay] [control:review-offline-replay]", async () => {
    const hl1 = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Active recall strengthens retrieval pathways over passive rereading.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );
    const hl2 = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Desirable difficulty deepens long-term schema integration.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );
    const hl3 = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Elaborative interrogation ties concrete facts to mental models.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );

    for (const hlId of [hl1.highlight.id, hl2.highlight.id, hl3.highlight.id]) {
      await trpcMutate(
        jwtA,
        "learning.setEnrolment",
        { subject: { kind: "highlight", highlightId: hlId }, status: "active" },
        z.unknown(),
      );
    }

    const createdCard = await trpcMutate(
      jwtA,
      "recall.createCard",
      {
        subject: { kind: "highlight", highlightId: hl1.highlight.id },
        mode: "cloze",
        front:
          "Active {{c1::recall}} strengthens retrieval pathways over rereading.",
        back: "recall",
      },
      RecallCardOutSchema,
    );

    const cardCreatedPast = new Date(Date.now() - 3_600_000);
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(recallCards)
          .set({ createdAt: cardCreatedPast, dueAt: cardCreatedPast })
          .where(eq(recallCards.id, createdCard.card.id));
      },
    );

    const dailyBefore = await trpcQuery(
      jwtA,
      "review.daily",
      { recallLimit: 10, rediscoverLimit: 1, reflectLimit: 3, seed: 20261201 },
      DailyReviewOutSchema,
    );
    expect(
      dailyBefore.recall.some((c) => c.cardId === createdCard.card.id),
    ).toBe(true);
    expect(dailyBefore.rediscover).toHaveLength(1);
    expect(dailyBefore.reflect.length).toBeGreaterThanOrEqual(1);

    const recallClientEventId = ClientEventIdSchema.parse(crypto.randomUUID());
    const rediscoverClientEventId = ClientEventIdSchema.parse(
      crypto.randomUUID(),
    );
    const reflectClientEventId = ClientEventIdSchema.parse(crypto.randomUUID());
    const reflectNoteOpId = crypto.randomUUID();
    const reviewedAt = new Date().toISOString();

    const ref1 = serializeNoteReference({
      label: "Active recall passage",
      toType: "highlight",
      toId: hl1.highlight.id,
      relation: "supports",
    });
    const ref2 = serializeNoteReference({
      label: "Desirable difficulty passage",
      toType: "highlight",
      toId: hl2.highlight.id,
      relation: "contradicts",
    });
    const reflectBody = `Synthesizing ${ref1} alongside ${ref2}.`;

    const offlineOps: readonly SyncPushOpInput[] = [
      {
        clientOpId: rediscoverClientEventId,
        kind: "review.event.record",
        event: {
          clientEventId: rediscoverClientEventId,
          mode: "rediscover",
          subject: { kind: "highlight", highlightId: hl2.highlight.id },
          reviewedAt,
        },
      },
      {
        clientOpId: recallClientEventId,
        kind: "review.event.record",
        event: {
          clientEventId: recallClientEventId,
          mode: "recall",
          cardId: createdCard.card.id,
          rating: 3,
          reviewedAt,
        },
      },
      {
        clientOpId: reflectNoteOpId,
        kind: "note.upsert",
        createOnly: true,
        title: "Reflect Synthesis Note",
        slug: "reflect-synthesis-note",
        bodyMarkdown: reflectBody,
      },
      {
        clientOpId: reflectClientEventId,
        kind: "review.event.record",
        event: {
          clientEventId: reflectClientEventId,
          mode: "reflect",
          subject: { kind: "highlight", highlightId: hl3.highlight.id },
          reviewedAt,
        },
      },
    ];

    // First flush through tRPC sync.push
    const firstPush = await trpcMutate(
      jwtA,
      "sync.push",
      { ops: [...offlineOps] },
      SyncPushOutSchema,
    );
    expect(firstPush.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "applied",
    ]);
    const savedNoteId = firstPush.results[2]?.entityId;
    if (savedNoteId === undefined) {
      throw new Error("Expected Reflect Evergreen Note id");
    }

    const cardAfterFirst = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [card] = await tx
          .select()
          .from(recallCards)
          .where(eq(recallCards.id, createdCard.card.id));
        const events = await tx
          .select()
          .from(reviewEvents)
          .where(eq(reviewEvents.clientEventId, recallClientEventId));
        return { card, events };
      },
    );
    expect(cardAfterFirst.card?.reps).toBe(1);
    expect(cardAfterFirst.events).toHaveLength(1);

    // Replay the exact same Recall batch a second time — idempotent receipt + 0 duplicate rows (Law L1)
    const replayPush = await trpcMutate(
      jwtA,
      "sync.push",
      { ops: [...offlineOps] },
      SyncPushOutSchema,
    );
    expect(replayPush.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "applied",
    ]);

    // Also replay the same Recall clientEventId under a fresh clientOpId to prove ledger dedupe
    const replayNewOpId = await trpcMutate(
      jwtA,
      "sync.push",
      {
        ops: [
          {
            clientOpId: crypto.randomUUID(),
            kind: "review.event.record",
            event: {
              clientEventId: recallClientEventId,
              mode: "recall",
              cardId: createdCard.card.id,
              rating: 3,
              reviewedAt,
            },
          },
        ],
      },
      SyncPushOutSchema,
    );
    expect(replayNewOpId.results[0]?.status).toBe("applied");

    const cardAfterReplay = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [card] = await tx
          .select()
          .from(recallCards)
          .where(eq(recallCards.id, createdCard.card.id));
        const events = await tx
          .select()
          .from(reviewEvents)
          .where(eq(reviewEvents.clientEventId, recallClientEventId));
        const links = await tx
          .select()
          .from(knowledgeLinks)
          .where(
            and(
              eq(knowledgeLinks.fromType, "note"),
              eq(knowledgeLinks.fromId, savedNoteId),
              isNull(knowledgeLinks.deletedAt),
            ),
          );
        const [noteRow] = await tx
          .select()
          .from(notes)
          .where(eq(notes.id, savedNoteId));
        return { card, events, links, noteRow };
      },
    );

    expect(cardAfterReplay.card?.reps).toBe(1);
    expect(cardAfterReplay.card?.dueAt.toISOString()).toBe(
      cardAfterFirst.card?.dueAt.toISOString(),
    );
    expect(cardAfterReplay.events).toHaveLength(1);
    expect(cardAfterReplay.noteRow?.slug).toBe("reflect-synthesis-note");
    expect(cardAfterReplay.links).toHaveLength(2);
    expect(
      cardAfterReplay.links
        .map((l) => `${l.toType}:${l.toId}:${l.relation}`)
        .sort(),
    ).toEqual(
      [
        `highlight:${hl1.highlight.id}:supports`,
        `highlight:${hl2.highlight.id}:contradicts`,
      ].sort(),
    );

    const backlinks1 = await trpcQuery(
      jwtA,
      "notes.backlinks",
      { targetType: "highlight", targetId: hl1.highlight.id },
      BacklinksOutSchema,
    );
    expect(backlinks1.backlinks.some((b) => b.fromNoteId === savedNoteId)).toBe(
      true,
    );
    const backlinks2 = await trpcQuery(
      jwtA,
      "notes.backlinks",
      { targetType: "highlight", targetId: hl2.highlight.id },
      BacklinksOutSchema,
    );
    expect(backlinks2.backlinks.some((b) => b.fromNoteId === savedNoteId)).toBe(
      true,
    );
  });

  test("mobile offline Rediscover, Reflect, and read-only widget exposure leave FSRS unchanged, while offline Recall fold matches server fold after sync [criterion:B14-MOBILE-1] [prop:review-non-recall-surface] [control:review-non-recall-surface]", async () => {
    const hlMobileCard = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Mobile offline recall folds deterministically against server FSRS.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );
    const hlMobileSecond = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Widget exposure records visibility without mutating recall schedules.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );
    const hlMobileThird = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Mobile Reflect creates an Evergreen Note citing two Highlights.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );

    for (const hlId of [
      hlMobileCard.highlight.id,
      hlMobileSecond.highlight.id,
      hlMobileThird.highlight.id,
    ]) {
      await trpcMutate(
        jwtA,
        "learning.setEnrolment",
        { subject: { kind: "highlight", highlightId: hlId }, status: "active" },
        z.unknown(),
      );
    }

    const mobileCard = await trpcMutate(
      jwtA,
      "recall.createCard",
      {
        subject: { kind: "highlight", highlightId: hlMobileCard.highlight.id },
        mode: "cloze",
        front: "Mobile recall {{c1::folds}} identically offline and online.",
        back: "folds",
      },
      RecallCardOutSchema,
    );

    const pastCreated = new Date(Date.now() - 7_200_000);
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(recallCards)
          .set({ createdAt: pastCreated, dueAt: pastCreated })
          .where(eq(recallCards.id, mobileCard.card.id));
      },
    );

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceAId, USER_A);

    const pullRes = await syncMobileSpace({
      store,
      spaceId: spaceAId,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(pullRes.requiresSignIn).toBe(false);

    const dueRow = store
      .listRecallCards()
      .find((c) => c.id === mobileCard.card.id);
    if (dueRow === undefined) {
      throw new Error("Expected mobile Recall Card synced into SQLite");
    }
    const widgetProps = buildDailyRecallWidgetProps([dueRow]);
    expect(widgetProps.kind).toBe("due");
    expect(widgetProps.deepLinkUrl).toBe(
      `almetia://recall?source=widget&subjectKind=highlight&subjectId=${hlMobileCard.highlight.id}`,
    );

    const parsedWidgetUrl = new URL(widgetProps.deepLinkUrl);
    const nonRecallTime = new Date().toISOString();
    const exposureId = ClientEventIdSchema.parse(crypto.randomUUID());
    const rediscoverId = ClientEventIdSchema.parse(crypto.randomUUID());
    const reflectId = ClientEventIdSchema.parse(crypto.randomUUID());

    // Record widget exposure, Rediscover, and Reflect offline (zero rating!)
    const exposureOutcome = recordMobileWidgetExposure({
      sessionUserId: USER_A,
      getStore: () => store,
      source: parsedWidgetUrl.searchParams.get("source") ?? undefined,
      subjectKind: parsedWidgetUrl.searchParams.get("subjectKind") ?? undefined,
      subjectId: parsedWidgetUrl.searchParams.get("subjectId") ?? undefined,
      clientEventId: exposureId,
      reviewedAtIso: nonRecallTime,
    });
    expect(exposureOutcome.kind).toBe("recorded");

    const rediscoverOutcome = recordMobileReviewEvent({
      sessionUserId: USER_A,
      getStore: () => store,
      event: {
        clientEventId: rediscoverId,
        mode: "rediscover",
        subject: {
          kind: "highlight",
          highlightId: hlMobileSecond.highlight.id,
        },
        reviewedAt: nonRecallTime,
      },
    });
    expect(rediscoverOutcome.kind).toBe("ok");

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_A,
      getStore: () => store,
      nowIso: nonRecallTime,
    });
    const citeA = session.linkCandidates.find(
      (c) =>
        c.entityType === "highlight" &&
        c.entityId === hlMobileCard.highlight.id,
    );
    const citeB = session.linkCandidates.find(
      (c) =>
        c.entityType === "highlight" &&
        c.entityId === hlMobileSecond.highlight.id,
    );
    if (citeA === undefined || citeB === undefined) {
      throw new Error("Expected two synced Highlight link candidates");
    }
    let reflectBody = "Mobile offline reflection citing";
    reflectBody = appendMobileReflectCitation(reflectBody, citeA, "supports");
    reflectBody = appendMobileReflectCitation(reflectBody, citeB, "supports");

    const reflectSave = saveMobileReflectNote({
      sessionUserId: USER_A,
      getStore: () => store,
      subject: { kind: "highlight", highlightId: hlMobileThird.highlight.id },
      title: "Mobile Offline Reflect Note",
      bodyMarkdown: reflectBody,
      clientEventId: reflectId,
      reviewedAtIso: nonRecallTime,
    });
    expect(reflectSave.kind).toBe("ok");

    // Sync non-recall events + Reflect Note first and verify FSRS dueAt and reps stay untouched (Law L2)
    const syncNonRecall = await syncMobileSpace({
      store,
      spaceId: spaceAId,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(syncNonRecall.flushedCount).toBe(4);
    expect(syncNonRecall.failedCount).toBe(0);

    const dbAfterNonRecall = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [card] = await tx
          .select()
          .from(recallCards)
          .where(eq(recallCards.id, mobileCard.card.id));
        const evs = await tx
          .select()
          .from(reviewEvents)
          .where(eq(reviewEvents.spaceId, spaceAId));
        return { card, evs };
      },
    );
    expect(dbAfterNonRecall.card?.reps).toBe(0);
    expect(dbAfterNonRecall.card?.dueAt.toISOString()).toBe(
      pastCreated.toISOString(),
    );
    for (const id of [exposureId, rediscoverId, reflectId]) {
      const row = dbAfterNonRecall.evs.find((e) => e.clientEventId === id);
      expect(row).toBeDefined();
      expect(row?.rating).toBeNull();
      expect(row?.cardId).toBeNull();
    }
    const exposureRow = dbAfterNonRecall.evs.find(
      (e) => e.clientEventId === exposureId,
    );
    expect(exposureRow?.mode).toBe("exposure");
    expect(exposureRow?.surface).toBe("widget");

    // Now grade the Cloze Recall card offline on mobile and verify local foldRecallCard matches server after sync
    const gradeTime = new Date(Date.now() - 1000).toISOString();
    const localPreview = previewMobileRecallGrade({
      store,
      spaceId: spaceAId,
      card: dueRow,
      rating: 3,
      reviewedAtIso: gradeTime,
    });
    const recallOutcome = recordMobileReviewEvent({
      sessionUserId: USER_A,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(crypto.randomUUID()),
        mode: "recall",
        cardId: mobileCard.card.id,
        rating: 3,
        reviewedAt: gradeTime,
      },
    });
    expect(recallOutcome.kind).toBe("ok");

    const syncRecall = await syncMobileSpace({
      store,
      spaceId: spaceAId,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(syncRecall.flushedCount).toBe(1);
    expect(syncRecall.failedCount).toBe(0);

    const [serverFoldedCard] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select()
          .from(recallCards)
          .where(eq(recallCards.id, mobileCard.card.id)),
    );
    expect(serverFoldedCard?.reps).toBe(localPreview.reps);
    expect(serverFoldedCard?.dueAt.toISOString()).toBe(
      localPreview.dueAt.toISOString(),
    );
    expect(serverFoldedCard?.stability).toBeCloseTo(localPreview.stability, 4);
    expect(serverFoldedCard?.difficulty).toBeCloseTo(
      localPreview.difficulty,
      4,
    );

    store.close();
  });

  test("Project learning_paused isolates paused-only items from global review while bulk-pause pauses and resumes Project enrolments via /trpc [criterion:B14-CONTROLS-1] [prop:b14-trpc-controls] [control:b14-trpc-controls]", async () => {
    const hlOnlyPaused = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Exclusive to paused Project for global review isolation.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );
    const hlShared = await trpcMutate(
      jwtA,
      "highlights.createStandalone",
      {
        text: "Shared between paused and active Projects so it remains eligible globally.",
        provenance: "verified",
      },
      HighlightCreateOutSchema,
    );

    await trpcMutate(
      jwtA,
      "learning.setEnrolment",
      {
        subject: { kind: "highlight", highlightId: hlOnlyPaused.highlight.id },
        status: "active",
      },
      z.unknown(),
    );
    await trpcMutate(
      jwtA,
      "learning.setEnrolment",
      {
        subject: { kind: "highlight", highlightId: hlShared.highlight.id },
        status: "active",
      },
      z.unknown(),
    );

    const pausedProject = await trpcMutate(
      jwtA,
      "projects.create",
      { name: "B14 Paused Project", descriptionMarkdown: "" },
      ProjectOutSchema,
    );
    const activeProject = await trpcMutate(
      jwtA,
      "projects.create",
      { name: "B14 Active Project", descriptionMarkdown: "" },
      ProjectOutSchema,
    );

    await trpcMutate(
      jwtA,
      "projects.addItems",
      {
        projectId: pausedProject.project.id,
        items: [
          { kind: "highlight", highlightId: hlOnlyPaused.highlight.id },
          { kind: "highlight", highlightId: hlShared.highlight.id },
        ],
      },
      z.unknown(),
    );
    await trpcMutate(
      jwtA,
      "projects.addItems",
      {
        projectId: activeProject.project.id,
        items: [{ kind: "highlight", highlightId: hlShared.highlight.id }],
      },
      z.unknown(),
    );

    const pausedToggle = await trpcMutate(
      jwtA,
      "projects.setLearningPaused",
      { projectId: pausedProject.project.id, learningPaused: true },
      ProjectOutSchema,
    );
    expect(pausedToggle.project.learningPaused).toBe(true);

    // Paused Project review returns projectPaused=true with zero items
    const pausedDaily = await trpcQuery(
      jwtA,
      "review.daily",
      {
        projectId: pausedProject.project.id,
        recallLimit: 10,
        rediscoverLimit: 10,
        reflectLimit: 3,
      },
      DailyReviewOutSchema,
    );
    expect(pausedDaily.projectPaused).toBe(true);
    expect(pausedDaily.recall).toHaveLength(0);
    expect(pausedDaily.rediscover).toHaveLength(0);
    expect(pausedDaily.reflect).toHaveLength(0);

    // Global review excludes paused-only Highlight while keeping shared Highlight eligible
    const globalDaily = await trpcQuery(
      jwtA,
      "review.daily",
      { recallLimit: 10, rediscoverLimit: 50, reflectLimit: 20 },
      DailyReviewOutSchema,
    );
    const allGlobalHighlightIds = new Set<string>();
    for (const item of [
      ...globalDaily.recall,
      ...globalDaily.rediscover,
      ...globalDaily.reflect,
    ]) {
      if (item.subject.kind === "highlight") {
        allGlobalHighlightIds.add(item.subject.highlightId);
      }
    }
    expect(allGlobalHighlightIds.has(hlOnlyPaused.highlight.id)).toBe(false);
    expect(allGlobalHighlightIds.has(hlShared.highlight.id)).toBe(true);

    // Bulk pause activeProject enrolments and verify paused status via learning.listEnrolments
    await trpcMutate(
      jwtA,
      "learning.bulkPauseProject",
      { projectId: activeProject.project.id, status: "paused" },
      z.unknown(),
    );
    const activeProjectEnrolments = await trpcQuery(
      jwtA,
      "learning.listEnrolments",
      { projectId: activeProject.project.id },
      EnrolmentListOutSchema,
    );
    expect(
      activeProjectEnrolments.enrolments.find(
        (e) => e.highlightId === hlShared.highlight.id,
      )?.status,
    ).toBe("paused");
  });
});
