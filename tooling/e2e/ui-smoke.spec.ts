import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { z } from "zod";

const SUPABASE_URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54921";
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ??
  `http://127.0.0.1:${process.env.ALMETIA_UI_SMOKE_API_PORT ?? 3602}`;
const OVERRIDE_DATABASE_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  undefined;

export interface AxeViolation {
  readonly id: string;
  readonly impact: string;
  readonly description: string;
  readonly nodes: number;
}

export interface SmokeVisitOptions {
  readonly theme?: "light" | "dark" | undefined;
  readonly viewport?:
    { readonly width: number; readonly height: number } | undefined;
  readonly screenshotPath?: string | undefined;
}

export interface SmokeRoutesOptions {
  readonly page: Page;
  readonly themes?: readonly ("light" | "dark")[] | undefined;
  readonly viewports?:
    | readonly {
        readonly name: string;
        readonly width: number;
        readonly height: number;
      }[]
    | undefined;
  readonly screenshotDir?: string | undefined;
  readonly checkSidewaysScroll?: boolean | undefined;
}

const AdminUserResponseSchema = z.object({
  id: z.string(),
  email: z.string().optional(),
});

const GenerateLinkResponseSchema = z.object({
  hashed_token: z.string().optional(),
  properties: z
    .object({
      hashed_token: z.string(),
    })
    .optional(),
});

const VerifyTokenResponseSchema = z.object({
  access_token: z.string(),
});

const SaveUrlResponseSchema = z.object({
  document: z.object({
    id: z.string(),
    title: z.string(),
  }),
});

const SERIOUS_IMPACTS = new Set(["serious", "critical"]);

async function runSeriousAxeCheck(
  page: Page,
): Promise<readonly AxeViolation[]> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  return results.violations
    .filter(
      (v) =>
        v.impact !== undefined &&
        v.impact !== null &&
        SERIOUS_IMPACTS.has(v.impact),
    )
    .map((v) => ({
      id: v.id,
      impact: v.impact ?? "serious",
      description: v.description,
      nodes: v.nodes.length,
    }));
}

export async function visit(
  page: Page,
  route: string,
  options?: SmokeVisitOptions,
): Promise<readonly AxeViolation[]> {
  if (options?.viewport !== undefined) {
    await page.setViewportSize(options.viewport);
  }
  if (options?.theme !== undefined) {
    await page.emulateMedia({ colorScheme: options.theme });
  }
  await page.goto(route, { waitUntil: "networkidle" });
  if (options?.theme !== undefined) {
    const scheme = options.theme;
    await page.evaluate((nextScheme) => {
      document.documentElement.setAttribute("data-color-scheme", nextScheme);
    }, scheme);
    await page.waitForTimeout(100);
  }
  if (options?.screenshotPath !== undefined) {
    await page.screenshot({ path: options.screenshotPath, fullPage: true });
  }
  return runSeriousAxeCheck(page);
}

export type SmokeRoutes = readonly string[];
export type SmokeVerdict = Promise<void>;

export async function smokeRoutes(
  routes: SmokeRoutes,
  options?: SmokeRoutesOptions,
): SmokeVerdict {
  if (options === undefined) {
    return;
  }
  const themes = options.themes ?? (["light", "dark"] as const);
  const viewports =
    options.viewports ??
    ([
      { name: "desktop-1440", width: 1440, height: 900 },
      { name: "mobile-375", width: 375, height: 812 },
    ] as const);

  if (options.screenshotDir !== undefined) {
    mkdirSync(options.screenshotDir, { recursive: true });
  }

  for (const route of routes) {
    for (const theme of themes) {
      for (const viewport of viewports) {
        const safeName =
          route === "/"
            ? "inbox"
            : route.startsWith("/documents/")
              ? "reader"
              : route.replace(/^\//, "").replace(/[^a-zA-Z0-9_-]+/g, "-");
        const screenshotPath =
          options.screenshotDir !== undefined
            ? join(
                options.screenshotDir,
                `${safeName}-${theme}-${viewport.width}.png`,
              )
            : undefined;
        const violations = await visit(options.page, route, {
          theme,
          viewport: { width: viewport.width, height: viewport.height },
          screenshotPath,
        });

        const currentPath = new URL(options.page.url()).pathname;
        expect(
          currentPath,
          `Expected to stay on ${route}, ended on ${currentPath}`,
        ).toBe(route);

        expect(
          violations,
          `Serious axe issues on ${route} (${theme}, ${viewport.width}px): ${JSON.stringify(violations)}`,
        ).toEqual([]);

        if (options.checkSidewaysScroll && viewport.width <= 375) {
          const overflow = await options.page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          );
          expect(
            overflow,
            `Sideways scroll of ${overflow}px on ${route} (${theme}, 375px)`,
          ).toBeLessThanOrEqual(1);
        }
      }
    }
  }
}

interface SeededSession {
  readonly userId: string;
  readonly email: string;
  readonly loginTokenHash: string;
  readonly documentId: string;
}

async function mirrorSeededUser(userId: string, email: string): Promise<void> {
  if (OVERRIDE_DATABASE_URL === undefined) {
    return;
  }
  const spaceDb = bootSpaceDb({
    connectionString: OVERRIDE_DATABASE_URL,
    max: 1,
  });
  try {
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}, ${email})
      on conflict (id) do nothing
    `;
  } finally {
    await spaceDb.close();
  }
}

async function cleanupMirroredUser(userId: string): Promise<void> {
  if (OVERRIDE_DATABASE_URL === undefined) {
    return;
  }
  const spaceDb = bootSpaceDb({
    connectionString: OVERRIDE_DATABASE_URL,
    max: 1,
  });
  try {
    await spaceDb.client`
      delete from auth.users where id = ${userId}
    `;
  } finally {
    await spaceDb.close();
  }
}

async function createSeededUser(): Promise<SeededSession> {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `ui-smoke-${unique}@almetia.test`;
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
  if (!createRes.ok) {
    throw new Error(
      `Failed to create smoke user: ${createRes.status} ${await createRes.text()}`,
    );
  }
  const created = AdminUserResponseSchema.parse(await createRes.json());
  try {
    await mirrorSeededUser(created.id, email);

    const seedLinkRes = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/generate_link`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ type: "magiclink", email }),
      },
    );
    if (!seedLinkRes.ok) {
      throw new Error(`Failed to generate seed link: ${seedLinkRes.status}`);
    }
    const seedLink = GenerateLinkResponseSchema.parse(await seedLinkRes.json());
    const seedHash = seedLink.properties?.hashed_token ?? seedLink.hashed_token;
    if (seedHash === undefined) {
      throw new Error("Supabase generate_link omitted hashed_token");
    }

    const verifyRes = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "magiclink", token_hash: seedHash }),
    });
    if (!verifyRes.ok) {
      throw new Error(
        `Failed to verify seed token: ${verifyRes.status} ${await verifyRes.text()}`,
      );
    }
    const verified = VerifyTokenResponseSchema.parse(await verifyRes.json());
    const apiHeaders = {
      authorization: `Bearer ${verified.access_token}`,
      "content-type": "application/json",
    };

    const saveRes = await fetch(`${API_BASE_URL}/v1/documents/save-url`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        url: `https://almetia.com/smoke/${unique}`,
        title: "Spaced Memory and Commonplace Reading",
      }),
    });
    if (!saveRes.ok) {
      throw new Error(
        `Failed to seed smoke document: ${saveRes.status} ${await saveRes.text()}`,
      );
    }
    const savedDoc = SaveUrlResponseSchema.parse(await saveRes.json());

    await fetch(`${API_BASE_URL}/v1/documents/triage`, {
      method: "PATCH",
      headers: apiHeaders,
      body: JSON.stringify({
        documentId: savedDoc.document.id,
        readingStatus: "inbox",
        brainStatus: "evergreen",
      }),
    });

    await fetch(`${API_BASE_URL}/v1/highlights`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        documentId: savedDoc.document.id,
        text: "Clear visual contrast keeps daily reading and recall calm across light and dark modes.",
        note: "Smoke verification passage",
      }),
    });

    const loginLinkRes = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/generate_link`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ type: "magiclink", email }),
      },
    );
    if (!loginLinkRes.ok) {
      throw new Error(`Failed to generate login link: ${loginLinkRes.status}`);
    }
    const loginLink = GenerateLinkResponseSchema.parse(
      await loginLinkRes.json(),
    );
    const loginTokenHash =
      loginLink.properties?.hashed_token ?? loginLink.hashed_token;
    if (loginTokenHash === undefined) {
      throw new Error("Supabase generate_link omitted login hashed_token");
    }

    return {
      userId: created.id,
      email,
      loginTokenHash,
      documentId: savedDoc.document.id,
    };
  } catch (err) {
    await deleteSeededUser(created.id);
    throw err;
  }
}

async function deleteSeededUser(userId: string): Promise<void> {
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
    method: "DELETE",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  await cleanupMirroredUser(userId);
}

test.describe("Almetia UI axe smoke", () => {
  let seeded: SeededSession | null = null;

  test.beforeAll(async () => {
    seeded = await createSeededUser();
  });

  test.afterAll(async () => {
    if (seeded !== null) {
      await deleteSeededUser(seeded.userId);
    }
  });

  test("negative control page fails axe serious violation check", async ({
    page,
  }) => {
    await page.setContent(`<!doctype html>
      <html lang="en">
        <head><title>Broken Control Page</title></head>
        <body style="background:hsl(0 0% 100%);color:hsl(0 0% 96%);">
          <main>
            <button></button>
            <p>Unreadable low contrast text</p>
          </main>
        </body>
      </html>`);
    const violations = await runSeriousAxeCheck(page);
    expect(violations.length).toBeGreaterThan(0);
  });

  test("seeded user visits portal routes in light and dark with zero serious axe issues [control:ui-smoke]", async ({
    page,
  }) => {
    expect(seeded).not.toBeNull();
    if (seeded === null) {
      return;
    }

    const screenshotDir = process.env.ALMETIA_UI_SCREENSHOT_DIR;
    await smokeRoutes(["/login"], {
      page,
      screenshotDir,
      checkSidewaysScroll: true,
    });

    await page.goto(
      `/auth/confirm?token_hash=${encodeURIComponent(seeded.loginTokenHash)}&type=magiclink&next=/`,
      { waitUntil: "networkidle" },
    );
    await page.getByRole("button", { name: "Continue to Almetia" }).click();
    await page.waitForURL((url) => url.pathname === "/", { timeout: 15_000 });

    const portalRoutes = [
      "/",
      "/library",
      `/documents/${seeded.documentId}`,
      "/recall",
      "/brain",
      "/import",
      "/settings",
    ] as const;

    const trpcRequests: string[] = [];
    const v1Requests: string[] = [];
    page.on("request", (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
      if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
    });

    await smokeRoutes(portalRoutes, {
      page,
      screenshotDir,
      checkSidewaysScroll: true,
    });

    expect(trpcRequests.length).toBeGreaterThan(0);
    expect(v1Requests).toEqual([]);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "networkidle" });
    const navTrigger = page.getByRole("button", { name: "Open navigation" });
    await expect(navTrigger).toBeVisible();
    await navTrigger.click();
    const drawer = page.getByRole("dialog", { name: "Almetia" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Library" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    const mobilePaletteTrigger = page.getByRole("button", {
      name: "Open command palette",
    });
    await mobilePaletteTrigger.click();
    const mobilePalette = page.getByRole("dialog", { name: "Command palette" });
    await expect(mobilePalette).toBeVisible();
    const mobilePaletteBox = await mobilePalette.boundingBox();
    expect(mobilePaletteBox).not.toBeNull();
    if (mobilePaletteBox !== null) {
      const centerX = mobilePaletteBox.x + mobilePaletteBox.width / 2;
      expect(Math.abs(centerX - 375 / 2)).toBeLessThanOrEqual(2);
      expect(mobilePaletteBox.x).toBeGreaterThanOrEqual(0);
      expect(mobilePaletteBox.x + mobilePaletteBox.width).toBeLessThanOrEqual(
        375,
      );
    }
    await page.keyboard.press("Escape");
    await expect(mobilePalette).toBeHidden();

    const laterButton = page.getByRole("button", { name: "Later" }).first();
    await expect(laterButton).toBeVisible();
    await laterButton.click();
    const toastNotice = page.locator("[data-slot='toast']").first();
    await expect(toastNotice).toBeVisible();
    await expect(toastNotice).toContainText("Document updated.");
    const toastBox = await toastNotice.boundingBox();
    expect(toastBox).not.toBeNull();
    if (toastBox !== null) {
      expect(toastBox.x).toBeGreaterThanOrEqual(0);
      expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(375);
    }
    const toastOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(toastOverflow).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette).toBeVisible();
    const desktopPaletteBox = await palette.boundingBox();
    expect(desktopPaletteBox).not.toBeNull();
    if (desktopPaletteBox !== null) {
      const centerX = desktopPaletteBox.x + desktopPaletteBox.width / 2;
      expect(Math.abs(centerX - 1440 / 2)).toBeLessThanOrEqual(2);
    }
    for (const target of [
      "Inbox",
      "Library",
      "Review",
      "Search",
      "Import",
      "Settings",
    ]) {
      await expect(palette.getByText(target, { exact: true })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    await page.goto("/import", { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: "Newsletter" }).click();
    const rotateTrigger = page.getByRole("button", { name: "Rotate address" });
    await expect(rotateTrigger).toBeEnabled();
    await rotateTrigger.click();
    const alertDialog = page.getByRole("alertdialog", {
      name: "Rotate inbox address?",
    });
    await expect(alertDialog).toBeVisible();
    const alertDesktopBox = await alertDialog.boundingBox();
    expect(alertDesktopBox).not.toBeNull();
    if (alertDesktopBox !== null) {
      const centerX = alertDesktopBox.x + alertDesktopBox.width / 2;
      expect(Math.abs(centerX - 1440 / 2)).toBeLessThanOrEqual(2);
    }
    await page.setViewportSize({ width: 375, height: 812 });
    const alertMobileBox = await alertDialog.boundingBox();
    expect(alertMobileBox).not.toBeNull();
    if (alertMobileBox !== null) {
      const centerX = alertMobileBox.x + alertMobileBox.width / 2;
      expect(Math.abs(centerX - 375 / 2)).toBeLessThanOrEqual(2);
      expect(alertMobileBox.x).toBeGreaterThanOrEqual(0);
      expect(alertMobileBox.x + alertMobileBox.width).toBeLessThanOrEqual(375);
    }
    await page.keyboard.press("Escape");
    await expect(alertDialog).toBeHidden();
  });
});
