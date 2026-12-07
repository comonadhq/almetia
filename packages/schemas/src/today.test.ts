import { describe, expect, test } from "bun:test";
import {
  countTodayReview,
  decodeDocumentListCursor,
  encodeDocumentListCursor,
  ListDocumentsInputSchema,
  type ReviewEventInput,
  ReviewEventInputSchema,
  type TodayReview,
} from "./index";

const CARD_A = "11111111-1111-4111-8111-111111111111";
const CARD_B = "11111111-1111-4111-8111-222222222222";
const HL_A = "22222222-2222-4222-8222-111111111111";
const HL_B = "22222222-2222-4222-8222-222222222222";
const NOTE_A = "33333333-3333-4333-8333-111111111111";
const DOC_ID = "44444444-4444-4444-8444-444444444444";
const REVIEWED_AT = "2026-12-06T09:00:00Z";

const review: TodayReview = {
  seed: 20261206,
  totalDueRecall: 7,
  recall: [
    { cardId: CARD_A, subject: { kind: "highlight", highlightId: HL_A } },
    { cardId: CARD_B, subject: { kind: "note", noteId: NOTE_A } },
  ],
  rediscover: [
    { subject: { kind: "highlight", highlightId: HL_A } },
    { subject: { kind: "highlight", highlightId: HL_B } },
  ],
  reflect: [{ subject: { kind: "note", noteId: NOTE_A } }],
};

function event(raw: Record<string, unknown>, index: number): ReviewEventInput {
  return ReviewEventInputSchema.parse({
    clientEventId: `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`,
    reviewedAt: REVIEWED_AT,
    ...raw,
  });
}

describe("countTodayReview [control:b02-today-review-unit]", () => {
  test("counts the full plan when no Review Event is queued", () => {
    expect(countTodayReview(review, [])).toEqual({
      recall: 2,
      rediscover: 2,
      reflect: 1,
      dueTotal: 5,
      totalDueRecall: 7,
    });
  });

  test("removes each queued entry only from its own mode and ignores exposure", () => {
    const queued = [
      event({ mode: "recall", cardId: CARD_A, rating: 3 }, 1),
      event(
        {
          mode: "rediscover",
          subject: { kind: "highlight", highlightId: HL_B },
        },
        2,
      ),
      event(
        {
          mode: "exposure",
          subject: { kind: "note", noteId: NOTE_A },
          surface: "digest",
        },
        3,
      ),
    ];
    expect(countTodayReview(review, queued)).toEqual({
      recall: 1,
      rediscover: 1,
      reflect: 1,
      dueTotal: 3,
      totalDueRecall: 6,
    });
  });

  test("ignores queued events for subjects outside today's plan", () => {
    const outside = event(
      {
        mode: "recall",
        cardId: "11111111-1111-4111-8111-999999999999",
        rating: 4,
      },
      4,
    );
    expect(countTodayReview(review, [outside]).dueTotal).toBe(5);
  });
});

describe("ListDocumentsInputSchema cursor and excludeDiscarded [control:b02-library-cursor-schema]", () => {
  test("reads REST query booleans by value, not by truthiness", () => {
    expect(
      ListDocumentsInputSchema.parse({ excludeDiscarded: "false" })
        .excludeDiscarded,
    ).toBe(false);
    expect(
      ListDocumentsInputSchema.parse({ excludeDiscarded: "true" })
        .excludeDiscarded,
    ).toBe(true);
  });

  test("round-trips a microsecond cursor idempotently across double validation", () => {
    const cursor = {
      updatedAt: "2026-12-06T09:00:00.123456Z",
      id: DOC_ID,
    };
    const encoded = encodeDocumentListCursor(cursor);
    const first = ListDocumentsInputSchema.parse({
      cursor: encoded,
      limit: "100",
    });
    const second = ListDocumentsInputSchema.parse(first);
    expect(first.cursor).toBe(encoded);
    expect(second.cursor).toBe(encoded);
    expect(decodeDocumentListCursor(encoded)).toEqual(cursor);
    expect(first.limit).toBe(100);
  });

  test.each([
    ["not base64 JSON", "%%%"],
    ["a non-UUID id", btoa(JSON.stringify(["2026-12-06T09:00:00Z", "x"]))],
    ["a free-text timestamp", btoa(JSON.stringify(["yesterday", DOC_ID]))],
    [
      "an impossible month and hour",
      btoa(JSON.stringify(["2026-99-99T99:99:99Z", DOC_ID])),
    ],
    [
      "an impossible calendar day",
      btoa(JSON.stringify(["2026-02-30T12:00:00.123456Z", DOC_ID])),
    ],
  ])("rejects a cursor with %s", (_label, cursor) => {
    expect(ListDocumentsInputSchema.safeParse({ cursor }).success).toBe(false);
  });
});
