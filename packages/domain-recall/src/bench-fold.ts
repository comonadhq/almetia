import { parseArgs } from "node:util";
import {
  foldRecallCard,
  type RecallCardSeed,
  type RecallEvent,
} from "./learning";

const DEFAULT_BUDGET_MS = 5;
const WARMUP_ITERATIONS = 10;
const MEASURED_ITERATIONS = 21;
const EVENT_COUNT = 500;
const RATINGS = [3, 3, 4, 2, 3, 1, 3, 4] as const;

export function createFoldFixture(): {
  seed: RecallCardSeed;
  events: RecallEvent[];
} {
  const seed: RecallCardSeed = {
    id: "11111111-1111-4111-8111-111111111111",
    mode: "cloze",
    createdAt: new Date("2024-01-01T00:00:00.000Z"),
    muted: false,
  };
  const events = Array.from(
    { length: EVENT_COUNT },
    (_, index): RecallEvent => {
      const reviewedMs =
        seed.createdAt.getTime() + (index + 1) * 12 * 60 * 60 * 1000;
      const hex = (1000 + index).toString(16).padStart(12, "0");
      return {
        mode: "recall",
        clientEventId: `00000000-0000-4000-8000-${hex}`,
        cardId: seed.id,
        rating: RATINGS[index % RATINGS.length] ?? 3,
        clientReviewedAt: new Date(reviewedMs),
        receivedAt: new Date(reviewedMs + 60_000),
      };
    },
  );
  return { seed, events };
}

export function evaluateFoldBudget(
  durationsMs: readonly number[],
  budgetMs: number,
) {
  const sorted = durationsMs.toSorted((a, b) => a - b);
  const lowerMiddle = sorted[Math.floor((sorted.length - 1) / 2)];
  const upperMiddle = sorted[Math.floor(sorted.length / 2)];
  const p95Ms = sorted[Math.ceil(sorted.length * 0.95) - 1];
  if (
    lowerMiddle === undefined ||
    upperMiddle === undefined ||
    p95Ms === undefined
  ) {
    throw new Error("At least one duration is required.");
  }
  const medianMs = (lowerMiddle + upperMiddle) / 2;
  return { medianMs, p95Ms, passed: medianMs <= budgetMs };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      "budget-ms": { type: "string", default: String(DEFAULT_BUDGET_MS) },
    },
  });
  const budgetMs = Number(values["budget-ms"]);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    process.stderr.write("--budget-ms must be a positive finite number.\n");
    process.exit(1);
  }

  const { seed, events } = createFoldFixture();
  for (let run = 0; run < WARMUP_ITERATIONS; run += 1) {
    foldRecallCard(seed, events);
  }
  const durationsMs = Array.from({ length: MEASURED_ITERATIONS }, () => {
    const start = performance.now();
    foldRecallCard(seed, events);
    return performance.now() - start;
  });
  const { medianMs, p95Ms, passed } = evaluateFoldBudget(durationsMs, budgetMs);
  process.stdout.write(
    `foldRecallCard (${events.length} events, ${durationsMs.length} runs): median ${medianMs.toFixed(3)} ms, p95 ${p95Ms.toFixed(3)} ms, budget ${budgetMs} ms (${passed ? "PASS" : "FAIL"})\n`,
  );
  process.exitCode = passed ? 0 : 1;
}
