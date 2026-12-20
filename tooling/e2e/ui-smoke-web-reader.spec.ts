import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { API_SCOPES, toProgressPercent } from "@almetia/schemas";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import {
  API_BASE_URL,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
  VerifyTokenResponseSchema,
  applyTheme,
  applyViewportAndCheck,
  generateMagicLinkHash,
  runSeriousAxeCheck,
  seedLongReaderDocument,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

async function openReaderAction(page: Page, name: string) {
  await page.getByRole("button", { name: "More document actions" }).click();
  await page.getByRole("menuitem", { name }).click();
}

smokeTest.describe("Almetia UI axe smoke: web reader", () => {
  smokeTest(
    "a linked Highlight takes focus without moving the saved place [control:agent-passage-browser]",
    async ({ page, seeded }) => {
      const { documentId } = await seedLongReaderDocument(seeded.documentId);
      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 375, height: 812 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const path = `/documents/${documentId}`;
      await page.goto(path, { waitUntil: "networkidle" });
      let writes = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("/trpc/documents.updateProgress")
        )
          writes++;
      });
      const save = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("/trpc/documents.updateProgress") &&
          response.ok(),
      );
      await page
        .locator('[data-reader-block-id="block-12"]')
        .evaluate((node) => node.scrollIntoView({ block: "center" }));
      await save;
      const progress = page.getByRole("progressbar", {
        name: "Reading progress",
      });
      const progressLabel = z.string().regex(/^\d+% current, \d+% saved$/);
      const position = progressLabel.parse(
        await progress.getAttribute("aria-valuetext"),
      );
      await page.getByRole("button", { name: "Find in Document" }).click();
      await page
        .getByRole("textbox", { name: "Search passage text" })
        .fill("anchorneedle");
      const match = page.locator('[data-find-match-index="0"]');
      await expect(match).toBeInViewport();
      await match.evaluate((node) => {
        const selection = window.getSelection();
        selection?.selectAllChildren(node);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      await page.getByRole("button", { name: "Highlight selection" }).click();
      const mark = page.locator("mark[data-highlight-id]");
      await expect(mark).toHaveText("anchorneedle");
      const id = z.uuid().parse(await mark.getAttribute("data-highlight-id"));
      const target = `${path}?highlight=${id}`;
      for (const entry of ["citation", "saved Highlight"]) {
        if (entry === "citation") {
          await page.goto(target, { waitUntil: "networkidle" });
        } else {
          await page.goto(`/highlights/${id}`, { waitUntil: "networkidle" });
          await expect(page.getByRole("blockquote")).toHaveText("anchorneedle");
          await page.locator(`a[href="${target}"]`).click();
        }
        await expect(mark).toBeInViewport();
        await expect(mark).toHaveText("anchorneedle");
        await expect(
          page.locator("[data-reader-block-id]:focus"),
        ).toContainText("anchorneedle");
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(
          page.locator('[data-reader-marker="saved"]'),
        ).toBeVisible();
        const located = progressLabel.parse(
          await progress.getAttribute("aria-valuetext"),
        );
        expect(located).not.toBe(position);
        expect(located.split(", ")[1]).toBe(position.split(", ")[1]);
        expect(await runSeriousAxeCheck(page)).toEqual([]);
        expect(writes).toBe(1);
        await page.getByRole("button", { name: /Reading position/ }).click();
        await page.getByRole("button", { name: /^Return to \d+%$/ }).click();
        await expect(mark).not.toBeInViewport();
        await expect(progress).toHaveAttribute("aria-valuetext", position);
        expect(writes).toBe(1);
      }
    },
  );

  smokeTest(
    "a reader can inspect a proposed grade source, return and dismiss it [control:agent-pending-source-browser]",
    async ({ page, seeded }) => {
      const verify = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_ANON_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "magiclink",
          token_hash: await generateMagicLinkHash(seeded.email),
        }),
      });
      const owner = VerifyTokenResponseSchema.parse(await verify.json());
      async function post(
        path: string,
        body: unknown,
        token = owner.access_token,
      ): Promise<unknown> {
        const response = await fetch(`${API_BASE_URL}/v1/${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        expect(response.ok, path).toBe(true);
        return response.json();
      }
      const front = "What can you keep in a commonplace book?";
      const { card } = z.object({ card: z.object({ id: z.uuid() }) }).parse(
        await post("recall/cards", {
          subject: {
            kind: "highlight",
            highlightId: seeded.standaloneHighlightId,
          },
          mode: "qa",
          front,
          back: "Fleeting passages.",
        }),
      );
      const { token, rawToken } = z
        .object({ token: z.object({ id: z.uuid() }), rawToken: z.string() })
        .parse(
          await post("space/tokens", {
            name: "Reading partner",
            scopes: API_SCOPES,
          }),
        );
      await post("grants", {
        label: "Reading partner",
        projectIds: [seeded.projectId],
        operations: ["recall:write"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: token.id },
      });
      const answer = "Lines from my books.";
      await post(
        "review/events",
        {
          events: [
            {
              mode: "recall",
              clientEventId: crypto.randomUUID(),
              cardId: card.id,
              rating: 2,
              reviewedAt: new Date().toISOString(),
              evidence: {
                prompt: front,
                userResponse: answer,
                rationale: "The answer omits synthesis.",
                confidence: "unclear",
              },
            },
          ],
        },
        rawToken,
      );

      await signInPortal(page, seeded.email);
      let resolutions = 0;
      page.context().on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("/trpc/review.resolvePendingAgentReview")
        )
          resolutions++;
      });
      await page.goto("/review", { waitUntil: "networkidle" });
      const source = page.getByRole("link", {
        name: /Open source for What can you keep/,
      });
      const opened = page.waitForEvent("popup");
      await source.press("Enter");
      const passage = await opened;
      await expect(passage.getByRole("blockquote")).toHaveText(
        "A commonplace book turns fleeting passages into durable synthesis.",
      );
      await expect(
        passage.getByText("Seneca · Letters from a Stoic"),
      ).toBeVisible();
      await expect(
        passage.getByText("Verified", { exact: true }),
      ).toBeVisible();
      await expect(passage.getByRole("dialog")).toHaveCount(0);
      expect(await runSeriousAxeCheck(passage)).toEqual([]);
      await passage.close();
      await expect(source).toBeFocused();
      await expect(page.getByText(answer)).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Adjust rating to 4 Easy" }),
      ).toBeEnabled();
      expect(resolutions).toBe(0);
      await page
        .getByRole("button", {
          name: "Dismiss pending grade from Reading partner",
        })
        .click();
      await expect(source).toHaveCount(0);
      expect(resolutions).toBe(1);
    },
  );

  smokeTest(
    "Reader returns to the filtered result, the revealed card and the previous queue [criterion:READ-RETURN] [control:reader-return]",
    async ({ page, seeded }) => {
      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 375, height: 685 });
      await page.goto("/search?q=Commonplace", { waitUntil: "networkidle" });
      const type = page.getByRole("button", { name: "Documents", exact: true });
      await type.click();
      const source = page.locator(`a[data-reader-row="${seeded.documentId}"]`);
      await expect(source).toBeVisible();
      await source.scrollIntoViewIfNeeded();
      const y = await source.evaluate(
        (link) => link.getBoundingClientRect().top,
      );
      await source.click();
      await page.getByRole("link", { name: "Back to results" }).click();
      await expect(
        page.getByRole("textbox", { name: "Search query" }),
      ).toHaveValue("Commonplace");
      await expect(type).toHaveAttribute("aria-pressed", "true");
      await expect(source).toBeFocused();
      await expect
        .poll(async () =>
          Math.abs(
            (await source.evaluate(
              (link) => link.getBoundingClientRect().top,
            )) - y,
          ),
        )
        .toBeLessThanOrEqual(1);

      await page.goto("/review", { waitUntil: "networkidle" });
      const recall = page.getByRole("tab", { name: /Recall/i });
      await recall.click();
      await page.getByRole("button", { name: "Reveal Answer" }).click();
      const grade = page.getByRole("button", { name: /Good/i });
      await expect(grade).toBeVisible();
      await source.click();
      await page.getByRole("link", { name: "Back to Review" }).click();
      await expect(recall).toHaveAttribute("aria-selected", "true");
      await expect(source).toBeFocused();
      await expect(grade).toBeVisible();
      await grade.click();
      await expect(grade).toBeHidden();

      await page.goto("/inbox", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await expect(source).toHaveCount(0);
      const later = page.getByRole("tab", { name: "Later" });
      await later.click();
      await source.click();
      await page.getByRole("button", { name: "Mark as read" }).click();
      await expect(page.getByText("Moved to Archive")).toBeVisible();
      await page.getByRole("link", { name: "Back to Inbox" }).click();
      await expect(later).toHaveAttribute("aria-selected", "true");
      await expect(page.getByText("No Documents in Later")).toBeVisible();
      await expect(later).toBeFocused();
      await expect(source).toHaveCount(0);
    },
  );

  smokeTest(
    "a selection near the bottom remains visible across details and Escape [control:reader-selection-space] [criterion:READ-CONTEXT]",
    async ({ page, seeded }) => {
      const { documentId } = await seedLongReaderDocument(seeded.documentId);
      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 375, height: 685 });
      await page.goto(`/documents/${documentId}`, { waitUntil: "networkidle" });
      const block = page.locator('[data-reader-block-id="block-12"]');
      await block.evaluate((node) => node.scrollIntoView({ block: "end" }));
      const selected = await block.evaluate((node) => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const text = walker.nextNode();
        if (!(text instanceof Text))
          throw new Error("Expected selectable text");
        const range = new Range();
        range.setStart(text, Math.max(0, text.length - 20));
        range.setEnd(text, text.length);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        return {
          text: range.toString(),
          top: range.getBoundingClientRect().top,
          blockTop: node.getBoundingClientRect().top,
        };
      });
      const popover = page.locator('[data-slot="selection-highlight-popover"]');
      await expect(popover.locator("blockquote")).toHaveText(selected.text);
      expect(
        await popover.evaluate((el) => el.getBoundingClientRect().bottom),
      ).toBeLessThan(selected.top);
      const note = page.getByRole("textbox", { name: "Selection note" });
      await note.fill("For tomorrow");
      await openReaderAction(page, "Highlights and details");
      await expect(
        page.getByRole("dialog", { name: "Document inspector" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(note).toHaveValue("For tomorrow");
      await expect(popover.locator("blockquote")).toHaveText(selected.text);
      expect(
        Math.abs(
          (await block.evaluate((node) => node.getBoundingClientRect().top)) -
            selected.blockTop,
        ),
      ).toBeLessThanOrEqual(1);
      await note.focus();
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await expect(block).toBeFocused();
    },
  );

  smokeTest(
    "one centred column, no sidebars, one row and safe archive [control:reader-focus] [control:reader-context] [criterion:READ-FOCUS] [criterion:READ-CONTEXT]",
    async ({ page, seeded }) => {
      const dir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
      const { documentId } = await seedLongReaderDocument(seeded.documentId);
      await signInPortal(page, seeded.email);
      await page.goto(`/documents/${documentId}`, { waitUntil: "networkidle" });
      const dock = page.locator('[data-slot="reader-sticky-dock"]');
      const prose = page.locator('[data-slot="reader-prose"]');
      const finish = page.getByRole("button", { name: "Mark as read" });
      await expect(finish).toBeVisible();
      await expect(
        page.getByRole("heading", {
          name: "Deep Reading Systems and Dual Progress Craft",
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(page.getByRole("navigation")).toHaveCount(0);
      await expect(
        page.getByRole("link", { name: "Back to Library" }),
      ).toHaveAttribute("href", "/library");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator('[data-reader-marker="saved"]')).toHaveCount(0);
      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        for (const width of [375, 768, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(
            page.getByRole("button", { name: "Reading appearance" }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Find in Document" }),
          ).toBeVisible();
          expect(
            await dock.evaluate((el) => el.getBoundingClientRect().height),
          ).toBeLessThanOrEqual(56);
          expect(
            await dock
              .locator('[data-slot="progress-track"]')
              .evaluate((el) => el.getBoundingClientRect().height),
          ).toBe(2);
          const geometry = await prose.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return {
              offset: Math.abs(
                rect.left +
                  rect.width / 2 -
                  document.documentElement.clientWidth / 2,
              ),
              overflow:
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            };
          });
          expect(geometry.offset).toBeLessThanOrEqual(1);
          expect(geometry.overflow).toBe(0);
          const bounds = await dock.evaluate((el) =>
            Array.from(el.querySelectorAll("a,button"), (node) => {
              const { top, bottom, left, right, width, height } =
                node.getBoundingClientRect();
              return { top, bottom, left, right, width, height };
            }).filter((box) => box.width > 0),
          );
          expect(bounds).toHaveLength(6);
          for (const [index, box] of bounds.entries()) {
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.width).toBeGreaterThanOrEqual(44);
            expect(box.left).toBeGreaterThanOrEqual(
              bounds[index - 1]?.right ?? 0,
            );
            expect(box.right).toBeLessThanOrEqual(width);
            expect(box.bottom).toBeLessThanOrEqual(56);
          }
          if (dir) {
            mkdirSync(dir, { recursive: true });
            await page.screenshot({
              path: join(dir, `reader-${theme}-${width}.png`),
            });
          }
          expect(await runSeriousAxeCheck(page)).toEqual([]);
        }
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 320, height: 720 });
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBe(0);
      await expect(
        page.getByRole("button", { name: "Find in Document" }),
      ).toBeHidden();
      await openReaderAction(page, "Reading appearance");
      await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("button", { name: "More document actions" }),
      ).toBeFocused();
      await openReaderAction(page, "Find in Document");
      await expect(
        page.getByRole("textbox", { name: "Search passage text" }),
      ).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("button", { name: "More document actions" }),
      ).toBeFocused();
      await page.setViewportSize({ width: 375, height: 812 });
      await openReaderAction(page, "Move to Later");
      await expect(page.getByText("Moved to Later")).toBeVisible();
      await finish.click();
      await expect(page.getByText("Moved to Archive")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Read", exact: true }),
      ).toBeVisible();
      const firstBlock = prose.locator("[data-reader-block-id]").first();
      await firstBlock.evaluate((node) => {
        const range = new Range();
        range.selectNodeContents(node);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      const editor = page.locator('[data-slot="selection-highlight-popover"]');
      await expect(editor).toBeVisible();
      const overlap = await page
        .getByRole("button", { name: "Undo" })
        .evaluate((button) => {
          const draft = document.querySelector(
            '[data-slot="selection-highlight-popover"]',
          );
          if (!draft) throw new Error("Missing selection editor");
          const a = button.getBoundingClientRect();
          const b = draft.getBoundingClientRect();
          return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        });
      expect(overlap).toBeLessThanOrEqual(0);
      await page.getByRole("button", { name: "Dismiss selection" }).click();
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(page.getByText("Moved to Later")).toBeVisible();
      await openReaderAction(page, "Keep in Second Brain");
      await expect(page.getByText("Kept in Second Brain")).toBeVisible();
      await openReaderAction(page, "Remove from Second Brain");
      await expect(page.getByText("Removed from Second Brain")).toBeVisible();
      await expect(finish).toBeVisible();
    },
  );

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

      await openReaderAction(page, "Highlights and details");
      await expect(
        page.getByText("Re-anchored", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Unanchored", { exact: true })).toBeVisible();

      const leftBorderWidth = await page.evaluate(() => {
        const quote = document.querySelector('[role="dialog"] blockquote');
        if (quote === null) return "missing";
        return window.getComputedStyle(quote).borderLeftWidth;
      });
      expect(leftBorderWidth).toBe("0px");
      await page.keyboard.press("Escape");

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
      await page.getByRole("button", { name: "Close find" }).click();
      await openReaderAction(page, "Highlights and details");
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

      await page.keyboard.press("Escape");
      await expect(selectionPopover).toBeHidden();
      expect(
        await page.evaluate(() => window.getSelection()?.isCollapsed),
      ).toBe(true);
      await page.mouse.move(geometry.startPt.x, geometry.startPt.y);
      await page.mouse.down();
      await page.mouse.move(geometry.endPt.x, geometry.endPt.y, { steps: 8 });
      await page.mouse.up();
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
      await openReaderAction(page, "Highlights and details");
      await expect(page.getByText("Highlights (3)")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("dialog", { name: "Document inspector" }),
      ).toBeHidden();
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

  smokeTest(
    "pinned Reader controls and dual progress markers preserve place on upward scroll, appearance reflow, Find jump, and reload across 1440 px and 375 px light and dark themes [criterion:UI-MOBILE-1] [criterion:UI-A11Y-1] [criterion:TYPO-ANCHOR-1] [criterion:PROG-JUMP-1] [control:reader-pinned-controls-e2e]",
    async ({ page, seeded }) => {
      const screenshotDir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
      if (screenshotDir !== undefined) {
        mkdirSync(screenshotDir, { recursive: true });
      }

      const longDoc = await seedLongReaderDocument(
        seeded.documentId,
        seeded.projectId,
      );
      const progressWrites: number[] = [];
      page.on("request", (req) => {
        if (
          req.url().includes("/trpc/documents.updateProgress") &&
          req.method() === "POST"
        ) {
          const raw = req.postData();
          if (raw !== null) {
            const match = /"readingProgress":([0-9.]+)/.exec(raw);
            if (match?.[1] !== undefined) {
              progressWrites.push(Number(match[1]));
            }
          }
        }
      });

      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/documents/${longDoc.documentId}`, {
        waitUntil: "networkidle",
      });

      const dock = page.locator('[data-slot="reader-sticky-dock"]');
      await expect(dock).toBeVisible();

      const savePromise = page.waitForResponse(
        (res) =>
          res.url().includes("/trpc/documents.updateProgress") &&
          res.request().method() === "POST" &&
          res.ok(),
      );

      await page.evaluate(() => {
        const prose = document.querySelector('[data-slot="reader-prose"]');
        if (!(prose instanceof HTMLElement)) return;
        const rect = prose.getBoundingClientRect();
        const scrollable = Math.max(1, rect.height - window.innerHeight);
        const top = Math.round(rect.top + window.scrollY + scrollable * 0.6);
        window.scrollTo({ top, behavior: "auto" });
      });
      await savePromise;
      expect(progressWrites.length).toBeGreaterThanOrEqual(1);
      const savedAfterDown = progressWrites.at(-1) ?? 0;
      expect(savedAfterDown).toBeGreaterThan(0.5);

      const writesBeforeUp = progressWrites.length;
      await page.evaluate(() => {
        const prose = document.querySelector('[data-slot="reader-prose"]');
        if (!(prose instanceof HTMLElement)) return;
        const rect = prose.getBoundingClientRect();
        const scrollable = Math.max(1, rect.height - window.innerHeight);
        const top = Math.round(rect.top + window.scrollY + scrollable * 0.15);
        window.scrollTo({ top, behavior: "auto" });
      });

      const returnButton = page.getByRole("button", {
        name: /Return to \d+% saved reading position/,
      });
      const setHereButton = page.getByRole("button", {
        name: /Set here \(\d+% saved reading position\)/,
      });
      const currentMarker = page.locator('[data-reader-marker="current"]');
      const savedMarker = page.locator('[data-reader-marker="saved"]');

      await expect(returnButton).toBeVisible();
      await expect(setHereButton).toBeHidden();
      await expect(currentMarker).toBeVisible();
      await expect(savedMarker).toBeVisible();

      await page.waitForTimeout(550);
      expect(progressWrites.length).toBe(writesBeforeUp);

      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        for (const vp of [
          { width: 1440, height: 900 },
          { width: 375, height: 812 },
        ] as const) {
          await page.setViewportSize(vp);
          await page.evaluate(async () => {
            const prose = document.querySelector('[data-slot="reader-prose"]');
            if (prose instanceof HTMLElement) {
              const rect = prose.getBoundingClientRect();
              const scrollable = Math.max(1, rect.height - window.innerHeight);
              const top = Math.round(
                rect.top + window.scrollY + scrollable * 0.15,
              );
              window.scrollTo({ top, behavior: "auto" });
            }
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            );
          });

          await expect(savedMarker).toBeVisible();
          const metrics = await page.evaluate(() => {
            const dockEl = document.querySelector(
              '[data-slot="reader-sticky-dock"]',
            );
            const progressEl = document.querySelector('[data-slot="progress"]');
            const toolbarEl = document.querySelector(
              '[aria-label="Reader controls"]',
            );
            const trackEl = document.querySelector(
              '[data-slot="progress-track"]',
            );
            const pinEl = document.querySelector(
              '[data-reader-marker="saved"]',
            );
            if (
              !(dockEl instanceof HTMLElement) ||
              !(progressEl instanceof HTMLElement) ||
              !(toolbarEl instanceof HTMLElement) ||
              !(trackEl instanceof HTMLElement) ||
              !(pinEl instanceof HTMLElement)
            ) {
              return null;
            }
            const dr = dockEl.getBoundingClientRect();
            const pr = progressEl.getBoundingClientRect();
            const tr = toolbarEl.getBoundingClientRect();
            const trackRect = trackEl.getBoundingClientRect();
            const pinRect = pinEl.getBoundingClientRect();
            return {
              scrollY: window.scrollY,
              overflow:
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
              dockTop: dr.top,
              dockBottom: dr.bottom,
              disjoint:
                pr.bottom <= tr.top + 1 ||
                tr.bottom <= pr.top + 1 ||
                pr.right <= tr.left + 1,
              pinInsideTrack:
                pinRect.left >= trackRect.left - 2 &&
                pinRect.right <= trackRect.right + 2,
            };
          });
          expect(metrics).not.toBeNull();
          if (metrics !== null) {
            expect(metrics.scrollY).toBeGreaterThan(200);
            expect(metrics.overflow).toBeLessThanOrEqual(1);
            expect(metrics.dockTop).toBeGreaterThanOrEqual(-1);
            expect(metrics.dockTop).toBeLessThanOrEqual(16);
            expect(metrics.disjoint).toBe(true);
            expect(metrics.pinInsideTrack).toBe(true);
          }

          if (screenshotDir !== undefined) {
            await page.screenshot({
              path: join(
                screenshotDir,
                `reader-182-diverged-${theme}-${vp.width}.png`,
              ),
              fullPage: false,
            });
          }
          expect(await runSeriousAxeCheck(page)).toEqual([]);
        }
      }

      await applyTheme(page, "light");
      await page.setViewportSize({ width: 1440, height: 900 });
      const position = page.getByRole("button", { name: /Reading position/ });
      await position.click();
      await page.getByRole("button", { name: /^Return to \d+%$/ }).click();
      await expect(returnButton).toBeHidden();
      const scrollAfterReturn = await page.evaluate(() => window.scrollY);
      expect(scrollAfterReturn).toBeGreaterThan(1500);

      const anchorBeforeReflow = await page.evaluate(() => {
        const dockEl = document.querySelector(
          '[data-slot="reader-sticky-dock"]',
        );
        const dockBottom = Math.ceil(
          dockEl?.getBoundingClientRect().bottom ?? 0,
        );
        const blocks = document.querySelectorAll(
          '[data-slot="reader-prose"] [data-reader-block-id]',
        );
        for (const node of blocks) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.bottom > dockBottom + 1) {
            const visibleFraction =
              rect.top < dockBottom && rect.height > 1
                ? Math.min(
                    1,
                    Math.max(0, (dockBottom - rect.top) / rect.height),
                  )
                : 0;
            return {
              blockId: node.getAttribute("data-reader-block-id"),
              targetY: visibleFraction > 0 ? dockBottom : rect.top,
              visibleFraction,
            };
          }
        }
        return null;
      });
      expect(anchorBeforeReflow?.blockId).toBeTruthy();

      const writesBeforeTypo = progressWrites.length;
      await page.getByRole("button", { name: "Reading appearance" }).click();
      await page.getByRole("button", { name: "Sans" }).click();
      await page.keyboard.press("Escape");

      const anchorAfterReflow = await page.evaluate((anchor) => {
        if (anchor === null || anchor.blockId === null) return null;
        const blocks = document.querySelectorAll(
          '[data-slot="reader-prose"] [data-reader-block-id]',
        );
        for (const node of blocks) {
          if (
            node instanceof HTMLElement &&
            node.getAttribute("data-reader-block-id") === anchor.blockId
          ) {
            const rect = node.getBoundingClientRect();
            return anchor.visibleFraction > 0
              ? rect.top + anchor.visibleFraction * rect.height
              : rect.top;
          }
        }
        return null;
      }, anchorBeforeReflow);

      expect(anchorAfterReflow).not.toBeNull();
      if (anchorBeforeReflow !== null && anchorAfterReflow !== null) {
        expect(
          Math.abs(anchorAfterReflow - anchorBeforeReflow.targetY),
        ).toBeLessThanOrEqual(16);
      }
      await page.waitForTimeout(550);
      expect(progressWrites.length).toBe(writesBeforeTypo);

      const writesBeforeFind = progressWrites.length;
      await page.getByRole("button", { name: "Find in Document" }).click();
      await page
        .getByRole("textbox", { name: "Search passage text" })
        .fill("anchorneedle");
      await expect(page.getByText("1 / 1")).toBeVisible();
      const findClearance = await page.evaluate(() => {
        const dockEl = document.querySelector(
          '[data-slot="reader-sticky-dock"]',
        );
        const matchEl = document.querySelector('[data-find-match-index="0"]');
        if (
          !(dockEl instanceof HTMLElement) ||
          !(matchEl instanceof HTMLElement)
        ) {
          return null;
        }
        return {
          dockBottom: dockEl.getBoundingClientRect().bottom,
          matchTop: matchEl.getBoundingClientRect().top,
        };
      });
      expect(findClearance).not.toBeNull();
      if (findClearance !== null) {
        expect(findClearance.matchTop).toBeGreaterThanOrEqual(
          findClearance.dockBottom - 1,
        );
      }
      await page.waitForTimeout(550);
      expect(progressWrites.length).toBe(writesBeforeFind);
      await page.getByRole("button", { name: "Close find" }).click();

      const writesBeforeDetails = progressWrites.length;
      const prose = page.locator('[data-slot="reader-prose"]');
      const top = await prose.evaluate(
        (node) => node.getBoundingClientRect().top,
      );
      await openReaderAction(page, "Highlights and details");
      const details = page.getByRole("dialog", { name: "Document inspector" });
      await expect(details).toBeVisible();
      expect(await runSeriousAxeCheck(page)).toEqual([]);
      expect(
        Math.abs(
          (await prose.evaluate((node) => node.getBoundingClientRect().top)) -
            top,
        ),
      ).toBeLessThanOrEqual(1);
      await page.keyboard.press("Escape");
      await expect(details).toBeHidden();
      await expect(
        page.getByRole("button", { name: "More document actions" }),
      ).toBeFocused();
      expect(
        Math.abs(
          (await prose.evaluate((node) => node.getBoundingClientRect().top)) -
            top,
        ),
      ).toBeLessThanOrEqual(1);
      expect(progressWrites.length).toBe(writesBeforeDetails);

      await page.evaluate(() => {
        const prose = document.querySelector('[data-slot="reader-prose"]');
        if (!(prose instanceof HTMLElement)) return;
        const rect = prose.getBoundingClientRect();
        const scrollable = Math.max(1, rect.height - window.innerHeight);
        const top = Math.round(rect.top + window.scrollY + scrollable * 0.2);
        window.scrollTo({ top, behavior: "auto" });
      });
      await position.click();
      await expect(setHereButton).toBeVisible();
      const topBlockIndexBeforeReload = await page.evaluate(() => {
        const dockEl = document.querySelector(
          '[data-slot="reader-sticky-dock"]',
        );
        const dockBottom =
          dockEl instanceof HTMLElement
            ? Math.ceil(dockEl.getBoundingClientRect().bottom)
            : 12;
        const blocks = Array.from(
          document.querySelectorAll(
            '[data-slot="reader-prose"] [data-reader-block-id]',
          ),
        );
        return blocks.findIndex(
          (node) => node.getBoundingClientRect().bottom > dockBottom + 1,
        );
      });
      const explicitSavePromise = page.waitForResponse(
        (res) =>
          res.url().includes("/trpc/documents.updateProgress") &&
          res.request().method() === "POST" &&
          res.ok(),
      );
      await setHereButton.click();
      await explicitSavePromise;
      const savedExplicit = progressWrites.at(-1) ?? 1;
      expect(savedExplicit).toBeGreaterThan(0.1);
      expect(savedExplicit).toBeLessThan(0.3);
      const expectedPercent = toProgressPercent(savedExplicit);

      await page.reload({ waitUntil: "networkidle" });
      await expect(dock).toBeVisible();
      await expect(
        page.getByRole("progressbar", { name: "Reading progress" }),
      ).toHaveAttribute("aria-valuetext", new RegExp(`${expectedPercent}%`));
      if (topBlockIndexBeforeReload >= 0) {
        const topBlockIndexAfterReload = await page.evaluate(() => {
          const dockEl = document.querySelector(
            '[data-slot="reader-sticky-dock"]',
          );
          const dockBottom =
            dockEl instanceof HTMLElement
              ? Math.ceil(dockEl.getBoundingClientRect().bottom)
              : 12;
          const blocks = Array.from(
            document.querySelectorAll(
              '[data-slot="reader-prose"] [data-reader-block-id]',
            ),
          );
          return blocks.findIndex(
            (node) => node.getBoundingClientRect().bottom > dockBottom + 1,
          );
        });
        expect(
          Math.abs(topBlockIndexAfterReload - topBlockIndexBeforeReload),
        ).toBeLessThanOrEqual(2);
      }

      expect(
        await applyViewportAndCheck(page, {
          viewport: { width: 375, height: 812 },
        }),
      ).toEqual([]);
      await expect(
        page.getByRole("progressbar", { name: "Reading progress" }),
      ).toHaveAttribute(
        "aria-valuetext",
        `${expectedPercent}% current, ${expectedPercent}% saved`,
      );
      let failedMobileWrites = 0;
      await page.route("**/trpc/documents.updateProgress*", async (route) => {
        failedMobileWrites += 1;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              json: {
                message: "Service unavailable",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
        });
      });
      await page.evaluate(() => {
        window.scrollTo({
          top: document.documentElement.scrollHeight,
          behavior: "auto",
        });
      });
      await expect(returnButton).toBeVisible();
      await page.waitForTimeout(2500);
      expect(failedMobileWrites).toBe(1);
      await page.unroute("**/trpc/documents.updateProgress*");
    },
  );

  smokeTest(
    "Reader Document with a Project suggestion and Project detail Suggested from Inbox card pass axe-core with zero label-content-name-mismatch violations [criterion:BUG-187-1] [control:suggestions-label-a11y-e2e]",
    async ({ page, seeded }) => {
      const unattachedDoc = await seedLongReaderDocument(seeded.documentId);
      await signInPortal(page, seeded.email);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/documents/${unattachedDoc.documentId}`, {
        waitUntil: "networkidle",
      });
      await openReaderAction(page, "Projects");
      await expect(page.getByText("Suggested Projects")).toBeVisible();
      expect(await runSeriousAxeCheck(page)).toEqual([]);
      await expect(
        page.getByRole("button", {
          name: "Add to Project Commonplace Craft",
        }),
      ).toBeVisible();

      await page.goto(`/projects/${seeded.projectId}`, {
        waitUntil: "networkidle",
      });
      await expect(page.getByText(/Suggested from Inbox/i)).toBeVisible();
      expect(await runSeriousAxeCheck(page)).toEqual([]);
      await expect(
        page.getByRole("button", {
          name: "Add to Project Commonplace Craft: Deep Reading Systems and Dual Progress Craft",
        }),
      ).toBeVisible();
    },
  );
});
