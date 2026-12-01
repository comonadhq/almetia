import { expect } from "@playwright/test";
import { signInPortal, smokeRoutes, smokeTest } from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: project and reader routes", () => {
  smokeTest(
    "seeded user visits projects and document reader routes in light and dark with zero serious axe issues and zero /v1 calls",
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
        [
          "/projects",
          `/projects/${seeded.projectId}`,
          `/documents/${seeded.documentId}`,
        ],
        {
          page,
          screenshotDir,
          checkSidewaysScroll: true,
        },
      );

      expect(trpcRequests.length).toBeGreaterThan(0);
      expect(v1Requests).toEqual([]);
    },
  );
});
