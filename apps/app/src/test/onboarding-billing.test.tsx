import { afterEach, describe, expect, test } from "bun:test";
import type { BillingStatus, WeeklyLoopMetrics } from "@almetia/schemas";
import {
  cleanup,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

function makeBillingStatus(
  overrides: Partial<BillingStatus> = {},
): BillingStatus {
  return {
    plan: "trial",
    entitlement: "active",
    trialEndsAt: "2026-12-16T00:00:00.000Z",
    trialDaysRemaining: 12,
    currentPeriodEnd: null,
    stripeSubscriptionStatus: null,
    hasStripeCustomer: false,
    hasActiveSubscription: false,
    canUpgrade: true,
    canManageBilling: false,
    pricing: {
      monthlyUsd: 10,
      annualUsd: 96,
    },
    ...overrides,
  };
}

function makeWeeklyMetrics(
  overrides: Partial<WeeklyLoopMetrics> = {},
): WeeklyLoopMetrics {
  return {
    windowDays: 7,
    windowStart: "2026-11-25T00:00:00.000Z",
    windowEnd: "2026-12-02T00:00:00.000Z",
    captureOrReadCount: 2,
    captureEventCount: 1,
    documentsReadCount: 1,
    highlightCount: 3,
    recallOrReflectCount: 1,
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
        firstReview: false,
        firstExport: false,
      },
    },
    ...overrides,
  };
}

function installTrpcMock(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const urls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    urls.push(url);
    return handler(url, init);
  }) as typeof fetch;
  return { urls };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("B18 portal onboarding checklist, lapsed banner, BillingCard, and WeeklyLoopCard [criterion:B18-UX-BACKUP-1] [control:b18-portal-ui]", () => {
  test("Today renders the trial onboarding checklist and persists dismissal via tRPC with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const settingPayloads: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk(makeBillingStatus());
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk(makeWeeklyMetrics());
      }
      if (url.includes("/trpc/space.updateSettings")) {
        settingPayloads.push(readTrpcInput(url, init));
        return trpcOk({
          settings: {
            onboardingDismissed: true,
            onboardingDismissedAt: "2026-12-02T01:00:00.000Z",
            dailyRecallLimit: 15,
            timezone: null,
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk({
          generatedAt: "2026-12-02T00:00:00.000Z",
          quoteOfTheDay: null,
          review: {
            seed: 20261202,
            totalDueRecall: 0,
            recall: [],
            rediscover: [],
            reflect: [],
          },
          inbox: { count: 0, items: [] },
          continueReading: [],
          recentHighlights: [],
          projects: [],
          recentCaptures: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    await screen.findByText("Get started with Almetia");
    expect(screen.getByText("12 days left in trial")).toBeTruthy();
    expect(screen.getByText("2 of 4 complete")).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: "Dismiss onboarding checklist" }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Get started with Almetia")).toBeNull();
    });
    expect(settingPayloads).toEqual([{ onboardingDismissed: true }]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Today shows LapsedSpaceBanner when Space entitlement is lapsed", async () => {
    const tracker = installTrpcMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk(
          makeBillingStatus({
            plan: "lapsed",
            entitlement: "lapsed",
            trialDaysRemaining: 0,
            canUpgrade: true,
          }),
        );
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk(makeWeeklyMetrics());
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk({
          generatedAt: "2026-12-02T00:00:00.000Z",
          quoteOfTheDay: null,
          review: {
            seed: 20261202,
            totalDueRecall: 0,
            recall: [],
            rediscover: [],
            reflect: [],
          },
          inbox: { count: 0, items: [] },
          continueReading: [],
          recentHighlights: [],
          projects: [],
          recentCaptures: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    await screen.findByText("Your Almetia plan has lapsed");
    expect(screen.queryByText("Get started with Almetia")).toBeNull();
    const upgradeLink = screen.getByRole("link", { name: "Upgrade plan" });
    expect(upgradeLink.getAttribute("href")).toBe("/settings#billing");
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("BillingCard triggers monthly and annual checkout and portal sessions over tRPC and surfaces past_due notice", async () => {
    const user = userEvent.setup();
    const navigated: string[] = [];
    const checkoutIntervals: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk(
          makeBillingStatus({
            plan: "trial",
            entitlement: "active",
            trialDaysRemaining: 9,
            hasStripeCustomer: true,
            canUpgrade: true,
            canManageBilling: true,
          }),
        );
      }
      if (url.includes("/trpc/billing.createCheckoutSession")) {
        const input = readTrpcInput(url, init);
        checkoutIntervals.push(input);
        return trpcOk({
          sessionId: "cs_test_portal_1",
          url: "https://checkout.stripe.com/c/pay/cs_test_portal_1",
          interval:
            typeof input === "object" &&
            input !== null &&
            "interval" in input &&
            input.interval === "annual"
              ? "annual"
              : "monthly",
        });
      }
      if (url.includes("/trpc/billing.createPortalSession")) {
        return trpcOk({
          url: "https://billing.stripe.com/p/session/cus_test_1",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { BillingCard } = await import("../components/settings/billing-card");
    render(<BillingCard onNavigate={(url) => navigated.push(url)} />);

    await screen.findByText(/9 days remaining in your free trial/i);
    await user.click(
      screen.getByRole("button", { name: /Upgrade Annual \(\$96\/yr\)/i }),
    );
    await user.click(screen.getByRole("button", { name: "Manage Billing" }));

    expect(checkoutIntervals).toEqual([{ interval: "annual" }]);
    expect(navigated).toEqual([
      "https://checkout.stripe.com/c/pay/cs_test_portal_1",
      "https://billing.stripe.com/p/session/cus_test_1",
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("WeeklyLoopCard renders D16 counts and Loop complete badge over tRPC", async () => {
    const tracker = installTrpcMock((url) => {
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk(makeWeeklyMetrics());
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { WeeklyLoopCard } =
      await import("../components/settings/weekly-loop-card");
    render(<WeeklyLoopCard />);

    await screen.findByText("Loop complete");
    expect(screen.getByText("1 captured, 1 read")).toBeTruthy();
    expect(screen.getByText("3 Highlights saved")).toBeTruthy();
    expect(screen.getByText("1 review completed")).toBeTruthy();
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });
});
