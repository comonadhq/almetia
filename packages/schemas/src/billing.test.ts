import { describe, expect, test } from "bun:test";
import {
  BILLING_ANNUAL_PRICE_USD,
  BILLING_MONTHLY_PRICE_USD,
  BillingCheckoutInputSchema,
  BillingStatusSchema,
  computeSpaceBillingStatus,
  computeTrialDaysRemaining,
  DEFAULT_DIGEST_SETTINGS,
  DigestSettingsSchema,
  evaluateWeeklyLoop,
  isSpaceEntitled,
  isValidIanaTimeZone,
  parseSpaceSettings,
  SpaceSettingsUpdateInputSchema,
  WeeklyLoopInputSchema,
  WeeklyLoopMetricsSchema,
} from "./index";

describe("B18 billing, settings, and D16 weekly loop schemas", () => {
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");

  test("validates checkout intervals and computes Space entitlement across plans and trial expiry", () => {
    expect(BillingCheckoutInputSchema.parse({ interval: "monthly" })).toEqual({
      interval: "monthly",
    });
    expect(BillingCheckoutInputSchema.parse({ interval: "annual" })).toEqual({
      interval: "annual",
    });
    expect(
      BillingCheckoutInputSchema.safeParse({ interval: "weekly" }).success,
    ).toBe(false);

    expect(isSpaceEntitled({ plan: "beta", trialEndsAt: null }, nowMs)).toBe(
      true,
    );
    expect(isSpaceEntitled({ plan: "comp", trialEndsAt: null }, nowMs)).toBe(
      true,
    );
    expect(isSpaceEntitled({ plan: "core", trialEndsAt: null }, nowMs)).toBe(
      true,
    );
    expect(isSpaceEntitled({ plan: "pro", trialEndsAt: null }, nowMs)).toBe(
      true,
    );
    expect(isSpaceEntitled({ plan: "lapsed", trialEndsAt: null }, nowMs)).toBe(
      false,
    );

    const activeTrialEnd = new Date(nowMs + 3 * 86_400_000 + 1_000);
    const expiredTrialEnd = new Date(nowMs - 1_000);
    expect(
      isSpaceEntitled({ plan: "trial", trialEndsAt: activeTrialEnd }, nowMs),
    ).toBe(true);
    expect(
      isSpaceEntitled({ plan: "trial", trialEndsAt: expiredTrialEnd }, nowMs),
    ).toBe(false);
    expect(isSpaceEntitled({ plan: "trial", trialEndsAt: null }, nowMs)).toBe(
      false,
    );
    expect(computeTrialDaysRemaining(activeTrialEnd, nowMs)).toBe(4);
    expect(computeTrialDaysRemaining(expiredTrialEnd, nowMs)).toBe(0);

    const status = BillingStatusSchema.parse(
      computeSpaceBillingStatus(
        {
          plan: "trial",
          trialEndsAt: activeTrialEnd,
          currentPeriodEnd: null,
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          stripeSubscriptionStatus: null,
        },
        nowMs,
      ),
    );
    expect(status.entitlement).toBe("active");
    expect(status.canUpgrade).toBe(true);
    expect(status.canManageBilling).toBe(false);
    expect(status.pricing).toEqual({
      monthlyUsd: BILLING_MONTHLY_PRICE_USD,
      annualUsd: BILLING_ANNUAL_PRICE_USD,
    });
  });

  test("validates onboarding settings updates and evaluates D16 weekly loop signals strictly", () => {
    expect(SpaceSettingsUpdateInputSchema.safeParse({}).success).toBe(false);
    expect(WeeklyLoopInputSchema.parse({ windowDays: "14" })).toEqual({
      windowDays: 14,
    });
    expect(WeeklyLoopInputSchema.safeParse({ windowDays: "0" }).success).toBe(
      false,
    );
    expect(WeeklyLoopInputSchema.safeParse({ windowDays: "" }).success).toBe(
      false,
    );
    expect(
      SpaceSettingsUpdateInputSchema.parse({ onboardingDismissed: true }),
    ).toEqual({ onboardingDismissed: true });
    expect(
      parseSpaceSettings({
        onboardingDismissed: true,
        dailyRecallLimit: 25,
        unknownKey: "ignored",
      }),
    ).toEqual({
      onboardingDismissed: true,
      onboardingDismissedAt: null,
      dailyRecallLimit: 25,
      timezone: null,
      emailAllowlist: [],
      digest: DEFAULT_DIGEST_SETTINGS,
    });

    expect(isValidIanaTimeZone("America/New_York")).toBe(true);
    expect(isValidIanaTimeZone("UTC")).toBe(true);
    expect(isValidIanaTimeZone("Mars/Olympus")).toBe(false);
    expect(
      DigestSettingsSchema.safeParse({
        maxItems: 2,
      }).success,
    ).toBe(false);
    expect(
      DigestSettingsSchema.safeParse({
        maxItems: 16,
      }).success,
    ).toBe(false);
    expect(
      DigestSettingsSchema.safeParse({
        timezone: "Invalid/Zone",
      }).success,
    ).toBe(false);
    expect(
      DigestSettingsSchema.parse({
        enabled: true,
        cadence: "weekly",
        localSendHour: 9,
        weeklyDay: 3,
        timezone: "Europe/Berlin",
        maxItems: 10,
        channels: { email: true, telegram: true },
      }),
    ).toEqual({
      enabled: true,
      cadence: "weekly",
      localSendHour: 9,
      weeklyDay: 3,
      timezone: "Europe/Berlin",
      maxItems: 10,
      projectId: null,
      channels: { email: true, telegram: true },
    });

    expect(
      evaluateWeeklyLoop({
        captureEventCount: 1,
        documentsReadCount: 0,
        highlightCount: 1,
        recallOrReflectCount: 1,
      }).loopCompleted,
    ).toBe(true);
    expect(
      evaluateWeeklyLoop({
        captureEventCount: 0,
        documentsReadCount: 1,
        highlightCount: 1,
        recallOrReflectCount: 1,
      }).loopCompleted,
    ).toBe(true);
    expect(
      evaluateWeeklyLoop({
        captureEventCount: 0,
        documentsReadCount: 0,
        highlightCount: 3,
        recallOrReflectCount: 2,
      }).loopCompleted,
    ).toBe(false);
    expect(
      evaluateWeeklyLoop({
        captureEventCount: 2,
        documentsReadCount: 1,
        highlightCount: 0,
        recallOrReflectCount: 2,
      }).loopCompleted,
    ).toBe(false);
    expect(
      evaluateWeeklyLoop({
        captureEventCount: 2,
        documentsReadCount: 1,
        highlightCount: 2,
        recallOrReflectCount: 0,
      }).loopCompleted,
    ).toBe(false);

    const parsedMetrics = WeeklyLoopMetricsSchema.parse({
      windowDays: 7,
      windowStart: "2026-12-03T12:00:00.000Z",
      windowEnd: "2026-12-10T12:00:00.000Z",
      captureOrReadCount: 2,
      captureEventCount: 1,
      documentsReadCount: 1,
      highlightCount: 3,
      recallOrReflectCount: 2,
      hasCaptureOrRead: true,
      hasHighlight: true,
      hasRecallOrReflect: true,
      loopCompleted: true,
      onboarding: {
        dismissed: false,
        dismissedAt: null,
        completedSteps: {
          firstCapture: true,
          firstHighlight: true,
          firstReview: true,
          firstExport: false,
        },
      },
    });
    expect(parsedMetrics.loopCompleted).toBe(true);
  });
});
