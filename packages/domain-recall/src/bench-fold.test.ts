import { expect, test } from "bun:test";
import { createFoldFixture, evaluateFoldBudget } from "./bench-fold";
import { foldRecallCard } from "./learning";

test("[control:recall-fold-benchmark-budget] uses the median for the budget and reports p95", () => {
  const durationsMs = Array.from({ length: 21 }, (_, index) => 21 - index);
  durationsMs[0] = 100;

  expect(evaluateFoldBudget(durationsMs, 11)).toEqual({
    medianMs: 11,
    p95Ms: 20,
    passed: true,
  });
  expect(evaluateFoldBudget(durationsMs, 10)).toEqual({
    medianMs: 11,
    p95Ms: 20,
    passed: false,
  });
  expect(durationsMs[0]).toBe(100);
});

test("[control:recall-fold-500] folds the deterministic 500-event fixture across orderings and duplicates", () => {
  const { seed, events } = createFoldFixture();
  expect(createFoldFixture()).toEqual({ seed, events });
  expect(events).toHaveLength(500);

  const canonical = foldRecallCard(seed, events);
  const shuffledWithDupes = [
    ...events.filter((_, index) => index % 2 === 1),
    ...events.filter((_, index) => index % 2 === 0),
    ...events.slice(0, 50),
  ];

  expect(canonical.reps).toBe(500);
  expect(foldRecallCard(seed, [...events].reverse())).toEqual(canonical);
  expect(foldRecallCard(seed, shuffledWithDupes)).toEqual(canonical);
});
