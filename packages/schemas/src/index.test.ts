import { describe, expect, test } from "bun:test";
import {
  BrainStateSchema,
  RecallReviewInputSchema,
  SaveUrlInputSchema,
  SpaceSummarySchema,
  TriageStateSchema,
} from "./index";

describe("@almetia/schemas", () => {
  test("parses valid SaveUrlInput and rejects unknown keys or invalid URLs", () => {
    const parsed = SaveUrlInputSchema.parse({
      url: "https://almetia.com/odyssey",
    });
    expect(parsed).toEqual({
      url: "https://almetia.com/odyssey",
      readingStatus: "inbox",
      tags: [],
      fallbackToInbox: true,
    });

    expect(() => SaveUrlInputSchema.parse({ url: "not-a-url" })).toThrow();
    expect(() =>
      SaveUrlInputSchema.parse({
        url: "https://almetia.com",
        extraSecret: "leak",
      }),
    ).toThrow();
  });

  test("enforces separate triage and brain enums and valid FSRS ratings", () => {
    expect(TriageStateSchema.safeParse("inbox").success).toBe(true);
    expect(TriageStateSchema.safeParse("evergreen").success).toBe(false);
    expect(BrainStateSchema.safeParse("evergreen").success).toBe(true);
    expect(BrainStateSchema.safeParse("inbox").success).toBe(false);

    expect(
      RecallReviewInputSchema.safeParse({
        cardId: "11111111-1111-4111-8111-111111111111",
        rating: 3,
      }).success,
    ).toBe(true);
    expect(
      RecallReviewInputSchema.safeParse({
        cardId: "11111111-1111-4111-8111-111111111111",
        rating: 5,
      }).success,
    ).toBe(false);
  });

  test("accepts optional eventId and reviewedAt on RecallReviewInputSchema and rejects malformed values", () => {
    const withEvent = RecallReviewInputSchema.parse({
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 3,
      eventId: "22222222-2222-4222-8222-222222222222",
      reviewedAt: "2026-11-29T12:00:00.000Z",
    });
    expect(withEvent).toEqual({
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 3,
      eventId: "22222222-2222-4222-8222-222222222222",
      reviewedAt: "2026-11-29T12:00:00.000Z",
    });

    expect(
      RecallReviewInputSchema.safeParse({
        cardId: "11111111-1111-4111-8111-111111111111",
        rating: 4,
        eventId: "22222222-2222-4222-8222-222222222222",
        reviewedAt: "2026-11-29T14:00:00+02:00",
      }).success,
    ).toBe(true);

    expect(
      RecallReviewInputSchema.safeParse({
        cardId: "11111111-1111-4111-8111-111111111111",
        rating: 3,
        eventId: "not-a-uuid",
      }).success,
    ).toBe(false);

    expect(
      RecallReviewInputSchema.safeParse({
        cardId: "11111111-1111-4111-8111-111111111111",
        rating: 3,
        reviewedAt: "2026-11-29",
      }).success,
    ).toBe(false);
  });

  test("enforces 10-char Crockford inboxSlug on SpaceSummary", () => {
    expect(
      SpaceSummarySchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
        ownerId: "22222222-2222-4222-8222-222222222222",
        name: "My Space",
        inboxSlug: "0123456789",
        plan: "beta",
        createdAt: "2026-11-29T12:00:00Z",
      }).success,
    ).toBe(true);

    expect(
      SpaceSummarySchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
        ownerId: "22222222-2222-4222-8222-222222222222",
        name: null,
        inboxSlug: "INVALID!!!",
        plan: "beta",
        createdAt: "2026-11-29T12:00:00Z",
      }).success,
    ).toBe(false);
  });
});
