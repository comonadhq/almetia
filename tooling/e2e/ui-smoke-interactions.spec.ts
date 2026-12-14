import { expect } from "@playwright/test";
import {
  runSeriousAxeCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: portal interactions", () => {
  smokeTest(
    "seeded user completes M2 portal interactions with zero /v1 calls",
    async ({ page, seeded }) => {
      const trpcRequests: string[] = [];
      const v1Requests: string[] = [];
      page.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
        if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
      });

      await signInPortal(page, seeded.email);

      await page.setViewportSize({ width: 375, height: 500 });
      await page.route("**/trpc/today.summary*", async (route) => {
        const response = await route.fetch();
        const payload = await response.json();
        if (
          typeof payload === "object" &&
          payload !== null &&
          "result" in payload &&
          typeof payload.result === "object" &&
          payload.result !== null &&
          "data" in payload.result &&
          typeof payload.result.data === "object" &&
          payload.result.data !== null &&
          "json" in payload.result.data &&
          typeof payload.result.data.json === "object" &&
          payload.result.data.json !== null
        ) {
          payload.result.data.json.recentHighlights = [
            {
              id: "11111111-1111-4111-8111-111111111111",
              documentId: seeded.documentId,
              sourceTitle: "National Grid Report",
              text: "In the half-hour from 09:30 GMT on Wed 25 Nov 2026, gas was Great Britain's largest source of electricity at 17.9 GW (41% of generation). Gas supplied 41% and nuclear supplied 12% of total demand across the national grid.",
              note: null,
              provenance: null,
              attributedTo: null,
              attributedWork: null,
              createdAt: "2026-12-01T10:00:00.000Z",
            },
          ];
        }
        await route.fulfill({
          response,
          contentType: "application/json",
          body: JSON.stringify(payload),
        });
      });
      await page.goto("/", { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
      await expect(
        page.getByText("In the half-hour from 09:30 GMT"),
      ).toBeVisible();

      const layoutMetrics = await page.evaluate(() => {
        const main = document.querySelector("main");
        const mainStyle = main ? getComputedStyle(main) : null;
        const quote = document.querySelector(
          'section[aria-labelledby="today-highlights-heading"] blockquote',
        );
        if (!quote) {
          return { mainOverflow: null, bleedsIntoBottomPadding: true };
        }
        const clamped = quote.querySelector("p") ?? quote;
        const clampedStyle = getComputedStyle(clamped);
        const clipBox = clamped.getBoundingClientRect();
        const clipPaddingBottom = parseFloat(clampedStyle.paddingBottom);
        const range = document.createRange();
        range.selectNodeContents(clamped);
        const bleedsIntoBottomPadding = Array.from(range.getClientRects()).some(
          (r) =>
            r.top < clipBox.bottom - 0.5 &&
            r.bottom > clipBox.bottom - clipPaddingBottom + 1,
        );
        return {
          mainOverflow: mainStyle
            ? `${mainStyle.overflowX}/${mainStyle.overflowY}`
            : null,
          bleedsIntoBottomPadding,
        };
      });
      expect(layoutMetrics.mainOverflow).toBe("visible/visible");
      expect(layoutMetrics.bleedsIntoBottomPadding).toBe(false);
      await page.unroute("**/trpc/today.summary*");

      const navTrigger = page.getByRole("button", { name: "Open navigation" });
      await expect(navTrigger).toBeVisible();
      await navTrigger.click();
      const drawer = page.getByRole("dialog", { name: "Almetia" });
      await expect(drawer).toBeVisible();
      const drawerScrollMetrics = await page.evaluate(() => {
        const scrollEl = document.querySelector('[data-slot="drawer-scroll"]');
        if (!scrollEl) return null;
        scrollEl.scrollTop = scrollEl.scrollHeight;
        return {
          overflowY: getComputedStyle(scrollEl).overflowY,
          scrollTop: scrollEl.scrollTop,
          scrollable: scrollEl.scrollHeight > scrollEl.clientHeight,
        };
      });
      expect(drawerScrollMetrics).not.toBeNull();
      expect(drawerScrollMetrics?.overflowY).toBe("auto");
      expect(drawerScrollMetrics?.scrollable).toBe(true);
      expect(drawerScrollMetrics?.scrollTop).toBeGreaterThan(0);
      const settingsBox = await drawer
        .getByRole("link", { name: "Settings" })
        .boundingBox();
      expect(settingsBox).not.toBeNull();
      if (settingsBox !== null) {
        expect(settingsBox.y + settingsBox.height).toBeLessThanOrEqual(500);
      }
      for (const navLabel of [
        "Today",
        "Inbox",
        "Library",
        "Highlights",
        "Projects",
      ]) {
        await expect(
          drawer.getByRole("link", { name: navLabel }),
        ).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      await page.setViewportSize({ width: 375, height: 812 });

      const mobilePaletteTrigger = page.getByRole("button", {
        name: "Open command palette",
      });
      await mobilePaletteTrigger.click();
      const mobilePalette = page.getByRole("dialog", {
        name: "Command palette",
      });
      await expect(mobilePalette).toBeVisible();
      const mobilePaletteBox = await mobilePalette.boundingBox();
      expect(mobilePaletteBox).not.toBeNull();
      if (mobilePaletteBox !== null) {
        const centerX = mobilePaletteBox.x + mobilePaletteBox.width / 2;
        expect(Math.abs(centerX - 375 / 2)).toBeLessThanOrEqual(2);
        expect(mobilePaletteBox.x).toBeGreaterThanOrEqual(0);
        expect(mobilePaletteBox.x + mobilePaletteBox.width).toBeLessThanOrEqual(
          375,
        );
      }
      await page.keyboard.press("Escape");
      await expect(mobilePalette).toBeHidden();

      await page.goto("/inbox", { waitUntil: "networkidle" });
      const laterButton = page.getByRole("button", { name: "Later" }).first();
      await expect(laterButton).toBeVisible();
      await laterButton.click();
      const toastNotice = page.locator("[data-slot='toast']").first();
      await expect(toastNotice).toBeVisible();
      await expect(toastNotice).toContainText("Document updated.");
      const toastBox = await toastNotice.boundingBox();
      expect(toastBox).not.toBeNull();
      if (toastBox !== null) {
        expect(toastBox.x).toBeGreaterThanOrEqual(0);
        expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(375);
      }
      const toastOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(toastOverflow).toBeLessThanOrEqual(1);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press("ControlOrMeta+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      await expect(palette).toBeVisible();
      const desktopPaletteBox = await palette.boundingBox();
      expect(desktopPaletteBox).not.toBeNull();
      if (desktopPaletteBox !== null) {
        const centerX = desktopPaletteBox.x + desktopPaletteBox.width / 2;
        expect(Math.abs(centerX - 1440 / 2)).toBeLessThanOrEqual(2);
      }
      for (const target of [
        "Today",
        "Inbox",
        "Library",
        "Highlights",
        "Projects",
        "Review",
        "Search",
        "Import",
        "Settings",
      ]) {
        await expect(palette.getByText(target, { exact: true })).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(palette).toBeHidden();

      await page.route("**/trpc/today.summary*", async (route) => {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "Simulated Today outage" }),
        });
      });
      await page.goto("/", { waitUntil: "networkidle" });
      await expect(page.getByText("Could not load Today")).toBeVisible();
      await page.unroute("**/trpc/today.summary*");
      await page.getByRole("button", { name: "Retry Today" }).click();
      await expect(
        page.getByRole("heading", { name: "Due for Review" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Recent Highlights" }),
      ).toBeVisible();
      await expect(page.getByText("Commonplace Craft")).toBeVisible();

      await page.goto("/highlights", { waitUntil: "networkidle" });
      const firstEnrolSwitch = page.getByRole("switch").first();
      await expect(firstEnrolSwitch).toBeVisible();
      if ((await firstEnrolSwitch.getAttribute("aria-checked")) !== "true") {
        await firstEnrolSwitch.click();
        await expect(firstEnrolSwitch).toHaveAttribute("aria-checked", "true");
      }
      const switchBounds = await firstEnrolSwitch.evaluate((sw) => {
        const thumb = sw.querySelector('[data-slot="switch-thumb"]');
        const swRect = sw.getBoundingClientRect();
        const thumbRect = thumb?.getBoundingClientRect();
        const thumbStyle = thumb ? getComputedStyle(thumb) : null;
        return {
          marginLeft: thumbStyle?.marginLeft ?? null,
          insideTrack: thumbRect
            ? thumbRect.left >= swRect.left &&
              thumbRect.right <= swRect.right &&
              thumbRect.top >= swRect.top &&
              thumbRect.bottom <= swRect.bottom
            : false,
        };
      });
      expect(switchBounds.marginLeft).toBe("0px");
      expect(switchBounds.insideTrack).toBe(true);

      await page.getByRole("button", { name: "New highlight" }).first().click();
      const captureDialog = page.getByRole("dialog", {
        name: "Capture Standalone Highlight",
      });
      await expect(captureDialog).toBeVisible();
      const passageField = captureDialog.getByLabel("Passage text");
      const noteField = captureDialog.getByRole("textbox", {
        name: "Reflection note",
      });
      await passageField.fill(
        "A commonplace book turns fleeting passages into durable synthesis.",
      );
      await noteField.click();
      await noteField.pressSequentially("Conflicting draft reflection");
      await captureDialog
        .getByRole("button", { name: "Save Standalone Highlight" })
        .click();
      const conflictAlert = captureDialog.getByRole("alert").first();
      await expect(conflictAlert).toBeVisible();
      await expect(passageField).toHaveValue(
        "A commonplace book turns fleeting passages into durable synthesis.",
      );
      await expect(noteField).toContainText("Conflicting draft reflection");
      const editLink = captureDialog.getByRole("link", {
        name: "Edit existing Highlight",
      });
      await expect(editLink).toBeVisible();
      await editLink.click();
      const editDialog = page.getByRole("dialog", {
        name: "Edit Standalone Highlight",
      });
      await expect(editDialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(editDialog).toBeHidden();

      await page.goto(`/documents/${seeded.documentId}`, {
        waitUntil: "networkidle",
      });
      const backToInbox = page.getByRole("link", { name: "Back to Inbox" });
      await expect(backToInbox).toHaveAttribute("href", "/inbox");
      await expect(
        page.getByRole("link", { name: "Commonplace Craft" }),
      ).toBeVisible();
      await page.keyboard.press("ControlOrMeta+f");
      const readerFindInput = page.getByRole("textbox", {
        name: "Search passage text",
      });
      await expect(readerFindInput).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(readerFindInput).toBeHidden();
      await page.getByRole("button", { name: "Hide inspector" }).click();
      await expect(
        page.getByRole("button", { name: "Show inspector" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Show inspector" }).click();
      await expect(
        page.getByRole("link", { name: "Commonplace Craft" }),
      ).toBeVisible();

      await page.goto(
        "/documents/99999999-9999-4999-8999-999999999999?from=/library",
        {
          waitUntil: "networkidle",
        },
      );
      await expect(page.getByText("Document not found")).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Back to Library" }).first(),
      ).toHaveAttribute("href", "/library");

      await page.goto(`/projects/${seeded.projectId}`, {
        waitUntil: "networkidle",
      });
      await expect(page.getByText("Explicit", { exact: true })).toBeVisible();
      await expect(
        page.getByText("Inherited from Document", { exact: true }).first(),
      ).toBeVisible();

      await page.goto("/projects/99999999-9999-4999-8999-999999999999", {
        waitUntil: "networkidle",
      });
      await expect(page.getByText("Project not found")).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Return to Projects" }),
      ).toHaveAttribute("href", "/projects");

      await page.goto("/brain", { waitUntil: "networkidle" });
      await expect(page).toHaveURL(/\/search/);
      await page.getByLabel("Search query").fill("Commonplace");
      await page.getByRole("button", { name: "Search" }).click();
      const searchResults = page.getByRole("list", { name: "Search results" });
      await expect(searchResults).toBeVisible();
      await expect(
        searchResults.getByText(
          /commonplace book turns fleeting passages into durable synthesis\./i,
        ),
      ).toBeVisible();
      await expect(searchResults.locator("mark").first()).toBeVisible();
      await expect(page).toHaveURL(/\/search\?q=Commonplace/);
      await expect(page).toHaveTitle("Search · Almetia");
      expect(await runSeriousAxeCheck(page)).toEqual([]);

      await page.getByRole("button", { name: "Notes", exact: true }).click();
      await expect(
        searchResults.getByRole("link", { name: "Commonplace Synthesis" }),
      ).toBeVisible();
      await expect(
        searchResults.getByText("Letters from a Stoic"),
      ).toBeHidden();

      const sidebarToggle = page.getByRole("button", {
        name: "Collapse sidebar",
      });
      await sidebarToggle.focus();
      await page.keyboard.press("ControlOrMeta+k");
      const searchPalette = page.getByRole("dialog", {
        name: "Command palette",
      });
      await expect(searchPalette).toBeVisible();
      const paletteInput = searchPalette.getByRole("combobox", {
        name: "Search commands",
      });
      await paletteInput.fill("Commonplace");
      await expect(
        searchPalette.locator('[data-slot="command-status"]'),
      ).toContainText(/library result/);
      await expect(
        searchPalette.getByRole("option", {
          name: /Search all for .*Commonplace/,
        }),
      ).toBeVisible();
      expect(await runSeriousAxeCheck(page)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(paletteInput).toHaveValue("");
      await expect(
        searchPalette.getByRole("option", { name: /Feeds/ }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(searchPalette).toBeHidden();
      expect(
        await page.evaluate(
          () =>
            document.activeElement?.getAttribute("aria-label") ??
            document.activeElement?.textContent?.trim() ??
            "",
        ),
      ).toContain("Collapse sidebar");

      await page.goto("/import", { waitUntil: "networkidle" });
      await page.getByRole("tab", { name: "Newsletter" }).click();
      const rotateTrigger = page.getByRole("button", {
        name: "Rotate address",
      });
      await expect(rotateTrigger).toBeEnabled();
      await rotateTrigger.click();
      const alertDialog = page.getByRole("alertdialog", {
        name: "Rotate inbox address?",
      });
      await expect(alertDialog).toBeVisible();
      const alertDesktopBox = await alertDialog.boundingBox();
      expect(alertDesktopBox).not.toBeNull();
      if (alertDesktopBox !== null) {
        const centerX = alertDesktopBox.x + alertDesktopBox.width / 2;
        expect(Math.abs(centerX - 1440 / 2)).toBeLessThanOrEqual(2);
      }
      await page.setViewportSize({ width: 375, height: 812 });
      const alertMobileBox = await alertDialog.boundingBox();
      expect(alertMobileBox).not.toBeNull();
      if (alertMobileBox !== null) {
        const centerX = alertMobileBox.x + alertMobileBox.width / 2;
        expect(Math.abs(centerX - 375 / 2)).toBeLessThanOrEqual(2);
        expect(alertMobileBox.x).toBeGreaterThanOrEqual(0);
        expect(alertMobileBox.x + alertMobileBox.width).toBeLessThanOrEqual(
          375,
        );
      }
      await page.keyboard.press("Escape");
      await expect(alertDialog).toBeHidden();

      expect(trpcRequests.length).toBeGreaterThan(0);
      expect(v1Requests).toEqual([]);
    },
  );
});
