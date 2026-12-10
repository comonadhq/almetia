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

  smokeTest(
    "mouse-drag selection on multi-paragraph prose keeps prose vertically stationary and saves exact dragged anchor text [criterion:BUG-157-2] [control:b09-reader-drag-no-shift]",
    async ({ page, seeded }) => {
      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/documents/${seeded.documentId}`, {
        waitUntil: "networkidle",
      });

      const prose = page.locator('[data-slot="reader-prose"]');
      await expect(prose).toBeVisible();
      await expect(
        prose.locator('[data-reader-block-id="block-1"]'),
      ).toBeVisible();
      await expect(
        prose.locator('[data-reader-block-id="block-2"]'),
      ).toBeVisible();

      const targetPhrase = "shifts offsets forward";
      const geometry = await page.evaluate((phrase) => {
        const proseEl = document.querySelector('[data-slot="reader-prose"]');
        const block1 = proseEl?.querySelector(
          '[data-reader-block-id="block-1"]',
        );
        const block2 = proseEl?.querySelector(
          '[data-reader-block-id="block-2"]',
        );
        if (
          !(proseEl instanceof HTMLElement) ||
          !(block1 instanceof HTMLElement) ||
          !(block2 instanceof HTMLElement)
        ) {
          return null;
        }

        const firstTextNode = (el: HTMLElement): Text | null => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const node = walker.nextNode();
          return node instanceof Text ? node : null;
        };

        const b1Text = firstTextNode(block1);
        const b2Text = firstTextNode(block2);
        if (b1Text === null || b2Text === null) return null;

        const phraseStart = b1Text.data.indexOf(phrase);
        if (phraseStart < 0) return null;
        const phraseEnd = phraseStart + phrase.length;

        const charPoint = (
          node: Text,
          index: number,
          edge: "left" | "right",
        ) => {
          const r = document.createRange();
          r.setStart(node, index);
          r.setEnd(node, index + 1);
          const rect = r.getBoundingClientRect();
          return {
            x: edge === "left" ? rect.left + 1 : rect.right - 1,
            y: rect.top + rect.height / 2,
          };
        };

        const startPt = charPoint(b1Text, phraseStart, "left");
        const endPt = charPoint(b1Text, phraseEnd - 1, "right");

        const crossStartIdx = b1Text.data.indexOf("preserving calm memory.");
        const crossEndPhrase = "Clear visual contrast";
        const crossEndIdx = b2Text.data.indexOf(crossEndPhrase);
        if (crossStartIdx < 0 || crossEndIdx < 0) return null;

        const crossStartPt = charPoint(b1Text, crossStartIdx, "left");
        const crossEndPt = charPoint(
          b2Text,
          crossEndIdx + crossEndPhrase.length - 1,
          "right",
        );

        return {
          proseTopBefore: proseEl.getBoundingClientRect().top,
          startPt,
          midPt: { x: (startPt.x + endPt.x) / 2, y: startPt.y },
          endPt,
          crossStartPt,
          crossEndPt,
        };
      }, targetPhrase);

      expect(geometry).not.toBeNull();
      if (geometry === null) return;

      const readProseTop = () =>
        page.evaluate(() => {
          const proseEl = document.querySelector('[data-slot="reader-prose"]');
          return proseEl instanceof HTMLElement
            ? proseEl.getBoundingClientRect().top
            : Number.NaN;
        });

      const selectionPopover = page.locator(
        '[data-slot="selection-highlight-popover"]',
      );

      await page.mouse.move(geometry.startPt.x, geometry.startPt.y);
      await page.mouse.down();
      await page.mouse.move(geometry.midPt.x, geometry.midPt.y, { steps: 6 });

      const proseTopMid = await readProseTop();
      expect(
        Math.abs(proseTopMid - geometry.proseTopBefore),
      ).toBeLessThanOrEqual(0.5);
      await expect(selectionPopover).toBeHidden();

      await page.mouse.move(geometry.endPt.x, geometry.endPt.y, { steps: 6 });
      await page.keyboard.down("Shift");
      await page.keyboard.up("Shift");
      const proseTopBeforeUp = await readProseTop();
      expect(
        Math.abs(proseTopBeforeUp - geometry.proseTopBefore),
      ).toBeLessThanOrEqual(0.5);
      await expect(selectionPopover).toBeHidden();

      await page.mouse.up();
      await expect(selectionPopover).toBeVisible();

      const proseTopAfter = await readProseTop();
      expect(
        Math.abs(proseTopAfter - geometry.proseTopBefore),
      ).toBeLessThanOrEqual(0.5);
      await expect(selectionPopover.locator("blockquote")).toHaveText(
        targetPhrase,
      );

      const createResponsePromise = page.waitForResponse(
        (response) =>
          response.url().includes("/trpc/highlights.create") &&
          response.request().method() === "POST",
      );

      await page.getByRole("button", { name: "Highlight selection" }).click();
      const createResponse = await createResponsePromise;
      expect(createResponse.ok()).toBe(true);
      await expect(selectionPopover).toBeHidden();
      await expect(page.getByText("Highlights (3)")).toBeVisible();
      const savedPayload: unknown = createResponse.request().postDataJSON();
      expect(JSON.stringify(savedPayload)).toContain(
        `"exact":"${targetPhrase}"`,
      );

      const proseTopBeforeMulti = await readProseTop();
      await page.mouse.move(geometry.crossStartPt.x, geometry.crossStartPt.y);
      await page.mouse.down();
      await page.mouse.move(geometry.crossEndPt.x, geometry.crossEndPt.y, {
        steps: 8,
      });
      const proseTopMidMulti = await readProseTop();
      expect(
        Math.abs(proseTopMidMulti - proseTopBeforeMulti),
      ).toBeLessThanOrEqual(0.5);
      await expect(selectionPopover).toBeHidden();

      await page.mouse.up();
      await expect(selectionPopover).toBeVisible();
      const proseTopAfterMulti = await readProseTop();
      expect(
        Math.abs(proseTopAfterMulti - proseTopBeforeMulti),
      ).toBeLessThanOrEqual(0.5);
      await expect(selectionPopover.locator("blockquote")).toContainText(
        "preserving calm memory.",
      );
      await expect(selectionPopover.locator("blockquote")).toContainText(
        "Clear visual contrast",
      );

      await page.getByRole("button", { name: "Dismiss selection" }).click();
      await expect(selectionPopover).toBeHidden();
      await page.keyboard.down("Shift");
      await page.keyboard.up("Shift");
      await expect(selectionPopover).toBeHidden();
    },
  );
});
