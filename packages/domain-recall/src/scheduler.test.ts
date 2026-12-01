import { describe, expect, test } from "bun:test";
import {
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
    mode: "cloze",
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

describe("@almetia/domain-recall scheduler", () => {
  test("advances dueAt, stability, and reps deterministically without fuzz [control:recall-fsrs-advance]", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const cloze = makeNewCard({ mode: "cloze" });
    const qa = makeNewCard({
      id: "22222222-2222-4222-8222-222222222222",
      mode: "qa",
    });

    const first = scheduleRecallCard(cloze, 3, now);
    const repeat = scheduleRecallCard(cloze, 3, now);
    const qaRes = scheduleRecallCard(qa, 4, now);

    expect(first.nextCard.reps).toBe(1);
    expect(first.nextCard.stability).toBeGreaterThan(0);
    expect(first.nextCard.dueAt.getTime()).toBeGreaterThan(now.getTime());
    expect(first.reviewLog.rating).toBe(3);
    expect(repeat).toEqual(first);
    expect(qaRes.nextCard.dueAt.getTime()).toBeGreaterThan(
      first.nextCard.dueAt.getTime(),
    );
  });

  test("excludes muted, future, unenrolled, and project-paused cards from the daily queue [control:recall-daily-queue]", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const queue = selectDailyQueue(
      [
        {
          card: makeNewCard({
            id: "muted",
            muted: true,
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          enrolled: true,
        },
        {
          card: makeNewCard({
            id: "unenrolled",
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          enrolled: false,
        },
        {
          card: makeNewCard({
            id: "paused-project",
            dueAt: new Date("2026-11-28T00:00:00.000Z"),
          }),
          enrolled: true,
          pausedByProject: true,
        },
        {
          card: makeNewCard({
            id: "future-card",
            dueAt: new Date("2026-12-05T00:00:00.000Z"),
          }),
          enrolled: true,
        },
        {
          card: makeNewCard({
            id: "newer-due",
            mode: "qa",
            dueAt: new Date("2026-11-29T09:00:00.000Z"),
          }),
          enrolled: true,
        },
        {
          card: makeNewCard({
            id: "unread-none-doc-card",
            dueAt: new Date("2026-11-27T09:00:00.000Z"),
          }),
          enrolled: true,
          documentReadingStatus: "inbox",
          documentBrainStatus: "none",
        },
        {
          card: makeNewCard({
            id: "older-due",
            mode: "cloze",
            dueAt: new Date("2026-11-28T09:00:00.000Z"),
          }),
          enrolled: true,
          documentReadingStatus: "archived",
          documentBrainStatus: "none",
        },
      ],
      { now, limit: 10 },
    );

    expect(queue.map((entry) => entry.card.id)).toEqual([
      "older-due",
      "newer-due",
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
  });
});
