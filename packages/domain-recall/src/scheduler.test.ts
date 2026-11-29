import { describe, expect, test } from "bun:test";
import {
  canEnrollDocumentForRecall,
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
});
