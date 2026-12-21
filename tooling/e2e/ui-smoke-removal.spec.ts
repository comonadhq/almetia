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
