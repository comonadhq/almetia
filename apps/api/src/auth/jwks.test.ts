import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  createPrincipalResolver,
  Es256JwksVerifier,
  type FetchLike,
  sha256Hex,
} from "./jwks";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_AUTH = "dddd4444-4444-4444-8444-444444444444";

describe("apps/api auth [criterion:AUTH-1]", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 2 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_AUTH}, 'auth-test@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_AUTH));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_AUTH");
    spaceId = row.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_AUTH}`;
    await spaceDb.close();
  });

  test("verifies ES256 JWT, rejects HS256 and none, and throttles unknown kid refreshes", async () => {
    const key1 = await generateKeyPair("ES256");
    const key2 = await generateKeyPair("ES256");
    const jwk1 = {
      ...(await exportJWK(key1.publicKey)),
      kid: "kid-1",
      alg: "ES256",
      use: "sig",
    };
    const jwk2 = {
      ...(await exportJWK(key2.publicKey)),
      kid: "kid-2",
      alg: "ES256",
      use: "sig",
    };

    let jwksVersion = 1;
    let fetchCount = 0;
    const stubFetch: FetchLike = async () => {
      fetchCount += 1;
      const keys = jwksVersion === 1 ? [jwk1] : [jwk1, jwk2];
      return new Response(JSON.stringify({ keys }), { status: 200 });
    };

    const verifier = new Es256JwksVerifier({
      jwksUrl: "https://jwks.local/keys",
      refreshCooldownMs: 100,
      fetchFn: stubFetch,
    });
    const resolver = createPrincipalResolver(spaceDb, verifier);

    const validJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "kid-1" })
      .setSubject(USER_AUTH)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key1.privateKey);

    const okRes = await resolver.resolvePrincipal(`Bearer ${validJwt}`);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.principal.spaceId).toBe(spaceId);
      expect(okRes.principal.kind).toBe("jwt");
    }
    expect(fetchCount).toBe(1);

    const hs256Jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(USER_AUTH)
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("super-secret-symmetric-key-32-bytes"));
    const hsRes = await resolver.resolvePrincipal(`Bearer ${hs256Jwt}`);
    expect(hsRes).toEqual({
      ok: false,
      failure: {
        kind: "unauthorized",
        status: 401,
        message: "Unsupported JWT algorithm",
      },
    });

    const noneJwt = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: USER_AUTH })).toString("base64url")}.`;
    const noneRes = await resolver.resolvePrincipal(`Bearer ${noneJwt}`);
    expect(noneRes.ok).toBe(false);
    if (!noneRes.ok) expect(noneRes.failure.status).toBe(401);

    // Unknown kid flood stays throttled during cooldown window.
    const forgedKidJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "forged-kid" })
      .setSubject(USER_AUTH)
      .setExpirationTime("5m")
      .sign(key2.privateKey);
    for (let i = 0; i < 5; i += 1) {
      const res = await resolver.resolvePrincipal(`Bearer ${forgedKidJwt}`);
      expect(res.ok).toBe(false);
    }
    expect(fetchCount).toBe(1);

    // After cooldown expires, key rotation succeeds cleanly.
    await Bun.sleep(115);
    jwksVersion = 2;
    const rotatedJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "kid-2" })
      .setSubject(USER_AUTH)
      .setExpirationTime("5m")
      .sign(key2.privateKey);
    const rotRes = await resolver.resolvePrincipal(`Bearer ${rotatedJwt}`);
    expect(rotRes.ok).toBe(true);
    expect(fetchCount).toBe(2);
  });

  test("fails closed with 503 when JWKS endpoint returns 503 or times out", async () => {
    const key = await generateKeyPair("ES256");
    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setSubject(USER_AUTH)
      .setExpirationTime("5m")
      .sign(key.privateKey);

    const outageVerifier = new Es256JwksVerifier({
      jwksUrl: "https://jwks.local/down",
      fetchFn: async () => new Response("down", { status: 503 }),
    });
    const res503 = await outageVerifier.verify(jwt);
    expect(res503).toEqual({
      ok: false,
      failure: {
        kind: "unavailable",
        status: 503,
        message: "JWKS unavailable",
      },
    });

    const timeoutVerifier = new Es256JwksVerifier({
      jwksUrl: "https://jwks.local/slow",
      fetchTimeoutMs: 20,
      fetchFn: (_, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("timeout")),
          );
        }),
    });
    const resTimeout = await timeoutVerifier.verify(jwt);
    expect(resTimeout).toEqual({
      ok: false,
      failure: {
        kind: "unavailable",
        status: 503,
        message: "JWKS unavailable",
      },
    });
  });

  test("accepts active PAT and immediately rejects revoked PAT with 401", async () => {
    const rawPat = "alm_pat_test_token_revocation_check_123456";
    const hash = sha256Hex(rawPat);
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceId}, 'revocation-test', ${hash}, ${["space:read"]})
    `;

    const verifier = new Es256JwksVerifier({ jwksUrl: "https://unused.local" });
    const resolver = createPrincipalResolver(spaceDb, verifier);

    const before = await resolver.resolvePrincipal(`Bearer ${rawPat}`);
    expect(before.ok).toBe(true);
    if (before.ok) {
      expect(before.principal.kind).toBe("pat");
      expect(before.principal.scopes).toEqual(["space:read"]);
    }

    await spaceDb.client`update private.api_tokens set revoked_at = now() where token_hash = ${hash}`;

    const after = await resolver.resolvePrincipal(`Bearer ${rawPat}`);
    expect(after).toEqual({
      ok: false,
      failure: {
        kind: "unauthorized",
        status: 401,
        message: "Invalid or revoked PAT",
      },
    });
  });
});
