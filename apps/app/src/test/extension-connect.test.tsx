import { afterEach, expect, test } from "bun:test";
import { EXTENSION_TOKEN_SCOPES } from "@almetia/schemas";
import { parseExtensionConnectParams } from "../lib/extension-connect";
import { cleanup, render, screen, trpcOk, userEvent, waitFor } from "./setup";

const { default: ExtensionConnectLayout, metadata: connectMetadata } =
  await import("../app/(portal)/extension/connect/layout");
const { default: ExtensionConnectPage } =
  await import("../app/(portal)/extension/connect/page");
const { ExtensionConnectConsent } =
  await import("../components/settings/extension-connect-consent");
const { TokensManager } = await import("../components/settings/tokens-manager");

const fetchBefore = globalThis.fetch;
const CHROME_REDIRECT =
  "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/almetia";
const VALID_CHALLENGE = "A".repeat(43);
const VALID_STATE = "state-token-1234567890";

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

function installFetchMock(
  handler: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
) {
  const mocked: typeof fetch = Object.assign(handler, {
    preconnect: fetchBefore.preconnect,
  });
  globalThis.fetch = mocked;
}

test("parseExtensionConnectParams rejects duplicate, missing, non-S256, and non-HTTPS params [criterion:B09-AUTH-5]", async () => {
  const valid = parseExtensionConnectParams({
    browser: "chrome",
    redirect_uri: CHROME_REDIRECT,
    code_challenge: VALID_CHALLENGE,
    code_challenge_method: "S256",
    state: VALID_STATE,
    device_label: "Chrome Work",
  });
  expect(valid.ok).toBe(true);

  expect(
    parseExtensionConnectParams({
      browser: ["chrome", "edge"],
      redirect_uri: CHROME_REDIRECT,
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: "S256",
      state: VALID_STATE,
    }).ok,
  ).toBe(false);

  expect(
    parseExtensionConnectParams({
      browser: "chrome",
      redirect_uri: CHROME_REDIRECT,
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: "plain",
      state: VALID_STATE,
    }).ok,
  ).toBe(false);

  expect(
    parseExtensionConnectParams({
      browser: "chrome",
      redirect_uri: "http://evil.example/cb",
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: "S256",
      state: VALID_STATE,
    }).ok,
  ).toBe(false);

  expect(connectMetadata.title).toBe("Connect Extension");
  expect(
    ExtensionConnectLayout({ children: <span>child</span> }),
  ).toBeDefined();

  const pageEl = await ExtensionConnectPage({
    searchParams: Promise.resolve({
      browser: "chrome",
      redirect_uri: "https://evil.example/cb?foo=1",
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: "S256",
      state: VALID_STATE,
    }),
  });
  render(pageEl);
  expect(
    await screen.findByText("Invalid extension connection request"),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Connect extension" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

test("ExtensionConnectConsent blocks unallowlisted redirects with zero open redirect on Approve or Deny [criterion:B09-AUTH-5]", async () => {
  const redirects: string[] = [];
  const calledPaths: string[] = [];
  installFetchMock(async (input) => {
    const url = new URL(String(input));
    calledPaths.push(url.pathname);
    if (url.pathname === "/trpc/extension.inspect") {
      return trpcOk({
        allowed: false,
        browser: "chrome",
        redirectUri: "https://evil.example/cb",
        deviceLabel: "Chrome Evil",
        scopes: [...EXTENSION_TOKEN_SCOPES],
        expiresInDays: 180,
        spaceLapsed: false,
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  });

  render(
    <ExtensionConnectConsent
      request={{
        browser: "chrome",
        redirectUri: "https://evil.example/cb",
        codeChallenge: VALID_CHALLENGE,
        codeChallengeMethod: "S256",
        state: VALID_STATE,
        deviceLabel: "Chrome Evil",
      }}
      onRedirect={(url) => redirects.push(url)}
    />,
  );

  expect(
    await screen.findByText("Unauthorized extension redirect"),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Connect extension" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  expect(redirects).toEqual([]);
  expect(calledPaths).toEqual(["/trpc/extension.inspect"]);
});

test("ExtensionConnectConsent shows lapsed billing notice with safe Deny only when redirect is allowlisted [criterion:B09-AUTH-4] [criterion:B09-AUTH-5]", async () => {
  const redirects: string[] = [];
  const user = userEvent.setup();
  installFetchMock(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/extension.inspect") {
      return trpcOk({
        allowed: true,
        browser: "firefox",
        redirectUri: CHROME_REDIRECT,
        deviceLabel: "Firefox Personal",
        scopes: [...EXTENSION_TOKEN_SCOPES],
        expiresInDays: 180,
        spaceLapsed: true,
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  });

  render(
    <ExtensionConnectConsent
      request={{
        browser: "firefox",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: VALID_CHALLENGE,
        codeChallengeMethod: "S256",
        state: VALID_STATE,
        deviceLabel: "Firefox Personal",
      }}
      onRedirect={(url) => redirects.push(url)}
    />,
  );

  expect(
    await screen.findByText("Subscription required to connect"),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Connect extension" }),
  ).toBeNull();
  const billingLink = screen.getByRole("link", { name: "Open Billing" });
  expect(billingLink.getAttribute("href")).toBe("/settings#billing");

  await user.click(screen.getByRole("button", { name: "Deny" }));
  expect(redirects).toEqual([
    `${CHROME_REDIRECT}?error=access_denied&state=${VALID_STATE}`,
  ]);
});

test("ExtensionConnectConsent shows browser, deviceLabel, scopes, 180-day expiry, never auto-approves, and redirects on explicit Approve or safe Deny [control:b09-extension-connect-ui] [criterion:B09-AUTH-1]", async () => {
  const redirects: string[] = [];
  const calledPaths: string[] = [];
  const user = userEvent.setup();
  installFetchMock(async (input) => {
    const url = new URL(String(input));
    calledPaths.push(url.pathname);
    if (url.pathname === "/trpc/extension.inspect") {
      return trpcOk({
        allowed: true,
        browser: "edge",
        redirectUri: CHROME_REDIRECT,
        deviceLabel: "Edge MacBook",
        scopes: [...EXTENSION_TOKEN_SCOPES],
        expiresInDays: 180,
        spaceLapsed: false,
      });
    }
    if (url.pathname === "/trpc/extension.authorize") {
      return trpcOk({
        redirectTo: `${CHROME_REDIRECT}?code=alm_ext_issued123&state=${VALID_STATE}`,
        expiresAt: "2026-12-08T19:02:00.000Z",
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  });

  render(
    <ExtensionConnectConsent
      request={{
        browser: "edge",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: VALID_CHALLENGE,
        codeChallengeMethod: "S256",
        state: VALID_STATE,
        deviceLabel: "Edge MacBook",
      }}
      onRedirect={(url) => redirects.push(url)}
    />,
  );

  expect(await screen.findByText("Connect Edge MacBook")).toBeTruthy();
  expect(screen.getByText("Edge")).toBeTruthy();
  expect(screen.getByText("180 days")).toBeTruthy();
  for (const scope of EXTENSION_TOKEN_SCOPES) {
    expect(screen.getByText(scope)).toBeTruthy();
  }
  expect(calledPaths).toEqual(["/trpc/extension.inspect"]);
  expect(redirects).toEqual([]);

  await user.click(screen.getByRole("button", { name: "Deny" }));
  expect(redirects).toEqual([
    `${CHROME_REDIRECT}?error=access_denied&state=${VALID_STATE}`,
  ]);

  await user.click(screen.getByRole("button", { name: "Connect extension" }));
  await waitFor(() =>
    expect(redirects).toEqual([
      `${CHROME_REDIRECT}?error=access_denied&state=${VALID_STATE}`,
      `${CHROME_REDIRECT}?code=alm_ext_issued123&state=${VALID_STATE}`,
    ]),
  );
  expect(calledPaths).toEqual([
    "/trpc/extension.inspect",
    "/trpc/extension.authorize",
  ]);
});

test("TokensManager renders Active, Expired, and Revoked badges accurately [criterion:B09-AUTH-1]", async () => {
  const pastIso = new Date(Date.now() - 86_400_000).toISOString();
  const futureIso = new Date(Date.now() + 86_400_000 * 30).toISOString();
  installFetchMock(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/space.listTokens") {
      return trpcOk({
        tokens: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Chrome Active",
            scopes: ["space:read", "capture:write"],
            expiresAt: futureIso,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Firefox Expired",
            scopes: ["space:read"],
            expiresAt: pastIso,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "33333333-3333-4333-8333-333333333333",
            name: "Edge Revoked",
            scopes: ["space:read"],
            expiresAt: futureIso,
            revokedAt: pastIso,
            lastUsedAt: null,
            createdAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  });

  render(<TokensManager />);
  expect(await screen.findByText("Chrome Active")).toBeTruthy();
  expect(screen.getByText("Firefox Expired")).toBeTruthy();
  expect(screen.getByText("Edge Revoked")).toBeTruthy();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(screen.getByText("Expired")).toBeTruthy();
  expect(screen.getByText("Revoked")).toBeTruthy();
});
