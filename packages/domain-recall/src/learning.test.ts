import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ClientEventIdSchema,
  type ExposureReviewEventInput,
  type RecallReviewEventInput,
} from "@almetia/schemas";
import { createFoldFixture } from "./bench-fold";
import {
  clampEventReviewedAt,
  classifyPendingAgentReviewReplay,
  classifyReviewReplay,
  createInitialRecallCardState,
  foldRecallCard,
  planDailyReview,
  type RecallCardSeed,
  type RecallEvent,
  resolvePendingAgentReview,
  type ReviewLedgerEvent,
  type StoredReviewEventFingerprint,
} from "./learning";
import { activeScheduler, toFsrsGrade, toFsrsState } from "./scheduler";

const CARD_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_CARD_ID = "22222222-2222-4222-8222-222222222222";
const HIGHLIGHT_ID = "33333333-3333-4333-8333-333333333333";
const NOTE_ID = "44444444-4444-4444-8444-444444444444";

function makeSeed(overrides: Partial<RecallCardSeed> = {}): RecallCardSeed {
  return {
    id: CARD_ID,
    mode: "cloze",
    createdAt: new Date("2026-11-01T08:00:00.000Z"),
    muted: false,
    ...overrides,
  };
}

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function makeEventId(index: number) {
  return ClientEventIdSchema.parse(makeUuid(index));
}

describe("@almetia/domain-recall learning", () => {
  test("folds shuffled and duplicated recall sequences to one byte-identical RecallCardState [prop:learning-fold-deterministic]", () => {
    const seed = makeSeed();
    const baseEvents: RecallEvent[] = [
      {
        mode: "recall",
        clientEventId: makeUuid(1),
        cardId: CARD_ID,
        rating: 3,
        clientReviewedAt: new Date("2026-11-01T10:00:00.000Z"),
        receivedAt: new Date("2026-11-01T12:00:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(2),
        cardId: CARD_ID,
        rating: 2,
        clientReviewedAt: new Date("2026-11-02T09:00:00.000Z"),
        receivedAt: new Date("2026-11-03T18:00:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(3),
        cardId: CARD_ID,
        rating: 4,
        clientReviewedAt: new Date("2026-11-03T08:00:00.000Z"),
        receivedAt: new Date("2026-11-03T10:00:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(4),
        cardId: CARD_ID,
        rating: 1,
        clientReviewedAt: new Date("2026-11-03T08:00:00.000Z"),
        receivedAt: new Date("2026-11-03T11:00:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(5),
        cardId: CARD_ID,
        rating: 3,
        clientReviewedAt: new Date("2026-11-05T15:00:00.000Z"),
        receivedAt: new Date("2026-11-05T14:00:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(6),
        cardId: CARD_ID,
        rating: 3,
        clientReviewedAt: new Date("2026-10-20T00:00:00.000Z"),
        receivedAt: new Date("2026-11-01T09:00:00.000Z"),
      },
    ];

    const canonical = foldRecallCard(seed, baseEvents);
    const reversed = foldRecallCard(seed, [...baseEvents].reverse());
    const rotated = foldRecallCard(seed, [
      ...baseEvents.slice(3),
      ...baseEvents.slice(0, 3),
    ]);
    const duplicated = foldRecallCard(seed, [
      ...baseEvents,
      ...baseEvents.filter((_, index) => index % 2 === 0),
    ]);

    expect(reversed).toEqual(canonical);
    expect(rotated).toEqual(canonical);
    expect(duplicated).toEqual(canonical);
    expect(canonical.reps).toBe(6);
    expect(canonical.lapses).toBeGreaterThanOrEqual(1);
    expect(canonical.lastReviewAt?.toISOString()).toBe(
      "2026-11-05T14:00:00.000Z",
    );
  });

  test("clamps each event independently to [cardCreatedAt, max(cardCreatedAt, receivedAt)]", () => {
    const createdAt = new Date("2026-11-10T10:00:00.000Z");
    const receivedAt = new Date("2026-11-12T10:00:00.000Z");

    expect(
      clampEventReviewedAt(
        new Date("2026-11-09T00:00:00.000Z"),
        createdAt,
        receivedAt,
      ).toISOString(),
    ).toBe(createdAt.toISOString());

    expect(
      clampEventReviewedAt(
        new Date("2026-11-15T00:00:00.000Z"),
        createdAt,
        receivedAt,
      ).toISOString(),
    ).toBe(receivedAt.toISOString());

    expect(
      clampEventReviewedAt(
        new Date("2026-11-11T05:00:00.000Z"),
        createdAt,
        receivedAt,
      ).toISOString(),
    ).toBe("2026-11-11T05:00:00.000Z");

    const earlierReceived = new Date("2026-11-08T10:00:00.000Z");
    expect(
      clampEventReviewedAt(
        new Date("2026-11-11T05:00:00.000Z"),
        createdAt,
        earlierReceived,
      ).toISOString(),
    ).toBe(createdAt.toISOString());
  });

  test("ignores rediscover, reflect, exposure, and other-card events when folding FSRS state [prop:learning-non-recall-noop]", () => {
    const seed = makeSeed();
    const recallEvent: RecallEvent = {
      mode: "recall",
      clientEventId: makeUuid(10),
      cardId: CARD_ID,
      rating: 3,
      clientReviewedAt: new Date("2026-11-02T10:00:00.000Z"),
      receivedAt: new Date("2026-11-02T10:05:00.000Z"),
    };
    const nonRecallEvents: ReviewLedgerEvent[] = [
      {
        mode: "rediscover",
        clientEventId: makeUuid(11),
        cardId: null,
        rating: null,
        clientReviewedAt: new Date("2026-11-03T10:00:00.000Z"),
        receivedAt: new Date("2026-11-03T10:05:00.000Z"),
      },
      {
        mode: "reflect",
        clientEventId: makeUuid(12),
        cardId: null,
        rating: null,
        clientReviewedAt: new Date("2026-11-04T10:00:00.000Z"),
        receivedAt: new Date("2026-11-04T10:05:00.000Z"),
      },
      {
        mode: "exposure",
        clientEventId: makeUuid(13),
        cardId: null,
        rating: null,
        clientReviewedAt: new Date("2026-11-05T10:00:00.000Z"),
        receivedAt: new Date("2026-11-05T10:05:00.000Z"),
      },
      {
        mode: "recall",
        clientEventId: makeUuid(14),
        cardId: OTHER_CARD_ID,
        rating: 1,
        clientReviewedAt: new Date("2026-11-06T10:00:00.000Z"),
        receivedAt: new Date("2026-11-06T10:05:00.000Z"),
      },
    ];

    expect(foldRecallCard(seed, nonRecallEvents)).toEqual(
      createInitialRecallCardState(seed),
    );
    expect(foldRecallCard(seed, [recallEvent, ...nonRecallEvents])).toEqual(
      foldRecallCard(seed, [recallEvent]),
    );
  });

  test("folds 500 recall events deterministically across repeated runs", () => {
    const { seed, events } = createFoldFixture();
    const baseline = foldRecallCard(seed, events);
    for (let run = 0; run < 5; run += 1) {
      expect(foldRecallCard(seed, events)).toEqual(baseline);
    }
    expect(baseline.reps).toBe(500);
  });

  test("classifies new, identical duplicate, and conflicting payloads across all four modes", () => {
    const eventId = makeEventId(42);
    const recallInput: RecallReviewEventInput = {
      mode: "recall",
      clientEventId: eventId,
      cardId: CARD_ID,
      rating: 3,
      reviewedAt: "2026-12-01T10:00:00.000Z",
      durationMs: 1400,
    };

    expect(classifyReviewReplay(null, recallInput)).toEqual({
      kind: "new",
      event: recallInput,
    });

    const storedRecall: StoredReviewEventFingerprint = {
      clientEventId: eventId,
      mode: "recall",
      highlightId: HIGHLIGHT_ID,
      noteId: null,
      cardId: CARD_ID,
      rating: 3,
      surface: null,
      clientReviewedAt: new Date("2026-12-01T10:00:00.000Z"),
      reviewedAt: new Date("2026-12-01T10:00:00.000Z"),
      durationMs: 1400,
    };

    expect(
      classifyReviewReplay(storedRecall, {
        ...recallInput,
        reviewedAt: "2026-12-01T10:00:00+00:00",
      }).kind,
    ).toBe("duplicate");

    expect(
      classifyReviewReplay(storedRecall, { ...recallInput, rating: 4 }).kind,
    ).toBe("conflict");
    expect(
      classifyReviewReplay(storedRecall, {
        ...recallInput,
        cardId: OTHER_CARD_ID,
      }).kind,
    ).toBe("conflict");
    expect(
      classifyReviewReplay(storedRecall, {
        ...recallInput,
        reviewedAt: "2026-12-01T10:01:00.000Z",
      }).kind,
    ).toBe("conflict");
    expect(
      classifyReviewReplay(storedRecall, { ...recallInput, durationMs: 2500 })
        .kind,
    ).toBe("conflict");
    expect(
      classifyReviewReplay(storedRecall, {
        mode: "rediscover",
        clientEventId: eventId,
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        reviewedAt: "2026-12-01T10:00:00.000Z",
      }).kind,
    ).toBe("conflict");

    const storedExposure: StoredReviewEventFingerprint = {
      clientEventId: eventId,
      mode: "exposure",
      highlightId: null,
      noteId: NOTE_ID,
      cardId: null,
      rating: null,
      surface: "widget",
      clientReviewedAt: new Date("2026-12-01T11:00:00.000Z"),
      reviewedAt: new Date("2026-12-01T11:00:00.000Z"),
      durationMs: null,
    };
    const exposureInput: ExposureReviewEventInput = {
      mode: "exposure",
      clientEventId: eventId,
      subject: { kind: "note", noteId: NOTE_ID },
      reviewedAt: "2026-12-01T11:00:00.000Z",
      surface: "widget",
    };

    expect(classifyReviewReplay(storedExposure, exposureInput).kind).toBe(
      "duplicate",
    );
    expect(
      classifyReviewReplay(storedExposure, {
        ...exposureInput,
        surface: "reader",
      }).kind,
    ).toBe("conflict");
    expect(
      classifyReviewReplay(storedExposure, {
        ...exposureInput,
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
      }).kind,
    ).toBe("conflict");
  });

  test("counts each due card at the cutoff before limiting a batch [prop:due-remainder] [control:due-cutoff]", () => {
    const now = new Date("2026-12-21T10:00:00Z");
    const recall = Array.from({ length: 11 }, (_, index) => ({
      subjectKey: "highlight:h1",
      enrolled: true,
      card: createInitialRecallCardState(
        makeSeed({ id: makeUuid(index), createdAt: now }),
      ),
    }));
    for (const [delta, total] of [
      [-1, 0],
      [0, 11],
      [1, 11],
    ] as const) {
      for (const limit of [0, 1, 10, 11, 50]) {
        const plan = planDailyReview({
          now: new Date(now.getTime() + delta),
          seed: 1,
          limits: { recall: limit, rediscover: 0, reflect: 0 },
          recall: [...recall].reverse(),
          rediscover: [],
          reflect: [],
        });
        expect(plan.totalDueRecall).toBe(total);
        expect(plan.dueRecallIds).toEqual(
          recall.slice(0, total).map(({ card }) => card.id),
        );
        expect(plan.recall.map((entry) => entry.card.id)).toEqual(
          Array.from({ length: Math.min(total, limit) }, (_, index) =>
            makeUuid(index),
          ),
        );
      }
    }
  });

  test("reserves an eligible unfinished reflection before Rediscover can claim it [control:reflect-reserved]", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    const subjects = ["paused", "draft", "other"].map((subjectKey) => ({
      subjectKey,
      enrolled: true,
      pausedByProject: subjectKey === "paused",
      lastReflectedAt: subjectKey === "draft" ? now : null,
      lastSeenAt: subjectKey === "other" ? now : null,
      createdAt: now,
    }));
    const daily = {
      now,
      seed: 20261201,
      limits: { recall: 0, rediscover: 1, reflect: 1 },
      recall: [],
      rediscover: subjects,
      reflect: subjects,
    };
    expect(
      planDailyReview(daily).rediscover.map((item) => item.subjectKey),
    ).toEqual(["draft"]);
    const resumed = planDailyReview({
      ...daily,
      reserveReflectKeys: ["paused", "draft"],
    });
    expect(resumed.rediscover.map((item) => item.subjectKey)).toEqual([
      "other",
    ]);
    expect(resumed.reflect.map((item) => item.subjectKey)).toEqual(["draft"]);
    expect(
      planDailyReview({ ...daily, reserveReflectKeys: ["paused"] }),
    ).toEqual(planDailyReview(daily));
    const withoutRediscover = planDailyReview({
      ...daily,
      limits: { ...daily.limits, rediscover: 0 },
      reserveReflectKeys: ["draft"],
    });
    expect(withoutRediscover.reflect.map((item) => item.subjectKey)).toEqual([
      "draft",
    ]);
  });

  test("plans strictly disjoint Recall, Rediscover, and Reflect lists excluding unenrolled and paused subjects", () => {
    const now = new Date("2026-12-01T12:00:00.000Z");
    const plan = planDailyReview({
      now,
      seed: 20261201,
      limits: { recall: 2, rediscover: 2, reflect: 2 },
      recall: [
        {
          card: createInitialRecallCardState(
            makeSeed({
              id: "c1",
              createdAt: new Date("2026-11-20T00:00:00.000Z"),
            }),
          ),
          subjectKey: "highlight:h1",
          enrolled: true,
        },
        {
          card: createInitialRecallCardState(
            makeSeed({
              id: "c2",
              createdAt: new Date("2026-11-21T00:00:00.000Z"),
            }),
          ),
          subjectKey: "highlight:h2",
          enrolled: false,
        },
        {
          card: createInitialRecallCardState(
            makeSeed({
              id: "c3",
              createdAt: new Date("2026-11-22T00:00:00.000Z"),
            }),
          ),
          subjectKey: "highlight:h3",
          enrolled: true,
          pausedByProject: true,
        },
      ],
      rediscover: [
        {
          subjectKey: "highlight:h1",
          enrolled: true,
          lastSeenAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          subjectKey: "highlight:h4",
          enrolled: true,
          isFavorite: true,
          lastSeenAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          subjectKey: "note:n1",
          enrolled: true,
          lastSeenAt: new Date("2026-10-01T00:00:00.000Z"),
          createdAt: new Date("2026-09-20T00:00:00.000Z"),
        },
        {
          subjectKey: "note:n2",
          enrolled: true,
          lastSeenAt: new Date("2026-11-30T00:00:00.000Z"),
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
      ],
      reflect: [
        {
          subjectKey: "highlight:h1",
          enrolled: true,
          lastReflectedAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          subjectKey: "highlight:h4",
          enrolled: true,
          lastReflectedAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          subjectKey: "note:n2",
          enrolled: true,
          lastReflectedAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          subjectKey: "note:n3",
          enrolled: false,
          lastReflectedAt: null,
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
      ],
    });

    expect(plan.recall.map((entry) => entry.subjectKey)).toEqual([
      "highlight:h1",
    ]);
    expect(plan.rediscover.map((entry) => entry.subjectKey)).toEqual([
      "highlight:h4",
      "note:n1",
    ]);
    expect(plan.reflect.map((entry) => entry.subjectKey)).toEqual(["note:n2"]);

    const allKeys = [
      ...plan.recall.map((entry) => entry.subjectKey),
      ...plan.rediscover.map((entry) => entry.subjectKey),
      ...plan.reflect.map((entry) => entry.subjectKey),
    ];
    expect(new Set(allKeys).size).toBe(allKeys.length);
  });

  test("matches ts-fsrs activeScheduler.next exactly across New, Learning, Review, and Relearning transitions", () => {
    const sequences: readonly (readonly {
      readonly rating: 1 | 2 | 3 | 4;
      readonly deltaMinutes: number;
    }[])[] = [
      [
        { rating: 2, deltaMinutes: 5 },
        { rating: 3, deltaMinutes: 10 },
        { rating: 1, deltaMinutes: 1440 },
        { rating: 2, deltaMinutes: 15 },
        { rating: 3, deltaMinutes: 20 },
        { rating: 4, deltaMinutes: 4320 },
        { rating: 3, deltaMinutes: 14400 },
      ],
      [
        { rating: 1, deltaMinutes: 1 },
        { rating: 1, deltaMinutes: 1 },
        { rating: 3, deltaMinutes: 2 },
        { rating: 2, deltaMinutes: 12 },
        { rating: 3, deltaMinutes: 15 },
        { rating: 2, deltaMinutes: 2880 },
        { rating: 1, deltaMinutes: 7200 },
        { rating: 1, deltaMinutes: 10 },
        { rating: 4, deltaMinutes: 10 },
      ],
      Array.from({ length: 500 }, (_, i) => {
        const ratings: readonly (1 | 2 | 3 | 4)[] = [3, 3, 4, 2, 3, 1, 3, 4];
        const gaps = [0, 5, 15, 60, 1440, 2880, 7200, 14400];
        return {
          rating: ratings[(i * 7 + 3) % ratings.length] ?? 3,
          deltaMinutes: gaps[(i * 5 + 1) % gaps.length] ?? 1440,
        };
      }),
    ];

    for (const seq of sequences) {
      const seed = makeSeed();
      let cursorMs = seed.createdAt.getTime();
      const events: RecallEvent[] = [];
      let refCard = {
        due: seed.createdAt,
        stability: 0,
        difficulty: 0,
        elapsed_days: 0,
        scheduled_days: 0,
        learning_steps: 0,
        reps: 0,
        lapses: 0,
        state: toFsrsState(0),
      };

      for (let i = 0; i < seq.length; i += 1) {
        const step = seq[i];
        if (step === undefined) continue;
        cursorMs += step.deltaMinutes * 60_000;
        const reviewedAt = new Date(cursorMs);
        events.push({
          mode: "recall",
          clientEventId: makeUuid(i + 1),
          cardId: seed.id,
          rating: step.rating,
          clientReviewedAt: reviewedAt,
          receivedAt: new Date(cursorMs + 1_000),
        });
        refCard = activeScheduler.next(
          refCard,
          reviewedAt,
          toFsrsGrade(step.rating),
        ).card;
      }

      const folded = foldRecallCard(seed, events);
      expect(folded.dueAt.getTime()).toBe(refCard.due.getTime());
      expect(folded.stability).toBe(refCard.stability);
      expect(folded.difficulty).toBe(refCard.difficulty);
      expect(folded.elapsedDays).toBe(
        Math.max(0, Math.round(refCard.elapsed_days)),
      );
      expect(folded.scheduledDays).toBe(
        Math.max(0, Math.round(refCard.scheduled_days)),
      );
      expect(folded.reps).toBe(refCard.reps);
      expect(folded.lapses).toBe(refCard.lapses);
      expect(folded.state).toBe(Number(refCard.state));
    }
  });

  test("canonicalizes uppercase and lowercase UUIDs before deduplicating and tie-breaking equal timestamps", () => {
    const seed = makeSeed();
    const sameTime = new Date("2026-11-02T10:00:00.000Z");
    const received = new Date("2026-11-02T11:00:00.000Z");

    const upperFirst = foldRecallCard(seed, [
      {
        mode: "recall",
        clientEventId: "FFFFFFFF-0000-4000-8000-000000000001",
        cardId: CARD_ID,
        rating: 1,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
      {
        mode: "recall",
        clientEventId: "aaaaaaaa-0000-4000-8000-000000000001",
        cardId: CARD_ID,
        rating: 4,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
    ]);

    const lowerAll = foldRecallCard(seed, [
      {
        mode: "recall",
        clientEventId: "aaaaaaaa-0000-4000-8000-000000000001",
        cardId: CARD_ID,
        rating: 4,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
      {
        mode: "recall",
        clientEventId: "ffffffff-0000-4000-8000-000000000001",
        cardId: CARD_ID,
        rating: 1,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
    ]);

    const mixedCaseDuplicate = foldRecallCard(seed, [
      {
        mode: "recall",
        clientEventId: "FFFFFFFF-0000-4000-8000-000000000001",
        cardId: CARD_ID.toUpperCase(),
        rating: 1,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
      {
        mode: "recall",
        clientEventId: "ffffffff-0000-4000-8000-000000000001",
        cardId: CARD_ID,
        rating: 1,
        clientReviewedAt: sameTime,
        receivedAt: received,
      },
    ]);

    expect(upperFirst).toEqual(lowerAll);
    expect(mixedCaseDuplicate.reps).toBe(1);
  });

  test("imports zero effect modules in packages/domain-recall", () => {
    const srcDir = import.meta.dir;
    for (const file of ["index.ts", "scheduler.ts", "learning.ts"]) {
      const content = readFileSync(join(srcDir, file), "utf8");
      expect(content).not.toMatch(/from\s+["']effect/);
      expect(content).not.toMatch(/import\s+["']effect/);
    }
  });

  test("resolves pending agent reviews cleanly, rejects expired or resolved rows, and checks pending replay matches (B21/S1)", () => {
    const now = new Date("2026-12-10T12:00:00.000Z");
    const futureExpiry = new Date("2027-01-09T12:00:00.000Z");
    const pastExpiry = new Date("2026-12-10T12:00:00.000Z");

    expect(
      resolvePendingAgentReview(
        { status: "pending", proposedRating: 2, expiresAt: futureExpiry },
        { kind: "accept" },
        now,
      ),
    ).toEqual({
      ok: true,
      nextStatus: "accepted",
      effectiveRating: 2,
      shouldRecordReviewEvent: true,
    });

    expect(
      resolvePendingAgentReview(
        { status: "pending", proposedRating: 2, expiresAt: futureExpiry },
        { kind: "adjust", rating: 4 },
        now,
      ),
    ).toEqual({
      ok: true,
      nextStatus: "adjusted",
      effectiveRating: 4,
      shouldRecordReviewEvent: true,
    });

    expect(
      resolvePendingAgentReview(
        { status: "pending", proposedRating: 2, expiresAt: futureExpiry },
        { kind: "dismiss" },
        now,
      ),
    ).toEqual({
      ok: true,
      nextStatus: "dismissed",
      effectiveRating: null,
      shouldRecordReviewEvent: false,
    });

    expect(
      resolvePendingAgentReview(
        { status: "pending", proposedRating: 2, expiresAt: pastExpiry },
        { kind: "accept" },
        now,
      ),
    ).toMatchObject({ ok: false, reason: "expired" });

    expect(
      resolvePendingAgentReview(
        { status: "accepted", proposedRating: 2, expiresAt: futureExpiry },
        { kind: "accept" },
        now,
      ),
    ).toMatchObject({ ok: false, reason: "already_resolved" });

    const evidence = {
      prompt: "Define metis",
      userResponse: "Local knowledge",
      rationale: "Ambiguous phrasing",
      confidence: "unclear" as const,
    };
    const storedPending = {
      cardId: CARD_ID,
      proposedRating: 2 as const,
      reviewedAt: new Date("2026-12-10T11:00:00.000Z"),
      durationMs: 2500,
      evidence,
    };
    expect(
      classifyPendingAgentReviewReplay(storedPending, {
        mode: "recall",
        clientEventId: ClientEventIdSchema.parse(
          "aaaaaaaa-0000-4000-8000-000000000010",
        ),
        cardId: CARD_ID,
        rating: 2,
        reviewedAt: "2026-12-10T11:00:00.000Z",
        durationMs: 2500,
        evidence,
      }),
    ).toEqual({ kind: "match" });

    expect(
      classifyPendingAgentReviewReplay(storedPending, {
        mode: "recall",
        clientEventId: ClientEventIdSchema.parse(
          "aaaaaaaa-0000-4000-8000-000000000010",
        ),
        cardId: CARD_ID,
        rating: 3,
        reviewedAt: "2026-12-10T11:00:00.000Z",
        durationMs: 2500,
        evidence,
      }).kind,
    ).toBe("conflict");
  });
});
