import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  applyTheme,
  applyViewportAndCheck,
  signInPortal,
  smokeRoutes,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: evergreen notes", () => {
  smokeTest(
    "seeded user authors Evergreen Notes with @ mentions, preview switch, backlinks, and IndexedDB offline drafts with 0 axe errors and 0 /v1 calls [criterion:B15-AXE-1] [control:b15-ui-smoke]",
    async ({ page, seeded }) => {
      const screenshotDir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
      if (screenshotDir !== undefined) {
        mkdirSync(screenshotDir, { recursive: true });
      }

      const trpcRequests: string[] = [];
      const v1Requests: string[] = [];
      page.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
        if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
      });

      await signInPortal(page, seeded.email);

      await smokeRoutes(["/notes", `/notes/${seeded.noteId}`], {
        page,
        screenshotDir,
        checkSidewaysScroll: true,
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/notes/${seeded.noteId}`, { waitUntil: "networkidle" });
      await applyTheme(page, "light");

      await expect(page.getByText("Backlinks (1)")).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Retrieval Practice Notes" }),
      ).toBeVisible();

      const editor = page.getByRole("textbox", { name: "Note body" });
      await editor.click();
      await editor.press("ControlOrMeta+a");
      await editor.press("ArrowRight");
      await editor.pressSequentially(" See @Spaced");
      await expect(
        editor.locator(
          `a[href="almetia://document/${seeded.documentId}?rel=supports"]`,
        ),
      ).toHaveText("Spaced Memory and Commonplace Reading");
      const mentionOption = page.getByRole("option", {
        name: /Spaced Memory and Commonplace Reading.*Document$/i,
      });
      await expect(mentionOption).toBeVisible();
      await mentionOption.click();

      await expect(
        editor.locator(`a[href="almetia://document/${seeded.documentId}"]`),
      ).toHaveText("Spaced Memory and Commonplace Reading");

      await expect(
        page.getByRole("switch", { name: "Live Markdown preview" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Raw Markdown" }).click();
      await expect(
        page.getByRole("textbox", { name: "Note body" }),
      ).toHaveValue(
        new RegExp(
          `\\[Spaced Memory and Commonplace Reading\\]\\(almetia://document/${seeded.documentId}\\)`,
        ),
      );
      await page.getByRole("button", { name: "Rich editor" }).click();

      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        for (const vp of [
          { width: 1440, height: 900 },
          { width: 375, height: 812 },
        ] as const) {
          const violations = await applyViewportAndCheck(page, {
            viewport: vp,
            screenshotPath:
              screenshotDir !== undefined
                ? join(
                    screenshotDir,
                    `b15-note-editor-${theme}-${vp.width}.png`,
                  )
                : undefined,
          });
          expect(violations).toEqual([]);
          if (vp.width <= 375) {
            const overflow = await page.evaluate(
              () =>
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            );
            expect(overflow).toBeLessThanOrEqual(1);
          }
        }
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await applyTheme(page, "light");
      await page.getByRole("button", { name: "Save Offline Draft" }).click();
      await expect(page.getByText("Offline draft queued")).toBeVisible();

      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByText("Offline draft queued")).toBeVisible();
      await expect(
        page
          .getByRole("textbox", { name: "Note body" })
          .locator(`a[href="almetia://document/${seeded.documentId}"]`),
      ).toHaveText("Spaced Memory and Commonplace Reading");

      await page.getByRole("button", { name: "Sync Queued Drafts" }).click();
      await expect(page.getByText("Offline draft queued")).toBeHidden();

      expect(trpcRequests.some((p) => p.includes("/trpc/sync.push"))).toBe(
        true,
      );
      expect(v1Requests).toEqual([]);
    },
  );
});
