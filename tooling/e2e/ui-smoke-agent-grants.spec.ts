import { createHash } from "node:crypto";
import { bootSpaceDb } from "@almetia/db";
import { expect } from "@playwright/test";
import { z } from "zod";
import {
  API_BASE_URL,
  applyTheme,
  applyViewportAndCheck,
  generateMagicLinkHash,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
  signInPortal,
  smokeTest,
  VerifyTokenResponseSchema,
} from "./ui-smoke-helpers";

const ACTIVE_DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const RegisterResponseSchema = z.object({
  client_id: z.string(),
  redirect_uris: z.array(z.string()),
});

const TokenResponseSchema = z.object({
  token: z.object({ id: z.uuid() }),
});

smokeTest.describe(
  "Almetia UI axe smoke: Agent Grants and OAuth consent (B19)",
  () => {
    smokeTest(
      "Settings Agent Grants Share Preview, create, audit, revoke, and browser /oauth/authorize consent pass in light and dark with 0 axe errors and 0 /v1 calls [criterion:B19-UI-1] [control:b19-ui-smoke]",
      async ({ page, seeded }) => {
        const hash = await generateMagicLinkHash(seeded.email);
        const verifyRes = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_ANON_KEY,
            "content-type": "application/json",
          },
          body: JSON.stringify({ type: "magiclink", token_hash: hash }),
        });
        expect(verifyRes.ok).toBe(true);
        const { access_token: jwt } = VerifyTokenResponseSchema.parse(
          await verifyRes.json(),
        );

        const projectRes = await fetch(`${API_BASE_URL}/v1/projects`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${jwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Agent Grant Smoke Project",
            descriptionMarkdown: "Shared project for B19 axe smoke.",
          }),
        });
        expect(projectRes.ok).toBe(true);

        const tokenRes = await fetch(`${API_BASE_URL}/v1/space/tokens`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${jwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "B19 Smoke PAT",
            scopes: [
              "projects:read",
              "documents:read",
              "highlights:read",
              "source:read",
            ],
          }),
        });
        expect(tokenRes.ok).toBe(true);
        TokenResponseSchema.parse(await tokenRes.json());

        const redirectUri = "http://127.0.0.1:4889/callback";
        const registerRes = await fetch(`${API_BASE_URL}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Smoke MCP Client",
            redirect_uris: [redirectUri],
            token_endpoint_auth_method: "none",
          }),
        });
        expect(registerRes.status).toBe(201);
        const client = RegisterResponseSchema.parse(await registerRes.json());

        try {
          const trpcRequests: string[] = [];
          const v1Requests: string[] = [];
          page.on("request", (req) => {
            const pathname = new URL(req.url()).pathname;
            if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
            if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
          });

          await signInPortal(page, seeded.email);

          await page.goto("/settings", { waitUntil: "networkidle" });
          await expect(
            page.getByRole("heading", { name: "Agent Grants" }),
          ).toBeVisible();

          await page.getByRole("button", { name: "New grant" }).click();
          await page
            .getByRole("textbox", { name: "Grant label" })
            .fill("Smoke PAT Grant");
          await page
            .getByRole("button", { name: "Agent Grant Smoke Project" })
            .click();
          await expect(page.getByText(/Snapshots private/)).toBeVisible();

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
                `Serious axe issues on /settings Agent Grants (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
          await page.getByRole("button", { name: "Create grant" }).click();
          await expect(page.getByText("Smoke PAT Grant")).toBeVisible();

          await page
            .getByRole("button", { name: "Audit for Smoke PAT Grant" })
            .click();
          await expect(
            page.getByText("No events in the last 90 days."),
          ).toBeVisible();

          await page
            .getByRole("button", { name: "Revoke Smoke PAT Grant" })
            .click();
          await page.getByRole("button", { name: /^Revoke grant$/ }).click();
          await expect(
            page.locator("#agent-grants").getByText("Revoked", { exact: true }),
          ).toBeVisible();

          const codeChallenge = createHash("sha256")
            .update("V".repeat(48))
            .digest("base64url");
          const query = new URLSearchParams({
            client_id: client.client_id,
            response_type: "code",
            redirect_uri: redirectUri,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
            state: "smoke-state",
          });
          await page.goto(`/oauth/authorize?${query.toString()}`, {
            waitUntil: "networkidle",
          });
          await expect(
            page.getByRole("heading", { name: "Authorize an MCP client" }),
          ).toBeVisible();
          await expect(page.getByText("Smoke MCP Client")).toBeVisible();
          await page
            .getByRole("button", { name: "Agent Grant Smoke Project" })
            .click();
          await expect(page.getByText(/Snapshots private/)).toBeVisible();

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
                `Serious axe issues on /oauth/authorize (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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

          expect(
            trpcRequests.some((p) => p.includes("/trpc/grants.list")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/grants.preview")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/grants.create")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) => p.includes("/trpc/grants.revoke")),
          ).toBe(true);
          expect(
            trpcRequests.some((p) =>
              p.includes("/trpc/grants.inspectOAuthClient"),
            ),
          ).toBe(true);
          expect(v1Requests).toEqual([]);
        } finally {
          const spaceDb = bootSpaceDb({
            connectionString: ACTIVE_DB_URL,
            max: 1,
          });
          try {
            await spaceDb.client`delete from private.oauth_clients where client_id = ${client.client_id}`;
          } finally {
            await spaceDb.close();
          }
        }
      },
    );
  },
);
