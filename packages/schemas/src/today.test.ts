import { describe, expect, test } from "bun:test";
import {
  CalendarDateSchema,
  ClearTodayQuoteInputSchema,
  ClearTodayQuoteResultSchema,
  compareQuoteObservedAt,
  countTodayReview,
  decodeDocumentListCursor,
  encodeDocumentListCursor,
  isSameLearningSubject,
  isTodayQuoteExpired,
  ListDocumentsInputSchema,
  PinTodayQuoteInputSchema,
  type ReviewEventInput,
  ReviewEventInputSchema,
  resolveLocalScheduleSlot,
  resolveNextSpaceMidnight,
  resolveSpaceCalendarDate,
  TodayQuoteResultSchema,
  TodayQuoteSchema,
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
      dueTotal: 10,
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
      dueTotal: 8,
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
    expect(countTodayReview(review, [outside]).dueTotal).toBe(10);
  });

  test("matches queued grades across batches against eligible cards only [control:today-queued-batches]", () => {
    const dueRecallIds = Array.from({ length: 11 }, () => crypto.randomUUID());
    const current = {
      seed: review.seed,
      dueRecallIds,
      totalDueRecall: dueRecallIds.length,
      recall: dueRecallIds.slice(0, 10).map((cardId) => ({
        cardId,
        subject: {
          kind: "highlight",
          highlightId: HL_A,
        } satisfies TodayReview["recall"][number]["subject"],
      })),
      rediscover: [],
      reflect: [],
    };
    const queued = dueRecallIds.map((cardId, index) =>
      event({ mode: "recall", cardId, rating: 3 }, index),
    );
    const last = queued.at(-1);
    if (!last) throw new Error("Missing queued grade");
    const outside = event({ mode: "recall", cardId: CARD_B, rating: 3 }, 12);
    expect(countTodayReview(current, [last, last, outside])).toEqual({
      recall: 10,
      rediscover: 0,
      reflect: 0,
      totalDueRecall: 10,
      dueTotal: 10,
    });
    expect(countTodayReview(current, queued)).toEqual({
      recall: 0,
      rediscover: 0,
      reflect: 0,
      totalDueRecall: 0,
      dueTotal: 0,
    });
  });

  test("a repeated grade leaves the unlisted card due [control:today-unseen]", () => {
    const graded = event({ mode: "recall", cardId: CARD_A, rating: 3 }, 1);
    const current = {
      ...review,
      totalDueRecall: 2,
      recall: review.recall.slice(0, 1),
      rediscover: [],
      reflect: [],
    };
    expect(countTodayReview(current, [graded, graded])).toEqual({
      recall: 0,
      rediscover: 0,
      reflect: 0,
      dueTotal: 1,
      totalDueRecall: 1,
    });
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

const HIGHLIGHT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_HIGHLIGHT_ID = "22222222-2222-4222-8222-222222222222";
const DOCUMENT_ID = "33333333-3333-4333-8333-333333333333";
const NOTE_ID = "44444444-4444-4444-8444-444444444444";

describe("Quote of the Day schemas and calendar date helpers [criterion:QOTD-TZ-1] [control:daily-quote-schemas]", () => {
  test("CalendarDateSchema accepts valid Gregorian dates and rejects impossible dates", () => {
    for (const valid of [
      "2026-12-13",
      "2024-02-29",
      "2000-02-29",
      "2026-04-30",
    ]) {
      expect(CalendarDateSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of [
      "2026-02-29",
      "2026-02-31",
      "2026-04-31",
      "1900-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026/12/13",
      "",
    ]) {
      expect(CalendarDateSchema.safeParse(invalid).success).toBe(false);
    }
  });

  test("TodayQuoteSchema discriminates Highlight and Evergreen Note variants and rejects mixed fields", () => {
    const docHighlight = TodayQuoteSchema.parse({
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: "2026-12-14T00:00:00.000Z",
      text: "Simplicity is prerequisite for reliability.",
      note: "Keep this top of mind today.",
      documentId: DOCUMENT_ID,
      sourceTitle: "How do we tell truths that might hurt?",
      author: "Edsger W. Dijkstra",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    });
    expect(docHighlight.kind).toBe("highlight");
    if (docHighlight.kind === "highlight") {
      expect(docHighlight.documentId).toBe(DOCUMENT_ID);
    }

    const noteQuote = TodayQuoteSchema.parse({
      kind: "note",
      subject: { kind: "note", noteId: NOTE_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: "2026-12-14T00:00:00.000Z",
      title: "Focus Principle",
      bodyMarkdown: "Finish one deep task before opening messages.",
    });
    expect(noteQuote.kind).toBe("note");

    expect(
      TodayQuoteSchema.safeParse({
        kind: "note",
        subject: { kind: "note", noteId: NOTE_ID },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:05:00.000Z",
        expiresAt: "2026-12-14T00:00:00.000Z",
        title: "Mixed",
        bodyMarkdown: "",
        documentId: DOCUMENT_ID,
      }).success,
    ).toBe(false);

    expect(
      TodayQuoteSchema.safeParse({
        kind: "highlight",
        subject: { kind: "note", noteId: NOTE_ID },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:05:00.000Z",
        expiresAt: "2026-12-14T00:00:00.000Z",
        text: "Mismatched subject",
        note: null,
        documentId: null,
        sourceTitle: null,
        author: null,
        attributedTo: null,
        attributedWork: null,
        provenance: null,
      }).success,
    ).toBe(false);

    expect(TodayQuoteResultSchema.parse({ quote: null })).toEqual({
      quote: null,
    });
    expect(
      PinTodayQuoteInputSchema.parse({
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
      }),
    ).toEqual({
      subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
    });
    expect(ClearTodayQuoteInputSchema.parse({})).toEqual({});
    expect(
      ClearTodayQuoteInputSchema.parse({
        expectedSubject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        expectedPinnedDate: "2026-12-13",
      }),
    ).toEqual({
      expectedSubject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
      expectedPinnedDate: "2026-12-13",
    });
    expect(ClearTodayQuoteResultSchema.parse({ cleared: true })).toEqual({
      cleared: true,
    });
  });

  test("isSameLearningSubject matches identical subjects and separates distinct kinds and IDs", () => {
    const h1 = { kind: "highlight", highlightId: HIGHLIGHT_ID } as const;
    const h2 = { kind: "highlight", highlightId: OTHER_HIGHLIGHT_ID } as const;
    const n1 = { kind: "note", noteId: NOTE_ID } as const;
    const nSameIdAsH1 = { kind: "note", noteId: HIGHLIGHT_ID } as const;

    expect(isSameLearningSubject(h1, h1)).toBe(true);
    expect(isSameLearningSubject(n1, n1)).toBe(true);
    expect(isSameLearningSubject(h1, h2)).toBe(false);
    expect(isSameLearningSubject(h1, n1)).toBe(false);
    expect(isSameLearningSubject(h1, nSameIdAsH1)).toBe(false);
  });

  test("resolveSpaceCalendarDate honors digest.timezone, settings.timezone fallback, invalid timezone fallback, and DST boundaries", () => {
    const instant = new Date("2026-12-13T03:30:00.000Z");

    expect(
      resolveSpaceCalendarDate(
        {
          timezone: "Asia/Tokyo",
          digest: { timezone: "America/Los_Angeles" },
        },
        instant,
      ),
    ).toBe("2026-12-12");

    expect(
      resolveSpaceCalendarDate({ timezone: "Asia/Tokyo", digest: {} }, instant),
    ).toBe("2026-12-13");

    expect(
      resolveSpaceCalendarDate(
        { timezone: "Mars/Olympus_Mons", digest: { timezone: "Not/A_Zone" } },
        instant,
      ),
    ).toBe("2026-12-13");

    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-03-08T04:59:59.000Z"),
      ),
    ).toBe("2026-03-07");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-03-08T05:00:00.000Z"),
      ),
    ).toBe("2026-03-08");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-03-09T03:59:59.000Z"),
      ),
    ).toBe("2026-03-08");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-03-09T04:00:00.000Z"),
      ),
    ).toBe("2026-03-09");

    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-11-01T03:59:59.000Z"),
      ),
    ).toBe("2026-10-31");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-11-01T04:00:00.000Z"),
      ),
    ).toBe("2026-11-01");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-11-02T04:59:59.000Z"),
      ),
    ).toBe("2026-11-01");
    expect(
      resolveSpaceCalendarDate(
        { digest: { timezone: "America/New_York" } },
        new Date("2026-11-02T05:00:00.000Z"),
      ),
    ).toBe("2026-11-02");

    expect(resolveLocalScheduleSlot(instant, "Asia/Tokyo")).toEqual({
      digestDate: "2026-12-13",
      localHour: 12,
      localDayOfWeek: 0,
    });

    const id = <T>(value: T): T => value;
    const sampleDate = resolveSpaceCalendarDate(
      { digest: { timezone: "Asia/Tokyo" } },
      instant,
    );
    expect(id(sampleDate)).toBe("2026-12-13");
    expect(
      resolveSpaceCalendarDate(
        id({ digest: { timezone: "Asia/Tokyo" } }),
        id(instant),
      ),
    ).toBe(sampleDate);
    expect(CalendarDateSchema.parse(sampleDate)).toBe(sampleDate);
  });

  test("resolveNextSpaceMidnight and isTodayQuoteExpired match exact local day transitions across offsets and DST", () => {
    const cases: readonly {
      readonly settings: unknown;
      readonly nowIso: string;
      readonly expectedMidnightIso: string;
    }[] = [
      {
        settings: { digest: { timezone: "UTC" } },
        nowIso: "2026-12-13T10:00:00.000Z",
        expectedMidnightIso: "2026-12-14T00:00:00.000Z",
      },
      {
        settings: { digest: { timezone: "Asia/Dubai" } },
        nowIso: "2026-12-13T19:59:40.000Z",
        expectedMidnightIso: "2026-12-13T20:00:00.000Z",
      },
      {
        settings: { digest: { timezone: "America/Los_Angeles" } },
        nowIso: "2026-12-13T06:00:00.000Z",
        expectedMidnightIso: "2026-12-13T08:00:00.000Z",
      },
      {
        settings: { digest: { timezone: "Asia/Kolkata" } },
        nowIso: "2026-12-13T18:29:00.000Z",
        expectedMidnightIso: "2026-12-13T18:30:00.000Z",
      },
      {
        settings: { digest: { timezone: "America/New_York" } },
        nowIso: "2026-03-08T05:00:00.000Z",
        expectedMidnightIso: "2026-03-09T04:00:00.000Z",
      },
      {
        settings: { digest: { timezone: "America/New_York" } },
        nowIso: "2026-11-01T04:00:00.000Z",
        expectedMidnightIso: "2026-11-02T05:00:00.000Z",
      },
    ];

    for (const entry of cases) {
      const now = new Date(entry.nowIso);
      const today = resolveSpaceCalendarDate(entry.settings, now);
      const midnight = resolveNextSpaceMidnight(entry.settings, now);
      expect(midnight.toISOString()).toBe(entry.expectedMidnightIso);
      expect(
        resolveSpaceCalendarDate(
          entry.settings,
          new Date(midnight.getTime() - 1),
        ),
      ).toBe(today);
      expect(resolveSpaceCalendarDate(entry.settings, midnight)).not.toBe(
        today,
      );
      expect(
        isTodayQuoteExpired(
          { expiresAt: midnight.toISOString() },
          midnight.getTime() - 1,
        ),
      ).toBe(false);
      expect(
        isTodayQuoteExpired(
          { expiresAt: midnight.toISOString() },
          midnight.getTime(),
        ),
      ).toBe(true);
    }
  });

  test("compareQuoteObservedAt orders microsecond PostgreSQL timestamps accurately and returns null when omitted", () => {
    expect(
      compareQuoteObservedAt(undefined, "2026-12-13T10:00:00Z"),
    ).toBeNull();
    expect(
      compareQuoteObservedAt("2026-12-13T10:00:00Z", undefined),
    ).toBeNull();
    expect(
      compareQuoteObservedAt(
        "2026-12-13T10:00:00.123456Z",
        "2026-12-13T10:00:00.123100Z",
      ),
    ).toBe(1);
    expect(
      compareQuoteObservedAt(
        "2026-12-13T10:00:00.123100Z",
        "2026-12-13T10:00:00.123456Z",
      ),
    ).toBe(-1);
    expect(
      compareQuoteObservedAt(
        "2026-12-13T10:00:00.123Z",
        "2026-12-13T10:00:00.123000Z",
      ),
    ).toBe(0);
    expect(
      compareQuoteObservedAt(
        "2026-12-13T10:00:00.123456Z",
        "2026-12-13T10:00:00.123Z",
      ),
    ).toBe(1);
    expect(
      TodayQuoteResultSchema.parse({
        quote: null,
        observedAt: "2026-12-13T10:00:00.123456Z",
      }),
    ).toEqual({
      quote: null,
      observedAt: "2026-12-13T10:00:00.123456Z",
    });
    expect(
      ClearTodayQuoteResultSchema.parse({
        cleared: true,
        observedAt: "2026-12-13T10:00:00.123456Z",
      }),
    ).toEqual({
      cleared: true,
      observedAt: "2026-12-13T10:00:00.123456Z",
    });
  });
});
