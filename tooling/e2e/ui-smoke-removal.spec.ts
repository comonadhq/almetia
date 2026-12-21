import { createHash, randomUUID } from "node:crypto";
import { bootSpaceDb } from "@almetia/db";
import {
  AGENT_FULL_OPERATIONS,
  AgentRequestStatusSchema,
} from "@almetia/schemas";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { z } from "zod";
import {
  API_BASE_URL,
  applyTheme,
  applyViewportAndCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

function openDb() {
  return bootSpaceDb({
    connectionString:
      process.env.ALMETIA_TEST_DATABASE_URL ??
      process.env.DATABASE_URL ??
      "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
    max: 1,
  });
}

async function checkDialog(page: Page, info: TestInfo) {
  for (const theme of ["light", "dark"] as const) {
    await applyTheme(page, theme);
    for (const width of [375, 768, 1440]) {
      const violations = await applyViewportAndCheck(page, {
        viewport: { width, height: 812 },
      });
      expect(violations, `${width}px ${theme}`).toEqual([]);
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      expect(
        await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath(`${theme}-${width}.png`) });
    }
  }
}

smokeTest(
  "a reader cancels, then approves one connected app request in Settings [control:request-browser]",
  async ({ page, seeded }, info) => {
    const db = openDb();
    const q = db.client;
    try {
      const [space] =
        await q`select id from public.spaces where owner_id=${seeded.userId}`;
      const spaceId = z.uuid().parse(space?.id);
      const tokenId = randomUUID();
      const raw = `alm_pat_${randomUUID()}`;
      const digest = createHash("sha256").update(raw).digest("hex");
      const operations = [...AGENT_FULL_OPERATIONS];
      await q`insert into private.api_tokens (id,space_id,name,token_hash,scopes)
        values (${tokenId},${spaceId},'Reading companion',${digest},${operations})`;
      await q`insert into public.agent_grants (space_id,api_token_id,label,operations,expires_at,scope_kind)
        values (${spaceId},${tokenId},'Reading companion',${operations},now()+interval '1 day','entire_library')`;
      const input = {
        operationId: randomUUID(),
        action: {
          kind: "delete_highlight",
          highlightId: seeded.standaloneHighlightId,
        },
      };
      const propose = async () => {
        const response = await fetch(
          `${API_BASE_URL}/v1/agent-requests/propose`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${raw}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          },
        );
        expect(response.ok).toBe(true);
        return AgentRequestStatusSchema.parse(await response.json());
      };
      const initial = await propose();
      expect(initial.status).toBe("pending");
      await signInPortal(page, seeded.email);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/settings#agent-requests", { waitUntil: "networkidle" });
      const requests = page.getByRole("region", {
        name: "Agent Requests",
        exact: true,
      });
      const review = requests.getByRole("button", {
        name: /^Review Delete Highlight .* from Reading companion$/,
      });
      await expect(review).toBeVisible();
      await review.press("Enter");
      const dialog = page.getByRole("alertdialog", {
        name: "Delete Highlight?",
      });
      await expect(
        dialog.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await checkDialog(page, info);
      await page.keyboard.press("Escape");
      await expect(review).toBeFocused();
      expect(await propose()).toEqual(initial);
      await review.click();
      await dialog.getByRole("button", { name: "Approve request" }).click();
      await expect(requests.getByRole("status")).toContainText("Approved");
      await expect(review).toHaveCount(0);
      expect(await propose()).toEqual({ ...initial, status: "approved" });
      expect(
        await q`select id from public.highlights where id=${seeded.standaloneHighlightId} and deleted_at is null`,
      ).toHaveLength(0);
      expect(
        await q`select id from public.highlights where document_id=${seeded.documentId} and deleted_at is null`,
      ).toHaveLength(2);
    } finally {
      await db.close();
    }
  },
);

for (const include of [false, true]) {
  smokeTest(
    include
      ? "a changed selection requires a new choice before deleting passages [control:impact-browser] [control:delete-browser]"
      : "the reader keeps the two passages and their schedule by default [control:keep-browser]",
    async ({ page, seeded }, info) => {
      const db = openDb();
      const q = db.client;
      const doc = seeded.documentId;
      try {
        const passages = z
          .array(z.object({ id: z.uuid() }))
          .length(2)
          .parse(
            await q`select id from public.highlights where document_id=${doc} and deleted_at is null`,
          );
        const ids = passages.map((p) => p.id);
        const cards = () =>
          q`select id,due_at from public.recall_cards where highlight_id=any(${ids}::uuid[]) and deleted_at is null`;
        const before = await cards();
        expect(before).toHaveLength(1);
        await signInPortal(page, seeded.email);
        await page.setViewportSize({ width: 375, height: 812 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(`/documents/${doc}`, { waitUntil: "networkidle" });
        const menu = page.getByRole("button", {
          name: "More document actions",
        });
        const open = async () => {
          await menu.click();
          await page.getByRole("menuitem", { name: "Delete document" }).click();
        };
        await open();
        const dialog = page.getByRole("alertdialog");
        const impact = dialog.getByRole("status");
        const choice = dialog.getByRole("checkbox", {
          name: "Also delete these Highlights",
        });
        await expect(impact).toContainText("Keep 2 Highlights");
        await expect(impact).toContainText(
          "1 card. Its schedule stays the same.",
        );
        await expect(choice).not.toBeChecked();
        if (include) {
          await choice.check();
          await expect(impact).toContainText("Delete 2 Highlights");
          await q`insert into public.highlights(space_id,document_id,text,content_hash)
            select space_id,id,'A third passage','new-passage' from public.documents where id=${doc}`;
          const all = dialog.getByRole("button", {
            name: "Delete document and Highlights",
          });
          await all.click();
          await expect(dialog.getByRole("alert")).toContainText("changed");
          expect(
            await q`select id from public.highlights where document_id=${doc} and deleted_at is null`,
          ).toHaveLength(3);
          await dialog.getByRole("button", { name: "Refresh preview" }).click();
          await expect(impact).toContainText("Keep 3 Highlights");
          await expect(choice).not.toBeChecked();
          await choice.check();
          await expect(impact).toContainText("Delete 3 Highlights");
          await all.click();
        } else {
          await checkDialog(page, info);
          await page.keyboard.press("Escape");
          await expect(menu).toBeFocused();
          await open();
          await expect(impact).toContainText("Keep 2 Highlights");
          await dialog
            .getByRole("button", { name: "Delete document", exact: true })
            .click();
        }
        await expect(dialog).toHaveCount(0);
        expect(
          await q`select id from public.documents where id=${doc} and deleted_at is null`,
        ).toHaveLength(0);
        expect(
          await q`select id from public.highlights where converted_from_document_id=${doc} and document_id is null and deleted_at is null`,
        ).toHaveLength(include ? 0 : 2);
        expect(
          await q`select id from public.highlights where id=${seeded.standaloneHighlightId} and deleted_at is null`,
        ).toHaveLength(1);
        expect(Array.from(await cards())).toEqual(
          include ? [] : Array.from(before),
        );
      } finally {
        await db.close();
      }
    },
  );
}

smokeTest(
  "Pause and Resume keep both cards, then removal keeps the passage [control:pause-browser] [control:end-browser]",
  async ({ page, seeded }, info) => {
    const db = openDb();
    const q = db.client;
    try {
      const [row] =
        await q`select h.id,h.space_id from public.highlights h join public.recall_cards c on c.highlight_id=h.id
        where h.document_id=${seeded.documentId} and c.deleted_at is null`;
      const { id, space_id: spaceId } = z
        .object({ id: z.uuid(), space_id: z.uuid() })
        .parse(row);
      await q`insert into public.recall_cards (space_id, highlight_id, mode, front, back)
        values (${spaceId},${id},'qa','Which detail helps daily reading?','Clear contrast')`;
      await q`update public.recall_cards set due_at=now()-interval '1 day' where highlight_id=${id}`;
      const cards = () =>
        q`select id,due_at,reps from public.recall_cards where highlight_id=${id} and deleted_at is null order by id`;
      const before = await cards();
      expect(before).toHaveLength(2);
      await signInPortal(page, seeded.email);
      await page.setViewportSize({ width: 375, height: 812 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/review", { waitUntil: "networkidle" });
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      await expect(button("Pause")).toBeVisible();
      await button("Pause").click();
      await expect(button("Pause")).toHaveCount(0);
      await button("Paused subjects").click();
      const paused = page.getByRole("dialog", { name: "Paused subjects" });
      await expect(paused).toContainText("2 cards");
      await paused.getByRole("button", { name: "Resume" }).click();
      await expect(button("Pause")).toBeVisible();
      expect(await cards()).toEqual(before);
      const more = button("More practice actions");
      await more.press("Enter");
      const remove = page.getByRole("menuitem", { name: "Remove from memory" });
      await remove.press("Enter");
      await expect(
        page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
      await more.click();
      await remove.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog.getByRole("status")).toContainText("retire 2 cards");
      await checkDialog(page, info);
      await dialog.getByRole("button", { name: "Remove from memory" }).click();
      await expect(dialog).toHaveCount(0);
      expect(await cards()).toHaveLength(0);
      expect(
        await q`select id from public.highlights where id=${id} and deleted_at is null`,
      ).toHaveLength(1);
      expect(
        await q`select id from public.review_events where highlight_id=${id}`,
      ).toHaveLength(0);
    } finally {
      await db.close();
    }
  },
);
