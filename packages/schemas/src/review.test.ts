import { describe, expect, test } from "bun:test";
import {
  ClientEventIdSchema,
  DailyReviewQueryInputSchema,
  LearningSetEnrolmentInputSchema,
  ListPendingAgentReviewsInputSchema,
  ObservedReviewEvidenceSchema,
  ProjectSetLearningPausedInputSchema,
  RecallModeSchema,
  RecordReviewEventsInputSchema,
  ResolvePendingAgentReviewInputSchema,
  ReviewEventInputSchema,
  ReviewEventOutcomeSchema,
  requiredScopesForSyncPushOp,
  SyncPushOpSchema,
  toLearningSubjectColumns,
  validateAgentEvidence,
} from "./index";

const CARD_ID = "11111111-1111-4111-8111-111111111111";
const HL_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";

describe("@almetia/schemas learning and review events (B13/S1)", () => {
  test("rejects deprecated passive_resurface and validates cloze and qa modes", () => {
    expect(RecallModeSchema.safeParse("cloze").success).toBe(true);
    expect(RecallModeSchema.safeParse("qa").success).toBe(true);
    expect(RecallModeSchema.safeParse("passive_resurface").success).toBe(false);
  });

  test("validates all four ReviewEventInput modes and rejects invalid mode fields", () => {
    const recall = ReviewEventInputSchema.parse({
      mode: "recall",
      clientEventId: EVENT_ID,
      cardId: CARD_ID,
      rating: 3,
      reviewedAt: "2026-12-01T10:00:00Z",
      durationMs: 1200,
    });
    expect(recall.mode).toBe("recall");

    const rediscover = ReviewEventInputSchema.parse({
      mode: "rediscover",
      clientEventId: EVENT_ID,
      subject: { kind: "highlight", highlightId: HL_ID },
      reviewedAt: "2026-12-01T10:00:00Z",
    });
    expect(rediscover.mode).toBe("rediscover");

    const reflect = ReviewEventInputSchema.parse({
      mode: "reflect",
      clientEventId: EVENT_ID,
      subject: { kind: "note", noteId: NOTE_ID },
      reviewedAt: "2026-12-01T10:00:00Z",
    });
    expect(reflect.mode).toBe("reflect");

    const exposure = ReviewEventInputSchema.parse({
      mode: "exposure",
      clientEventId: EVENT_ID,
      subject: { kind: "highlight", highlightId: HL_ID },
      reviewedAt: "2026-12-01T10:00:00Z",
      surface: "widget",
    });
    expect(exposure.mode).toBe("exposure");

    expect(
      ReviewEventInputSchema.safeParse({
        mode: "rediscover",
        clientEventId: EVENT_ID,
        subject: { kind: "highlight", highlightId: HL_ID },
        rating: 3,
        reviewedAt: "2026-12-01T10:00:00Z",
      }).success,
    ).toBe(false);

    expect(
      ReviewEventInputSchema.safeParse({
        mode: "exposure",
        clientEventId: EVENT_ID,
        subject: { kind: "highlight", highlightId: HL_ID },
        reviewedAt: "2026-12-01T10:00:00Z",
      }).success,
    ).toBe(false);

    expect(
      RecordReviewEventsInputSchema.safeParse({ events: [] }).success,
    ).toBe(false);
    expect(ClientEventIdSchema.safeParse("not-a-uuid").success).toBe(false);
  });

  test("maps learning subjects, enrolment inputs, and Project learning pause scopes", () => {
    expect(
      toLearningSubjectColumns({ kind: "highlight", highlightId: HL_ID }),
    ).toEqual({ highlightId: HL_ID, noteId: null });
    expect(toLearningSubjectColumns({ kind: "note", noteId: NOTE_ID })).toEqual(
      { highlightId: null, noteId: NOTE_ID },
    );

    expect(
      LearningSetEnrolmentInputSchema.parse({
        subject: { kind: "highlight", highlightId: HL_ID },
        status: "paused",
      }).status,
    ).toBe("paused");

    expect(
      ProjectSetLearningPausedInputSchema.parse({
        projectId: PROJECT_ID,
        learningPaused: true,
      }).learningPaused,
    ).toBe(true);

    expect(DailyReviewQueryInputSchema.parse({})).toEqual({
      recallLimit: 10,
      rediscoverLimit: 10,
      reflectLimit: 3,
    });

    const enrolOp = SyncPushOpSchema.parse({
      clientOpId: "op-enrol-1",
      kind: "learning.enrolment.set",
      subject: { kind: "highlight", highlightId: HL_ID },
      status: "active",
    });
    expect(requiredScopesForSyncPushOp(enrolOp)).toEqual(["recall:write"]);

    const bulkPauseOp = SyncPushOpSchema.parse({
      clientOpId: "op-bulk-1",
      kind: "learning.enrolment.bulk_pause",
      projectId: PROJECT_ID,
    });
    expect(requiredScopesForSyncPushOp(bulkPauseOp)).toEqual([
      "projects:write",
      "recall:write",
    ]);

    const projPauseOp = SyncPushOpSchema.parse({
      clientOpId: "op-proj-pause-1",
      kind: "project.learning_pause.set",
      projectId: PROJECT_ID,
      learningPaused: true,
    });
    expect(requiredScopesForSyncPushOp(projPauseOp)).toEqual([
      "projects:write",
    ]);

    const reviewOp = SyncPushOpSchema.parse({
      clientOpId: "op-review-1",
      kind: "review.event.record",
      event: {
        mode: "rediscover",
        clientEventId: EVENT_ID,
        subject: { kind: "highlight", highlightId: HL_ID },
        reviewedAt: "2026-12-01T10:00:00Z",
      },
    });
    expect(requiredScopesForSyncPushOp(reviewOp)).toEqual(["recall:write"]);
  });

  test("validates observed agent evidence, pending_confirmation outcomes, and resolution inputs (B21/S1)", () => {
    const validEvidence = ObservedReviewEvidenceSchema.parse({
      prompt: "What does Metis refer to?",
      userResponse: "Practical craft intelligence",
      rationale: "User stated the core concept clearly",
      confidence: "clear",
    });
    expect(validateAgentEvidence(validEvidence)).toEqual({
      ok: true,
      value: validEvidence,
    });
    expect(validateAgentEvidence(undefined).ok).toBe(false);
    expect(
      validateAgentEvidence({
        prompt: "   ",
        userResponse: "Answer",
        rationale: "Reason",
        confidence: "clear",
      }).ok,
    ).toBe(false);

    const pendingOutcome = ReviewEventOutcomeSchema.parse({
      clientEventId: EVENT_ID,
      status: "pending_confirmation",
      pendingReviewId: CARD_ID,
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect(pendingOutcome.status).toBe("pending_confirmation");

    expect(ListPendingAgentReviewsInputSchema.parse({})).toEqual({
      includeExpired: false,
      limit: 50,
    });

    expect(
      ResolvePendingAgentReviewInputSchema.safeParse({
        id: CARD_ID,
        action: "accept",
      }).success,
    ).toBe(true);
    expect(
      ResolvePendingAgentReviewInputSchema.safeParse({
        id: CARD_ID,
        action: "adjust",
        rating: 4,
      }).success,
    ).toBe(true);
    expect(
      ResolvePendingAgentReviewInputSchema.safeParse({
        id: CARD_ID,
        action: "adjust",
      }).success,
    ).toBe(false);
    expect(
      ResolvePendingAgentReviewInputSchema.safeParse({
        id: CARD_ID,
        action: "dismiss",
        rating: 2,
      }).success,
    ).toBe(false);
    expect(
      ListPendingAgentReviewsInputSchema.parse({ includeExpired: "false" }),
    ).toEqual({
      includeExpired: false,
      limit: 50,
    });
    expect(
      ListPendingAgentReviewsInputSchema.parse({ includeExpired: "true" }),
    ).toEqual({
      includeExpired: true,
      limit: 50,
    });
  });
});
