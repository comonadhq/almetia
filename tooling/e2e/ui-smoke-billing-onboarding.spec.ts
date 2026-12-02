import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import { expect } from "@playwright/test";
import {
  AdminUserResponseSchema,
  applyTheme,
  applyViewportAndCheck,
  deleteSeededUser,
  mirrorSeededUser,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

const ACTIVE_DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

smokeTest.describe(
  "Almetia UI axe smoke: onboarding checklist, Settings Billing and Weekly Loop, and lapsed-Space banner",
  () => {
    smokeTest(
      "trial user sees onboarding checklist, dismisses it persistently, views Billing and Weekly Loop cards, and sees lapsed banner in light and dark with 0 axe errors and 0 /v1 calls [criterion:B18-UX-BACKUP-1] [control:b18-ui-smoke]",
      async ({ page }) => {
        const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const email = `ui-smoke-b18-${unique}@almetia.test`;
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
          await expect(
            page.getByText("Get started with Almetia"),
          ).toBeVisible();
          await expect(page.getByText(/days left in trial/i)).toBeVisible();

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
                        `b18-onboarding-${theme}-${vp.width}.png`,
                      )
                    : undefined,
              });
              expect(
                violations,
                `Serious axe issues on / onboarding (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
            .getByRole("button", { name: "Dismiss onboarding checklist" })
            .click();
          await expect(page.getByText("Get started with Almetia")).toBeHidden();

          await page.reload({ waitUntil: "networkidle" });
          await expect(page.getByText("Get started with Almetia")).toBeHidden();

          await page.goto("/settings", { waitUntil: "networkidle" });
          await expect(
            page.getByRole("heading", { name: "Billing & Plan" }),
          ).toBeVisible();
          await expect(
            page.getByRole("heading", { name: "Weekly Reading Loop" }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: /Upgrade Monthly \(\$10\/mo\)/i }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: /Upgrade Annual \(\$96\/yr\)/i }),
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
                        `b18-settings-${theme}-${vp.width}.png`,
                      )
                    : undefined,
              });
              expect(
                violations,
                `Serious axe issues on /settings billing (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

          // Mark Space lapsed directly in DB and confirm LapsedSpaceBanner renders cleanly.
          const spaceDb = bootSpaceDb({
            connectionString: ACTIVE_DB_URL,
            max: 1,
          });
          try {
            await spaceDb.client`
              update public.spaces
              set plan = 'lapsed', trial_ends_at = now() - interval '1 day'
              where owner_id = ${created.id}
            `;
          } finally {
            await spaceDb.close();
          }

          await page.goto("/", { waitUntil: "networkidle" });
          await expect(
            page.getByText("Your Almetia plan has lapsed"),
          ).toBeVisible();
          for (const theme of ["light", "dark"] as const) {
            await applyTheme(page, theme);
            const violations = await applyViewportAndCheck(page, {
              viewport: { width: 1440, height: 900 },
            });
            expect(
              violations,
              `Serious axe issues on lapsed / (${theme}): ${JSON.stringify(violations)}`,
            ).toEqual([]);
          }

          expect(
            trpcRequests.some((p) => p.includes("/trpc/billing.status")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/metrics.weeklyLoop")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/space.updateSettings")),
          ).toBe(true);
          expect(v1Requests).toEqual([]);
        } finally {
          await deleteSeededUser(created.id);
        }
      },
    );
  },
);
