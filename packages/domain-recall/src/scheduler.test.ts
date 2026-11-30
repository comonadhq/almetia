import { describe, expect, test } from "bun:test";
import {
  canEnrollDocumentForRecall,
  clampReviewedAt,
  type RecallCardState,
  scheduleRecallCard,
  selectDailyQueue,
} from "./scheduler";

function makeNewCard(
  overrides: Partial<RecallCardState> = {},
): RecallCardState {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    mode: "passive_resurface",
    dueAt: new Date("2026-11-29T08:00:00.000Z"),
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    state: 0,
    lastReviewAt: null,
    muted: false,
    ...overrides,
  };
}

describe("@almetia/domain-recall", () => {
  test("advances dueAt, stability, and reps on Good review with gentler passive curve than active [control:recall-fsrs-advance]", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const passive = makeNewCard({ mode: "passive_resurface" });
    const active = makeNewCard({
      id: "22222222-2222-4222-8222-222222222222",
      mode: "cloze",
    });

    const passiveRes = scheduleRecallCard(passive, 3, now, {
      disableFuzz: true,
    });
    const activeRes = scheduleRecallCard(active, 3, now, { disableFuzz: true });

    expect(passiveRes.nextCard.reps).toBe(1);
    expect(passiveRes.nextCard.stability).toBeGreaterThan(0);
    expect(passiveRes.nextCard.dueAt.getTime()).toBeGreaterThan(now.getTime());
    expect(passiveRes.reviewLog.rating).toBe(3);

    expect(activeRes.nextCard.reps).toBe(1);
    expect(activeRes.nextCard.dueAt.getTime()).toBeGreaterThan(now.getTime());
    // Passive retention (0.82, no short-term learning step) spaces further out on first Good than active (0.90, short-term enabled)
    expect(passiveRes.nextCard.dueAt.getTime()).toBeGreaterThan(
      activeRes.nextCard.dueAt.getTime(),
    );
  });

  test("excludes muted cards, future cards, and non-evergreen Documents from the daily queue [control:recall-daily-queue]", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    expect(canEnrollDocumentForRecall("evergreen")).toBe(true);
    expect(canEnrollDocumentForRecall("reference")).toBe(false);
    expect(canEnrollDocumentForRecall("none")).toBe(false);

    const queue = selectDailyQueue(
      [
        {
          card: makeNewCard({
            id: "muted",
            muted: true,
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          documentBrainStatus: "evergreen",
        },
        {
          card: makeNewCard({
            id: "inbox-noise",
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          documentBrainStatus: "none",
        },
        {
          card: makeNewCard({
            id: "future-card",
            dueAt: new Date("2026-12-05T00:00:00.000Z"),
          }),
          documentBrainStatus: "evergreen",
        },
        {
          card: makeNewCard({
            id: "passive-due",
            mode: "passive_resurface",
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          documentBrainStatus: "evergreen",
        },
        {
          card: makeNewCard({
            id: "active-due",
            mode: "qa",
            dueAt: new Date("2026-11-29T09:00:00.000Z"),
          }),
          documentBrainStatus: "evergreen",
        },
      ],
      { now, limit: 10 },
    );

    expect(queue.map((item) => item.card.id)).toEqual([
      "active-due",
      "passive-due",
    ]);
  });

  test("clamps client review times to [max(cardCreatedAt, lastReviewedAt), receivedAt] while keeping raw client time", () => {
    const cardId = "11111111-1111-4111-8111-111111111111";
    const cardCreatedAt = new Date("2026-11-29T08:00:00.000Z");
    const lastReviewedAt = new Date("2026-11-29T10:00:00.000Z");
    const receivedAt = new Date("2026-11-29T12:00:00.000Z");

    const inRangeTime = new Date("2026-11-29T11:00:00.000Z");
    const inRange = clampReviewedAt(
      { cardId, rating: 3, reviewedAt: inRangeTime },
      { cardCreatedAt, lastReviewedAt, receivedAt },
    );
    expect(inRange.reviewedAt.toISOString()).toBe(inRangeTime.toISOString());
    expect(inRange.clientReviewedAt?.toISOString()).toBe(
      inRangeTime.toISOString(),
    );

    const beforeCreationTime = new Date("2026-11-29T07:00:00.000Z");
    const beforeCreation = clampReviewedAt(
      { cardId, rating: 3, reviewedAt: beforeCreationTime },
      { cardCreatedAt, lastReviewedAt: null, receivedAt },
    );
    expect(beforeCreation.reviewedAt.toISOString()).toBe(
      cardCreatedAt.toISOString(),
    );
    expect(beforeCreation.clientReviewedAt?.toISOString()).toBe(
      beforeCreationTime.toISOString(),
    );

    const beforeLastReviewTime = new Date("2026-11-29T09:00:00.000Z");
    const beforeLastReview = clampReviewedAt(
      { cardId, rating: 2, reviewedAt: beforeLastReviewTime },
      { cardCreatedAt, lastReviewedAt, receivedAt },
    );
    expect(beforeLastReview.reviewedAt.toISOString()).toBe(
      lastReviewedAt.toISOString(),
    );
    expect(beforeLastReview.clientReviewedAt?.toISOString()).toBe(
      beforeLastReviewTime.toISOString(),
    );

    const futureTime = new Date("2026-11-29T15:00:00.000Z");
    const afterReceipt = clampReviewedAt(
      { cardId, rating: 4, reviewedAt: futureTime },
      { cardCreatedAt, lastReviewedAt, receivedAt },
    );
    expect(afterReceipt.reviewedAt.toISOString()).toBe(
      receivedAt.toISOString(),
    );
    expect(afterReceipt.clientReviewedAt?.toISOString()).toBe(
      futureTime.toISOString(),
    );

    const omitted = clampReviewedAt(
      { cardId, rating: 3 },
      { cardCreatedAt, lastReviewedAt, receivedAt },
    );
    expect(omitted.reviewedAt.toISOString()).toBe(receivedAt.toISOString());
    expect(omitted.clientReviewedAt).toBeNull();

    const skewedLastReview = new Date("2026-11-29T13:00:00.000Z");
    const skewed = clampReviewedAt(
      { cardId, rating: 3, reviewedAt: inRangeTime },
      { cardCreatedAt, lastReviewedAt: skewedLastReview, receivedAt },
    );
    expect(skewed.reviewedAt.toISOString()).toBe(
      skewedLastReview.toISOString(),
    );
    expect(skewed.clientReviewedAt?.toISOString()).toBe(
      inRangeTime.toISOString(),
    );

    const reclamped = clampReviewedAt(beforeLastReview, {
      cardCreatedAt,
      lastReviewedAt,
      receivedAt,
    });
    expect(reclamped).toEqual(beforeLastReview);
  });

  test("keeps due date after the newer grade when an older grade arrives last", () => {
    const cardCreatedAt = new Date("2026-11-29T08:00:00.000Z");
    const olderGradeTime = new Date("2026-11-29T10:00:00.000Z");
    const newerGradeTime = new Date("2026-11-29T11:00:00.000Z");
    const receivedAt = new Date("2026-11-29T12:00:00.000Z");

    const initialCard = makeNewCard({ dueAt: cardCreatedAt });
    const firstClamped = clampReviewedAt(
      { cardId: initialCard.id, rating: 3, reviewedAt: newerGradeTime },
      { cardCreatedAt, lastReviewedAt: initialCard.lastReviewAt, receivedAt },
    );
    const afterNewer = scheduleRecallCard(
      initialCard,
      3,
      firstClamped.reviewedAt,
      { disableFuzz: true },
    );

    const secondClamped = clampReviewedAt(
      { cardId: initialCard.id, rating: 3, reviewedAt: olderGradeTime },
      {
        cardCreatedAt,
        lastReviewedAt: afterNewer.nextCard.lastReviewAt,
        receivedAt,
      },
    );
    const afterOlder = scheduleRecallCard(
      afterNewer.nextCard,
      3,
      secondClamped.reviewedAt,
      { disableFuzz: true },
    );

    expect(secondClamped.reviewedAt.toISOString()).toBe(
      newerGradeTime.toISOString(),
    );
    expect(secondClamped.clientReviewedAt?.toISOString()).toBe(
      olderGradeTime.toISOString(),
    );
    expect(afterOlder.nextCard.lastReviewAt?.getTime()).toBeGreaterThanOrEqual(
      newerGradeTime.getTime(),
    );
    expect(afterOlder.nextCard.dueAt.getTime()).toBeGreaterThan(
      newerGradeTime.getTime(),
    );
  });
});
