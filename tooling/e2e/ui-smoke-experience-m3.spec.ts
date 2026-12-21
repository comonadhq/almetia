import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import {
  createRehostStorageClient,
  rasterizeInlineSvgToPng,
} from "@almetia/domain-ingestion";
import { syncMobileSpace } from "@almetia/mobile/sync";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  planRemoval,
  queueRemoval,
  readRemoval,
} from "../../apps/mobile/src/lib/mobile-removal";
import { connectMcpClient } from "./pilot-m6/sdk-client";
import { waitForSyncVisibility } from "./sync-visibility";
import { executeCaptureReplay } from "@almetia/tasks/captures";
import { chromium, expect, test } from "@playwright/test";
import { z } from "zod";
import {
  TEST_EXTENSION_ID,
  TEST_EXTENSION_MANIFEST_PUBLIC_KEY,
  TEST_EXTENSION_REDIRECT_URI,
} from "./playwright.config";
import {
  API_BASE_URL,
  AdminUserResponseSchema,
  applyTheme,
  deleteSeededUser,
  generateMagicLinkHash,
  mirrorSeededUser,
  ProjectCreateResponseSchema,
  runSeriousAxeCheck,
  SUPABASE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_URL,
  signInPortal,
  VerifyTokenResponseSchema,
} from "./ui-smoke-helpers";

const APP_PORT = Number(process.env.ALMETIA_UI_SMOKE_APP_PORT ?? 3601);
const PORTAL_BASE_URL = `http://127.0.0.1:${String(APP_PORT)}`;
const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const PROD_CHROME_DIST_DIR = resolve(
  import.meta.dirname,
  "../../apps/extension/dist/chrome",
);
const STORAGE_KEY_CONFIG = "almetia_clipper_config_v1";
const COOKIE_NAME = "almetia_m3_session";
const COOKIE_VALUE = "authorized-reader";
const ARTICLE_TITLE = "Cookie-Gated Field Notes on Spaced Synthesis";
const OFFLINE_ARTICLE_TITLE = "Offline Queued Field Essay";
const FIRST_HIGHLIGHT_TEXT =
  "Deliberate capture turns fleeting reading sessions into durable memory anchors.";
const TOOLBAR_HIGHLIGHT_TEXT = "second line across break";

const ChromiumManifestSchema = z.looseObject({
  manifest_version: z.literal(3),
  permissions: z.array(z.string()),
  host_permissions: z.array(z.string()),
});

const PkceExchangeResultSchema = z.object({
  token: z.string().startsWith("alm_pat_"),
  tokenId: z.uuid(),
  expiresAt: z.string().min(1),
  scopes: z.array(z.string()).min(1),
  spaceId: z.uuid(),
  spaceName: z.string().nullable(),
});

const BgClipResponseSchema = z.object({
  ok: z.boolean(),
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  queuedOffline: z.boolean().optional(),
  captureEventId: z.uuid().optional(),
  uploadedImageCount: z.number().int().nonnegative().optional(),
  queueEntryId: z.string().optional(),
  error: z.string().optional(),
});

const BgHighlightResponseSchema = z.object({
  ok: z.boolean(),
  documentId: z.uuid().nullable().optional(),
  highlightId: z.uuid().nullable().optional(),
  error: z.string().optional(),
});

const CaptureEventRowSchema = z.object({
  space_id: z.uuid(),
  claim_token: z.uuid().nullable(),
});

const DocumentDetailHighlightsSchema = z.object({
  document: z.object({
    id: z.uuid(),
    title: z.string(),
  }),
  highlights: z.array(
    z.object({
      id: z.uuid(),
      text: z.string(),
    }),
  ),
  projects: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
    }),
  ),
});

export interface M3JourneyReport {
  readonly extensionId: string;
  readonly documentId: string;
  readonly projectId: string;
  readonly uploadedImageCount: number;
  readonly highlightCount: number;
  readonly offlineQueueDrained: boolean;
  readonly seriousAxeViolations: number;
}

export interface RunM3ExtensionJourneyOptions {
  readonly screenshotDir?: string | undefined;
}

function createPkceChallengePair(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
} {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
  const state = randomBytes(24).toString("base64url");
  return { codeVerifier, codeChallenge, state };
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks);
}

async function listenLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind ephemeral local HTTP server");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
  };
}

async function closeLocalServer(server: Server | null): Promise<void> {
  if (server === null) return;
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

function preparePatchedExtensionDir(): string {
  const prodManifestRaw = readFileSync(
    join(PROD_CHROME_DIST_DIR, "manifest.json"),
    "utf8",
  );
  const prodManifest = ChromiumManifestSchema.parse(
    JSON.parse(prodManifestRaw),
  );
  expect(prodManifest.permissions).toContain("activeTab");
  expect(prodManifest.permissions).toContain("scripting");
  expect(prodManifest.permissions).toContain("identity");
  expect(prodManifest.permissions).toContain("sidePanel");
  expect(prodManifest.permissions).not.toContain("tabs");
  expect(prodManifest.permissions).not.toContain("offscreen");
  expect(prodManifest.permissions).not.toContain("<all_urls>");
  expect(prodManifest.host_permissions).not.toContain("http://127.0.0.1/*");
  expect(prodManifest.host_permissions).not.toContain("http://localhost/*");
  expect(prodManifest.host_permissions).not.toContain("<all_urls>");

  const tempExtDir = mkdtempSync(join(tmpdir(), "almetia-m3-ext-"));
  cpSync(PROD_CHROME_DIST_DIR, tempExtDir, { recursive: true });
  const patchedManifest = {
    ...prodManifest,
    key: TEST_EXTENSION_MANIFEST_PUBLIC_KEY,
    host_permissions: [...prodManifest.host_permissions, "http://127.0.0.1/*"],
  };
  writeFileSync(
    join(tempExtDir, "manifest.json"),
    `${JSON.stringify(patchedManifest, null, 2)}\n`,
    "utf8",
  );
  return tempExtDir;
}

/** Runs the live Chromium MV3 WebExtension journey across PKCE, cookie-gated capture, Highlights, queue, and axe. */
export async function runM3ExtensionJourney(
  options?: RunM3ExtensionJourneyOptions,
): Promise<M3JourneyReport> {
  const unique = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `ui-smoke-m3-${unique}@almetia.test`;
  const adminHeaders = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "content-type": "application/json",
  };

  const samplePng = await rasterizeInlineSvgToPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#eef4f9" stroke="#2563eb" stroke-width="3"/><text x="160" y="98" text-anchor="middle" font-size="20" font-weight="700" fill="#0f172a">Subscriber Curve</text></svg>`,
  );
  expect(samplePng).not.toBeNull();
  if (samplePng === null) {
    throw new Error("Failed to rasterize cookie-gated test PNG");
  }

  let cookieServer: Server | null = null;
  let apiProxyServer: Server | null = null;
  let proxyOffline = false;
  let tempExtDir: string | null = null;
  let userDataDir: string | null = null;
  let createdUserId: string | null = null;
  const spaceDb = bootSpaceDb({ connectionString: DB_URL });

  try {
    const cookieHost = await listenLocalServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      const cookieHeader = req.headers.cookie ?? "";
      const hasSession = cookieHeader.includes(
        `${COOKIE_NAME}=${COOKIE_VALUE}`,
      );

      if (urlPath === "/login") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": `${COOKIE_NAME}=${COOKIE_VALUE}; Path=/; HttpOnly; SameSite=Lax`,
        });
        res.end("<!doctype html><html><body><p>Signed in</p></body></html>");
        return;
      }

      if (urlPath === "/chart.png") {
        if (!hasSession) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("Unauthorized");
          return;
        }
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store",
        });
        res.end(Buffer.from(samplePng.bytes));
        return;
      }

      if (urlPath === "/article") {
        if (!hasSession) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("Unauthorized");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${ARTICLE_TITLE}</title>
  </head>
  <body>
    <article>
      <h1>${ARTICLE_TITLE}</h1>
      <p id="p1">${FIRST_HIGHLIGHT_TEXT}</p>
      <figure>
        <img src="/chart.png" alt="Subscriber Memory Curve" width="320" height="180" />
        <figcaption>Private subscriber diagram</figcaption>
      </figure>
      <p id="p2">First line of synthesis<br>${TOOLBAR_HIGHLIGHT_TEXT} for live toolbar selection.</p>
    </article>
  </body>
</html>`);
        return;
      }

      if (urlPath === "/article-offline") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${OFFLINE_ARTICLE_TITLE}</title>
  </head>
  <body>
    <article>
      <h1>${OFFLINE_ARTICLE_TITLE}</h1>
      <p>Queued captures survive temporary network outages without data loss.</p>
    </article>
  </body>
</html>`);
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    });
    cookieServer = cookieHost.server;

    const unauthenticatedImageResp = await fetch(
      `${cookieHost.baseUrl}/chart.png`,
    );
    expect(unauthenticatedImageResp.status).toBe(401);

    const apiProxy = await listenLocalServer((req, res) => {
      void (async () => {
        const origin = req.headers.origin;
        if (proxyOffline) {
          const corsHeaders: Record<string, string> =
            origin !== undefined
              ? {
                  "access-control-allow-origin": origin,
                  "access-control-allow-headers":
                    "Authorization, Content-Type, X-Correlation-Id",
                  "access-control-allow-methods":
                    "GET, POST, PATCH, PUT, DELETE, OPTIONS",
                  vary: "Origin",
                }
              : {};
          if (req.method === "OPTIONS") {
            res.writeHead(204, corsHeaders);
            res.end();
            return;
          }
          res.writeHead(503, {
            ...corsHeaders,
            "content-type": "application/json",
          });
          res.end(
            JSON.stringify({
              error: "service_unavailable",
              message: "Simulated offline outage",
            }),
          );
          return;
        }

        const method = req.method ?? "GET";
        const body =
          method === "GET" || method === "HEAD"
            ? undefined
            : await readIncomingBody(req);
        const forwardHeaders = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          const lower = key.toLowerCase();
          if (
            lower === "host" ||
            lower === "content-length" ||
            lower === "connection" ||
            value === undefined
          ) {
            continue;
          }
          if (Array.isArray(value)) {
            for (const entry of value) {
              forwardHeaders.append(key, entry);
            }
          } else {
            forwardHeaders.set(key, value);
          }
        }
        const upstream = await fetch(`${API_BASE_URL}${req.url ?? "/"}`, {
          method,
          headers: forwardHeaders,
          ...(body !== undefined && body.byteLength > 0
            ? { body: new Uint8Array(body) }
            : {}),
        });
        const responseBytes = Buffer.from(await upstream.arrayBuffer());
        const responseHeaders: Record<string, string> = {};
        upstream.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (
            lower === "content-encoding" ||
            lower === "transfer-encoding" ||
            lower === "content-length"
          ) {
            return;
          }
          responseHeaders[key] = value;
        });
        res.writeHead(upstream.status, responseHeaders);
        res.end(responseBytes);
      })().catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        res.end(err instanceof Error ? err.message : "Proxy error");
      });
    });
    apiProxyServer = apiProxy.server;

    const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email, email_confirm: true }),
    });
    expect(createRes.ok).toBe(true);
    const created = AdminUserResponseSchema.parse(await createRes.json());
    createdUserId = created.id;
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

    const projectRes = await fetch(`${API_BASE_URL}/v1/projects`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        name: "M3 Extension Reading",
        descriptionMarkdown: "Live MV3 WebExtension E2E verification project.",
      }),
    });
    expect(projectRes.ok).toBe(true);
    const createdProject = ProjectCreateResponseSchema.parse(
      await projectRes.json(),
    );

    tempExtDir = preparePatchedExtensionDir();
    userDataDir = mkdtempSync(join(tmpdir(), "almetia-m3-profile-"));

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      baseURL: PORTAL_BASE_URL,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        `--disable-extensions-except=${tempExtDir}`,
        `--load-extension=${tempExtDir}`,
      ],
    });

    try {
      const serviceWorker =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
      const loadedExtensionId = new URL(serviceWorker.url()).hostname;
      expect(loadedExtensionId).toBe(TEST_EXTENSION_ID);

      const actualRedirectUri = await serviceWorker.evaluate(() => {
        const chromeObj: unknown = Reflect.get(globalThis, "chrome");
        if (typeof chromeObj !== "object" || chromeObj === null) return "";
        const identity: unknown = Reflect.get(chromeObj, "identity");
        if (typeof identity !== "object" || identity === null) return "";
        const getRedirect: unknown = Reflect.get(identity, "getRedirectURL");
        if (typeof getRedirect !== "function") return "";
        const result: unknown = Reflect.apply(getRedirect, identity, [
          "almetia",
        ]);
        return typeof result === "string" ? result : "";
      });
      expect(actualRedirectUri).toBe(TEST_EXTENSION_REDIRECT_URI);

      const portalPage = context.pages()[0] ?? (await context.newPage());
      await signInPortal(portalPage, email);

      const pkce = createPkceChallengePair();
      let capturedCallbackUrl: string | null = null;
      await portalPage.route("https://*.chromiumapp.org/**", async (route) => {
        capturedCallbackUrl = route.request().url();
        await route.fulfill({
          status: 200,
          contentType: "text/plain",
          body: "almetia-extension-callback",
        });
      });

      const connectParams = new URLSearchParams({
        browser: "chrome",
        redirect_uri: TEST_EXTENSION_REDIRECT_URI,
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        state: pkce.state,
        device_label: "Almetia Chrome E2E",
      });
      await portalPage.goto(`/extension/connect?${connectParams.toString()}`, {
        waitUntil: "networkidle",
      });
      await expect(
        portalPage.getByRole("heading", { name: "Connect Almetia Chrome E2E" }),
      ).toBeVisible();
      await expect(portalPage.getByText("180 days").first()).toBeVisible();
      await portalPage
        .getByRole("button", { name: "Connect extension" })
        .click();

      await expect.poll(() => capturedCallbackUrl).not.toBeNull();
      const callbackUrl = new URL(capturedCallbackUrl ?? "");
      expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(
        TEST_EXTENSION_REDIRECT_URI,
      );
      expect(callbackUrl.searchParams.get("state")).toBe(pkce.state);
      const authCode = callbackUrl.searchParams.get("code") ?? "";
      expect(authCode.startsWith("alm_ext_")).toBe(true);
      await portalPage.unroute("https://*.chromiumapp.org/**");

      const popupPage = await context.newPage();
      await popupPage.setViewportSize({ width: 380, height: 640 });
      await popupPage.goto(
        `chrome-extension://${TEST_EXTENSION_ID}/popup.html`,
      );
      await expect(
        popupPage.getByRole("button", { name: "Sign in with Almetia" }),
      ).toBeVisible();

      const exchangedRaw: unknown = await popupPage.evaluate(
        async (args: {
          readonly apiBaseUrl: string;
          readonly portalBaseUrl: string;
          readonly code: string;
          readonly codeVerifier: string;
          readonly redirectUri: string;
          readonly storageKey: string;
        }) => {
          const tokenResp = await fetch(
            `${args.apiBaseUrl}/v1/extension/token`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                code: args.code,
                codeVerifier: args.codeVerifier,
                redirectUri: args.redirectUri,
              }),
            },
          );
          if (!tokenResp.ok) {
            throw new Error(
              `Token exchange failed: ${String(tokenResp.status)} ${await tokenResp.text()}`,
            );
          }
          const tokenBody: unknown = await tokenResp.json();
          if (typeof tokenBody !== "object" || tokenBody === null) {
            throw new Error("Invalid token exchange body");
          }
          const mintedToken = Reflect.get(tokenBody, "token");
          const mintedTokenId = Reflect.get(tokenBody, "tokenId");
          const mintedExpiresAt = Reflect.get(tokenBody, "expiresAt");
          const mintedScopes = Reflect.get(tokenBody, "scopes");
          if (typeof mintedToken !== "string") {
            throw new Error("Missing token in exchange response");
          }

          const spaceResp = await fetch(`${args.apiBaseUrl}/v1/space/me`, {
            headers: { authorization: `Bearer ${mintedToken}` },
          });
          if (!spaceResp.ok) {
            throw new Error(
              `Space lookup failed: ${String(spaceResp.status)} ${await spaceResp.text()}`,
            );
          }
          const spaceBody: unknown = await spaceResp.json();
          if (typeof spaceBody !== "object" || spaceBody === null) {
            throw new Error("Invalid space response");
          }
          const spaceId = Reflect.get(spaceBody, "id");
          const spaceName = Reflect.get(spaceBody, "name");

          const chromeObj: unknown = Reflect.get(globalThis, "chrome");
          if (typeof chromeObj !== "object" || chromeObj === null) {
            throw new Error("chrome runtime unavailable in popup");
          }
          const storage: unknown = Reflect.get(chromeObj, "storage");
          if (typeof storage !== "object" || storage === null) {
            throw new Error("chrome.storage unavailable");
          }
          const localArea: unknown = Reflect.get(storage, "local");
          if (typeof localArea !== "object" || localArea === null) {
            throw new Error("chrome.storage.local unavailable");
          }
          const setFn: unknown = Reflect.get(localArea, "set");
          if (typeof setFn !== "function") {
            throw new Error("chrome.storage.local.set unavailable");
          }
          await Promise.resolve(
            Reflect.apply(setFn, localArea, [
              {
                [args.storageKey]: {
                  apiBaseUrl: args.apiBaseUrl,
                  portalBaseUrl: args.portalBaseUrl,
                  token: mintedToken,
                  tokenId: mintedTokenId,
                  expiresAt: mintedExpiresAt,
                  authMethod: "pkce",
                  browser: "chrome",
                  scopes: mintedScopes,
                  spaceId,
                  spaceName,
                  authStatus: "valid",
                },
              },
            ]),
          );
          return {
            token: mintedToken,
            tokenId: mintedTokenId,
            expiresAt: mintedExpiresAt,
            scopes: mintedScopes,
            spaceId,
            spaceName,
          };
        },
        {
          apiBaseUrl: apiProxy.baseUrl,
          portalBaseUrl: PORTAL_BASE_URL,
          code: authCode,
          codeVerifier: pkce.codeVerifier,
          redirectUri: TEST_EXTENSION_REDIRECT_URI,
          storageKey: STORAGE_KEY_CONFIG,
        },
      );
      const exchanged = PkceExchangeResultSchema.parse(exchangedRaw);
      expect(exchanged.scopes.length).toBeGreaterThanOrEqual(9);
      await expect(popupPage.getByText("Connected")).toBeVisible();

      const articlePage = await context.newPage();
      await articlePage.goto(`${cookieHost.baseUrl}/login`, {
        waitUntil: "networkidle",
      });
      const articleUrl = `${cookieHost.baseUrl}/article`;
      await articlePage.goto(articleUrl, { waitUntil: "networkidle" });
      await expect
        .poll(async () => {
          return articlePage.evaluate(() => {
            const img = document.querySelector("img");
            return img !== null && img.complete && img.naturalWidth > 0;
          });
        })
        .toBe(true);

      const queryTabIdByUrl = async (targetUrl: string): Promise<number> => {
        const foundId = await serviceWorker.evaluate(async (urlArg: string) => {
          const chromeObj: unknown = Reflect.get(globalThis, "chrome");
          if (typeof chromeObj !== "object" || chromeObj === null) return -1;
          const tabs: unknown = Reflect.get(chromeObj, "tabs");
          if (typeof tabs !== "object" || tabs === null) return -1;
          const queryFn: unknown = Reflect.get(tabs, "query");
          if (typeof queryFn !== "function") return -1;
          const matched: unknown = await Promise.resolve(
            Reflect.apply(queryFn, tabs, [{ url: urlArg }]),
          );
          if (!Array.isArray(matched)) return -1;
          const first: unknown = matched[0];
          if (typeof first !== "object" || first === null) return -1;
          const idVal: unknown = Reflect.get(first, "id");
          return typeof idVal === "number" ? idVal : -1;
        }, targetUrl);
        expect(foundId).toBeGreaterThan(0);
        return foundId;
      };

      const sendRuntimeMessage = async (
        payload: Record<string, unknown>,
      ): Promise<unknown> => {
        return popupPage.evaluate(async (msg: Record<string, unknown>) => {
          const chromeObj: unknown = Reflect.get(globalThis, "chrome");
          if (typeof chromeObj !== "object" || chromeObj === null) {
            throw new Error("chrome unavailable");
          }
          const runtime: unknown = Reflect.get(chromeObj, "runtime");
          if (typeof runtime !== "object" || runtime === null) {
            throw new Error("chrome.runtime unavailable");
          }
          const sendMessage: unknown = Reflect.get(runtime, "sendMessage");
          if (typeof sendMessage !== "function") {
            throw new Error("chrome.runtime.sendMessage unavailable");
          }
          return Promise.resolve(Reflect.apply(sendMessage, runtime, [msg]));
        }, payload);
      };

      const articleTabId = await queryTabIdByUrl(articleUrl);
      const clipRaw = await sendRuntimeMessage({
        type: "almetia:clip_page",
        tabId: articleTabId,
        url: articleUrl,
        title: ARTICLE_TITLE,
        mode: "page_as_seen",
        projectId: createdProject.project.id,
      });
      const clipResult = BgClipResponseSchema.parse(clipRaw);
      expect(clipResult.ok).toBe(true);
      expect(clipResult.mode).toBe("page_as_seen");
      expect(clipResult.queuedOffline).toBe(false);
      expect(clipResult.uploadedImageCount).toBe(1);
      expect(clipResult.captureEventId).toBeDefined();
      const captureEventId = clipResult.captureEventId ?? "";

      const rawCaptureRows = await spaceDb.client`
        select space_id::text as space_id, claim_token::text as claim_token
        from public.capture_events
        where id = ${captureEventId}::uuid
        limit 1
      `;
      const captureRow = z
        .array(CaptureEventRowSchema)
        .parse(Array.from(rawCaptureRows))[0];
      expect(captureRow).toBeDefined();
      expect(captureRow?.claim_token).not.toBeNull();
      if (captureRow === undefined || captureRow.claim_token === null) {
        throw new Error("Expected claimed capture_events row");
      }

      const replayed = await executeCaptureReplay(
        {
          spaceId: captureRow.space_id,
          captureEventId,
          claimToken: captureRow.claim_token,
        },
        {
          spaceDb,
          mediaStorage: createRehostStorageClient({
            supabaseUrl: SUPABASE_URL,
            supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
          }),
        },
      );
      expect(replayed.outcome).toBe("completed");
      if (replayed.outcome !== "completed" || !replayed.resultDocumentId) {
        throw new Error(`Expected completed replay, got ${replayed.outcome}`);
      }
      const documentId = replayed.resultDocumentId;
      const flush = await sendRuntimeMessage({
        type: "almetia:flush_queue",
        force: true,
      });
      expect(flush).toMatchObject({
        ok: true,
        summary: { completed: 1, remaining: 0 },
      });
      await popupPage.reload();
      await popupPage.getByRole("tab", { name: /^Queue/ }).click();
      await expect(
        popupPage.getByRole("link", { name: "Open saved page" }),
      ).toHaveAttribute("href", PORTAL_BASE_URL + "/documents/" + documentId);
      await expect(
        popupPage.getByText("Saved to M3 Extension Reading."),
      ).toBeVisible();

      await portalPage.goto(`/documents/${documentId}`, {
        waitUntil: "networkidle",
      });
      await expect(
        portalPage.getByRole("heading", { level: 1, name: ARTICLE_TITLE }),
      ).toBeVisible();
      await portalPage
        .getByRole("button", { name: "More document actions" })
        .click();
      await portalPage.getByRole("menuitem", { name: "Projects" }).click();
      await expect(
        portalPage.getByText("M3 Extension Reading").first(),
      ).toBeVisible();
      await portalPage.keyboard.press("Escape");

      const mediaImgs = portalPage.locator(
        '[data-slot="reader-media-figure"] img',
      );
      await expect(mediaImgs).toHaveCount(1);
      await expect
        .poll(async () => {
          return portalPage.evaluate(() => {
            const img = document.querySelector<HTMLImageElement>(
              '[data-slot="reader-media-figure"] img',
            );
            if (img === null) {
              return { complete: false, naturalWidth: 0, signed: false };
            }
            return {
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              signed: img.src.includes(
                "/storage/v1/object/sign/document-media/",
              ),
            };
          });
        })
        .toMatchObject({
          complete: true,
          signed: true,
        });
      const renderedWidth = await mediaImgs.first().evaluate((el) => {
        return el instanceof HTMLImageElement ? el.naturalWidth : 0;
      });
      expect(renderedWidth).toBeGreaterThanOrEqual(320);

      const hlRaw = await sendRuntimeMessage({
        type: "almetia:create_highlight",
        tabId: articleTabId,
        url: articleUrl,
        title: ARTICLE_TITLE,
        documentId,
        text: FIRST_HIGHLIGHT_TEXT,
        note: "Anchored via live MV3 E2E",
        standalone: false,
      });
      const hlResult = BgHighlightResponseSchema.parse(hlRaw);
      expect(hlResult.ok).toBe(true);
      expect(hlResult.highlightId).toBeDefined();
      const firstHighlightId = hlResult.highlightId ?? "";

      await sendRuntimeMessage({
        type: "almetia:inject_highlights",
        tabId: articleTabId,
        highlights: [
          {
            id: firstHighlightId,
            text: FIRST_HIGHLIGHT_TEXT,
            note: "Anchored via live MV3 E2E",
          },
        ],
      });
      await expect(
        articlePage.locator(
          `mark[data-almetia-highlight-id="${firstHighlightId}"]`,
        ),
      ).toContainText(FIRST_HIGHLIGHT_TEXT);

      await articlePage.evaluate((targetQuote: string) => {
        const para = document.getElementById("p2");
        if (para === null) throw new Error("Missing #p2");
        const walker = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node !== null) {
          const text = node.textContent ?? "";
          const idx = text.indexOf(targetQuote);
          if (idx !== -1) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + targetQuote.length);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            document.dispatchEvent(
              new MouseEvent("mouseup", { bubbles: true }),
            );
            return;
          }
          node = walker.nextNode();
        }
        throw new Error("Missing toolbar highlight quote");
      }, TOOLBAR_HIGHLIGHT_TEXT);

      const toolbar = articlePage.getByRole("toolbar", {
        name: "Almetia highlight actions",
      });
      await expect(toolbar).toHaveAttribute("data-visible", "true");
      await articlePage.bringToFront();
      await articlePage.keyboard.press("Tab");
      const highlightButton = toolbar.getByRole("button", {
        name: "Highlight",
        exact: true,
      });
      await expect(highlightButton).toBeFocused();
      await articlePage.keyboard.press("Enter");

      await expect(
        articlePage.locator("mark[data-almetia-highlight-id]"),
      ).toHaveCount(2);

      const detailRes = await fetch(
        `${API_BASE_URL}/v1/documents/detail?documentId=${encodeURIComponent(documentId)}`,
        { headers: apiHeaders },
      );
      expect(detailRes.ok).toBe(true);
      const docDetail = DocumentDetailHighlightsSchema.parse(
        await detailRes.json(),
      );
      expect(docDetail.highlights).toHaveLength(2);
      expect(docDetail.projects.map((p) => p.name)).toContain(
        "M3 Extension Reading",
      );

      await popupPage.reload();
      const excerpt = popupPage.getByLabel("Highlight excerpt (optional)");
      await expect(excerpt).toBeVisible();
      const separateText = "A separate passage in the same browser.";
      await excerpt.fill(separateText);
      const standalone = popupPage.getByRole("button", {
        name: "Save highlight only (Standalone)",
      });
      await standalone.press("Enter");
      const result = popupPage.getByRole("status", { name: "Save result" });
      await expect(result).toHaveText("Saved to Highlights.");
      const [standaloneRow] = z.array(z.object({ id: z.uuid() })).parse(
        Array.from(
          await spaceDb.client`
        select id::text as id from public.highlights
        where space_id = ${captureRow.space_id}::uuid and text = ${separateText} and document_id is null
      `,
        ),
      );
      if (!standaloneRow) throw Error("Missing Standalone Highlight");
      const standaloneHref =
        PORTAL_BASE_URL + "/highlights/" + standaloneRow.id;
      await expect(
        popupPage.getByRole("link", { name: "Open in Almetia" }),
      ).toHaveAttribute("href", standaloneHref);
      const offlineUrl = `${cookieHost.baseUrl}/article-offline`;
      const offlinePage = await context.newPage();
      await offlinePage.goto(offlineUrl, { waitUntil: "networkidle" });
      const offlineTabId = await queryTabIdByUrl(offlineUrl);

      proxyOffline = true;
      const offlineClipRaw = await sendRuntimeMessage({
        type: "almetia:clip_page",
        tabId: offlineTabId,
        url: offlineUrl,
        title: OFFLINE_ARTICLE_TITLE,
        mode: "page_as_seen",
      });
      const offlineClip = BgClipResponseSchema.parse(offlineClipRaw);
      expect(offlineClip.ok).toBe(true);
      expect(offlineClip.queuedOffline).toBe(true);
      expect(offlineClip.queueEntryId).toBeDefined();

      const sidepanelPage = await context.newPage();
      await sidepanelPage.setViewportSize({ width: 400, height: 800 });
      await sidepanelPage.goto(
        `chrome-extension://${TEST_EXTENSION_ID}/sidepanel.html`,
      );
      await expect(sidepanelPage.getByText("Connected")).toBeVisible();
      await sidepanelPage.getByRole("tab", { name: /^Queue/ }).click();
      await expect(
        sidepanelPage.getByText(OFFLINE_ARTICLE_TITLE),
      ).toBeVisible();
      await expect(
        sidepanelPage.getByText("Queued", { exact: true }),
      ).toBeVisible();

      const passageHref =
        PORTAL_BASE_URL +
        "/documents/" +
        documentId +
        "?highlight=" +
        firstHighlightId;
      const recent = sidepanelPage.getByRole("region", {
        name: "Recent saves",
      });
      await expect(recent.locator(`a[href="${passageHref}"]`)).toHaveText(
        "Open saved passage",
      );
      await expect(recent.locator(`a[href="${standaloneHref}"]`)).toHaveText(
        "Open saved passage",
      );

      if (options?.screenshotDir !== undefined) {
        mkdirSync(options.screenshotDir, { recursive: true });
      }

      let seriousAxeCount = 0;
      for (const theme of ["light", "dark"] as const) {
        for (const view of [popupPage, sidepanelPage]) {
          await applyTheme(view, theme);
          await view.emulateMedia({ reducedMotion: "reduce" });
          await view.evaluate(() => {
            document.documentElement.style.fontSize = "125%";
          });
          for (const width of [375, 768, 1440]) {
            await view.setViewportSize({ width, height: 820 });
            expect(
              await view.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
              `Overflow at ${width} in ${view.url()}`,
            ).toBe(true);
          }
          await view.setViewportSize({ width: 375, height: 820 });
        }
        const syncButton = sidepanelPage.getByRole("button", {
          name: "Sync now",
        });
        await syncButton.focus();
        await sidepanelPage.keyboard.press("Tab");
        const retry = sidepanelPage.getByRole("button", {
          name: "Retry",
          exact: true,
        });
        await expect(retry).toBeFocused();
        expect(
          await retry.evaluate(
            (el) =>
              el.matches(":focus-visible") &&
              getComputedStyle(el).transitionDuration === "0s",
          ),
        ).toBe(true);
        if (options?.screenshotDir !== undefined) {
          await sidepanelPage.screenshot({
            path: join(
              options.screenshotDir,
              `live-sidepanel-queue-${theme}.png`,
            ),
            fullPage: true,
          });
        }
        const violations = await runSeriousAxeCheck(sidepanelPage);
        seriousAxeCount += violations.length;
        expect(
          violations,
          `Serious axe violations on live Sidepanel (${theme}): ${JSON.stringify(violations)}`,
        ).toEqual([]);
      }

      proxyOffline = false;
      await sidepanelPage.getByRole("button", { name: "Sync now" }).click();
      await expect(
        sidepanelPage.getByText("Syncing", { exact: true }),
      ).toBeVisible({ timeout: 15_000 });

      const rawOfflineRows = await spaceDb.client`
        select id::text as id, space_id::text as space_id, claim_token::text as claim_token
        from public.capture_events
        where space_id = ${captureRow.space_id}::uuid
          and provider = 'web_clip'
          and id <> ${captureEventId}::uuid
        order by created_at desc
        limit 1
      `;
      const offlineCaptureRow = z
        .array(
          CaptureEventRowSchema.extend({
            id: z.uuid(),
          }),
        )
        .parse(Array.from(rawOfflineRows))[0];
      expect(offlineCaptureRow).toBeDefined();
      expect(offlineCaptureRow?.claim_token).not.toBeNull();
      if (
        offlineCaptureRow === undefined ||
        offlineCaptureRow.claim_token === null
      ) {
        throw new Error("Expected claimed offline capture_events row");
      }

      const offlineReplayed = await executeCaptureReplay(
        {
          spaceId: offlineCaptureRow.space_id,
          captureEventId: offlineCaptureRow.id,
          claimToken: offlineCaptureRow.claim_token,
        },
        {
          spaceDb,
          mediaStorage: createRehostStorageClient({
            supabaseUrl: SUPABASE_URL,
            supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
          }),
        },
      );
      expect(offlineReplayed.outcome).toBe("completed");

      await sidepanelPage
        .getByRole("button", { name: "Check progress" })
        .press("Enter");
      await expect(sidepanelPage.getByText("All saves synced")).toBeVisible({
        timeout: 15_000,
      });

      if (
        offlineReplayed.outcome !== "completed" ||
        !offlineReplayed.resultDocumentId
      )
        throw Error("Missing offline Document");
      await sidepanelPage.reload();
      await sidepanelPage.getByRole("tab", { name: /^Queue/ }).click();
      const recoveredHref =
        PORTAL_BASE_URL + "/documents/" + offlineReplayed.resultDocumentId;
      await expect(recent.locator(`a[href="${recoveredHref}"]`)).toHaveText(
        "Open saved page",
      );
      await expect(recent.locator(`a[href="${passageHref}"]`)).toHaveCount(1);
      for (const theme of ["light", "dark"] as const) {
        await applyTheme(popupPage, theme);
        if (options?.screenshotDir !== undefined) {
          await popupPage.screenshot({
            path: join(options.screenshotDir, `live-popup-${theme}.png`),
            fullPage: true,
          });
        }
        const violations = await runSeriousAxeCheck(popupPage);
        seriousAxeCount += violations.length;
        expect(
          violations,
          `Serious axe violations on live Popup (${theme}): ${JSON.stringify(violations)}`,
        ).toEqual([]);
      }

      const owner = async (path: string, body: object): Promise<unknown> => {
        const response = await fetch(API_BASE_URL + "/v1/" + path, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify(body),
        });
        expect(response.status, path).toBe(200);
        return response.json();
      };
      const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
      const sync = () =>
        syncMobileSpace({
          apiBaseUrl: API_BASE_URL,
          authToken: verified.access_token,
          userId: created.id,
          spaceId: captureRow.space_id,
          store,
          fetchFn: async (url, init) => {
            if (new URL(url).pathname === "/v1/sync/pull") {
              await waitForSyncVisibility(spaceDb);
            }
            return fetch(url, init);
          },
        });
      try {
        store.initSchema();
        await sync();
        const passage = {
          id: firstHighlightId,
          document_id: documentId,
          text: FIRST_HIGHLIGHT_TEXT,
        };
        expect(
          store.getHighlightById(firstHighlightId, captureRow.space_id),
        ).toMatchObject(passage);
        expect(store.listLearningEnrolments()).toEqual([]);
        expect(store.listRecallCards()).toEqual([]);
        const subject = {
          kind: "highlight",
          highlightId: firstHighlightId,
        } as const;
        await owner("recall/cards", {
          subject,
          mode: "qa",
          front: "What does deliberate capture preserve?",
          back: FIRST_HIGHLIGHT_TEXT,
        });
        await sync();
        expect(store.listRecallCards()).toHaveLength(1);
        const scope = { sessionUserId: created.id, getStore: () => store };
        const facts = readRemoval(scope, {
          action: { kind: "end_learning", subject },
          clientOpId: randomUUID(),
        });
        if (!facts.ok) throw new Error(facts.error.message);
        expect(queueRemoval(scope, planRemoval(facts.value))).toMatchObject({
          ok: true,
          value: { kind: "queued" },
        });
        expect(store.listOutbox()).toHaveLength(1);
        expect(await sync()).toMatchObject({
          flushedCount: 1,
          failedCount: 0,
          queuedCount: 0,
        });
        expect(store.listRecallCards()).toEqual([]);
        expect(store.listLearningEnrolments()).toEqual([]);
        expect(
          store.getHighlightById(firstHighlightId, captureRow.space_id),
        ).toMatchObject(passage);
      } finally {
        store.close();
      }

      const operations = ["documents:read", "highlights:read", "projects:read"];
      const label = "Browser passage";
      const credential = z
        .object({
          token: z.object({ id: z.uuid() }),
          rawToken: z.string().min(1),
        })
        .parse(
          await owner("space/tokens", { name: label, scopes: operations }),
        );
      await owner("grants", {
        label,
        credential: { kind: "pat", apiTokenId: credential.token.id },
        scopeKind: "selected_projects",
        projectIds: [createdProject.project.id],
        operations,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });
      const assistant = await connectMcpClient(
        API_BASE_URL + "/mcp",
        credential.rawToken,
      );
      try {
        const answer = await assistant.client.callTool({
          name: "highlights_list",
          arguments: { highlightId: firstHighlightId },
        });
        expect(answer.structuredContent).toMatchObject({
          highlights: [
            {
              id: firstHighlightId,
              text: FIRST_HIGHLIGHT_TEXT,
              appUrl: passageHref,
              citation: {
                highlightId: firstHighlightId,
                documentId,
                projectIds: [createdProject.project.id],
              },
            },
          ],
        });
      } finally {
        await assistant.close();
      }
      await portalPage.goto("/highlights/" + firstHighlightId);
      await expect(portalPage.getByRole("blockquote")).toHaveText(
        FIRST_HIGHLIGHT_TEXT,
      );
      await portalPage
        .locator(
          `a[href="/documents/${documentId}?highlight=${firstHighlightId}"]`,
        )
        .click();
      await expect(portalPage).toHaveURL(passageHref);
      await expect(
        portalPage.getByText(FIRST_HIGHLIGHT_TEXT, { exact: false }).first(),
      ).toBeVisible();

      return {
        extensionId: loadedExtensionId,
        documentId,
        projectId: createdProject.project.id,
        uploadedImageCount: clipResult.uploadedImageCount ?? 0,
        highlightCount: docDetail.highlights.length,
        offlineQueueDrained: true,
        seriousAxeViolations: seriousAxeCount,
      };
    } finally {
      await context.close();
    }
  } finally {
    await closeLocalServer(cookieServer);
    await closeLocalServer(apiProxyServer);
    await spaceDb.close();
    if (createdUserId !== null) {
      await deleteSeededUser(createdUserId);
    }
    if (tempExtDir !== null) {
      rmSync(tempExtDir, { recursive: true, force: true });
    }
    if (userDataDir !== null) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }
}

test.describe("Almetia UI axe smoke: Milestone M3 live Chromium MV3 WebExtension", () => {
  test("loads unpacked MV3 extension and verifies PKCE connect, cookie-gated page_as_seen clip with executeCaptureReplay, page Highlights, offline queue drain, and 0 serious axe violations [criterion:B11-E2E-1] [criterion:B11-E2E-2] [criterion:B11-E2E-3] [prop:b11-e2e-m3] [control:b11-e2e-m3] [control:capture-browser] [control:capture-device-browser]", async () => {
    const screenshotDir = process.env.ALMETIA_M3_SCREENSHOT_DIR?.trim();
    const report = await runM3ExtensionJourney(
      screenshotDir !== undefined && screenshotDir.length > 0
        ? { screenshotDir }
        : undefined,
    );
    expect(report.extensionId).toBe(TEST_EXTENSION_ID);
    expect(report.uploadedImageCount).toBe(1);
    expect(report.highlightCount).toBe(2);
    expect(report.offlineQueueDrained).toBe(true);
    expect(report.seriousAxeViolations).toBe(0);
  });
});
