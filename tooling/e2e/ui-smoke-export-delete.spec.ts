import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  AdminUserResponseSchema,
  applyTheme,
  applyViewportAndCheck,
  deleteSeededUser,
  mirrorSeededUser,
  runSeriousAxeCheck,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe(
  "Almetia UI axe smoke: Space export, restore, Project export, and Delete Space",
  () => {
    smokeTest(
      "seeded user exports Space ZIP, restores manifest.json, exports Project ZIP, and deletes Space in light and dark with 0 axe errors and 0 /v1 calls [criterion:B17-UI-1] [control:b17-ui-smoke]",
      async ({ page }) => {
        const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const email = `ui-smoke-b17-${unique}@almetia.test`;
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
          await page.goto("/projects", { waitUntil: "networkidle" });
          await page
            .getByRole("button", { name: "New Project" })
            .first()
            .click();
          const createDialog = page.getByRole("dialog", {
            name: "New Project",
          });
          await expect(createDialog).toBeVisible();
          await createDialog
            .getByLabel("Project name")
            .fill("Portable Project");
          await createDialog
            .getByRole("button", { name: "Create Project" })
            .click();
          await expect(createDialog).toBeHidden();
          await page.getByRole("link", { name: /Portable Project/i }).click();
          await expect(
            page.getByRole("heading", { name: "Portable Project" }),
          ).toBeVisible();

          const projectDownloadPromise = page.waitForEvent("download");
          await page.getByRole("button", { name: "Export Project" }).click();
          const projectDownload = await projectDownloadPromise;
          expect(projectDownload.suggestedFilename()).toContain(
            "almetia-project-portable-project-",
          );

          await page.goto("/settings", { waitUntil: "networkidle" });
          await expect(
            page.getByRole("button", { name: "Download Space ZIP" }),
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
                    ? join(
                        screenshotDir,
                        `b17-settings-${theme}-${vp.width}.png`,
                      )
                    : undefined,
              });
              expect(
                violations,
                `Serious axe issues on /settings (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

          const spaceDownloadPromise = page.waitForEvent("download");
          await page
            .getByRole("button", { name: "Download Space ZIP" })
            .click();
          const spaceDownload = await spaceDownloadPromise;
          expect(spaceDownload.suggestedFilename()).toMatch(
            /^almetia-space-\d{4}-\d{2}-\d{2}\.zip$/,
          );
          await expect(page.getByText(/Exported \d+ files/)).toBeVisible();

          const minimalManifest = {
            formatVersion: 1,
            exportedAt: "2026-12-01T12:00:00.000Z",
            scope: { kind: "space" },
            space: {
              id: "10000000-0000-4000-8000-000000000099",
              name: null,
            },
            sources: [],
            projects: [],
            documents: [],
            snapshots: [],
            highlights: [],
            notes: [],
            tags: [],
            projectItems: [],
            knowledgeLinks: [],
            learningEnrolments: [],
            recallCards: [],
            reviewEvents: [],
          };
          await page.getByLabel("Restore from manifest.json").setInputFiles({
            name: "manifest.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(minimalManifest), "utf8"),
          });
          await page.getByRole("button", { name: "Restore manifest" }).click();
          await expect(
            page.getByText("Restore complete", { exact: true }),
          ).toBeVisible();

          await page.getByRole("button", { name: "Delete Space" }).click();
          const deleteDialog = page.getByRole("alertdialog", {
            name: "Delete your Space permanently?",
          });
          await expect(deleteDialog).toBeVisible();
          await expect(deleteDialog).toHaveCSS("opacity", "1");

          for (const theme of ["light", "dark"] as const) {
            await applyTheme(page, theme);
            expect(await runSeriousAxeCheck(page)).toEqual([]);
          }
          await applyTheme(page, "light");

          const confirmBtn = deleteDialog.getByRole("button", {
            name: "Delete Space permanently",
          });
          await expect(confirmBtn).toBeDisabled();
          await deleteDialog
            .getByLabel("Type DELETE MY SPACE")
            .fill("DELETE MY SPACE");
          await expect(confirmBtn).toBeEnabled();
          await confirmBtn.click();
          await page.waitForURL((url) => url.pathname === "/login", {
            timeout: 15_000,
          });

          expect(
            trpcRequests.some((p) => p.includes("/trpc/export.create")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/export.restore")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/space.delete")),
          ).toBe(true);
          expect(v1Requests).toEqual([]);
        } finally {
          await deleteSeededUser(created.id);
        }
      },
    );
  },
);
