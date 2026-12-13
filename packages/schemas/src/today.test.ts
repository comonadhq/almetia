import { describe, expect, test } from "bun:test";
import {
  CalendarDateSchema,
  ClearTodayQuoteResultSchema,
  isSameLearningSubject,
  PinTodayQuoteInputSchema,
  resolveLocalScheduleSlot,
  resolveSpaceCalendarDate,
  TodayQuoteResultSchema,
  TodayQuoteSchema,
} from "./index";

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
});
