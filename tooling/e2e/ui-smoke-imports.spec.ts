import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  AdminUserResponseSchema,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  applyTheme,
  applyViewportAndCheck,
  deleteSeededUser,
  mirrorSeededUser,
  runSeriousAxeCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe(
  "Almetia UI axe smoke: repeat imports and highlight edits",
  () => {
    smokeTest(
      "seeded user uploads Kindle Clippings on /import and edits and deletes Document Highlights on /highlights with 0 axe errors and 0 /v1 calls [criterion:B16-UI-1] [control:b16-ui-smoke]",
      async ({ page }) => {
        const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const email = `ui-smoke-b16-${unique}@almetia.test`;
        const adminHeaders = {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "content-type": "application/json",
        };

        const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ email, email_confirm: true }),
        });
        expect(createRes.ok).toBe(true);
        const created = AdminUserResponseSchema.parse(await createRes.json());

        try {
          await mirrorSeededUser(created.id, email);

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

          await signInPortal(page, email);

          await page.setViewportSize({ width: 1440, height: 900 });
          await page.goto("/import", { waitUntil: "networkidle" });
          await page.getByRole("tab", { name: "Kindle" }).click();

          const clippingsText = [
            "The Odyssey (Homer)",
            "- Your Highlight on Location 10-14 | Added on Monday, October 12, 2026 8:00:00 AM",
            "",
            "Tell me, Muse, of the man of many ways.",
            "==========",
          ].join("\n");

          const fileInput = page.getByLabel("Upload Kindle Clippings file");
          await fileInput.setInputFiles({
            name: "My Clippings.txt",
            mimeType: "text/plain",
            buffer: Buffer.from(clippingsText, "utf8"),
          });
          await expect(
            page.getByRole("button", { name: "Clear file" }),
          ).toBeVisible();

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
                    ? join(screenshotDir, `b16-import-${theme}-${vp.width}.png`)
                    : undefined,
              });
              expect(
                violations,
                `Serious axe issues on /import (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
              ).toEqual([]);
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
          await page
            .getByRole("button", { name: "Import Kindle Clippings" })
            .click();
          await expect(page.getByText("Import Complete")).toBeVisible();

          await page.goto("/highlights", { waitUntil: "networkidle" });
          await expect(
            page.getByText("Tell me, Muse, of the man of many ways."),
          ).toBeVisible();

          await page.getByRole("button", { name: "Edit" }).first().click();
          const editDialog = page.getByRole("dialog", {
            name: "Edit Highlight",
          });
          await expect(editDialog).toBeVisible();
          await expect(editDialog).toHaveCSS("opacity", "1");

          for (const theme of ["light", "dark"] as const) {
            await applyTheme(page, theme);
            expect(await runSeriousAxeCheck(page)).toEqual([]);
          }
          await applyTheme(page, "light");

          const passageInput = editDialog.getByLabel("Passage text");
          const editedPassage = "Tell me, Muse, of the resourceful wanderer.";
          await passageInput.fill(editedPassage);
          await editDialog
            .getByRole("button", { name: "Save changes" })
            .click();
          await expect(editDialog).toBeHidden();
          await expect(page.getByText(editedPassage)).toBeVisible();

          await page.getByRole("button", { name: "Delete" }).first().click();
          const deleteDialog = page.getByRole("alertdialog", {
            name: "Delete Highlight?",
          });
          await expect(deleteDialog).toBeVisible();
          await expect(deleteDialog.getByText(editedPassage)).toBeVisible();
          const removalRequests = () =>
            trpcRequests.filter(
              (path) =>
                path.startsWith("/trpc/removal.") ||
                path === "/trpc/highlights.delete",
            );
          expect(removalRequests()).toEqual(["/trpc/removal.preview"]);
          await deleteDialog
            .getByRole("button", { name: "Delete Highlight" })
            .click();
          await expect(deleteDialog).toBeHidden();
          await expect(page.getByText(editedPassage)).toBeHidden();

          expect(
            trpcRequests.some((p) => p.includes("/trpc/captures.upload")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) =>
              p.includes("/trpc/ingestion.importKindleClippings"),
            ),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/highlights.update")),
          ).toBe(true);
          expect(removalRequests()).toEqual([
            "/trpc/removal.preview",
            "/trpc/removal.confirm",
          ]);
          await page.reload({ waitUntil: "networkidle" });
          await expect(
            page.getByText("No Highlights yet", { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(editedPassage)).toHaveCount(0);
          expect(v1Requests).toEqual([]);
        } finally {
          await deleteSeededUser(created.id);
        }
      },
    );
  },
);
