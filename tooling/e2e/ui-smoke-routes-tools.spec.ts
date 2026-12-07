import { expect } from "@playwright/test";
import { signInPortal, smokeRoutes, smokeTest } from "./ui-smoke-helpers";

smokeTest.describe(
  "Almetia UI axe smoke: review, feeds, search, import, and settings routes",
  () => {
    smokeTest(
      "seeded user visits review, feeds, search, import, and settings routes in light and dark with zero serious axe issues and zero /v1 calls",
      async ({ page, seeded }) => {
        const screenshotDir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
        await signInPortal(page, seeded.email);

        const trpcRequests: string[] = [];
        const v1Requests: string[] = [];
        page.on("request", (req) => {
          const pathname = new URL(req.url()).pathname;
          if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
          if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
        });

        await smokeRoutes(
          ["/review", "/feeds", "/search", "/import", "/settings"],
          {
            page,
            screenshotDir,
            checkSidewaysScroll: true,
          },
        );

        await page.goto("/recall?projectId=smoke-project", {
          waitUntil: "networkidle",
        });
        const redirectedReviewUrl = new URL(page.url());
        expect(redirectedReviewUrl.pathname).toBe("/review");
        expect(redirectedReviewUrl.searchParams.get("projectId")).toBe(
          "smoke-project",
        );
        await expect(
          page.getByRole("heading", { name: "Daily Review" }),
        ).toBeVisible();

        await page.goto("/brain", { waitUntil: "networkidle" });
        expect(new URL(page.url()).pathname).toBe("/search");
        await expect(
          page.getByRole("heading", { name: "Search" }),
        ).toBeVisible();

        expect(trpcRequests.length).toBeGreaterThan(0);
        expect(v1Requests).toEqual([]);
      },
    );
  },
);
