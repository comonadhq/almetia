import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { EXTENSION_TOKEN_SCOPES } from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import { type FetchLike, sha256Hex } from "../auth/jwks";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const CHROME_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const CHROME_REDIRECT = `https://${CHROME_EXT_ID}.chromiumapp.org/`;
const FIREFOX_REDIRECT = "https://firefox-ext.extensions.allizom.org/";

const USER_OWNER = "e9000001-1111-4111-8111-111111111111";
const USER_LAPSED = "e9000002-2222-4222-8222-222222222222";
const USER_DELETED = "e9000003-3333-4333-8333-333333333333";

function makePkcePair(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
} {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

async function trpcCall(
  app: ReturnType<typeof createApiApp>,
  kind: "query" | "mutation",
  path: string,
  token: string,
  input: Record<string, unknown>,
): Promise<Response> {
  if (kind === "query") {
    const query = encodeURIComponent(JSON.stringify({ json: input }));
    return app.request(`/trpc/${path}?input=${query}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
  }
  return app.request(`/trpc/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ json: input }),
  });
}

describe("B09 extension PKCE S256 handoff [control:b09-extension-auth] [criterion:B09-AUTH-1] [criterion:B09-AUTH-2] [criterion:B09-AUTH-3] [criterion:B09-AUTH-4] [criterion:B09-AUTH-5] [criterion:B09-AUTH-6]", () => {
  let spaceDb: SpaceDb;
  let ownerSpaceId = "";
  let lapsedSpaceId = "";
  let jwksFetch: FetchLike;
  let signUserJwt: (userId: string) => Promise<string>;
  let ownerJwt = "";
  let lapsedJwt = "";
  let deletedJwt = "";
  let ownerPatWithSpaceWrite = "";
  let ownerOAuthToken = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 5 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_OWNER}, 'ext-owner@almetia.test'),
        (${USER_LAPSED}, 'ext-lapsed@almetia.test'),
        (${USER_DELETED}, 'ext-deleted@almetia.test')
      on conflict (id) do nothing
    `;
    const [ownerSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_OWNER));
    const [lapsedSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_LAPSED));
    if (ownerSpace === undefined || lapsedSpace === undefined) {
      throw new Error("Expected Spaces for B09 extension auth tests");
    }
    ownerSpaceId = ownerSpace.id;
    lapsedSpaceId = lapsedSpace.id;

    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed',
          trial_ends_at = now() - interval '2 days'
      where id = ${lapsedSpaceId}::uuid
    `;

    ownerPatWithSpaceWrite = `alm_pat_${randomBytes(24).toString("hex")}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${ownerSpaceId}::uuid, 'owner-pat', ${sha256Hex(ownerPatWithSpaceWrite)}, ${["space:read", "space:write"]})
    `;

    await spaceDb.client`
      insert into private.oauth_clients (client_id, name, redirect_uris)
      values ('b09-test-oauth-client', 'OAuth Test', ${["https://client.example/cb"]})
      on conflict (client_id) do nothing
    `;
    ownerOAuthToken = `alm_oat_${randomBytes(24).toString("base64url")}`;
    await spaceDb.client`
      insert into private.oauth_tokens (token_hash, client_id, space_id, user_id, scopes, expires_at)
      values (
        ${sha256Hex(ownerOAuthToken)},
        'b09-test-oauth-client',
        ${ownerSpaceId}::uuid,
        ${USER_OWNER}::uuid,
        ${["space:read", "space:write"]},
        now() + interval '1 hour'
      )
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b09-ext-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    signUserJwt = (userId) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b09-ext-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(key.privateKey);
    ownerJwt = await signUserJwt(USER_OWNER);
    lapsedJwt = await signUserJwt(USER_LAPSED);
    deletedJwt = await signUserJwt(USER_DELETED);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users
      where id in (${USER_OWNER}, ${USER_LAPSED}, ${USER_DELETED})
    `;
    await spaceDb.client`
      delete from private.oauth_clients where client_id = 'b09-test-oauth-client'
    `;
    await spaceDb.close();
  });

  test("completes inspect, authorize, single-use S256 exchange, Settings revocation, and independent multi-browser tokens", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b09", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      extensionAuth: {
        redirectAllowlist: [CHROME_REDIRECT, FIREFOX_REDIRECT],
      },
    });

    const inspectAllowed = await trpcCall(
      app,
      "query",
      "extension.inspect",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        deviceLabel: "Chrome on Work Mac",
      },
    );
    expect(inspectAllowed.status).toBe(200);
    const inspectBody = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({
              allowed: z.boolean(),
              deviceLabel: z.string(),
              expiresInDays: z.number(),
              spaceLapsed: z.boolean(),
            }),
          }),
        }),
      })
      .parse(await inspectAllowed.json()).result.data.json;
    expect(inspectBody).toEqual({
      allowed: true,
      deviceLabel: "Chrome on Work Mac",
      expiresInDays: 180,
      spaceLapsed: false,
    });

    const pkce1 = makePkcePair();
    const authResp1 = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkce1.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_token_chrome_1234",
        deviceLabel: "Chrome on Work Mac",
      },
    );
    expect(authResp1.status).toBe(200);
    const authData1 = z
      .object({
        result: z.object({
          data: z.object({
            json: z.object({ redirectTo: z.string(), expiresAt: z.string() }),
          }),
        }),
      })
      .parse(await authResp1.json()).result.data.json;
    const redirect1 = new URL(authData1.redirectTo);
    expect(`${redirect1.origin}${redirect1.pathname}`).toBe(CHROME_REDIRECT);
    expect(redirect1.searchParams.get("state")).toBe("state_token_chrome_1234");
    const code1 = redirect1.searchParams.get("code") ?? "";
    expect(code1.startsWith("alm_ext_")).toBe(true);

    const exchangeResp1 = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code1,
        codeVerifier: pkce1.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(exchangeResp1.status).toBe(200);
    expect(exchangeResp1.headers.get("cache-control")).toBe("no-store");
    expect(exchangeResp1.headers.get("pragma")).toBe("no-cache");
    const exchanged1 = z
      .object({
        token: z.string(),
        tokenId: z.uuid(),
        expiresAt: z.string(),
        scopes: z.array(z.string()),
      })
      .parse(await exchangeResp1.json());
    expect(exchanged1.token.startsWith("alm_pat_")).toBe(true);
    expect(exchanged1.scopes).toEqual([...EXTENSION_TOKEN_SCOPES]);

    const meWithPat1 = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${exchanged1.token}` },
    });
    expect(meWithPat1.status).toBe(200);

    const pkce2 = makePkcePair();
    const authResp2 = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "firefox",
        redirectUri: FIREFOX_REDIRECT,
        codeChallenge: pkce2.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_token_firefox_5678",
        deviceLabel: "Firefox Personal",
      },
    );
    expect(authResp2.status).toBe(200);
    const code2 =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authResp2.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    const exchangeResp2 = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code2,
        codeVerifier: pkce2.codeVerifier,
        redirectUri: FIREFOX_REDIRECT,
      }),
    });
    expect(exchangeResp2.status).toBe(200);
    const exchanged2 = z
      .object({ token: z.string(), tokenId: z.uuid() })
      .parse(await exchangeResp2.json());
    expect(exchanged2.tokenId).not.toBe(exchanged1.tokenId);

    const revokeResp = await app.request("/v1/space/tokens/revoke", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({ tokenId: exchanged1.tokenId }),
    });
    expect(revokeResp.status).toBe(200);

    expect(
      (
        await app.request("/v1/space/me", {
          headers: { authorization: `Bearer ${exchanged1.token}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request("/v1/space/me", {
          headers: { authorization: `Bearer ${exchanged2.token}` },
        })
      ).status,
    ).toBe(200);

    const replayResp2 = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code2,
        codeVerifier: pkce2.codeVerifier,
        redirectUri: FIREFOX_REDIRECT,
      }),
    });
    expect(replayResp2.status).toBe(400);
    expect(replayResp2.headers.get("cache-control")).toBe("no-store");
    expect(
      z.object({ error: z.string() }).parse(await replayResp2.json()).error,
    ).toBe("invalid_grant");
    expect(
      (
        await app.request("/v1/space/me", {
          headers: { authorization: `Bearer ${exchanged2.token}` },
        })
      ).status,
    ).toBe(401);
  });

  test("burns codes on first wrong verifier, handles concurrent exchange races cleanly, and rejects PAT and OAuth callers on extension.authorize", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b09", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      extensionAuth: { redirectAllowlist: [CHROME_REDIRECT] },
    });

    const pkceBurn = makePkcePair();
    expect(
      (
        await trpcCall(
          app,
          "mutation",
          "extension.authorize",
          ownerPatWithSpaceWrite,
          {
            browser: "chrome",
            redirectUri: CHROME_REDIRECT,
            codeChallenge: pkceBurn.codeChallenge,
            codeChallengeMethod: "S256",
            state: "state_pat_forbidden_123",
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await trpcCall(
          app,
          "query",
          "extension.inspect",
          ownerPatWithSpaceWrite,
          {
            browser: "chrome",
            redirectUri: CHROME_REDIRECT,
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await trpcCall(app, "query", "extension.inspect", ownerOAuthToken, {
          browser: "chrome",
          redirectUri: CHROME_REDIRECT,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await trpcCall(
          app,
          "mutation",
          "extension.authorize",
          ownerOAuthToken,
          {
            browser: "chrome",
            redirectUri: CHROME_REDIRECT,
            codeChallenge: pkceBurn.codeChallenge,
            codeChallengeMethod: "S256",
            state: "state_oat_forbidden_123",
          },
        )
      ).status,
    ).toBe(403);

    const authBurn = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceBurn.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_burn_test_123456",
        deviceLabel: "Burn Test",
      },
    );
    const burnCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authBurn.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    const wrongVerifierResp = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: burnCode,
        codeVerifier: "z".repeat(48),
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(wrongVerifierResp.status).toBe(400);
    expect(wrongVerifierResp.headers.get("cache-control")).toBe("no-store");
    expect(
      z.object({ error: z.string() }).parse(await wrongVerifierResp.json())
        .error,
    ).toBe("invalid_grant");

    const retryRealVerifier = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: burnCode,
        codeVerifier: pkceBurn.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(retryRealVerifier.status).toBe(400);
    expect(
      z.object({ error: z.string() }).parse(await retryRealVerifier.json())
        .error,
    ).toBe("invalid_grant");

    const [burnPatRows] = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::integer as count
      from private.api_tokens
      where space_id = ${ownerSpaceId}::uuid and name = 'Burn Test'
    `;
    expect(burnPatRows?.count).toBe(0);

    const pkceRedirectBurn = makePkcePair();
    const authRedirectBurn = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceRedirectBurn.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_redirect_burn_123",
        deviceLabel: "Redirect Burn Test",
      },
    );
    const redirectBurnCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authRedirectBurn.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";
    const wrongRedirectResp = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: redirectBurnCode,
        codeVerifier: pkceRedirectBurn.codeVerifier,
        redirectUri: FIREFOX_REDIRECT,
      }),
    });
    expect(wrongRedirectResp.status).toBe(400);
    expect(
      z.object({ error: z.string() }).parse(await wrongRedirectResp.json())
        .error,
    ).toBe("invalid_grant");
    const retryValidRedirectResp = await app.request("/v1/extension/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: redirectBurnCode,
        codeVerifier: pkceRedirectBurn.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(retryValidRedirectResp.status).toBe(400);
    const [redirectBurnPats] = await spaceDb.client<
      { readonly count: number }[]
    >`
      select count(*)::integer as count
      from private.api_tokens
      where space_id = ${ownerSpaceId}::uuid and name = 'Redirect Burn Test'
    `;
    expect(redirectBurnPats?.count).toBe(0);

    const pkceRace = makePkcePair();
    const authRace = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceRace.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_race_test_123456",
        deviceLabel: "Concurrent Race Test",
      },
    );
    const raceCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authRace.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    const [r1, r2] = await Promise.all([
      app.request("/v1/extension/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: raceCode,
          codeVerifier: pkceRace.codeVerifier,
          redirectUri: CHROME_REDIRECT,
        }),
      }),
      app.request("/v1/extension/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: raceCode,
          codeVerifier: pkceRace.codeVerifier,
          redirectUri: CHROME_REDIRECT,
        }),
      }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 400]);

    const [racePatRows] = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::integer as count
      from private.api_tokens
      where space_id = ${ownerSpaceId}::uuid and name = 'Concurrent Race Test'
    `;
    expect(racePatRows?.count).toBe(1);
  });

  test("enforces lapsed Space 402 at authorize and exchange, deleted Space 400 invalid_grant, strict rate limit, and extension CORS", async () => {
    let clockMs = Date.now();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b09", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      extensionAuth: {
        redirectAllowlist: [CHROME_REDIRECT, FIREFOX_REDIRECT],
        nowMs: () => clockMs,
      },
      extensionTokenRateLimit: { windowMs: 60_000, maxRequests: 2 },
    });

    const inspectLapsed = await trpcCall(
      app,
      "query",
      "extension.inspect",
      lapsedJwt,
      { browser: "chrome", redirectUri: CHROME_REDIRECT },
    );
    expect(inspectLapsed.status).toBe(200);
    expect(
      z
        .object({
          result: z.object({
            data: z.object({ json: z.object({ spaceLapsed: z.boolean() }) }),
          }),
        })
        .parse(await inspectLapsed.json()).result.data.json.spaceLapsed,
    ).toBe(true);

    const pkceLapsed = makePkcePair();
    expect(
      (
        await trpcCall(app, "mutation", "extension.authorize", lapsedJwt, {
          browser: "chrome",
          redirectUri: CHROME_REDIRECT,
          codeChallenge: pkceLapsed.codeChallenge,
          codeChallengeMethod: "S256",
          state: "state_lapsed_block_123",
        })
      ).status,
    ).toBe(402);

    const pkceMidLapse = makePkcePair();
    const authMidLapse = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      deletedJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceMidLapse.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_mid_lapse_123456",
        deviceLabel: "Mid Lapse",
      },
    );
    const midLapseCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authMidLapse.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    const pkceMidDelete = makePkcePair();
    const authMidDelete = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      deletedJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceMidDelete.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_mid_delete_12345",
        deviceLabel: "Mid Delete",
      },
    );
    const midDeleteCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authMidDelete.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed', trial_ends_at = now() - interval '1 day'
      where owner_id = ${USER_DELETED}::uuid
    `;
    const lapsedExchange = await app.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.10",
      },
      body: JSON.stringify({
        code: midLapseCode,
        codeVerifier: pkceMidLapse.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(lapsedExchange.status).toBe(402);

    await spaceDb.client`delete from auth.users where id = ${USER_DELETED}::uuid`;
    const deletedExchange = await app.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.11",
      },
      body: JSON.stringify({
        code: midDeleteCode,
        codeVerifier: pkceMidDelete.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(deletedExchange.status).toBe(400);
    expect(
      z.object({ error: z.string() }).parse(await deletedExchange.json()).error,
    ).toBe("invalid_grant");

    const chromeOrigin = `chrome-extension://${CHROME_EXT_ID}`;
    const chromePreflight = await app.request("/v1/extension/token", {
      method: "OPTIONS",
      headers: { origin: chromeOrigin },
    });
    expect(chromePreflight.status).toBe(204);
    expect(chromePreflight.headers.get("access-control-allow-origin")).toBe(
      chromeOrigin,
    );
    expect(
      chromePreflight.headers.get("access-control-allow-credentials"),
    ).toBeNull();

    const firefoxOrigin =
      "moz-extension://11111111-2222-4333-8444-555555555555";
    const firefoxPreflight = await app.request("/v1/extension/token", {
      method: "OPTIONS",
      headers: { origin: firefoxOrigin },
    });
    expect(firefoxPreflight.status).toBe(204);
    expect(firefoxPreflight.headers.get("access-control-allow-origin")).toBe(
      firefoxOrigin,
    );
    expect(
      firefoxPreflight.headers.get("access-control-allow-credentials"),
    ).toBeNull();

    const evilResp = await app.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-forwarded-for": "198.51.100.12",
      },
      body: JSON.stringify({
        code: `alm_ext_${"a".repeat(32)}`,
        codeVerifier: "v".repeat(48),
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(evilResp.headers.get("access-control-allow-origin")).toBeNull();
    expect(evilResp.headers.get("access-control-allow-credentials")).toBeNull();

    const throwingDb: SpaceDb = {
      db: new Proxy(spaceDb.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return () => {
              throw new Error("DB must not be checked out after rate limit");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
      client: spaceDb.client,
      close: async () => undefined,
    };
    const rateLimitedApp = createApiApp({
      spaceDb: throwingDb,
      jwks: { jwksUrl: "https://jwks.local/b09", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      extensionAuth: { redirectAllowlist: [CHROME_REDIRECT] },
      extensionTokenRateLimit: { windowMs: 60_000, maxRequests: 1 },
    });
    const first = await rateLimitedApp.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99",
      },
      body: "{bad",
    });
    expect(first.status).toBe(400);
    const second = await rateLimitedApp.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99",
      },
      body: JSON.stringify({
        code: `alm_ext_${"a".repeat(32)}`,
        codeVerifier: "v".repeat(48),
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(second.headers.get("cache-control")).toBe("no-store");

    const pkceExpired = makePkcePair();
    const authExpired = await trpcCall(
      app,
      "mutation",
      "extension.authorize",
      ownerJwt,
      {
        browser: "chrome",
        redirectUri: CHROME_REDIRECT,
        codeChallenge: pkceExpired.codeChallenge,
        codeChallengeMethod: "S256",
        state: "state_expired_code_1234",
        deviceLabel: "Expired Code Test",
      },
    );
    const expiredCode =
      new URL(
        z
          .object({
            result: z.object({
              data: z.object({ json: z.object({ redirectTo: z.string() }) }),
            }),
          })
          .parse(await authExpired.json()).result.data.json.redirectTo,
      ).searchParams.get("code") ?? "";

    clockMs += 130_000;
    const expiredExchange = await app.request("/v1/extension/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.77",
      },
      body: JSON.stringify({
        code: expiredCode,
        codeVerifier: pkceExpired.codeVerifier,
        redirectUri: CHROME_REDIRECT,
      }),
    });
    expect(expiredExchange.status).toBe(400);
    expect(
      z.object({ error: z.string() }).parse(await expiredExchange.json()).error,
    ).toBe("invalid_grant");
    const [expiredCodeRow] = await spaceDb.client<
      { readonly consumed_at: string | null }[]
    >`
      select consumed_at::text as consumed_at
      from private.extension_auth_codes
      where code_hash = ${sha256Hex(expiredCode)}
    `;
    expect(expiredCodeRow?.consumed_at).not.toBeNull();
    const [expiredPats] = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::integer as count
      from private.api_tokens
      where space_id = ${ownerSpaceId}::uuid and name = 'Expired Code Test'
    `;
    expect(expiredPats?.count).toBe(0);

    const failClosedApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b09", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    expect(
      (
        await trpcCall(
          failClosedApp,
          "mutation",
          "extension.authorize",
          ownerJwt,
          {
            browser: "chrome",
            redirectUri: CHROME_REDIRECT,
            codeChallenge: pkceLapsed.codeChallenge,
            codeChallengeMethod: "S256",
            state: "state_fail_closed_1234",
          },
        )
      ).status,
    ).toBe(400);
  });
});
