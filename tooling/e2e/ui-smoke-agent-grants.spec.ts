import { createHash } from "node:crypto";
import { bootSpaceDb } from "@almetia/db";
import { AGENT_FULL_OPERATIONS } from "@almetia/schemas";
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
      "A reader can cancel or connect one library with no Projects [control:empty-library-consent] [control:renew-in-portal]",
      async ({ page, seeded }) => {
        const db = bootSpaceDb({ connectionString: ACTIVE_DB_URL, max: 1 });
        const callback = "http://127.0.0.1:4889/library";
        const name = "Reading assistant";
        const registration = await fetch(`${API_BASE_URL}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: [callback],
          }),
        });
        expect(registration.status).toBe(201);
        const { client_id: clientId } = RegisterResponseSchema.parse(
          await registration.json(),
        );
        try {
          await db.client`update public.projects set deleted_at=now() where id=${seeded.projectId}`;
          expect(
            await db.client`select p.id from public.projects p join public.spaces s on s.id=p.space_id
          where s.owner_id=${seeded.userId} and p.deleted_at is null`,
          ).toHaveLength(0);
          const query = new URLSearchParams({
            client_id: clientId,
            response_type: "code",
            redirect_uri: callback,
            code_challenge: createHash("sha256")
              .update("L".repeat(48))
              .digest("base64url"),
            code_challenge_method: "S256",
            state: "return-to-library",
            scope: [...AGENT_FULL_OPERATIONS, "offline_access"].join(" "),
          });
          const checkConsent = async () => {
            await expect(
              page.getByRole("radio", { name: "Entire library" }),
            ).toBeChecked();
            await expect(
              page.getByRole("radio", { name: "Read only" }),
            ).toBeChecked();
            await expect(
              page.getByText(/127\.0\.0\.1:4889/).first(),
            ).toBeVisible();
          };
          const connections = () =>
            db.client`select scope_kind, operations from public.agent_grants where oauth_client_id=${clientId}`;
          await page.route(callback + "**", (route) =>
            route.fulfill({ status: 200, body: "Return to your assistant" }),
          );
          await page.setViewportSize({ width: 375, height: 812 });
          const target = "/oauth/authorize?" + query.toString();
          await page.goto(API_BASE_URL + target);
          const login = new URL(page.url());
          expect(login.pathname).toBe("/login");
          const returnPath = login.searchParams.get("next");
          expect(returnPath).toBe(target);
          const confirmation = new URLSearchParams({
            token_hash: await generateMagicLinkHash(seeded.email),
            type: "magiclink",
            next: z.string().parse(returnPath),
          });
          await page.goto("/auth/confirm?" + confirmation.toString());
          await page
            .getByRole("button", { name: "Continue to Almetia" })
            .click();
          await checkConsent();
          expect(new URL(page.url()).searchParams.toString()).toBe(
            query.toString(),
          );
          await page.getByRole("button", { name: /cancel/i }).press("Enter");
          await page.waitForURL(callback + "**");
          const denied = new URL(page.url()).searchParams;
          expect(denied.get("error")).toBe("access_denied");
          expect(denied.get("state")).toBe("return-to-library");
          expect(denied.has("code")).toBe(false);
          expect(await connections()).toHaveLength(0);
          const badCallback = new URLSearchParams(query);
          badCallback.set("redirect_uri", callback + "/unknown");
          await page.goto("/oauth/authorize?" + badCallback.toString());
          await expect(
            page.getByText("Unknown OAuth client or redirect URI"),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: /^Allow / }),
          ).toHaveCount(0);
          expect(await connections()).toHaveLength(0);
          await page.goto(target);
          await checkConsent();
          await expect(
            page.getByText(/can renew access automatically/),
          ).toBeVisible();
          await page.getByRole("radio", { name: "Full access" }).press("Space");
          await expect(
            page.getByRole("region", { name: "Share Preview" }),
          ).toContainText("Snapshots shared");
          await expect(
            page.getByText(/Without a Project, links go to Inbox/),
          ).toBeVisible();
          const allow = page.getByRole("button", {
            name: "Allow Reading assistant",
          });
          await expect(allow).toBeEnabled();
          await allow.press("Enter");
          await page.waitForURL(callback + "**");
          const approved = new URL(page.url()).searchParams;
          expect(approved.get("state")).toBe("return-to-library");
          expect(approved.get("code")).toBeTruthy();
          expect([...(await connections())]).toEqual([
            {
              scope_kind: "entire_library",
              operations: [...AGENT_FULL_OPERATIONS],
            },
          ]);
          const exchange = async (fields: Record<string, string>) => {
            const response = await fetch(`${API_BASE_URL}/oauth/token`, {
              method: "POST",
              body: new URLSearchParams({ client_id: clientId, ...fields }),
            });
            expect(response.status).toBe(200);
            return z
              .object({ refresh_token: z.string(), scope: z.string() })
              .parse(await response.json());
          };
          const first = await exchange({
            code: z.string().parse(approved.get("code")),
            grant_type: "authorization_code",
            code_verifier: "L".repeat(48),
            redirect_uri: callback,
          });
          const next = await exchange({
            grant_type: "refresh_token",
            refresh_token: first.refresh_token,
          });
          expect(next.refresh_token).not.toBe(first.refresh_token);
          expect(next.scope).toBe(
            [...AGENT_FULL_OPERATIONS, "offline_access"].join(" "),
          );
          await page.goto("/settings#agent-grants");
          await expect(
            page.getByText(/The app can renew access until/),
          ).toBeVisible();
          const revoked = await fetch(`${API_BASE_URL}/oauth/revoke`, {
            method: "POST",
            body: new URLSearchParams({
              client_id: clientId,
              token: next.refresh_token,
            }),
          });
          expect(revoked.ok).toBe(true);
          await page.reload();
          await expect(
            page.getByText("Reconnect", { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText(/The app can renew access until/),
          ).toHaveCount(0);
        } finally {
          await db.client`delete from private.oauth_clients where client_id=${clientId}`;
          await db.close();
        }
      },
    );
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
        const db = bootSpaceDb({ connectionString: ACTIVE_DB_URL, max: 1 });
        try {
          await db.client`insert into public.projects(space_id,name)
            select s.id,'Extra Project '||x from public.spaces s cross join generate_series(1,101) x where s.owner_id=${seeded.userId}`;
        } finally {
          await db.close();
        }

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
          await page.getByRole("radio", { name: "Selected Projects" }).click();
          await expect(
            page.getByRole("region", { name: "Share Preview" }),
          ).toContainText("Select Projects to preview access.");
          await page
            .getByRole("searchbox", { name: "Search Projects" })
            .fill("Agent Grant Smoke");
          await page
            .getByRole("button", { name: "Agent Grant Smoke Project" })
            .press("Space");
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
            .getByRole("button", { name: "Edit access for Smoke PAT Grant" })
            .click();
          await expect(
            page.getByRole("radio", { name: "Selected Projects" }),
          ).toBeChecked();
          await page.getByRole("radio", { name: "Entire library" }).click();
          await expect(
            page.getByRole("region", { name: "Share Preview" }),
          ).toContainText("Entire library");
          await page.getByRole("button", { name: "Save access" }).click();
          await expect(
            page.getByRole("button", { name: "Copy new token" }),
          ).toBeVisible();
          await page.getByRole("button", { name: "Hide new token" }).click();
          await expect(
            page.getByRole("button", { name: "Copy new token" }),
          ).toHaveCount(0);
          await expect(
            page.locator("#agent-grants").getByText(/^Entire library · /),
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
          await expect(
            page.getByText("Smoke MCP Client", { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Allow Smoke MCP Client" }),
          ).toBeVisible();
          await page.getByRole("radio", { name: "Selected Projects" }).click();
          await expect(
            page.getByRole("region", { name: "Share Preview" }),
          ).toContainText("Select Projects to preview access.");
          await page
            .getByRole("searchbox", { name: "Search Projects" })
            .fill("Agent Grant Smoke");
          await page
            .getByRole("button", { name: "Agent Grant Smoke Project" })
            .press("Space");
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
            trpcRequests.some((p) => p.includes("/trpc/grants.update")),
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
