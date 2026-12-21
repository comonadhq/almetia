import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { z } from "zod";

export const SUPABASE_URL =
  process.env.SUPABASE_URL ?? "http://127.0.0.1:54921";
export const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
export const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
export const API_BASE_URL =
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

export const AdminUserResponseSchema = z.object({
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

export const VerifyTokenResponseSchema = z.object({
  access_token: z.string(),
});

const SaveUrlResponseSchema = z.object({
  document: z.object({
    id: z.string(),
    title: z.string(),
  }),
});

const DocumentHighlightResponseSchema = z.object({
  highlight: z
    .object({
      id: z.string(),
    })
    .optional(),
});

export const StandaloneHighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.string(),
    text: z.string(),
  }),
});

export const ProjectCreateResponseSchema = z.object({
  project: z.object({
    id: z.string(),
    name: z.string(),
  }),
});

export const NoteCreateResponseSchema = z.object({
  note: z.object({
    id: z.string(),
    title: z.string(),
    slug: z.string(),
  }),
});

const SERIOUS_IMPACTS = new Set(["serious", "critical"]);

export async function runSeriousAxeCheck(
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

export async function applyTheme(
  page: Page,
  theme: "light" | "dark",
): Promise<void> {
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

export async function applyViewportAndCheck(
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

export interface SeededSession {
  readonly userId: string;
  readonly email: string;
  readonly documentId: string;
  readonly documentUrl: string;
  readonly standaloneHighlightId: string;
  readonly projectId: string;
  readonly noteId: string;
  readonly citingNoteId: string;
}

export async function mirrorSeededUser(
  userId: string,
  email: string,
): Promise<void> {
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

export async function createSeededUser(): Promise<SeededSession> {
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

    const documentUrl = `https://almetia.com/smoke/${unique}`;
    const saveRes = await fetch(`${API_BASE_URL}/v1/documents/save-url`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        url: documentUrl,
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
      const smokeHl = DocumentHighlightResponseSchema.parse(
        await smokeHlResp.json(),
      );
      if (smokeHl.highlight !== undefined) {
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
      documentUrl,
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

export async function deleteSeededUser(userId: string): Promise<void> {
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
    method: "DELETE",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  await cleanupMirroredUser(userId);
}

export async function generateMagicLinkHash(email: string): Promise<string> {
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

export async function signInPortal(page: Page, email: string): Promise<void> {
  const tokenHash = await generateMagicLinkHash(email);
  await page.goto(
    `/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=magiclink&next=/`,
    { waitUntil: "networkidle" },
  );
  await page.getByRole("button", { name: "Continue to Almetia" }).click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 15_000 });
}

export async function seedLongReaderDocument(
  existingDocumentId: string,
  projectId?: string,
): Promise<{ readonly documentId: string }> {
  const unique = crypto.randomUUID();
  const sections: string[] = [
    "# Deep Reading Systems and Dual Progress Craft",
    "",
    "Long-form reading needs calm controls that stay reachable without stealing focus or overwriting progress.",
  ];
  for (let i = 1; i <= 36; i += 1) {
    sections.push(
      "",
      `## Section ${i}: Durable Reading Context`,
      "",
      `Section ${i} explores how calm typography, stable anchors, and spaced recall reinforce long-form comprehension across devices. Readers often glance back at earlier claims or figures before returning to their active passage without losing their place.`,
      "",
      i === 34
        ? "This late passage holds the unique anchorneedle term so Find mid-Document tests real programmatic scroll clearance below the sticky dock."
        : `Paragraph ${i}.2 expands on retention curves, deliberate margin notes, and effortless navigation between active prose and secondary reference material.`,
    );
  }
  const markdown = sections.join("\n");
  const db = bootSpaceDb({
    connectionString: ACTIVE_DATABASE_URL,
    max: 1,
  });
  try {
    const [spaceRow] = await db.client<{ space_id: string }[]>`
      select space_id from public.documents where id = ${existingDocumentId}
    `;
    if (spaceRow === undefined) {
      throw new Error(
        `Could not resolve space_id for document ${existingDocumentId}`,
      );
    }
    const [docRow] = await db.client<{ id: string }[]>`
      insert into public.documents (
        space_id, kind, title, author, canonical_url, reading_status, brain_status, fetch_status, reading_progress
      )
      values (
        ${spaceRow.space_id},
        'web',
        'Deep Reading Systems and Dual Progress Craft',
        'Ada Lovelace',
        ${`https://almetia.com/long-essay/${unique}`},
        'inbox',
        'none',
        'ready',
        0
      )
      returning id
    `;
    if (docRow === undefined) {
      throw new Error("Failed to insert long reader document");
    }
    await db.client`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash, captured_at
      )
      values (
        ${spaceRow.space_id},
        ${docRow.id},
        ${markdown},
        '<p>Deep Reading Systems</p>',
        'defuddle',
        ${`long-reader-${unique}`},
        now()
      )
    `;
    if (projectId !== undefined) {
      await db.client`
        insert into public.project_items (space_id, project_id, document_id)
        values (${spaceRow.space_id}, ${projectId}, ${docRow.id})
      `;
    }
    return { documentId: docRow.id };
  } finally {
    await db.close();
  }
}

export const smokeTest = test.extend<{ seeded: SeededSession }>({
  seeded: async ({ browser: _browser }, use) => {
    const session = await createSeededUser();
    try {
      await use(session);
    } finally {
      await deleteSeededUser(session.userId);
    }
  },
});
