import { expect } from "@playwright/test";
import {
  runSeriousAxeCheck,
  signInPortal,
  smokeRoutes,
  smokeTest,
} from "./ui-smoke-helpers";

export {
  type AxeViolation,
  type SmokeRoutes,
  type SmokeRoutesOptions,
  type SmokeVerdict,
  type SmokeVisitOptions,
  smokeRoutes,
  visit,
} from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: core reading", () => {
  smokeTest(
    "negative control page fails axe serious violation check",
    async ({ page }) => {
      await page.setContent(`<!doctype html>
      <html lang="en">
        <head><title>Broken Control Page</title></head>
        <body style="background:hsl(0 0% 100%);color:hsl(0 0% 96%);">
          <main>
            <button></button>
            <p>Unreadable low contrast text</p>
          </main>
        </body>
      </html>`);
      const violations = await runSeriousAxeCheck(page);
      expect(violations.length).toBeGreaterThan(0);
    },
  );

  smokeTest(
    "seeded user visits login, today, inbox, and library routes in light and dark with zero serious axe issues and zero /v1 calls [control:ui-smoke]",
    async ({ page, seeded }) => {
      const screenshotDir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
      await smokeRoutes(["/login"], {
        page,
        screenshotDir,
        checkSidewaysScroll: true,
      });

      await signInPortal(page, seeded.email);

      const trpcRequests: string[] = [];
      const v1Requests: string[] = [];
      page.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
        if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
      });

      await smokeRoutes(["/", "/inbox", "/library"], {
        page,
        screenshotDir,
        checkSidewaysScroll: true,
      });

      expect(trpcRequests.length).toBeGreaterThan(0);
      expect(v1Requests).toEqual([]);
    },
  );
});
