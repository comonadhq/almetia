import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  applyTheme,
  applyViewportAndCheck,
  runSeriousAxeCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: web reader", () => {
  smokeTest(
    "seeded user uses Web Reader preferences, Find bar, selection-to-Highlight popover, and re-anchor badges with 0 axe errors and 0 /v1 calls [criterion:B09-AXE-1] [control:b09-ui-smoke]",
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

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/documents/${seeded.documentId}`, {
        waitUntil: "networkidle",
      });

      await expect(
        page.getByText("Re-anchored", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Unanchored", { exact: true })).toBeVisible();

      const leftBorderWidth = await page.evaluate(() => {
        const quote = document.querySelector("aside blockquote");
        if (quote === null) return "missing";
        return window.getComputedStyle(quote).borderLeftWidth;
      });
      expect(leftBorderWidth).toBe("0px");

      await page.getByRole("button", { name: "Reading appearance" }).click();
      await expect(
        page.getByRole("heading", { name: "Reading appearance" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Sans" }).click();
      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        if (screenshotDir !== undefined) {
          await page.screenshot({
            path: join(screenshotDir, `b09-reader-prefs-${theme}-1440.png`),
            fullPage: true,
          });
        }
        expect(await runSeriousAxeCheck(page)).toEqual([]);
      }
      await applyTheme(page, "light");
      await page.keyboard.press("Escape");

      await page.reload({ waitUntil: "networkidle" });
      const persistedFont = await page.evaluate(() =>
        window.localStorage.getItem("almetia-reader-font"),
      );
      expect(persistedFont).toBe("sans");

      await page.getByRole("button", { name: "Find in Document" }).click();
      const findInput = page.getByRole("textbox", {
        name: "Search passage text",
      });
      await findInput.fill("memory");
      await expect(page.getByText("1 / 4")).toBeVisible();
      await page.getByRole("button", { name: "Next match" }).click();
      await expect(page.getByText("2 / 4")).toBeVisible();

      await page.evaluate(() => {
        const block = document.querySelector(
          '[data-slot="reader-prose"] [data-reader-block-id="block-4"]',
        );
        if (!(block instanceof HTMLElement)) return;
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        const firstText = walker.nextNode();
        if (!(firstText instanceof Text)) return;
        const range = document.createRange();
        range.setStart(firstText, 0);
        range.setEnd(firstText, Math.min(28, firstText.data.length));
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });

      const selectionPopover = page.locator(
        '[data-slot="selection-highlight-popover"]',
      );
      await expect(selectionPopover).toBeVisible();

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
                    `b09-reader-active-${theme}-${vp.width}.png`,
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
            const toolbarOverlap = await page.evaluate(() => {
              const progress = document.querySelector('[data-slot="progress"]');
              const toolbar = document.querySelector(
                '[aria-label="Reader controls"]',
              );
              if (progress === null || toolbar === null) return "missing";
              const pr = progress.getBoundingClientRect();
              const tr = toolbar.getBoundingClientRect();
              const verticallyDisjoint =
                pr.bottom <= tr.top + 1 || tr.bottom <= pr.top + 1;
              const horizontallyDisjoint = pr.right <= tr.left + 1;
              return verticallyDisjoint || horizontallyDisjoint
                ? "ok"
                : `overlap(progressRight=${pr.right},toolbarLeft=${tr.left})`;
            });
            expect(toolbarOverlap).toBe("ok");
          }
        }
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("button", { name: "Highlight selection" }).click();
      await expect(selectionPopover).toBeHidden();
      await expect(page.getByText("Highlights (3)")).toBeVisible();

      expect(trpcRequests.length).toBeGreaterThan(0);
      expect(v1Requests).toEqual([]);
    },
  );
});
