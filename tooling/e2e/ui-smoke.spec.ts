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
const ACTIVE_DATABASE_URL =
  OVERRIDE_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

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

const StandaloneHighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.string(),
    text: z.string(),
  }),
});

const ProjectCreateResponseSchema = z.object({
  project: z.object({
    id: z.string(),
    name: z.string(),
  }),
});

const NoteCreateResponseSchema = z.object({
  note: z.object({
    id: z.string(),
    title: z.string(),
    slug: z.string(),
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

async function applyTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate(async (nextScheme) => {
    document.documentElement.setAttribute("data-color-scheme", nextScheme);
    document.documentElement.getBoundingClientRect();
    for (const animation of document.getAnimations()) {
      if (animation instanceof CSSTransition) {
        animation.finish();
      }
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, theme);
}

async function applyViewportAndCheck(
  page: Page,
  options?: Pick<SmokeVisitOptions, "viewport" | "screenshotPath">,
): Promise<readonly AxeViolation[]> {
  if (options?.viewport !== undefined) {
    await page.setViewportSize(options.viewport);
    await page.evaluate(async () => {
      document.documentElement.getBoundingClientRect();
      for (const animation of document.getAnimations()) {
        if (animation instanceof CSSTransition) {
          animation.finish();
        }
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
  }
  if (options?.screenshotPath !== undefined) {
    await page.screenshot({ path: options.screenshotPath, fullPage: true });
  }
  return runSeriousAxeCheck(page);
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
    await applyTheme(page, options.theme);
  }
  return applyViewportAndCheck(page, {
    screenshotPath: options?.screenshotPath,
  });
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
    const firstViewport = viewports[0];
    if (firstViewport !== undefined) {
      await options.page.setViewportSize({
        width: firstViewport.width,
        height: firstViewport.height,
      });
    }
    await options.page.goto(route, { waitUntil: "networkidle" });

    const currentPath = new URL(options.page.url()).pathname;
    expect(
      currentPath,
      `Expected to stay on ${route}, ended on ${currentPath}`,
    ).toBe(route);

    const safeName =
      route === "/"
        ? "today"
        : route.startsWith("/documents/")
          ? "reader"
          : route.startsWith("/projects/")
            ? "project-detail"
            : route.startsWith("/notes/")
              ? "note-detail"
              : route.replace(/^\//, "").replace(/[^a-zA-Z0-9_-]+/g, "-");

    for (const theme of themes) {
      await applyTheme(options.page, theme);
      for (const viewport of viewports) {
        const screenshotPath =
          options.screenshotDir !== undefined
            ? join(
                options.screenshotDir,
                `${safeName}-${theme}-${viewport.width}.png`,
              )
            : undefined;
        const violations = await applyViewportAndCheck(options.page, {
          viewport: { width: viewport.width, height: viewport.height },
          screenshotPath,
        });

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
  readonly documentId: string;
  readonly standaloneHighlightId: string;
  readonly projectId: string;
  readonly noteId: string;
  readonly citingNoteId: string;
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

    const seedHash = await generateMagicLinkHash(email);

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

    const seedMarkdownV1 = [
      "# Spaced Memory and Commonplace Reading",
      "",
      "Clear visual contrast keeps daily reading and recall calm across light and dark modes.",
      "",
      "A fleeting passage deleted after revision.",
    ].join("\n");
    const seedMarkdownV2 = [
      "# Spaced Memory and Commonplace Reading",
      "",
      "Introductory framing shifts offsets forward while preserving calm memory.",
      "",
      "Clear visual contrast keeps daily reading and recall calm across light and dark modes.",
      "",
      "> Spaced memory pairs slow reading with deliberate memory retrieval.",
      "",
      "- Capture passages without breaking reading flow.",
      "- Review evergreen ideas on a spaced cadence.",
    ].join("\n");

    let snapV1Id = "";
    const seedDb = bootSpaceDb({
      connectionString: ACTIVE_DATABASE_URL,
      max: 1,
    });
    try {
      const [docSpace] = await seedDb.client<{ space_id: string }[]>`
        select space_id from public.documents where id = ${savedDoc.document.id}
      `;
      if (docSpace !== undefined) {
        const [v1Row] = await seedDb.client<{ id: string }[]>`
          insert into public.document_snapshots (
            space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
          )
          values (
            ${docSpace.space_id},
            ${savedDoc.document.id},
            ${seedMarkdownV1},
            '<p>Spaced Memory</p>',
            'defuddle',
            ${`smoke-v1-${unique}`},
            now() - interval '1 hour'
          )
          returning id
        `;
        snapV1Id = v1Row?.id ?? "";
      }
    } finally {
      await seedDb.close();
    }

    await fetch(`${API_BASE_URL}/v1/documents/triage`, {
      method: "PATCH",
      headers: apiHeaders,
      body: JSON.stringify({
        documentId: savedDoc.document.id,
        readingStatus: "inbox",
        brainStatus: "evergreen",
      }),
    });

    const smokeHlResp = await fetch(`${API_BASE_URL}/v1/highlights`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        documentId: savedDoc.document.id,
        text: "Clear visual contrast keeps daily reading and recall calm across light and dark modes.",
        note: "Smoke verification passage",
        ...(snapV1Id.length > 0
          ? {
              anchor: {
                snapshotId: snapV1Id,
                exact:
                  "Clear visual contrast keeps daily reading and recall calm across light and dark modes.",
                prefix: "Spaced Memory and Commonplace Reading\n\n",
                suffix: "\n\nA fleeting passage deleted after revision.",
                startOffset: 39,
                endOffset: 125,
              },
            }
          : {}),
      }),
    });
    if (smokeHlResp.ok) {
      const smokeHl = (await smokeHlResp.json()) as {
        highlight?: { id?: string };
      };
      if (typeof smokeHl.highlight?.id === "string") {
        await fetch(`${API_BASE_URL}/v1/recall/cards`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            subject: { kind: "highlight", highlightId: smokeHl.highlight.id },
            mode: "cloze",
            front:
              "Clear visual contrast keeps {{c1::daily reading and recall}} calm across light and dark modes.",
            back: "daily reading and recall",
          }),
        });
      }
    }

    if (snapV1Id.length > 0) {
      await fetch(`${API_BASE_URL}/v1/highlights`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          documentId: savedDoc.document.id,
          text: "A fleeting passage deleted after revision.",
          note: "Expected unanchored badge",
          anchor: {
            snapshotId: snapV1Id,
            exact: "A fleeting passage deleted after revision.",
            prefix: "light and dark modes.\n\n",
            suffix: "",
            startOffset: 127,
            endOffset: 169,
          },
        }),
      });

      const seedDbV2 = bootSpaceDb({
        connectionString: ACTIVE_DATABASE_URL,
        max: 1,
      });
      try {
        const [docSpace] = await seedDbV2.client<{ space_id: string }[]>`
          select space_id from public.documents where id = ${savedDoc.document.id}
        `;
        if (docSpace !== undefined) {
          await seedDbV2.client`
            insert into public.document_snapshots (
              space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
            )
            values (
              ${docSpace.space_id},
              ${savedDoc.document.id},
              ${seedMarkdownV2},
              '<p>Spaced Memory v2</p>',
              'defuddle',
              ${`smoke-v2-${unique}`},
              now()
            )
          `;
          await seedDbV2.client`
            update public.documents set fetch_status = 'ready', reading_progress = 0.25 where id = ${savedDoc.document.id}
          `;
        }
      } finally {
        await seedDbV2.close();
      }
    }

    const standaloneRes = await fetch(
      `${API_BASE_URL}/v1/highlights/standalone`,
      {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          text: "A commonplace book turns fleeting passages into durable synthesis.",
          note: "Seeded standalone highlight",
          provenance: "verified",
          attributedTo: "Seneca",
          attributedWork: "Letters from a Stoic",
        }),
      },
    );
    if (!standaloneRes.ok) {
      throw new Error(
        `Failed to seed standalone highlight: ${standaloneRes.status} ${await standaloneRes.text()}`,
      );
    }
    const savedStandalone = StandaloneHighlightResponseSchema.parse(
      await standaloneRes.json(),
    );

    const projectRes = await fetch(`${API_BASE_URL}/v1/projects`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        name: "Commonplace Craft",
        descriptionMarkdown:
          "Research passages on commonplace reading and spaced memory.",
      }),
    });
    if (!projectRes.ok) {
      throw new Error(
        `Failed to seed smoke project: ${projectRes.status} ${await projectRes.text()}`,
      );
    }
    const savedProject = ProjectCreateResponseSchema.parse(
      await projectRes.json(),
    );

    const addItemsRes = await fetch(`${API_BASE_URL}/v1/projects/items`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        projectId: savedProject.project.id,
        items: [
          { kind: "document", documentId: savedDoc.document.id },
          { kind: "highlight", highlightId: savedStandalone.highlight.id },
        ],
      }),
    });
    if (!addItemsRes.ok) {
      throw new Error(
        `Failed to attach smoke project items: ${addItemsRes.status} ${await addItemsRes.text()}`,
      );
    }

    const baseNoteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        title: "Commonplace Synthesis",
        slug: "commonplace-synthesis",
        bodyMarkdown: `Builds on [Spaced Memory and Commonplace Reading](almetia://document/${savedDoc.document.id}?rel=supports).`,
      }),
    });
    if (!baseNoteRes.ok) {
      throw new Error(
        `Failed to seed base note: ${baseNoteRes.status} ${await baseNoteRes.text()}`,
      );
    }
    const savedBaseNote = NoteCreateResponseSchema.parse(
      await baseNoteRes.json(),
    );

    const citingNoteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        title: "Retrieval Practice Notes",
        slug: "retrieval-practice-notes",
        bodyMarkdown: `Cites [Commonplace Synthesis](almetia://note/${savedBaseNote.note.id}?rel=supports) for daily recall.`,
      }),
    });
    if (!citingNoteRes.ok) {
      throw new Error(
        `Failed to seed citing note: ${citingNoteRes.status} ${await citingNoteRes.text()}`,
      );
    }
    const savedCitingNote = NoteCreateResponseSchema.parse(
      await citingNoteRes.json(),
    );

    return {
      userId: created.id,
      email,
      documentId: savedDoc.document.id,
      standaloneHighlightId: savedStandalone.highlight.id,
      projectId: savedProject.project.id,
      noteId: savedBaseNote.note.id,
      citingNoteId: savedCitingNote.note.id,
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

async function generateMagicLinkHash(email: string): Promise<string> {
  const adminHeaders = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "content-type": "application/json",
  };
  const linkRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ type: "magiclink", email }),
  });
  if (!linkRes.ok) {
    throw new Error(`Failed to generate magic link: ${linkRes.status}`);
  }
  const parsed = GenerateLinkResponseSchema.parse(await linkRes.json());
  const hash = parsed.properties?.hashed_token ?? parsed.hashed_token;
  if (hash === undefined) {
    throw new Error("Supabase generate_link omitted hashed_token");
  }
  return hash;
}

async function signInPortal(page: Page, email: string): Promise<void> {
  const tokenHash = await generateMagicLinkHash(email);
  await page.goto(
    `/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=magiclink&next=/`,
    { waitUntil: "networkidle" },
  );
  await page.getByRole("button", { name: "Continue to Almetia" }).click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 15_000 });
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

  test("seeded user visits all M2 portal routes in light and dark with zero serious axe issues and zero /v1 calls [control:ui-smoke]", async ({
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

    await signInPortal(page, seeded.email);

    const portalRoutes = [
      "/",
      "/inbox",
      "/library",
      "/highlights",
      "/notes",
      `/notes/${seeded.noteId}`,
      "/projects",
      `/projects/${seeded.projectId}`,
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
  });

  test("seeded user completes M2 portal interactions with zero /v1 calls", async ({
    page,
  }) => {
    expect(seeded).not.toBeNull();
    if (seeded === null) {
      return;
    }

    const trpcRequests: string[] = [];
    const v1Requests: string[] = [];
    page.on("request", (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith("/trpc/")) trpcRequests.push(pathname);
      if (pathname.startsWith("/v1/")) v1Requests.push(pathname);
    });

    await signInPortal(page, seeded.email);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
    const navTrigger = page.getByRole("button", { name: "Open navigation" });
    await expect(navTrigger).toBeVisible();
    await navTrigger.click();
    const drawer = page.getByRole("dialog", { name: "Almetia" });
    await expect(drawer).toBeVisible();
    for (const navLabel of [
      "Today",
      "Inbox",
      "Library",
      "Highlights",
      "Projects",
    ]) {
      await expect(drawer.getByRole("link", { name: navLabel })).toBeVisible();
    }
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

    await page.goto("/inbox", { waitUntil: "networkidle" });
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
      "Today",
      "Inbox",
      "Library",
      "Highlights",
      "Projects",
      "Review",
      "Search",
      "Import",
      "Settings",
    ]) {
      await expect(palette.getByText(target, { exact: true })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    await page.route("**/trpc/projects.list*", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ message: "Simulated Projects outage" }),
      });
    });
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { name: "Due for Review" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Recent Highlights" }),
    ).toBeVisible();
    await expect(page.getByText("Could not load Projects")).toBeVisible();
    await page.unroute("**/trpc/projects.list*");
    await page.getByRole("button", { name: "Retry Projects" }).click();
    await expect(page.getByText("Commonplace Craft")).toBeVisible();

    await page.goto("/highlights", { waitUntil: "networkidle" });
    const passageField = page.getByLabel("Passage text");
    const noteField = page.getByLabel("Reflection note");
    await passageField.fill(
      "A commonplace book turns fleeting passages into durable synthesis.",
    );
    await noteField.fill("Conflicting draft reflection");
    await page
      .getByRole("button", { name: "Save Standalone Highlight" })
      .click();
    const conflictAlert = page.getByRole("alert").first();
    await expect(conflictAlert).toBeVisible();
    await expect(passageField).toHaveValue(
      "A commonplace book turns fleeting passages into durable synthesis.",
    );
    await expect(noteField).toHaveValue("Conflicting draft reflection");
    const editLink = page.getByRole("link", {
      name: "Edit existing Highlight",
    });
    await expect(editLink).toBeVisible();
    await editLink.click();
    const editDialog = page.getByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    await expect(editDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editDialog).toBeHidden();

    await page.goto(`/documents/${seeded.documentId}`, {
      waitUntil: "networkidle",
    });
    const backToInbox = page.getByRole("link", { name: "Back to Inbox" });
    await expect(backToInbox).toHaveAttribute("href", "/inbox");
    await expect(
      page.getByRole("link", { name: "Commonplace Craft" }),
    ).toBeVisible();

    await page.goto(`/projects/${seeded.projectId}`, {
      waitUntil: "networkidle",
    });
    await expect(page.getByText("Explicit", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Inherited from Document", { exact: true }).first(),
    ).toBeVisible();

    await page.goto("/projects/99999999-9999-4999-8999-999999999999", {
      waitUntil: "networkidle",
    });
    await expect(page.getByText("Project not found")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Return to Projects" }),
    ).toHaveAttribute("href", "/projects");

    await page.goto("/brain", { waitUntil: "networkidle" });
    await page.getByLabel("Search query").fill("Commonplace");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(
      page.getByText(
        "A commonplace book turns fleeting passages into durable synthesis.",
      ),
    ).toBeVisible();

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

    expect(trpcRequests.length).toBeGreaterThan(0);
    expect(v1Requests).toEqual([]);
  });

  test("seeded user uses Web Reader preferences, Find bar, selection-to-Highlight popover, and re-anchor badges with 0 axe errors and 0 /v1 calls [criterion:B09-AXE-1] [control:b09-ui-smoke]", async ({
    page,
  }) => {
    expect(seeded).not.toBeNull();
    if (seeded === null) {
      return;
    }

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

    await signInPortal(page, seeded.email);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/documents/${seeded.documentId}`, {
      waitUntil: "networkidle",
    });

    await expect(page.getByText("Re-anchored", { exact: true })).toBeVisible();
    await expect(page.getByText("Unanchored", { exact: true })).toBeVisible();

    const leftBorderWidth = await page.evaluate(() => {
      const quote = document.querySelector("aside blockquote");
      if (quote === null) return "missing";
      return window.getComputedStyle(quote).borderLeftWidth;
    });
    expect(leftBorderWidth).toBe("0px");

    await page.getByRole("button", { name: "Reading appearance" }).click();
    await expect(
      page.getByRole("heading", { name: "Reading appearance" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sans" }).click();
    for (const theme of ["light", "dark"] as const) {
      await applyTheme(page, theme);
      if (screenshotDir !== undefined) {
        await page.screenshot({
          path: join(screenshotDir, `b09-reader-prefs-${theme}-1440.png`),
          fullPage: true,
        });
      }
      expect(await runSeriousAxeCheck(page)).toEqual([]);
    }
    await applyTheme(page, "light");
    await page.keyboard.press("Escape");

    await page.reload({ waitUntil: "networkidle" });
    const persistedFont = await page.evaluate(() =>
      window.localStorage.getItem("almetia-reader-font"),
    );
    expect(persistedFont).toBe("sans");

    await page.getByRole("button", { name: "Find in Document" }).click();
    const findInput = page.getByRole("textbox", {
      name: "Search passage text",
    });
    await findInput.fill("memory");
    await expect(page.getByText("1 / 4")).toBeVisible();
    await page.getByRole("button", { name: "Next match" }).click();
    await expect(page.getByText("2 / 4")).toBeVisible();

    await page.evaluate(() => {
      const block = document.querySelector(
        '[data-slot="reader-prose"] [data-reader-block-id="block-4"]',
      );
      if (!(block instanceof HTMLElement)) return;
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const firstText = walker.nextNode();
      if (!(firstText instanceof Text)) return;
      const range = document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(firstText, Math.min(28, firstText.data.length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });

    const selectionPopover = page.locator(
      '[data-slot="selection-highlight-popover"]',
    );
    await expect(selectionPopover).toBeVisible();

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
                  `b09-reader-active-${theme}-${vp.width}.png`,
                )
              : undefined,
        });
        expect(violations).toEqual([]);
        if (vp.width <= 375) {
          const overflow = await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(1);
          const toolbarOverlap = await page.evaluate(() => {
            const progress = document.querySelector('[data-slot="progress"]');
            const toolbar = document.querySelector(
              '[aria-label="Reader controls"]',
            );
            if (progress === null || toolbar === null) return "missing";
            const pr = progress.getBoundingClientRect();
            const tr = toolbar.getBoundingClientRect();
            const verticallyDisjoint =
              pr.bottom <= tr.top + 1 || tr.bottom <= pr.top + 1;
            const horizontallyDisjoint = pr.right <= tr.left + 1;
            return verticallyDisjoint || horizontallyDisjoint
              ? "ok"
              : `overlap(progressRight=${pr.right},toolbarLeft=${tr.left})`;
          });
          expect(toolbarOverlap).toBe("ok");
        }
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Highlight selection" }).click();
    await expect(selectionPopover).toBeHidden();
    await expect(page.getByText("Highlights (3)")).toBeVisible();

    expect(trpcRequests.length).toBeGreaterThan(0);
    expect(v1Requests).toEqual([]);
  });

  test("seeded user authors Evergreen Notes with @ mentions, preview switch, backlinks, and IndexedDB offline drafts with 0 axe errors and 0 /v1 calls [criterion:B15-AXE-1] [control:b15-ui-smoke]", async ({
    page,
  }) => {
    expect(seeded).not.toBeNull();
    if (seeded === null) {
      return;
    }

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

    await signInPortal(page, seeded.email);

    await smokeRoutes(["/notes", `/notes/${seeded.noteId}`], {
      page,
      screenshotDir,
      checkSidewaysScroll: true,
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/notes/${seeded.noteId}`, { waitUntil: "networkidle" });
    await applyTheme(page, "light");

    await expect(page.getByText("Backlinks (1)")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Retrieval Practice Notes" }),
    ).toBeVisible();

    const editor = page.getByRole("textbox", { name: "Note body" });
    await editor.click();
    await editor.press("End");
    await editor.pressSequentially(" See @Spaced");
    const mentionOption = page.getByRole("option", {
      name: /Spaced Memory and Commonplace Reading/i,
    });
    await expect(mentionOption).toBeVisible();
    await mentionOption.click();

    await expect(editor).toHaveValue(
      new RegExp(
        `\\[Spaced Memory and Commonplace Reading\\]\\(almetia://document/${seeded.documentId}\\)`,
      ),
    );

    const previewSwitch = page.getByRole("switch", {
      name: "Live Markdown preview",
    });
    await previewSwitch.click();
    await expect(page.getByTestId("note-markdown-preview")).toBeVisible();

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
              ? join(screenshotDir, `b15-note-editor-${theme}-${vp.width}.png`)
              : undefined,
        });
        expect(violations).toEqual([]);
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
    await page.getByRole("button", { name: "Save Offline Draft" }).click();
    await expect(page.getByText("Offline draft queued")).toBeVisible();

    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByText("Offline draft queued")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Note body" })).toHaveValue(
      new RegExp(
        `\\[Spaced Memory and Commonplace Reading\\]\\(almetia://document/${seeded.documentId}\\)`,
      ),
    );

    await page.getByRole("button", { name: "Sync Queued Drafts" }).click();
    await expect(page.getByText("Offline draft queued")).toBeHidden();

    expect(trpcRequests.some((p) => p.includes("/trpc/sync.push"))).toBe(true);
    expect(v1Requests).toEqual([]);
  });

  test("seeded user runs Rediscover, Cloze Recall, Reflect-to-Note citing two Highlights, and Project pause controls in light and dark at 1440px and 375px with 0 axe errors and 0 /v1 calls [criterion:B14-E2E-1] [prop:b14-ui-smoke] [control:b14-ui-smoke]", async ({
    page,
  }) => {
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
      const verified = VerifyTokenResponseSchema.parse(await verifyRes.json());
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
        const hlRes = await fetch(`${API_BASE_URL}/v1/highlights/standalone`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({ text, provenance: "verified" }),
        });
        expect(hlRes.ok).toBe(true);
        const saved = StandaloneHighlightResponseSchema.parse(
          await hlRes.json(),
        );
        highlightIds.push(saved.highlight.id);

        const enrolRes = await fetch(`${API_BASE_URL}/v1/learning/enrolment`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            subject: { kind: "highlight", highlightId: saved.highlight.id },
            status: "active",
          }),
        });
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

      // 1) /recall in light & dark at 1440px and 375px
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

      // 2) Run Rediscover -> Cloze Recall -> Reflect citing 2 Highlights
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyTheme(page, "light");

      await page.getByRole("button", { name: "Continue" }).click();

      await page.getByRole("tab", { name: /Recall/i }).click();
      await expect(
        page.getByRole("button", { name: "Reveal Answer" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: /Good/i })).toBeHidden();
      await page.getByRole("button", { name: "Reveal Answer" }).click();
      await expect(page.getByText("retrieval practice").first()).toBeVisible();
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
      const betaOption = page.getByRole("option", { name: /Beta spacing/i });
      await expect(betaOption).toBeVisible();
      await betaOption.click();

      await expect(page.getByText("2 canonical links")).toBeVisible();
      await page.getByRole("button", { name: "Save Reflection Note" }).click();

      // 3) /projects/[id] pause controls in light & dark at 1440px and 375px
      await page.goto(`/projects/${savedProject.project.id}`, {
        waitUntil: "networkidle",
      });
      await expect(
        page.getByRole("link", { name: "Review Project" }),
      ).toHaveAttribute("href", `/recall?projectId=${savedProject.project.id}`);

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

      await page.getByRole("button", { name: "Bulk pause enrolments" }).click();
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
  });

  test("seeded user uploads Kindle Clippings on /import and edits and deletes Document Highlights on /highlights with 0 axe errors and 0 /v1 calls [criterion:B16-UI-1] [control:b16-ui-smoke]", async ({
    page,
  }) => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const email = `ui-smoke-b16-${unique}@almetia.test`;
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
      await page.goto("/import", { waitUntil: "networkidle" });
      await page.getByRole("tab", { name: "Kindle" }).click();

      const clippingsText = [
        "The Odyssey (Homer)",
        "- Your Highlight on Location 10-14 | Added on Monday, October 12, 2026 8:00:00 AM",
        "",
        "Tell me, Muse, of the man of many ways.",
        "==========",
      ].join("\n");

      const fileInput = page.getByLabel("Upload Kindle Clippings file");
      await fileInput.setInputFiles({
        name: "My Clippings.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(clippingsText, "utf8"),
      });
      await expect(
        page.getByRole("button", { name: "Clear file" }),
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
                ? join(screenshotDir, `b16-import-${theme}-${vp.width}.png`)
                : undefined,
          });
          expect(
            violations,
            `Serious axe issues on /import (${theme}, ${vp.width}px): ${JSON.stringify(violations)}`,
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
        .getByRole("button", { name: "Import Kindle Clippings" })
        .click();
      await expect(page.getByText("Import Complete")).toBeVisible();

      await page.goto("/highlights", { waitUntil: "networkidle" });
      await expect(
        page.getByText("Tell me, Muse, of the man of many ways."),
      ).toBeVisible();

      await page.getByRole("button", { name: "Edit" }).first().click();
      const editDialog = page.getByRole("dialog", { name: "Edit Highlight" });
      await expect(editDialog).toBeVisible();
      await expect(editDialog).toHaveCSS("opacity", "1");

      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        expect(await runSeriousAxeCheck(page)).toEqual([]);
      }
      await applyTheme(page, "light");

      const passageInput = editDialog.getByLabel("Passage text");
      await passageInput.fill("Tell me, Muse, of the resourceful wanderer.");
      await editDialog.getByRole("button", { name: "Save changes" }).click();
      await expect(editDialog).toBeHidden();
      await expect(
        page.getByText("Tell me, Muse, of the resourceful wanderer."),
      ).toBeVisible();

      await page.getByRole("button", { name: "Delete" }).first().click();
      const deleteDialog = page.getByRole("alertdialog", {
        name: "Delete Highlight?",
      });
      await expect(deleteDialog).toBeVisible();
      await deleteDialog
        .getByRole("button", { name: "Delete Highlight" })
        .click();
      await expect(deleteDialog).toBeHidden();
      await expect(
        page.getByText("Tell me, Muse, of the resourceful wanderer."),
      ).toBeHidden();

      expect(
        trpcRequests.some((p) => p.includes("/trpc/captures.upload")),
      ).toBe(true);
      expect(
        trpcRequests.some((p) =>
          p.includes("/trpc/ingestion.importKindleClippings"),
        ),
      ).toBe(true);
      expect(
        trpcRequests.some((p) => p.includes("/trpc/highlights.update")),
      ).toBe(true);
      expect(
        trpcRequests.some((p) => p.includes("/trpc/highlights.delete")),
      ).toBe(true);
      expect(v1Requests).toEqual([]);
    } finally {
      await deleteSeededUser(created.id);
    }
  });

  test("seeded user exports Space ZIP, restores manifest.json, exports Project ZIP, and deletes Space in light and dark with 0 axe errors and 0 /v1 calls [criterion:B17-UI-1] [control:b17-ui-smoke]", async ({
    page,
  }) => {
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

      // Create a Project over portal UI so we can test Export Project too
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/projects", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "New Project" }).first().click();
      const createDialog = page.getByRole("dialog", { name: "New Project" });
      await expect(createDialog).toBeVisible();
      await createDialog.getByLabel("Project name").fill("Portable Project");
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

      // Visit /settings and check light/dark at 1440px and 375px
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
                ? join(screenshotDir, `b17-settings-${theme}-${vp.width}.png`)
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

      // Download Space ZIP and verify Exported badge
      const spaceDownloadPromise = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download Space ZIP" }).click();
      const spaceDownload = await spaceDownloadPromise;
      expect(spaceDownload.suggestedFilename()).toMatch(
        /^almetia-space-\d{4}-\d{2}-\d{2}\.zip$/,
      );
      await expect(page.getByText(/Exported \d+ files/)).toBeVisible();

      // Upload a valid manifest.json and run restore over /trpc
      const minimalManifest = {
        formatVersion: 1,
        exportedAt: "2026-12-01T12:00:00.000Z",
        scope: { kind: "space" },
        space: { id: "10000000-0000-4000-8000-000000000099", name: null },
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

      // Open Delete Space AlertDialog, verify axe in light & dark, confirm deletion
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

      expect(trpcRequests.some((p) => p.includes("/trpc/export.create"))).toBe(
        true,
      );
      expect(trpcRequests.some((p) => p.includes("/trpc/export.restore"))).toBe(
        true,
      );
      expect(trpcRequests.some((p) => p.includes("/trpc/space.delete"))).toBe(
        true,
      );
      expect(v1Requests).toEqual([]);
    } finally {
      await deleteSeededUser(created.id);
    }
  });
});
