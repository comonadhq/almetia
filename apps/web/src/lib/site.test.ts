import { describe, expect, test } from "bun:test";
import {
  nextScheduleForRating,
  parseClozeTemplate,
  SAMPLE_CLOZE_PROMPT,
} from "./site";

describe("parseClozeTemplate", () => {
  test("splits plain text and indexed cloze tokens in order", () => {
    const segments = parseClozeTemplate(SAMPLE_CLOZE_PROMPT);
    expect(segments).toEqual([
      { kind: "text", value: "Almetia keeps " },
      { kind: "cloze", index: 1, answer: "reading_status" },
      { kind: "text", value: " separate from " },
      { kind: "cloze", index: 2, answer: "brain_status" },
      {
        kind: "text",
        value: " so an unread bookmark never pollutes Second Brain retrieval.",
      },
    ]);
  });

  test("returns a single text segment when no cloze markers appear", () => {
    expect(parseClozeTemplate("Evergreen note without deletions.")).toEqual([
      { kind: "text", value: "Evergreen note without deletions." },
    ]);
  });
});

describe("nextScheduleForRating", () => {
  test("maps each FSRS rating to its exact preview interval", () => {
    expect(nextScheduleForRating("again").nextInterval).toBe("10 min");
    expect(nextScheduleForRating("hard").nextInterval).toBe("2 days");
    expect(nextScheduleForRating("good").nextInterval).toBe("6 days");
    expect(nextScheduleForRating("easy").nextInterval).toBe("14 days");
  });
});
