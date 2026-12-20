import { bootSpaceDb } from "@almetia/db";
import { expect, type Page } from "@playwright/test";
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
  deleteSeededUser,
  generateMagicLinkHash,
  mirrorSeededUser,
  runSeriousAxeCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

const DocumentSaveResponseSchema = z.object({
  document: z.object({
    id: z.string(),
    title: z.string(),
  }),
});

async function resolveModKey(page: Page): Promise<"Meta" | "Control"> {
  return page.evaluate(() =>
    /Mac|iPhone|iPad/i.test(navigator.platform) ? "Meta" : "Control",
  );
}

async function assertValidHeadingOrder(
  page: Page,
  routeLabel: string,
): Promise<void> {
  const headings = await page.evaluate(() => {
    const nodes = Array.from(
      document.querySelectorAll(
        "main h1, main h2, main h3, main h4, main h5, main h6",
      ),
    ).filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden";
    });
    return nodes.map((el) => Number(el.tagName.slice(1)));
  });

  expect(
    headings.filter((level) => level === 1),
    `${routeLabel} must render a single h1`,
  ).toHaveLength(1);
  expect(headings[0], `${routeLabel} must start with h1`).toBe(1);
  for (let index = 1; index < headings.length; index += 1) {
    const previous = headings[index - 1];
    const current = headings[index];
    if (previous === undefined || current === undefined) {
      throw new Error(`Missing heading level on ${routeLabel}`);
    }
    expect(
      current,
      `${routeLabel} skipped heading level ${String(previous)} -> ${String(current)}`,
    ).toBeLessThanOrEqual(previous + 1);
  }
}

smokeTest.describe("Almetia UI axe smoke: Milestone M1 experience", () => {
  smokeTest(
    "proves sidebar cookie reload, Today-Review parity, Review hotkeys, Highlights Dialog paging and ?edit=, Notes WYSIWYG undo, Project Note links, clean copy, route titles, headings, and axe [criterion:B05-HIGHLIGHTS-1] [criterion:B05-LAYOUT-1] [criterion:B05-COPY-1] [criterion:B05-E2E-1] [prop:b05-experience-m1-e2e] [control:b05-experience-m1-e2e]",
    async ({ page }) => {
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const email = `ui-smoke-m1-${unique}@almetia.test`;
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

        const unreadDocRes = await fetch(
          `${API_BASE_URL}/v1/documents/save-url`,
          {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              url: `https://example.com/m1-systems-${unique}`,
              title: "Thinking in Systems",
            }),
          },
        );
        expect(unreadDocRes.ok).toBe(true);
        const unreadDoc = DocumentSaveResponseSchema.parse(
          await unreadDocRes.json(),
        );

        const evergreenDocRes = await fetch(
          `${API_BASE_URL}/v1/documents/save-url`,
          {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              url: `https://example.com/m1-make-it-stick-${unique}`,
              title: "Make It Stick",
            }),
          },
        );
        expect(evergreenDocRes.ok).toBe(true);
        const evergreenDoc = DocumentSaveResponseSchema.parse(
          await evergreenDocRes.json(),
        );

        const databaseUrl =
          process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
          process.env.DATABASE_URL?.trim() ||
          "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
        const seedDb = bootSpaceDb({ connectionString: databaseUrl, max: 1 });
        try {
          const [docSpace] = await seedDb.client<{ space_id: string }[]>`
            select space_id from public.documents where id = ${unreadDoc.document.id}
          `;
          if (docSpace === undefined) {
            throw new Error("Expected seeded document space_id");
          }
          await seedDb.client`
            update public.documents
            set author = 'Donella H. Meadows', fetch_status = 'ready'
            where id = ${unreadDoc.document.id}
          `;
          await seedDb.client`
            update public.documents
            set author = 'Peter C. Brown', fetch_status = 'ready'
            where id = ${evergreenDoc.document.id}
          `;
          await seedDb.client`
            insert into public.document_snapshots (
              space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
            )
            values (
              ${docSpace.space_id},
              ${unreadDoc.document.id},
              ${"## Systems Overview\n\n#### Deep Leverage\n\nFeedback loops govern how resilient systems correct drift over time."},
              '<p>Systems Overview</p>',
              'defuddle',
              ${`m1-snap-${unique}`},
              now()
            )
          `;
        } finally {
          await seedDb.close();
        }

        const triageEvergreenRes = await fetch(
          `${API_BASE_URL}/v1/documents/triage`,
          {
            method: "PATCH",
            headers: apiHeaders,
            body: JSON.stringify({
              documentId: evergreenDoc.document.id,
              readingStatus: "later",
              brainStatus: "evergreen",
            }),
          },
        );
        expect(triageEvergreenRes.ok).toBe(true);

        const seededStandaloneIds: string[] = [];
        for (let index = 1; index <= 26; index += 1) {
          const hlRes = await fetch(
            `${API_BASE_URL}/v1/highlights/standalone`,
            {
              method: "POST",
              headers: apiHeaders,
              body: JSON.stringify({
                text: `M1 seeded standalone passage #${String(index).padStart(2, "0")} for cursor paging proof.`,
                provenance: index === 1 ? "verified" : "unverified",
                attributedTo: index === 1 ? "Donella Meadows" : null,
              }),
            },
          );
          expect(hlRes.ok).toBe(true);
          const saved = StandaloneHighlightResponseSchema.parse(
            await hlRes.json(),
          );
          seededStandaloneIds.push(saved.highlight.id);
        }

        const docHlRes = await fetch(`${API_BASE_URL}/v1/highlights`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            documentId: unreadDoc.document.id,
            text: "Feedback loops govern how resilient systems correct drift over time.",
            note: "Core **leverage** passage.",
          }),
        });
        expect(docHlRes.ok).toBe(true);

        const oldestStandaloneId = seededStandaloneIds[0];
        if (oldestStandaloneId === undefined) {
          throw new Error("Expected seeded standalone highlights");
        }

        for (const highlightId of seededStandaloneIds.slice(0, 10)) {
          const enrolRes = await fetch(
            `${API_BASE_URL}/v1/learning/enrolment`,
            {
              method: "POST",
              headers: apiHeaders,
              body: JSON.stringify({
                subject: { kind: "highlight", highlightId },
                status: "active",
              }),
            },
          );
          expect(enrolRes.ok).toBe(true);
        }

        for (const [cardIndex, highlightId] of seededStandaloneIds
          .slice(0, 4)
          .entries()) {
          const cardRes = await fetch(`${API_BASE_URL}/v1/recall/cards`, {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              subject: { kind: "highlight", highlightId },
              mode: "cloze",
              front: `{{c1::Feedback loop ${String(cardIndex + 1)}}} governs how resilient systems correct drift over time.`,
              back: `Feedback loop ${String(cardIndex + 1)}`,
            }),
          });
          expect(cardRes.ok).toBe(true);
        }

        const noteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            title: "Leverage Points Synthesis",
            slug: "leverage-points-synthesis",
            bodyMarkdown: `Connects [Thinking in Systems](almetia://document/${unreadDoc.document.id}?rel=supports) to daily recall.`,
          }),
        });
        expect(noteRes.ok).toBe(true);
        const savedNote = NoteCreateResponseSchema.parse(await noteRes.json());

        const projRes = await fetch(`${API_BASE_URL}/v1/projects`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            name: "Systems Mastery",
            descriptionMarkdown: "Feedback loops and active retrieval.",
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
              { kind: "document", documentId: unreadDoc.document.id },
              { kind: "document", documentId: evergreenDoc.document.id },
              { kind: "highlight", highlightId: oldestStandaloneId },
              { kind: "note", noteId: savedNote.note.id },
            ],
          }),
        });
        expect(attachRes.ok).toBe(true);

        const trpcRequests: string[] = [];
        const v1Requests: string[] = [];
        const pageErrors: string[] = [];
        const recordedRecallRatings: number[] = [];
        page.on("request", (req) => {
          const pathname = new URL(req.url()).pathname;
          if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
          if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
          if (pathname === "/trpc/review.recordEvents") {
            const rawBody = req.postData();
            if (rawBody !== null) {
              const eventSchema = z.object({
                mode: z.string(),
                rating: z.number().int().optional(),
              });
              const parsed = z
                .object({
                  json: z.object({ events: z.array(eventSchema) }).optional(),
                  events: z.array(eventSchema).optional(),
                })
                .safeParse(JSON.parse(rawBody));
              const events = parsed.success
                ? (parsed.data.json?.events ?? parsed.data.events ?? [])
                : [];
              for (const event of events) {
                if (event.mode === "recall" && event.rating !== undefined) {
                  recordedRecallRatings.push(event.rating);
                }
              }
            }
          }
        });
        page.on("pageerror", (err) => {
          pageErrors.push(err.message);
        });

        await signInPortal(page, email);
        await page.setViewportSize({ width: 1440, height: 900 });
        await applyTheme(page, "light");
        const modKey = await resolveModKey(page);

        const collapseBtn = page.getByRole("button", {
          name: "Collapse sidebar",
        });
        await expect(collapseBtn).toBeVisible();
        await expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
        await page.keyboard.press(`${modKey}+b`);
        const expandBtn = page.getByRole("button", { name: "Expand sidebar" });
        await expect(expandBtn).toBeVisible();
        await expect(expandBtn).toHaveAttribute("aria-expanded", "false");
        const cookieAfterCollapse = await page.evaluate(() => document.cookie);
        expect(cookieAfterCollapse).toContain("almetia-sidebar=collapsed");

        await page.reload({ waitUntil: "networkidle" });
        await expect(
          page.getByRole("button", { name: "Expand sidebar" }),
        ).toHaveAttribute("aria-expanded", "false");

        await page.keyboard.press(`${modKey}+b`);
        await expect(
          page.getByRole("button", { name: "Collapse sidebar" }),
        ).toHaveAttribute("aria-expanded", "true");

        await expect(
          page.getByRole("heading", { level: 1, name: "Today" }),
        ).toBeVisible();
        const dueBadgeText =
          (
            await page
              .locator('[data-slot="badge"]')
              .filter({ hasText: /^\d+ due$/ })
              .first()
              .textContent()
          )?.trim() ?? "";
        const todayDueCount = Number.parseInt(dueBadgeText, 10);
        expect(todayDueCount).toBeGreaterThanOrEqual(3);
        const recallBadgeText =
          (
            await page
              .locator('[data-slot="badge"]')
              .filter({ hasText: /^\d+ Recall$/ })
              .first()
              .textContent()
          )?.trim() ?? "";
        const todayRecallCount = Number.parseInt(recallBadgeText, 10);
        expect(todayRecallCount).toBe(4);
        await assertValidHeadingOrder(page, "/");

        await page.getByRole("link", { name: "Open Review" }).click();
        await page.waitForURL("**/review", { timeout: 15_000 });
        await expect(page).toHaveTitle("Review · Almetia");
        await expect(
          page.getByRole("tab", {
            name: new RegExp(`^All\\s+${String(todayDueCount)}$`),
          }),
        ).toBeVisible();
        await expect(
          page.getByRole("tab", {
            name: new RegExp(`^Recall\\s+${String(todayRecallCount)}$`),
          }),
        ).toBeVisible();
        await assertValidHeadingOrder(page, "/review");

        await page.keyboard.press("Shift+?");
        const shortcutsDialog = page.getByRole("dialog", {
          name: /Keyboard shortcuts/i,
        });
        await expect(shortcutsDialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(shortcutsDialog).toBeHidden();

        await page.getByRole("tab", { name: /^Recall\s+/i }).click();
        for (const [stepIndex, ratingKey] of (
          ["1", "2", "3", "4"] as const
        ).entries()) {
          const remainingAfter = todayRecallCount - stepIndex - 1;
          await expect(
            page.getByRole("button", { name: /Reveal Answer/i }),
          ).toBeVisible();
          await page.locator("h1").click();
          await page.keyboard.press("Space");
          await expect(
            page.getByRole("button", { name: /Good/i }),
          ).toBeVisible();
          await page.keyboard.press(ratingKey);
          await expect(
            page.getByRole("tab", {
              name: new RegExp(`^Recall\\s+${String(remainingAfter)}$`),
            }),
          ).toBeVisible();
        }
        expect(recordedRecallRatings).toEqual([1, 2, 3, 4]);

        const rediscoverTab = page.getByRole("tab", {
          name: /^Rediscover\s+/i,
        });
        const rediscoverLabelBefore = (await rediscoverTab.textContent()) ?? "";
        const rediscoverCountBefore = Number.parseInt(
          rediscoverLabelBefore.match(/(\d+)/)?.[1] ?? "0",
          10,
        );
        expect(rediscoverCountBefore).toBeGreaterThanOrEqual(1);
        await rediscoverTab.click();
        await page.locator("h1").click();
        await page.keyboard.press("s");
        await expect(
          page.getByRole("tab", {
            name: new RegExp(
              `^Rediscover\\s+${String(rediscoverCountBefore - 1)}$`,
            ),
          }),
        ).toBeVisible();

        const reflectTab = page.getByRole("tab", { name: /^Reflect\s+/i });
        const reflectLabelBefore = (await reflectTab.textContent()) ?? "";
        const reflectCountBefore = Number.parseInt(
          reflectLabelBefore.match(/(\d+)/)?.[1] ?? "0",
          10,
        );
        expect(reflectCountBefore).toBeGreaterThanOrEqual(1);
        await reflectTab.click();
        await expect(
          page.getByRole("switch", { name: "Live Markdown preview" }),
        ).toHaveCount(0);
        const reflectBody = page.getByRole("textbox", {
          name: "Reflection answer",
        });
        await reflectBody.click();
        await reflectBody.pressSequentially(
          "Spaced recall links systems structure to durable memory.",
        );
        await page.keyboard.press(`${modKey}+Enter`);
        await expect(
          page.getByRole("tab", {
            name: new RegExp(`^Reflect\\s+${String(reflectCountBefore - 1)}$`),
          }),
        ).toBeVisible();

        await page.goto("/highlights", { waitUntil: "networkidle" });
        await expect(page).toHaveTitle("Highlights · Almetia");
        await expect(
          page.getByRole("heading", { level: 1, name: "Highlights" }),
        ).toBeVisible();
        await assertValidHeadingOrder(page, "/highlights");

        await expect(
          page.getByRole("textbox", { name: "Passage text" }),
        ).toHaveCount(0);
        await expect(page.getByText("Open Document")).toHaveCount(0);
        await expect(
          page.getByRole("link", {
            name: /Thinking in Systems.*Donella H\. Meadows/,
          }),
        ).toBeVisible();

        await page.getByRole("button", { name: "New highlight" }).click();
        const captureDialog = page.getByRole("dialog", {
          name: "Save a passage",
        });
        await expect(captureDialog).toBeVisible();
        await captureDialog
          .getByRole("textbox", { name: "Passage text" })
          .fill("M1 browser dialog highlight capture passage.");
        await captureDialog
          .getByRole("button", { name: "Save passage" })
          .click();
        await expect(captureDialog).toBeHidden();
        await expect(
          page.getByText("M1 browser dialog highlight capture passage."),
        ).toBeVisible();

        await expect(page.getByRole("blockquote")).toHaveText(
          "M1 browser dialog highlight capture passage.",
        );
        await page.getByRole("link", { name: "Back to Highlights" }).click();
        const loadMoreBtn = page.getByRole("button", { name: "Load more" });
        await expect(loadMoreBtn).toBeVisible();
        await loadMoreBtn.click();
        const pageTwoPassage = page.getByText(
          "M1 seeded standalone passage #01 for cursor paging proof.",
        );
        await expect(pageTwoPassage).toBeVisible();
        await expect(page.getByText("Saved passages (28)")).toBeVisible();

        const pageTwoCard = page
          .locator('[data-slot="card"]')
          .filter({
            hasText:
              "M1 seeded standalone passage #01 for cursor paging proof.",
          })
          .first();
        await pageTwoCard.getByRole("button", { name: "Edit" }).click();
        const pageTwoEditDialog = page.getByRole("dialog", {
          name: "Edit Standalone Highlight",
        });
        await expect(pageTwoEditDialog).toBeVisible();
        await pageTwoEditDialog
          .getByRole("textbox", { name: "Passage text" })
          .fill("M1 seeded standalone passage #01 updated on page two.");
        await pageTwoEditDialog
          .getByRole("button", { name: "Save changes" })
          .click();
        await expect(pageTwoEditDialog).toBeHidden();
        await expect(
          page.getByText(
            "M1 seeded standalone passage #01 updated on page two.",
          ),
        ).toBeVisible();
        await expect(page.getByText("Saved passages (28)")).toBeVisible();

        await page.getByRole("combobox", { name: "Project filter" }).click();
        await page.getByRole("option", { name: "Systems Mastery" }).click();
        await expect(
          page.getByText(
            "M1 seeded standalone passage #01 updated on page two.",
          ),
        ).toBeVisible();
        await expect(
          page.getByText("M1 browser dialog highlight capture passage."),
        ).toBeHidden();

        await page.getByRole("button", { name: "Reset filters" }).click();
        const hlSearchInput = page.getByRole("textbox", {
          name: "Search highlights",
        });
        await hlSearchInput.fill("Donella H. Meadows");
        await page.getByRole("button", { name: "Search", exact: true }).click();
        await expect(
          page.getByText(
            "Feedback loops govern how resilient systems correct drift over time.",
          ),
        ).toBeVisible();

        await page.goto(
          `/highlights?edit=${encodeURIComponent(oldestStandaloneId)}`,
          { waitUntil: "networkidle" },
        );
        const offPageDialog = page.getByRole("dialog", {
          name: "Edit Standalone Highlight",
        });
        await expect(offPageDialog).toBeVisible();
        await expect(
          offPageDialog.getByRole("textbox", { name: "Passage text" }),
        ).toHaveValue("M1 seeded standalone passage #01 updated on page two.");
        await page.keyboard.press("Escape");
        await expect(offPageDialog).toBeHidden();

        await page.goto("/notes", { waitUntil: "networkidle" });
        await expect(page).toHaveTitle("Notes · Almetia");
        await expect(
          page.getByRole("link", { name: "Leverage Points Synthesis" }),
        ).toBeVisible();
        expect((await page.locator("main").textContent()) ?? "").not.toContain(
          "/leverage-points-synthesis",
        );
        await assertValidHeadingOrder(page, "/notes");

        await page.getByRole("button", { name: "New Note" }).click();
        await expect(
          page.getByRole("switch", { name: "Live Markdown preview" }),
        ).toHaveCount(0);
        await page
          .getByRole("textbox", { name: "Note title" })
          .fill("M1 Browser Synthesis");
        const noteBody = page.getByRole("textbox", { name: "Note body" });
        await noteBody.click();
        await noteBody.pressSequentially("Synthesize @Thinking");
        const docMentionOption = page.getByRole("option", {
          name: /Thinking in Systems.*Donella H\. Meadows/i,
        });
        await expect(docMentionOption).toBeVisible();
        await docMentionOption.click();
        const insertedMentionLink = noteBody.locator(
          `a[href="almetia://document/${unreadDoc.document.id}"]`,
        );
        await expect(insertedMentionLink).toHaveText("Thinking in Systems");

        await page.keyboard.press(`${modKey}+z`);
        await expect(insertedMentionLink).toHaveCount(0);

        await noteBody.pressSequentially(" @Thinking");
        await expect(docMentionOption).toBeVisible();
        await docMentionOption.click();
        await expect(insertedMentionLink).toHaveText("Thinking in Systems");

        await page.getByRole("button", { name: "Create Note" }).click();
        await page.waitForURL(/\/notes\/[0-9a-f-]+$/, { timeout: 15_000 });
        await expect(
          page.getByRole("heading", { level: 1, name: "M1 Browser Synthesis" }),
        ).toBeVisible();
        expect((await page.locator("main").textContent()) ?? "").not.toContain(
          "/m1-browser-synthesis",
        );
        await assertValidHeadingOrder(page, "/notes/[id]");

        await page.goto(`/projects/${savedProject.project.id}`, {
          waitUntil: "networkidle",
        });
        await expect(page).toHaveTitle("Projects · Almetia");
        const projectBadges = await page
          .locator('main [data-slot="badge"]')
          .allTextContents();
        expect(
          projectBadges.map((badge) => badge.trim().toLowerCase()),
        ).not.toContain("none");
        await assertValidHeadingOrder(page, "/projects/[id]");

        const projectNoteLink = page.getByRole("link", {
          name: "Leverage Points Synthesis",
        });
        await expect(projectNoteLink).toHaveAttribute(
          "href",
          `/notes/${savedNote.note.id}`,
        );
        await projectNoteLink.click();
        await page.waitForURL(`**/notes/${savedNote.note.id}`, {
          timeout: 15_000,
        });

        await page.goto("/import", { waitUntil: "networkidle" });
        await expect(page).toHaveTitle("Import · Almetia");
        const importTabList = page.getByRole("tablist", {
          name: "Import source tabs",
        });
        await expect(importTabList.getByRole("tab")).toHaveCount(9);
        const tabOverflow = await importTabList.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
        expect(tabOverflow.scrollWidth).toBeLessThanOrEqual(
          tabOverflow.clientWidth + 2,
        );
        await page.setViewportSize({ width: 375, height: 812 });
        const mobileTabOverflow = await importTabList.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        }));
        expect(mobileTabOverflow.scrollWidth).toBeLessThanOrEqual(
          mobileTabOverflow.clientWidth + 2,
        );
        expect(mobileTabOverflow.docOverflow).toBeLessThanOrEqual(2);
        await page.setViewportSize({ width: 1440, height: 900 });
        expect((await page.locator("main").textContent()) ?? "").not.toContain(
          "capture_uploads",
        );
        await assertValidHeadingOrder(page, "/import");

        await page.goto("/settings", { waitUntil: "networkidle" });
        await expect(page).toHaveTitle("Settings · Almetia");
        const settingsNav = page.getByRole("navigation", {
          name: "Settings sections",
        });
        await expect(settingsNav).toBeVisible();
        const sectionHrefs = await settingsNav
          .getByRole("link")
          .evaluateAll((links) =>
            links.map((link) => link.getAttribute("href") ?? ""),
          );
        expect(sectionHrefs.length).toBeGreaterThanOrEqual(8);
        for (const href of sectionHrefs) {
          expect(href.startsWith("#")).toBe(true);
          await expect(page.locator(href)).toHaveCount(1);
        }
        expect(
          ((await page.locator("main").textContent()) ?? "").toLowerCase(),
        ).not.toContain("ghostreader");
        await assertValidHeadingOrder(page, "/settings");

        await page.goto("/search", { waitUntil: "networkidle" });
        await expect(page).toHaveTitle("Search · Almetia");
        await page
          .getByRole("textbox", { name: "Search query" })
          .fill("Systems");
        await page.getByRole("button", { name: "Search", exact: true }).click();
        await expect(
          page.getByText("Thinking in Systems").first(),
        ).toBeVisible();
        expect(
          ((await page.locator("main").textContent()) ?? "").toLowerCase(),
        ).not.toContain("pgvector");
        await assertValidHeadingOrder(page, "/search");

        await page.goto(`/documents/${unreadDoc.document.id}`, {
          waitUntil: "networkidle",
        });
        await expect(page).toHaveTitle("Reader · Almetia");
        await expect(
          page.getByRole("heading", { level: 2, name: "Systems Overview" }),
        ).toBeVisible();
        await expect(
          page.getByRole("heading", { level: 3, name: "Deep Leverage" }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "More document actions" })
          .click();
        await page
          .getByRole("menuitem", { name: "Highlights and details" })
          .click();
        await expect(
          page.getByRole("heading", { level: 2, name: "Reader AI" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        expect(
          ((await page.locator("main").textContent()) ?? "").toLowerCase(),
        ).not.toContain("ghostreader");
        await assertValidHeadingOrder(page, "/documents/[id]");

        for (const [route, expectedTitle] of [
          ["/inbox", "Inbox · Almetia"],
          ["/library", "Library · Almetia"],
          ["/feeds", "Feeds · Almetia"],
        ] as const) {
          await page.goto(route, { waitUntil: "networkidle" });
          await expect(page).toHaveTitle(expectedTitle);
          await assertValidHeadingOrder(page, route);
        }

        for (const route of [
          "/highlights",
          "/notes",
          `/projects/${savedProject.project.id}`,
          "/import",
          "/settings",
        ]) {
          await page.goto(route, { waitUntil: "networkidle" });
          for (const theme of ["light", "dark"] as const) {
            await applyTheme(page, theme);
            const violations = await runSeriousAxeCheck(page);
            expect(
              violations,
              `Axe serious/critical violations on ${route} (${theme})`,
            ).toEqual([]);
          }
        }

        expect(trpcRequests.length).toBeGreaterThan(0);
        expect(v1Requests).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await deleteSeededUser(created.id);
      }
    },
  );
});
