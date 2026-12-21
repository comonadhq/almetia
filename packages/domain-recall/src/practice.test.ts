import { expect, test } from "bun:test";
import {
  eligibleRecall,
  rankPractice,
  firstFiveDistinct,
  type PracticeInput,
  type PracticeSelection,
  selectExtraPractice,
} from "./learning";
import type { RecallCardState } from "./scheduler";

function candidate(id: string, recentMissCount = 0, dueAt = "2099-01-01") {
  const card: RecallCardState = {
    id,
    mode: "cloze",
    dueAt: new Date(dueAt),
    stability: 7,
    difficulty: 5,
    elapsedDays: 3,
    scheduledDays: 7,
    reps: 10,
    lapses: 4,
    state: 2,
    lastReviewAt: new Date(Date.parse(dueAt) - 7 * 86_400_000),
    muted: false,
  };
  return {
    card,
    subjectKey: `highlight:${id}`,
    enrolled: true,
    recentMissCount,
    prompt: `Question ${id}`,
  };
}

test("Extra Practice admits future cards but excludes inactive, muted and unread none cards", () => {
  const shared = candidate("shared");
  const muted = candidate("muted");
  const unread = {
    ...candidate("unread"),
    documentReadingStatus: "later",
    documentBrainStatus: "none",
  };
  const excluded = [
    { ...candidate("inactive"), enrolled: false },
    { ...shared, pausedByProject: true },
    { ...muted, card: { ...muted.card, muted: true } },
    unread,
  ];
  const archived = { ...unread, documentReadingStatus: "archived" };
  const curated = {
    ...candidate("curated"),
    documentReadingStatus: "inbox",
    documentBrainStatus: "reference",
  };

  expect(selectExtraPractice([])).toEqual([]);
  expect(selectExtraPractice(excluded)).toEqual([]);
  expect(selectExtraPractice([...excluded, curated, shared, archived])).toEqual(
    [curated, shared, archived],
  );
});

test("Extra Practice keeps five distinct cards in the same order without changing schedules [prop:practice-distinct] [control:practice-distinct]", () => {
  const mostMissed = candidate("f", 4);
  const earlier = candidate("e", 2, "2025-01-01");
  const first = candidate("a", 2);
  const second = { ...candidate("b", 2), subjectKey: first.subjectKey };
  const fifth = candidate("c", 1);
  const candidates = [
    candidate("d", 1),
    second,
    { ...mostMissed, recentMissCount: 3 },
    fifth,
    { ...candidate("paused", 5), pausedByProject: true },
    earlier,
    mostMissed,
    first,
  ];

  for (const offset of candidates.keys()) {
    const rotated = [
      ...candidates.slice(offset),
      ...candidates.slice(0, offset),
    ];
    for (const shuffled of [rotated, rotated.toReversed()]) {
      const before = structuredClone(shuffled);
      const selection: PracticeSelection<typeof mostMissed> =
        selectExtraPractice(shuffled);

      expect(selection).toEqual([mostMissed, earlier, first, second, fifth]);
      expect(selection[0]).toBe(mostMissed);
      expect(shuffled).toEqual(before);
    }
  }
});

type PracticeStep = (items: PracticeInput) => PracticeSelection;
function compose(g: PracticeStep, f: PracticeStep): PracticeStep {
  return (input) => g(f(input));
}

test("eligibility, rank and selection compose without changing a card [control:practice-composition]", () => {
  const identity = (items: PracticeInput) => items;
  const order = compose(rankPractice, eligibleRecall);
  const pick = compose(firstFiveDistinct, rankPractice);
  for (const batch of [
    [],
    [candidate("a")],
    [
      candidate("b"),
      { ...candidate("x", 10), enrolled: false },
      candidate("b", 3),
      candidate("a", 1),
    ],
  ]) {
    const original = structuredClone(batch);
    expect(compose(identity, order)(batch)).toEqual(order(batch));
    expect(compose(order, identity)(batch)).toEqual(order(batch));
    const first = compose(firstFiveDistinct, order)(batch);
    expect(first).toEqual(compose(pick, eligibleRecall)(batch));
    expect(first).toEqual(selectExtraPractice(batch));
    expect(batch).toEqual(original);
  }
});
