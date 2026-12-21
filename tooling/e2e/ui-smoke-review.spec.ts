import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import { API_SCOPES } from "@almetia/schemas";
import { expect } from "@playwright/test";
import { z } from "zod";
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
  seedLongReaderDocument,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

function openReviewDb() {
  return bootSpaceDb({
    connectionString:
      process.env.ALMETIA_TEST_DATABASE_URL ??
      process.env.DATABASE_URL ??
      "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
    max: 1,
  });
}

smokeTest.describe("Almetia UI axe smoke: review and project pause", () => {
  smokeTest(
    "cancel keeps the Reader selection, then an edited card waits for Archive [control:memorise-browser]",
    async ({ page, seeded }) => {
      const { documentId } = await seedLongReaderDocument(seeded.documentId);
      const db = openReviewDb();
      const reader = "/documents/" + documentId;
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const note = page.getByRole("textbox", { name: "Selection note" });
      const question = page.getByRole("textbox", {
        name: "Question",
        exact: true,
      });
      const answer = page.getByRole("textbox", { name: "Answer", exact: true });
      const front = "What should the controls protect?";
      const back = "Focus and reading progress.";
      const reflection = "Use this in my next essay";
      const rows = async () =>
        Array.from(
          await db.client`
        select h.text,h.note,h.anchor->>'exact' as exact, c.front,c.back,c.id,l.status
        from public.highlights h left join public.recall_cards c on c.highlight_id=h.id
        left join public.learning_enrolments l on l.highlight_id=h.id where h.document_id=${documentId}`,
        );
      const readDue = async () => {
        const reply = page.waitForResponse(
          (response) =>
            response.url().includes("/trpc/review.daily") && response.ok(),
        );
        await page.goto("/review", { waitUntil: "networkidle" });
        const { result } = z
          .object({
            result: z.object({
              data: z.object({
                json: z.object({
                  recall: z.array(z.object({ front: z.string() })),
                }),
              }),
            }),
          })
          .parse(await (await reply).json());
        return result.data.json.recall.map((card) => card.front);
      };
      try {
        await signInPortal(page, seeded.email);
        await page.setViewportSize({ width: 375, height: 812 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(reader, { waitUntil: "networkidle" });
        const exact = await page
          .locator("[data-reader-block-id]")
          .filter({ hasText: "Long-form reading needs" })
          .evaluate((node) => {
            const selection = window.getSelection();
            selection?.selectAllChildren(node);
            document.dispatchEvent(
              new MouseEvent("mouseup", { bubbles: true }),
            );
            return selection?.toString();
          });
        expect(exact).toContain("Long-form reading needs");
        await note.fill(reflection);
        await button("Memorise").click();
        await expect(question).toBeVisible();
        await button("Cancel").click();
        await expect(note).toHaveValue(reflection);
        await expect(
          page.locator('[data-slot="selection-highlight-popover"] blockquote'),
        ).toHaveText(exact ?? "");
        expect(await rows()).toEqual([]);
        await button("Memorise").click();
        await question.fill(front);
        await answer.fill(back);
        await expect(button("Add to Review")).toBeEnabled();
        for (const theme of ["light", "dark"] as const) {
          await applyTheme(page, theme);
          expect(
            await applyViewportAndCheck(page, {
              viewport: { width: theme === "light" ? 375 : 1440, height: 812 },
            }),
          ).toEqual([]);
        }
        await button("Add to Review").click();
        await expect(page.locator("mark[data-highlight-id]")).toHaveText(
          exact ?? "",
        );
        const saved = await rows();
        expect(saved).toEqual([
          {
            text: exact,
            exact,
            note: reflection,
            front,
            back,
            id: expect.any(String),
            status: "active",
          },
        ]);
        expect(await readDue()).not.toContain(front);
        await page.goto(reader, { waitUntil: "networkidle" });
        await button("Mark as read").click();
        await expect(page.getByText("Moved to Archive")).toBeVisible();
        expect(await readDue()).toContain(front);
        expect(await rows()).toEqual(saved);
      } finally {
        await db.close();
      }
    },
  );

  smokeTest(
    "a skipped card stays due across batches and five extra answers leave every schedule unchanged [control:practice-browser]",
    async ({ page, seeded }) => {
      const db = openReviewDb();
      const projectId = randomUUID();
      try {
        const { spaceId } = z
          .object({ spaceId: z.uuid() })
          .parse(
            (
              await db.client`select space_id as "spaceId" from public.notes where id=${seeded.noteId}`
            )[0],
          );
        await db.client`insert into public.projects (id,space_id,name) values (${projectId},${spaceId},'Study set')`;
        await db.client`insert into public.project_items (space_id,project_id,note_id) values (${spaceId},${projectId},${seeded.noteId})`;
        await db.client`insert into public.learning_enrolments (space_id,note_id,status) values (${spaceId},${seeded.noteId},'active')`;
        await db.client`insert into public.recall_cards (space_id,note_id,mode,front,back,due_at)
          select ${spaceId},${seeded.noteId},'qa','Orbit '||n,'Answer '||n, now()-interval '1 hour'+n*interval '1 second'
          from generate_series(1,11) as n`;
        const snapshot = async () => ({
          cards: Array.from(
            await db.client`select * from public.recall_cards where note_id=${seeded.noteId} order by id`,
          ),
          events: Array.from(
            await db.client`select * from public.review_events where note_id=${seeded.noteId} order by id`,
          ),
        });
        await signInPortal(page, seeded.email);
        await page.setViewportSize({ width: 375, height: 812 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        const gradeRequests: string[] = [];
        page.on("request", (request) => {
          if (request.url().includes("/trpc/review.recordEvents"))
            gradeRequests.push(request.url());
        });
        await page.goto(`/review?projectId=${projectId}`, {
          waitUntil: "networkidle",
        });
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const reveal = button("Reveal Answer");
        const good = page.getByRole("button", { name: /Good/ });
        await expect(page.getByText("Orbit 1", { exact: true })).toBeVisible();
        await button("Skip").click();
        for (let n = 2; n <= 10; n++) {
          await expect(
            page.getByText("Orbit " + n, { exact: true }),
          ).toBeVisible();
          await reveal.click();
          await good.click();
        }
        await expect(page.getByText("2 Recall cards due")).toBeVisible();
        await expect(page.getByText("1 unseen · 1 skipped")).toBeVisible();
        expect(gradeRequests).toHaveLength(9);
        await button("Continue").click();
        await expect(page.getByText("Orbit 11", { exact: true })).toBeVisible();
        await reveal.click();
        await page
          .getByRole("link", { name: "Commonplace Synthesis", exact: true })
          .click();
        await page.getByRole("link", { name: "Back to Review" }).click();
        await expect(
          page.getByText("Answer 11", { exact: true }),
        ).toBeVisible();
        await good.click();
        await button("Review skipped").click();
        await expect(page.getByText("Orbit 1", { exact: true })).toBeVisible();
        await reveal.click();
        await good.click();
        await expect(button("Practise five more")).toBeVisible();
        const before = await snapshot();
        expect(before.cards).toHaveLength(11);
        expect(before.events).toHaveLength(11);
        await page
          .getByRole("textbox", { name: "Topic (optional)" })
          .fill("Orbit");
        await button("Practise five more").click();
        const questions = new Set<string>();
        for (let n = 1; n <= 5; n++) {
          await expect(
            page.getByText(`Extra Practice · ${n} of 5`),
          ).toBeVisible();
          const prompt = await page.getByText(/^Orbit \d+$/).innerText();
          questions.add(prompt);
          await reveal.click();
          if (n === 3) {
            await page
              .getByRole("link", { name: "Commonplace Synthesis", exact: true })
              .click();
            await page.getByRole("link", { name: "Back to Review" }).click();
            await expect(
              page.getByText("Extra Practice · 3 of 5"),
            ).toBeVisible();
            await expect(page.getByText(prompt, { exact: true })).toBeVisible();
            await expect(
              page.getByText(prompt.replace("Orbit", "Answer"), {
                exact: true,
              }),
            ).toBeVisible();
          }
          for (const key of ["1", "2", "3", "4"])
            await page.keyboard.press(key);
          await expect(good).toHaveCount(0);
          if (n === 1 || n === 5) {
            await applyTheme(page, n === 1 ? "light" : "dark");
            expect(
              await applyViewportAndCheck(page, {
                viewport: { width: n === 1 ? 375 : 1440, height: 812 },
              }),
            ).toEqual([]);
          }
          await button(n === 5 ? "Finish practice" : "Next question").click();
        }
        await expect(page.getByText("5 questions practised")).toBeVisible();
        expect(questions.size).toBe(5);
        expect(gradeRequests).toHaveLength(11);
        expect(await snapshot()).toEqual(before);
        await page.getByRole("link", { name: "Done", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Due for Review" }),
        ).toBeVisible();
      } finally {
        await db.close();
      }
    },
  );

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
        await page.goto("/review", { waitUntil: "networkidle" });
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
              `Serious axe issues on /review (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
        const title = page.getByRole("textbox", {
          name: "Reflection Note title",
        });
        await title.fill("Retrieval and spacing");
        const answer = await reflectAnswer.innerText();
        await page.locator("a[data-reader-row]").click();
        await page.getByRole("link", { name: "Back to Review" }).click();
        await expect(title).toHaveValue("Retrieval and spacing");
        await expect(reflectAnswer).toHaveText(answer);
        await expect(page.getByText("2 canonical links")).toBeVisible();
        expect(trpcRequests).not.toContain("/trpc/notes.create");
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
          `/review?projectId=${savedProject.project.id}`,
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

  smokeTest(
    "seeded user reviews Pending Agent Grades on /review with Adjust and Dismiss in light and dark at 1440px and 375px with 0 axe errors and 0 /v1 calls [criterion:B21-UI-1] [control:b21-ui-pending-grades]",
    async ({ page }) => {
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const email = `ui-smoke-b21-${unique}@almetia.test`;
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

        const projRes = await fetch(`${API_BASE_URL}/v1/projects`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({ name: "B21 Agent Study Project" }),
        });
        expect(projRes.ok).toBe(true);
        const project = ProjectCreateResponseSchema.parse(
          await projRes.json(),
        ).project;

        const seedCard = async (text: string, front: string, back: string) => {
          const hlRes = await fetch(
            `${API_BASE_URL}/v1/highlights/standalone`,
            {
              method: "POST",
              headers: apiHeaders,
              body: JSON.stringify({
                text,
                provenance: "verified",
                projectId: project.id,
              }),
            },
          );
          expect(hlRes.ok).toBe(true);
          const hl = StandaloneHighlightResponseSchema.parse(
            await hlRes.json(),
          ).highlight;

          const cardRes = await fetch(`${API_BASE_URL}/v1/recall/cards`, {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId: hl.id },
              mode: "qa",
              front,
              back,
            }),
          });
          expect(cardRes.ok).toBe(true);
          return z
            .object({ card: z.object({ id: z.uuid() }) })
            .parse(await cardRes.json()).card.id;
        };

        const card1Id = await seedCard(
          "Testing effect strengthens retrieval strength more than rereading.",
          "What strengthens retrieval strength more than rereading?",
          "Active testing effect",
        );
        const card2Id = await seedCard(
          "Interleaved practice improves discrimination across categories.",
          "What improves discrimination across categories?",
          "Interleaved practice",
        );

        const tokenRes = await fetch(`${API_BASE_URL}/v1/space/tokens`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            name: "B21 Smoke Coach PAT",
            scopes: API_SCOPES,
          }),
        });
        expect(tokenRes.ok).toBe(true);
        const tokenBody = z
          .object({ token: z.object({ id: z.uuid() }), rawToken: z.string() })
          .parse(await tokenRes.json());

        const grantRes = await fetch(`${API_BASE_URL}/v1/grants`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            label: "B21 Smoke Coach",
            projectIds: [project.id],
            operations: ["recall:write"],
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            credential: { kind: "pat", apiTokenId: tokenBody.token.id },
          }),
        });
        expect(grantRes.ok).toBe(true);

        const queueRes = await fetch(`${API_BASE_URL}/v1/review/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenBody.rawToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            events: [
              {
                mode: "recall",
                clientEventId: randomUUID(),
                cardId: card1Id,
                rating: 2,
                reviewedAt: new Date().toISOString(),
                evidence: {
                  prompt: "Compare testing against rereading.",
                  userResponse: "Quizzing yourself helps memory stick.",
                  rationale: "Right direction but missed retrieval strength.",
                  confidence: "unclear",
                },
              },
              {
                mode: "recall",
                clientEventId: randomUUID(),
                cardId: card2Id,
                rating: 1,
                reviewedAt: new Date(Date.now() + 500).toISOString(),
                evidence: {
                  prompt: "Why mix topics during study?",
                  userResponse: "To stay awake.",
                  rationale: "Partial recall; missed discrimination benefit.",
                  confidence: "unclear",
                },
              },
            ],
          }),
        });
        expect(queueRes.ok).toBe(true);

        const trpcRequests: string[] = [];
        const v1Requests: string[] = [];
        page.on("request", (req) => {
          const pathname = new URL(req.url()).pathname;
          if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
          if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
        });

        await signInPortal(page, email);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto("/review", { waitUntil: "networkidle" });

        await expect(
          page.getByRole("heading", { name: "Pending Agent Grades" }),
        ).toBeVisible();
        await expect(page.getByText("2 awaiting review")).toBeVisible();
        await expect(page.getByText("B21 Smoke Coach").first()).toBeVisible();
        await expect(
          page.getByText("Quizzing yourself helps memory stick."),
        ).toBeVisible();

        for (const theme of ["light", "dark"] as const) {
          await applyTheme(page, theme);
          for (const vp of [
            { width: 1440, height: 900 },
            { width: 375, height: 812 },
          ] as const) {
            const violations = await applyViewportAndCheck(page, {
              viewport: vp,
            });
            expect(
              violations,
              `Serious axe issues on /review pending grades (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

        const adjustGroup = page.getByRole("group", {
          name: "Adjust rating for What strengthens retrieval strength more than rereading?",
        });
        await adjustGroup
          .getByRole("button", { name: "Adjust rating to 4 Easy" })
          .click();
        await expect(page.getByText("1 awaiting review")).toBeVisible();

        await page
          .getByRole("button", {
            name: "Dismiss pending grade from B21 Smoke Coach",
          })
          .click();
        await expect(
          page.getByRole("heading", { name: "Pending Agent Grades" }),
        ).toBeHidden();

        expect(trpcRequests).toContain("/trpc/review.listPendingAgentReviews");
        expect(trpcRequests).toContain(
          "/trpc/review.resolvePendingAgentReview",
        );
        expect(v1Requests).toEqual([]);
      } finally {
        await deleteSeededUser(created.id);
      }
    },
  );

  smokeTest(
    "seeded user pins a Quote of the Day on Daily Review, views and replaces it on Today, and clears it with focus recovery in light and dark at 1440px and 375px with 0 axe errors and 0 /v1 calls [criterion:QOTD-1] [criterion:QOTD-2] [criterion:QOTD-3] [criterion:QOTD-A11Y-1] [criterion:QOTD-A11Y-3] [criterion:QOTD-UI-1] [control:daily-quote-e2e]",
    async ({ page }) => {
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const email = `ui-smoke-qotd-${unique}@almetia.test`;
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

        const highlightText =
          "Simplicity is a great virtue, but it requires hard work to achieve it and education to appreciate it.";
        const highlightNote =
          "Keep this principle top of mind during architecture reviews.";
        const hlRes = await fetch(`${API_BASE_URL}/v1/highlights/standalone`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            text: highlightText,
            note: highlightNote,
            provenance: "verified",
            attributedTo: "Edsger W. Dijkstra",
            attributedWork: "On the nature of Computing Science",
          }),
        });
        expect(hlRes.ok).toBe(true);
        const savedHighlight = StandaloneHighlightResponseSchema.parse(
          await hlRes.json(),
        ).highlight;

        const enrolRes = await fetch(`${API_BASE_URL}/v1/learning/enrolment`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            subject: { kind: "highlight", highlightId: savedHighlight.id },
            status: "active",
          }),
        });
        expect(enrolRes.ok).toBe(true);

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
        await page.goto("/review", { waitUntil: "networkidle" });

        await expect(page.getByText(highlightText)).toBeVisible();
        const pinButton = page.getByRole("button", {
          name: /Quote of the Day/i,
        });
        await expect(pinButton).toBeVisible();
        await expect(pinButton).toHaveAttribute("aria-pressed", "false");

        await page.keyboard.press("p");
        const pinnedButton = page.getByRole("button", {
          name: /Pinned for Today/i,
        });
        await expect(pinnedButton).toBeVisible();
        await expect(pinnedButton).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByText(highlightText)).toBeVisible();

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
                  ? join(screenshotDir, `qotd-review-${theme}-${vp.width}.png`)
                  : undefined,
            });
            expect(
              violations,
              `Serious axe issues on /review Quote of the Day (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
        await page.goto("/", { waitUntil: "networkidle" });

        const quoteSection = page.getByRole("region", {
          name: "Quote of the Day",
        });
        const quoteHeading = page.getByRole("heading", {
          name: "Quote of the Day",
        });
        const dueHeading = page.getByRole("heading", {
          name: "Due for Review",
        });
        await expect(quoteSection).toBeVisible();
        await expect(quoteHeading).toBeVisible();
        await expect(dueHeading).toBeVisible();
        await expect(quoteSection.getByText(highlightText)).toBeVisible();
        await expect(quoteSection.getByText(highlightNote)).toBeVisible();
        await expect(
          quoteSection.getByText(
            "On the nature of Computing Science · Edsger W. Dijkstra",
          ),
        ).toBeVisible();
        await expect(
          quoteSection.getByRole("link", { name: "Open Highlight" }),
        ).toHaveAttribute(
          "href",
          `/highlights/${encodeURIComponent(savedHighlight.id)}?from=%2F`,
        );

        const quoteBox = await quoteHeading.boundingBox();
        const dueBox = await dueHeading.boundingBox();
        expect(quoteBox).not.toBeNull();
        expect(dueBox).not.toBeNull();
        if (quoteBox !== null && dueBox !== null) {
          expect(quoteBox.y).toBeLessThan(dueBox.y);
        }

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
                  ? join(screenshotDir, `qotd-today-${theme}-${vp.width}.png`)
                  : undefined,
            });
            expect(
              violations,
              `Serious axe issues on Today Quote of the Day (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
        await page.reload({ waitUntil: "networkidle" });
        await expect(quoteHeading).toBeVisible();
        await expect(quoteSection.getByText(highlightText)).toBeVisible();

        const noteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            title: "Attention as Generosity",
            slug: `attention-as-generosity-${unique}`,
            bodyMarkdown:
              "Attention without distraction turns reading into durable understanding.",
          }),
        });
        expect(noteRes.ok).toBe(true);
        const savedNote = NoteCreateResponseSchema.parse(
          await noteRes.json(),
        ).note;

        const recallCardRes = await fetch(`${API_BASE_URL}/v1/recall/cards`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            subject: { kind: "note", noteId: savedNote.id },
            mode: "cloze",
            front:
              "{{c1::Attention without distraction}} turns reading into durable understanding.",
            back: "Attention without distraction",
          }),
        });
        expect(recallCardRes.ok).toBe(true);

        await page.goto("/review", { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: /Recall/i }).click();
        await expect(
          page.getByRole("button", { name: "Reveal Answer" }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: /Quote of the Day/i }),
        ).toBeVisible();
        await page.getByRole("button", { name: "Reveal Answer" }).click();
        const postRevealPin = page.getByRole("button", {
          name: /Quote of the Day/i,
        });
        await expect(postRevealPin).toBeVisible();
        await postRevealPin.click();
        await expect(
          page.getByRole("button", { name: /Pinned for Today/i }),
        ).toHaveAttribute("aria-pressed", "true");

        await page.goto("/", { waitUntil: "networkidle" });
        await expect(quoteHeading).toBeVisible();
        await expect(
          quoteSection.getByText("Attention as Generosity"),
        ).toBeVisible();
        await expect(
          quoteSection.getByText(
            "Attention without distraction turns reading into durable understanding.",
          ),
        ).toBeVisible();
        await expect(quoteSection.getByText(highlightText)).toBeHidden();
        await expect(
          quoteSection.getByRole("link", { name: "Open Evergreen Note" }),
        ).toHaveAttribute("href", `/notes/${encodeURIComponent(savedNote.id)}`);

        await page
          .getByRole("button", { name: "Clear Quote of the Day" })
          .click();
        await expect(quoteHeading).toBeHidden();
        await expect(dueHeading).toBeFocused();

        await page.reload({ waitUntil: "networkidle" });
        await expect(quoteHeading).toBeHidden();

        expect(trpcRequests).toContain("/trpc/today.pinQuote");
        expect(trpcRequests).toContain("/trpc/today.quote");
        expect(trpcRequests).toContain("/trpc/today.clearQuote");
        expect(trpcRequests).toContain("/trpc/today.summary");
        expect(v1Requests).toEqual([]);
      } finally {
        await deleteSeededUser(created.id);
      }
    },
  );
});
