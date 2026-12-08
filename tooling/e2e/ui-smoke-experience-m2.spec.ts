import { bootSpaceDb, documents } from "@almetia/db";
import {
  createRehostStorageClient,
  rasterizeInlineSvgToPng,
  WebFetchService,
} from "@almetia/domain-ingestion";
import { executeCacheDocumentUrl } from "@almetia/tasks/documents";
import { expect } from "@playwright/test";
import { eq } from "drizzle-orm";
import { Layer } from "effect";
import { z } from "zod";
import {
  API_BASE_URL,
  AdminUserResponseSchema,
  applyTheme,
  deleteSeededUser,
  generateMagicLinkHash,
  mirrorSeededUser,
  NoteCreateResponseSchema,
  runSeriousAxeCheck,
  SUPABASE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  signInPortal,
  smokeTest,
  VerifyTokenResponseSchema,
} from "./ui-smoke-helpers";

const DocumentSaveResponseSchema = z.object({
  document: z.object({
    id: z.string(),
    spaceId: z.string(),
    title: z.string(),
  }),
});

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

smokeTest.describe(
  "Almetia UI axe smoke: Milestone M2 media, math, and diagrams",
  () => {
    smokeTest(
      "caches inline PNG and SVG diagrams into private Storage and renders signed figures, lightbox, KaTeX math, post-math Highlight offsets, sup/sub, and Mermaid diagrams across Reader and Notes in light and dark modes [criterion:B08-UI-1] [criterion:B08-MEDIA-1] [prop:b08-web-reader-render] [control:b08-e2e-m2]",
      async ({ page }) => {
        const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const email = `ui-smoke-m2-${unique}@almetia.test`;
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
        const spaceDb = bootSpaceDb({ connectionString: DB_URL });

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

          const articleUrl = `https://articles.almetia.test/m2-math-${unique}`;
          const saveRes = await fetch(`${API_BASE_URL}/v1/documents/save-url`, {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              url: articleUrl,
              title: "Sub-n-log-n Multiplication",
            }),
          });
          expect(saveRes.ok).toBe(true);
          const saved = DocumentSaveResponseSchema.parse(await saveRes.json());

          const samplePng = await rasterizeInlineSvgToPng(
            `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#eef4f9" stroke="#2563eb" stroke-width="3"/><text x="160" y="98" text-anchor="middle" font-size="22" font-weight="700" fill="#0f172a">Inline PNG Figure</text></svg>`,
          );
          expect(samplePng).not.toBeNull();
          if (samplePng === null) return;
          const inlinePngUri = `data:image/png;base64,${Buffer.from(samplePng.bytes).toString("base64")}`;

          const fixtureHtml = `<!doctype html>
          <html>
            <head><title>Sub-n-log-n Multiplication</title></head>
            <body>
              <header><button><svg width="24" height="24" viewBox="0 0 24 24"><path d="M2 2 L22 22"/></svg></button></header>
              <article>
                <h1>Sub-n-log-n Multiplication</h1>
                <p>Matrix multiplication in O(n<sup>9/4</sup>) runs alongside integer multiplication in <span data-type="inlineMath" data-latex="O(n * log(n)^{1+\\epsilon})"></span> and keeps $5 and $10 currency literal while preserving exact anchor target after math.</p>
                <p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 240" width="640" height="240" class="svg-scope-m2"><title>FFT Butterfly Architecture</title><style>.svg-scope-m2 text { font-size: 18px; font-weight: 700; }</style><rect width="640" height="240" fill="#ffffff" stroke="#cbd5e1" stroke-width="2"/><text x="320" y="105" text-anchor="middle" fill="#1d4ed8">2⁶ = 64 hypercube (D₁×D₂×D₃)</text><line x1="80" y1="150" x2="560" y2="150" stroke="#0f766e" stroke-width="3"/></svg></p>
                <p>Each triplet carries index D<sub>1</sub> before the colored recovery equation and raster figure.</p>
                <p><img src="${inlinePngUri}" alt="Embedded Raster Chart" /></p>
                <p><span data-type="inlineMath" data-latex="= \\frac{1}{2} * 2 * 123 \\\\ = 123" data-display="no"><span class="math inline">\\(= \\frac{1}{2} * 2 * 123 \\\\ = 123\\)</span></span></p>
                <pre><code class="language-mermaid">graph LR
  A[Digits] --> B[FFT]
  B --> C[Convolution]</code></pre>
              </article>
            </body>
          </html>`;

          await spaceDb.db
            .update(documents)
            .set({ fetchStatus: "pending", fetchError: null })
            .where(eq(documents.id, saved.document.id));

          const storageClient = createRehostStorageClient({
            supabaseUrl: SUPABASE_URL,
            supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
          });
          const webFetchLayer = Layer.succeed(WebFetchService, {
            fetchHtml: async () => ({
              html: fixtureHtml,
              finalUrl: articleUrl,
            }),
          });
          const cached = await executeCacheDocumentUrl(
            {
              spaceId: saved.document.spaceId,
              documentId: saved.document.id,
            },
            {
              spaceDb,
              webFetchLayer,
              mediaStorage: storageClient,
            },
          );
          expect(cached.status).toBe("ready");

          const noteRes = await fetch(`${API_BASE_URL}/v1/notes/create`, {
            method: "POST",
            headers: apiHeaders,
            body: JSON.stringify({
              title: "FFT Study Note",
              bodyMarkdown: [
                "Complexity bound is $O(n \\log n)$ and costs $5 and $10 with O(n<sup>9/4</sup>).",
                "",
                "$$",
                "\\sum_{k=0}^{n-1} x_k e^{-2\\pi i k / n}",
                "$$",
                "",
                "```mermaid",
                "graph TD",
                "  A[Vector] --> B[Butterfly]",
                "  B --> C[Spectrum]",
                "```",
              ].join("\n"),
            }),
          });
          expect(noteRes.ok).toBe(true);
          const createdNote = NoteCreateResponseSchema.parse(
            await noteRes.json(),
          );

          await signInPortal(page, email);
          await page.goto(`/documents/${saved.document.id}`);

          await applyTheme(page, "light");
          await expect(
            page.getByRole("heading", {
              level: 1,
              name: "Sub-n-log-n Multiplication",
            }),
          ).toBeVisible();

          const mediaImgs = page.locator(
            '[data-slot="reader-media-figure"] img',
          );
          await expect(mediaImgs).toHaveCount(2);
          await expect
            .poll(async () => {
              return page.evaluate(() => {
                const imgs = Array.from(
                  document.querySelectorAll<HTMLImageElement>(
                    '[data-slot="reader-media-figure"] img',
                  ),
                );
                return imgs.map((img) => ({
                  complete: img.complete,
                  naturalWidth: img.naturalWidth,
                  signed: img.src.includes(
                    "/storage/v1/object/sign/document-media/",
                  ),
                }));
              });
            })
            .toEqual([
              { complete: true, naturalWidth: 1280, signed: true },
              { complete: true, naturalWidth: 640, signed: true },
            ]);

          await expect(
            page.locator('[data-slot="math-inline"] .katex'),
          ).toHaveCount(1);
          await expect(
            page.locator('[data-slot="math-block"] .katex'),
          ).toHaveCount(1);
          await expect(
            page.locator('[data-slot="reader-prose"] sup'),
          ).toHaveText("9/4");
          await expect(
            page.locator('[data-slot="reader-prose"] sub'),
          ).toHaveText("1");
          await expect(
            page.locator(
              '[data-slot="reader-prose"] [data-slot="mermaid-diagram-canvas"] svg',
            ),
          ).toBeVisible();
          await expect(
            page.locator('[data-slot="reader-prose"]'),
          ).toContainText("$5 and $10");

          await page
            .getByRole("button", { name: "Expand FFT Butterfly Architecture" })
            .click();
          await expect(page.getByRole("dialog")).toBeVisible();
          await page
            .getByRole("button", { name: "Close figure preview" })
            .click();
          await expect(page.getByRole("dialog")).toBeHidden();

          await page.evaluate(() => {
            const block = document.querySelector(
              '[data-reader-block-id="block-0"]',
            );
            if (block === null) throw new Error("Missing block-0");
            const walker = document.createTreeWalker(
              block,
              NodeFilter.SHOW_TEXT,
            );
            let node = walker.nextNode();
            while (node !== null) {
              const text = node.textContent ?? "";
              const idx = text.indexOf("exact anchor target");
              if (idx !== -1) {
                const range = document.createRange();
                range.setStart(node, idx);
                range.setEnd(node, idx + "exact anchor target".length);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
                block.dispatchEvent(
                  new MouseEvent("mouseup", { bubbles: true }),
                );
                return;
              }
              node = walker.nextNode();
            }
            throw new Error("Missing target text node");
          });

          await page
            .getByRole("button", { name: "Highlight selection" })
            .click();
          await expect(
            page.locator('[data-slot="reader-prose"] mark'),
          ).toContainText("exact anchor target");

          await runSeriousAxeCheck(page);

          await applyTheme(page, "dark");
          await runSeriousAxeCheck(page);

          await page.goto("/notes");
          await applyTheme(page, "dark");
          await expect(
            page.getByRole("link", { name: createdNote.note.title }),
          ).toBeVisible();
          await expect(
            page.locator('[data-slot="markdown-content"] .katex').first(),
          ).toBeVisible();
          const noteMermaidSvg = page.locator(
            '[data-slot="markdown-content"] [data-slot="mermaid-diagram-canvas"] svg',
          );
          await expect(noteMermaidSvg).toBeVisible();
          const mermaidBox = await noteMermaidSvg.boundingBox();
          expect(mermaidBox?.width ?? 0).toBeGreaterThan(100);
          expect(mermaidBox?.height ?? 0).toBeGreaterThan(40);
          await runSeriousAxeCheck(page);
        } finally {
          await spaceDb.close();
          await deleteSeededUser(created.id);
        }
      },
    );
  },
);
