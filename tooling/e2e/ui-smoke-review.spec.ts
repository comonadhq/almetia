import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import {
  API_BASE_URL,
  AdminUserResponseSchema,
  NoteCreateResponseSchema,
  ProjectCreateResponseSchema,
  SUPABASE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  StandaloneHighlightResponseSchema,
  VerifyTokenResponseSchema,
  applyTheme,
  applyViewportAndCheck,
  deleteSeededUser,
  generateMagicLinkHash,
  mirrorSeededUser,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

smokeTest.describe("Almetia UI axe smoke: review and project pause", () => {
  smokeTest(
    "seeded user runs Rediscover, Cloze Recall, Reflect-to-Note citing two Highlights, and Project pause controls in light and dark at 1440px and 375px with 0 axe errors and 0 /v1 calls [criterion:B14-E2E-1] [prop:b14-ui-smoke] [control:b14-ui-smoke]",
    async ({ page }) => {
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const email = `ui-smoke-b14-${unique}@almetia.test`;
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
        const seedHash = await generateMagicLinkHash(email);
        const verifyRes = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_ANON_KEY,
            "content-type": "application/json",
          },
          body: JSON.stringify({ type: "magiclink", token_hash: seedHash }),
        });
        expect(verifyRes.ok).toBe(true);
        const verified = VerifyTokenResponseSchema.parse(
          await verifyRes.json(),
        );
        const apiHeaders = {
          authorization: `Bearer ${verified.access_token}`,
          "content-type": "application/json",
        };

        const passages = [
          "Alpha retrieval practice strengthens durable recall pathways.",
          "Beta spacing across days beats massed cramming.",
          "Gamma interleaving sharpens discrimination across concepts.",
          "Delta generation effect rewards active effort.",
          "Epsilon elaborative synthesis connects new ideas to old.",
          "Zeta commonplace notes turn excerpts into original thought.",
          "Eta reflective writing exposes hidden assumptions.",
        ];
        const highlightIds: string[] = [];
        for (const text of passages) {
          const hlRes = await fetch(
            `${API_BASE_URL}/v1/highlights/standalone`,
            {
              method: "POST",
              headers: apiHeaders,
              body: JSON.stringify({ text, provenance: "verified" }),
            },
          );
          expect(hlRes.ok).toBe(true);
          const saved = StandaloneHighlightResponseSchema.parse(
            await hlRes.json(),
          );
          highlightIds.push(saved.highlight.id);

          const enrolRes = await fetch(
            `${API_BASE_URL}/v1/learning/enrolment`,
            {
              method: "POST",
              headers: apiHeaders,
              body: JSON.stringify({
                subject: { kind: "highlight", highlightId: saved.highlight.id },
                status: "active",
              }),
            },
          );
          expect(enrolRes.ok).toBe(true);
        }

        const firstHlId = highlightIds[0];
        const secondHlId = highlightIds[1];
        if (firstHlId === undefined || secondHlId === undefined) {
          throw new Error("Expected seeded B14 highlights");
        }

        const cardRes = await fetch(`${API_BASE_URL}/v1/recall/cards`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            subject: { kind: "highlight", highlightId: firstHlId },
            mode: "cloze",
            front:
              "Alpha {{c1::retrieval practice}} strengthens durable recall pathways.",
            back: "retrieval practice",
          }),
        });
        expect(cardRes.ok).toBe(true);

        const noteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            title: "Review Pilot Synthesis",
            slug: "review-pilot-synthesis",
            bodyMarkdown: "Core evergreen note for Project learning controls.",
          }),
        });
        expect(noteRes.ok).toBe(true);
        const savedNote = NoteCreateResponseSchema.parse(await noteRes.json());

        const projRes = await fetch(`${API_BASE_URL}/v1/projects`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            name: "Review Pilot Project",
            descriptionMarkdown: "Project for B14 pause and bulk-pause checks.",
          }),
        });
        expect(projRes.ok).toBe(true);
        const savedProject = ProjectCreateResponseSchema.parse(
          await projRes.json(),
        );

        const attachRes = await fetch(`${API_BASE_URL}/v1/projects/items`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            projectId: savedProject.project.id,
            items: [
              { kind: "highlight", highlightId: firstHlId },
              { kind: "highlight", highlightId: secondHlId },
              { kind: "note", noteId: savedNote.note.id },
            ],
          }),
        });
        expect(attachRes.ok).toBe(true);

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
        await page.goto("/recall", { waitUntil: "networkidle" });
        await expect(page.getByRole("tab", { name: /Recall/i })).toBeVisible();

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
                  ? join(screenshotDir, `b14-recall-${theme}-${vp.width}.png`)
                  : undefined,
            });
            expect(
              violations,
              `Serious axe issues on /recall (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

        await page.getByRole("button", { name: "Continue" }).click();

        await page.getByRole("tab", { name: /Recall/i }).click();
        await expect(
          page.getByRole("button", { name: "Reveal Answer" }),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: /Good/i })).toBeHidden();
        await page.getByRole("button", { name: "Reveal Answer" }).click();
        await expect(
          page.getByText("retrieval practice").first(),
        ).toBeVisible();
        await page.getByRole("button", { name: /Good/i }).click();

        await page.getByRole("tab", { name: /Reflect/i }).click();
        const reflectAnswer = page.getByRole("textbox", {
          name: "Reflection answer",
        });
        await expect(reflectAnswer).toBeVisible();
        await reflectAnswer.click();
        await reflectAnswer.pressSequentially("Comparing @Alpha");
        const alphaOption = page.getByRole("option", {
          name: /Alpha retrieval/i,
        });
        await expect(alphaOption).toBeVisible();
        await alphaOption.click();

        await reflectAnswer.pressSequentially(" with @Beta");
        const betaOption = page.getByRole("option", {
          name: /Beta spacing/i,
        });
        await expect(betaOption).toBeVisible();
        await betaOption.click();

        await expect(page.getByText("2 canonical links")).toBeVisible();
        await page
          .getByRole("button", { name: "Save Reflection Note" })
          .click();

        await page.goto(`/projects/${savedProject.project.id}`, {
          waitUntil: "networkidle",
        });
        await expect(
          page.getByRole("link", { name: "Review Project" }),
        ).toHaveAttribute(
          "href",
          `/recall?projectId=${savedProject.project.id}`,
        );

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
                      `b14-project-pause-${theme}-${vp.width}.png`,
                    )
                  : undefined,
            });
            expect(
              violations,
              `Serious axe issues on /projects/[id] (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

        const pauseSwitch = page.getByRole("switch", {
          name: "Pause Project learning",
        });
        await expect(pauseSwitch).toHaveAttribute("aria-checked", "false");
        await pauseSwitch.click();
        await expect(pauseSwitch).toHaveAttribute("aria-checked", "true");
        await expect(
          page.getByText("Learning paused", { exact: true }),
        ).toBeVisible();

        await page
          .getByRole("button", { name: "Bulk pause enrolments" })
          .click();
        const confirmDialog = page.getByRole("alertdialog", {
          name: "Pause all enrolments in this Project?",
        });
        await expect(confirmDialog).toBeVisible();
        await confirmDialog
          .getByRole("button", { name: "Confirm bulk pause" })
          .click();
        await expect(confirmDialog).toBeHidden();

        expect(trpcRequests.length).toBeGreaterThan(0);
        expect(v1Requests).toEqual([]);
      } finally {
        await deleteSeededUser(created.id);
      }
    },
  );
});
