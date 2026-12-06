import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, trpcOk, userEvent } from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

function installTrpcMock(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const mockFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return handler(url, init);
    },
    { preconnect: ORIGINAL_FETCH.preconnect },
  );
  globalThis.fetch = mockFetch;
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("Highlights visibility and AppShell scroll layout", () => {
  test("Recent Highlights clamps an unpadded inner paragraph inside the padded blockquote [control:highlight-clamp-inner]", async () => {
    const longPassage =
      "In the half-hour from 09:30 GMT on Wed 25 Nov 2026, gas was Great Britain's largest source of electricity at 17.9 GW (41% of generation). Gas supplied 41% and nuclear supplied 12% of total demand.";

    installTrpcMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "beta",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          currentPeriodEnd: null,
          stripeSubscriptionStatus: null,
          hasStripeCustomer: false,
          hasActiveSubscription: false,
          canUpgrade: false,
          canManageBilling: false,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-11-25T00:00:00.000Z",
          windowEnd: "2026-12-02T00:00:00.000Z",
          captureOrReadCount: 1,
          captureEventCount: 1,
          documentsReadCount: 1,
          highlightCount: 1,
          recallOrReflectCount: 0,
          hasCaptureOrRead: true,
          hasHighlight: true,
          hasRecallOrReflect: false,
          loopCompleted: false,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-01T00:00:00.000Z",
            completedSteps: {
              firstCapture: true,
              firstHighlight: true,
              firstReview: false,
              firstExport: false,
            },
          },
        });
      }
      if (url.includes("/trpc/recall.dailyGet")) {
        return trpcOk({ cards: [], totalDue: 0 });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              text: longPassage,
              note: null,
              color: "yellow",
              locationStart: null,
              provenance: null,
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T10:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    const textNode = await screen.findByText(longPassage);
    const blockquote = textNode.closest("blockquote");
    expect(blockquote).not.toBeNull();
    expect(blockquote?.classList.contains("line-clamp-3")).toBe(false);
    expect(blockquote?.classList.contains("py-2")).toBe(true);

    expect(textNode.tagName).toBe("P");
    expect(textNode.classList.contains("line-clamp-3")).toBe(true);
    expect(textNode.classList.contains("break-words")).toBe(true);
    expect(textNode.className).not.toMatch(/\bp[yb]?-\d/);
  });

  test("AppShell keeps native document scroll on main, pins desktop sidebar, and scrolls mobile drawer body [control:app-shell-scroll]", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");
    const { container } = render(
      <AppShell userEmail="reader@example.com">
        <div>Portal body</div>
      </AppShell>,
    );

    const main = container.querySelector("main");
    expect(main).not.toBeNull();
    expect(main?.classList.contains("overflow-y-auto")).toBe(false);
    expect(main?.className).toContain("env(safe-area-inset-bottom)");

    const aside = container.querySelector("aside");
    expect(aside).not.toBeNull();
    expect(aside?.getAttribute("data-sidebar")).toBe("expanded");
    expect(aside?.classList.contains("md:sticky")).toBe(true);
    expect(aside?.classList.contains("md:top-0")).toBe(true);
    expect(aside?.classList.contains("md:h-dvh")).toBe(true);
    expect(aside?.classList.contains("md:overflow-y-auto")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawerScroll = document.querySelector('[data-slot="drawer-scroll"]');
    expect(drawerScroll).not.toBeNull();
    expect(drawerScroll?.classList.contains("min-h-0")).toBe(true);
    expect(drawerScroll?.classList.contains("flex-1")).toBe(true);
    expect(drawerScroll?.classList.contains("overflow-y-auto")).toBe(true);
    expect(drawerScroll?.textContent).toContain("Settings");
    expect(drawerScroll?.textContent).toContain("reader@example.com");
  });
});
