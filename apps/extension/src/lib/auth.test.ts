import { describe, expect, test } from "bun:test";
import { EXTENSION_TOKEN_SCOPES } from "@almetia/schemas";
import { z } from "zod";
import {
  authenticateExtension,
  buildExtensionConnectUrl,
  generateAuthState,
  generatePkcePair,
  isExtensionTokenExpired,
  parseExtensionAuthCallback,
  readExtensionConfig,
  resolveExtensionAuthState,
  updateExtensionAuthStatus,
} from "./auth";
import type { ExtensionConfig, FetchLike } from "./clipper";

function createMemoryStorage(): WebExtStorageArea {
  const store = new Map<string, unknown>();
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (store.has(keys)) out[keys] = store.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
  };
}

function createFakeWebExt(options: {
  readonly redirectUri: string;
  readonly onLaunch: (url: string) => Promise<string | undefined>;
  readonly storage?: WebExtStorageArea;
}): WebExtApi {
  const storage = options.storage ?? createMemoryStorage();
  return {
    storage: { local: storage },
    tabs: { query: async () => [] },
    scripting: { executeScript: async () => [] },
    contextMenus: {
      removeAll: async () => {},
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    commands: { onCommand: { addListener: () => {} } },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    runtime: { onInstalled: { addListener: () => {} } },
    identity: {
      getRedirectURL: () => options.redirectUri,
      launchWebAuthFlow: async (details) => options.onLaunch(details.url),
    },
  };
}

describe("extension PKCE S256 auth and token lifecycle [control:b10-extension-auth] [criterion:B10-AUTH-1] [criterion:B10-AUTH-2]", () => {
  test("generates RFC 7636 S256 PKCE pairs and validates callback state and exact redirect URI", async () => {
    const pkce = await generatePkcePair();
    expect(pkce.codeChallengeMethod).toBe("S256");
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pkce.codeVerifier),
    );
    const expectedChallenge = Buffer.from(digest).toString("base64url");
    expect(pkce.codeChallenge).toBe(expectedChallenge);

    const state = generateAuthState();
    const redirectUri =
      "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/almetia";
    const connectUrl = new URL(
      buildExtensionConnectUrl({
        portalBaseUrl: "https://app.almetia.com/",
        browser: "chrome",
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        state,
      }),
    );
    expect(connectUrl.origin).toBe("https://app.almetia.com");
    expect(connectUrl.pathname).toBe("/extension/connect");
    expect(connectUrl.searchParams.get("browser")).toBe("chrome");
    expect(connectUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(connectUrl.searchParams.get("code_challenge")).toBe(
      pkce.codeChallenge,
    );
    expect(connectUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(connectUrl.searchParams.get("state")).toBe(state);

    const validCode = "alm_ext_1234567890abcdef1234567890abcdef";
    expect(
      parseExtensionAuthCallback(
        `${redirectUri}?code=${validCode}&state=${state}`,
        redirectUri,
        state,
      ),
    ).toEqual({ kind: "code", code: validCode, state });

    expect(
      parseExtensionAuthCallback(
        `${redirectUri}?code=${validCode}&state=wrong-state-value-1234`,
        redirectUri,
        state,
      ).kind,
    ).toBe("invalid");

    expect(
      parseExtensionAuthCallback(
        `https://evil.example.invalid/almetia?code=${validCode}&state=${state}`,
        redirectUri,
        state,
      ).kind,
    ).toBe("invalid");

    expect(
      parseExtensionAuthCallback(
        `${redirectUri}?error=access_denied&state=${state}`,
        redirectUri,
        state,
      ).kind,
    ).toBe("denied");
  });

  test("authenticates via launchWebAuthFlow, exchanges code at /v1/extension/token, and stores scoped PAT", async () => {
    const redirectUri =
      "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/almetia";
    const storage = createMemoryStorage();
    const issuedCode = "alm_ext_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const mintedToken = "alm_pat_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mintedTokenId = "11111111-2222-4333-8444-555555555555";
    const expiresAt = new Date(Date.now() + 180 * 86_400_000).toISOString();

    let launchedChallenge = "";
    const webext = createFakeWebExt({
      redirectUri,
      storage,
      onLaunch: async (url) => {
        const parsed = new URL(url);
        launchedChallenge = parsed.searchParams.get("code_challenge") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        return `${redirectUri}?code=${issuedCode}&state=${state}`;
      },
    });

    const requests: { url: string; body: unknown }[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });

      if (url.endsWith("/v1/extension/token")) {
        const payload = z
          .object({
            code: z.string(),
            codeVerifier: z.string(),
            redirectUri: z.string(),
          })
          .parse(body);
        const recomputed = Buffer.from(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(payload.codeVerifier),
          ),
        ).toString("base64url");
        expect(recomputed).toBe(launchedChallenge);
        expect(payload.code).toBe(issuedCode);
        expect(payload.redirectUri).toBe(redirectUri);

        return new Response(
          JSON.stringify({
            token: mintedToken,
            tokenId: mintedTokenId,
            expiresAt,
            scopes: [...EXTENSION_TOKEN_SCOPES],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          id: "space-1",
          name: "Reading Room",
          inboxSlug: "read-12345",
          plan: "paid",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const outcome = await authenticateExtension({
      apiBaseUrl: "https://api.almetia.com",
      portalBaseUrl: "https://app.almetia.com",
      browser: "firefox",
      api: webext,
      fetchImpl: fakeFetch,
    });

    expect(outcome.kind).toBe("connected");
    if (outcome.kind !== "connected") return;
    expect(outcome.config.token).toBe(mintedToken);
    expect(outcome.config.tokenId).toBe(mintedTokenId);
    expect(outcome.config.authMethod).toBe("pkce");
    expect(outcome.config.spaceName).toBe("Reading Room");
    expect(outcome.config.authStatus).toBe("valid");

    const stored = await readExtensionConfig(storage);
    expect(stored?.token).toBe(mintedToken);
    expect(requests.map((r) => r.url)).toEqual([
      "https://api.almetia.com/v1/extension/token",
      "https://api.almetia.com/v1/space/me",
    ]);
  });

  test("returns lapsed on 402 exchange and preserves token across expired and lapsed auth transitions", async () => {
    const redirectUri =
      "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/almetia";
    const storage = createMemoryStorage();
    const webext = createFakeWebExt({
      redirectUri,
      storage,
      onLaunch: async (url) => {
        const state = new URL(url).searchParams.get("state") ?? "";
        return `${redirectUri}?code=alm_ext_cccccccccccccccccccccccccccccccc&state=${state}`;
      },
    });

    const lapsedOutcome = await authenticateExtension({
      api: webext,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: "payment_required",
            message: "Space subscription has lapsed",
          }),
          { status: 402, headers: { "content-type": "application/json" } },
        ),
    });
    expect(lapsedOutcome.kind).toBe("lapsed");

    const baseConfig: ExtensionConfig = {
      apiBaseUrl: "https://api.almetia.com",
      token: "alm_pat_existing_token",
      expiresAt: "2026-12-01T00:00:00.000Z",
      authStatus: "valid",
    };
    await storage.set({ almetia_clipper_config_v1: baseConfig });
    expect(
      isExtensionTokenExpired(
        baseConfig,
        Date.parse("2026-12-08T00:00:00.000Z"),
      ),
    ).toBe(true);
    expect(
      resolveExtensionAuthState(
        baseConfig,
        Date.parse("2026-12-08T00:00:00.000Z"),
      ).kind,
    ).toBe("expired");

    const replacement = {
      ...baseConfig,
      token: "replacement",
      spaceId: "space-b",
    };
    await storage.set({ almetia_clipper_config_v1: replacement });
    expect(
      await updateExtensionAuthStatus("expired", storage, baseConfig),
    ).toBeNull();
    expect(await storage.get("almetia_clipper_config_v1")).toEqual({
      almetia_clipper_config_v1: replacement,
    });
    await storage.set({ almetia_clipper_config_v1: baseConfig });
    const lapsedConfig = await updateExtensionAuthStatus(
      "lapsed",
      storage,
      baseConfig,
    );
    expect(lapsedConfig?.token).toBe("alm_pat_existing_token");
    expect(lapsedConfig?.authStatus).toBe("lapsed");
    expect(
      resolveExtensionAuthState(
        lapsedConfig,
        Date.parse("2026-11-01T00:00:00.000Z"),
      ).kind,
    ).toBe("lapsed");
  });
});
