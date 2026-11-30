import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../app";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_OAUTH = "eeee5555-5555-4555-8555-555555555555";

describe("apps/api OAuth2 PKCE flow", () => {
  let spaceDb: SpaceDb;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 2 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_OAUTH}, 'oauth-test@almetia.test')
      on conflict (id) do nothing
    `;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_OAUTH}`;
    await spaceDb.close();
  });

  test("serves discovery metadata, exchanges PKCE S256 code once, authenticates /v1/space/me, and revokes cleanly", async () => {
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "oauth-k1",
      alg: "ES256",
      use: "sig",
    };
    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "oauth-k1" })
      .setSubject(USER_OAUTH)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    const app = createApiApp({
      spaceDb,
      issuerBaseUrl: "http://localhost:3602",
      jobTransport: createInMemoryJobTransport(),
      jwks: {
        jwksUrl: "https://jwks.local/oauth",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), {
            status: 200,
          }),
      },
    });

    const prmResp = await app.request("/.well-known/oauth-protected-resource");
    expect(prmResp.status).toBe(200);
    expect(await prmResp.json()).toMatchObject({
      resource: "http://localhost:3602/mcp",
      authorization_servers: ["http://localhost:3602"],
    });

    const regResp = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Claude Desktop",
        redirectUris: ["http://127.0.0.1:4444/callback"],
      }),
    });
    expect(regResp.status).toBe(201);
    const { clientId } = (await regResp.json()) as { clientId: string };

    const codeVerifier = "almetia_pkce_verifier_secret_value_0123456789abcdef";
    const codeChallenge = createHash("sha256")
      .update(codeVerifier, "utf8")
      .digest("base64url");

    const authzResp = await app.request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        clientId,
        redirectUri: "http://127.0.0.1:4444/callback",
        codeChallenge,
        codeChallengeMethod: "S256",
        scopes: ["space:read"],
      }),
    });
    expect(authzResp.status).toBe(201);
    const { code } = (await authzResp.json()) as { code: string };

    const tokenResp = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "authorization_code",
        clientId,
        redirectUri: "http://127.0.0.1:4444/callback",
        code,
        codeVerifier,
      }),
    });
    expect(tokenResp.status).toBe(200);
    const tokenBody = (await tokenResp.json()) as { access_token: string };
    expect(tokenBody.access_token.startsWith("alm_oat_")).toBe(true);

    // Replaying the consumed authorization code fails.
    const replayResp = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "authorization_code",
        clientId,
        redirectUri: "http://127.0.0.1:4444/callback",
        code,
        codeVerifier,
      }),
    });
    expect(replayResp.status).toBe(400);

    // Access token reads /v1/space/me and is forbidden on /v1/documents (scope missing).
    const meResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(meResp.status).toBe(200);

    const forbiddenDocs = await app.request("/v1/documents", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(forbiddenDocs.status).toBe(403);

    // Revocation invalidates token immediately.
    const revResp = await app.request("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: tokenBody.access_token }),
    });
    expect(revResp.status).toBe(200);

    const afterRevoke = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(afterRevoke.status).toBe(401);
  });
});
