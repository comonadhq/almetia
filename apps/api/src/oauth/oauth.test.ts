import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  type ApiScope,
  AuthorizeOAuthClientInputSchema,
} from "@almetia/schemas";
import { sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import {
  createPrincipalResolver,
  Es256JwksVerifier,
  type SpacePrincipal,
} from "../auth/jwks";
import {
  listAgentGrants,
  previewAgentGrant,
  revokeAgentGrant,
  updateAgentGrant,
} from "../services/grants";
import { authorizeOAuthClient, inspectOAuthClient } from "./consent";
import { createOAuthApps } from "./router";
import {
  type RenewalRequest,
  commitRenewal,
  decideRenewal,
  inspectRenewal,
} from "./renewal";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_OAUTH = "eeee5555-5555-4555-8555-555555555555";
const redirectUri = "https://example.org/callback";
const resource = "https://api.example.org/mcp";

describe("apps/api OAuth2 PKCE flow", () => {
  let spaceDb: SpaceDb;
  let owner: SpacePrincipal;
  let clientId: string;

  beforeEach(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 2 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_OAUTH}, 'oauth-test@almetia.test')
      on conflict (id) do nothing
    `;
    clientId = crypto.randomUUID();
    const [space] =
      await spaceDb.client`select id from public.spaces where owner_id = ${USER_OAUTH}`;
    owner = {
      kind: "jwt" as const,
      userId: USER_OAUTH,
      spaceId: z.uuid().parse(space?.id),
      plan: "trial" as const,
      trialEndsAt: new Date(Date.now() + 86400000),
      scopes: API_SCOPES,
    };
    await spaceDb.client`insert into private.oauth_clients (client_id,name,redirect_uris)
      values (${clientId}, 'Test assistant', ${[redirectUri]})`;
  });

  afterEach(async () => {
    await spaceDb.client`delete from private.oauth_clients where client_id = ${clientId}`;
    await spaceDb.client`delete from auth.users where id = ${USER_OAUTH}`;
    await spaceDb.close();
  });

  test("discovery offers renewable consent separately from agent actions [control:renewal-discovery]", async () => {
    const { oauthApp, wellKnownApp } = createOAuthApps(
      spaceDb,
      createPrincipalResolver(
        spaceDb,
        new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
      ),
      "https://api.example.org",
      "https://portal.example.org",
    );
    expect(
      await (await wellKnownApp.request("/oauth-authorization-server")).json(),
    ).toMatchObject({
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: expect.arrayContaining([
        "offline_access",
        "documents:read",
      ]),
    });
    expect(
      (
        await oauthApp.request(
          "/authorize?scope=offline_access%20documents%3Aread",
        )
      ).status,
    ).toBe(302);
    expect(
      (await oauthApp.request("/authorize?scope=offline_access")).status,
    ).toBe(302);
    for (const query of [
      "scope=",
      "scope=offline_access&scope=documents%3Aread",
      "scope=offline_access%20space%3Awrite",
    ]) {
      expect((await oauthApp.request("/authorize?" + query)).status).toBe(400);
    }
  });

  const Renewable = z.object({
    access_token: z.string().startsWith("alm_oat_"),
    refresh_token: z.string().startsWith("alm_ort_"),
    scope: z.string(),
    expires_in: z.number().int().positive().max(86_400),
  });

  async function connect(
    id = clientId,
    expiresAt = new Date(Date.now() + 3 * 86_400_000).toISOString(),
  ) {
    const resolver = createPrincipalResolver(
      spaceDb,
      new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
    );
    const { oauthApp } = createOAuthApps(
      spaceDb,
      resolver,
      "https://api.example.org",
      "https://portal.example.org",
    );
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const input = AuthorizeOAuthClientInputSchema.parse({
      scopeKind: "entire_library",
      operations: ["documents:read", "capture:write"],
      scopes: ["documents:read", "capture:write"],
      offlineAccess: true,
      resource,
      clientId: id,
      redirectUri,
      expiresAt,
      label: "Renewable reader",
      codeChallengeMethod: "S256",
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const { code, grant } = await authorizeOAuthClient(
      spaceDb,
      owner,
      input,
      resource,
    );
    const post = (fields: Record<string, string>, path = "/token") =>
      oauthApp.request(path, {
        method: "POST",
        body: new URLSearchParams({ client_id: id, ...fields }),
      });
    const first = await post({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource,
    });
    expect(first.status).toBe(200);
    const token = Renewable.parse(await first.json());
    return {
      token,
      grant,
      access: (value: string) => resolver.resolvePrincipal(`Bearer ${value}`),
      refresh: (value: string, fields: Record<string, string> = {}) =>
        post({
          grant_type: "refresh_token",
          refresh_token: value,
          resource,
          ...fields,
        }),
      revoke: (value: string) => post({ token: value }, "/revoke"),
    };
  }

  test("refresh after bearer expiry never widens rights or the original deadline [control:renewal-limits]", async () => {
    const { token, grant, access, refresh } = await connect();
    expect(token.scope).toBe(
      "capture:read capture:write documents:read offline_access",
    );
    expect(token.expires_in).toBe(86_400);
    expect(await access(token.access_token)).toMatchObject({
      ok: true,
      principal: { grantId: grant.id },
    });
    expect(await access(token.refresh_token)).toMatchObject({ ok: false });
    const [listed] = await listAgentGrants(spaceDb, owner);
    expect(listed).toMatchObject({ renewableUntil: grant.expiresAt });
    expect(JSON.stringify(listed)).not.toContain(token.refresh_token);
    for (const [fields, error] of [
      [{ client_id: crypto.randomUUID() }, "invalid_grant"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ scope: "source:read" }, "invalid_scope"],
    ] as const) {
      const failed = await refresh(token.refresh_token, fields);
      expect(failed.status).toBe(400);
      expect(await failed.json()).toMatchObject({ error });
    }
    await spaceDb.client`update private.oauth_tokens set expires_at = now() - interval '1 second' where client_id=${clientId}`;
    expect(await access(token.access_token)).toMatchObject({ ok: false });
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { credentialStatus: "expired", renewableUntil: grant.expiresAt },
    ]);
    await updateAgentGrant(spaceDb, owner, {
      id: grant.id,
      expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
    });
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { renewableUntil: grant.expiresAt },
    ]);
    const second = await refresh(token.refresh_token, {
      scope: "documents:read offline_access",
    });
    expect(second.headers.get("cache-control")).toBe("no-store");
    const next = Renewable.parse(await second.json());
    expect(next.refresh_token).not.toBe(token.refresh_token);
    expect(next.scope).toBe("documents:read offline_access");
    expect(await access(next.access_token)).toMatchObject({
      ok: true,
      principal: { scopes: ["documents:read"], grantId: grant.id },
    });
    const short = new Date(Date.now() + 120_000).toISOString();
    await updateAgentGrant(spaceDb, owner, { id: grant.id, expiresAt: short });
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { renewableUntil: short },
    ]);
    const narrowed = await refresh(next.refresh_token, {
      scope: "capture:write",
    });
    expect(await narrowed.json()).toMatchObject({ error: "invalid_scope" });
    const last = Renewable.parse(
      await (await refresh(next.refresh_token)).json(),
    );
    expect(last.expires_in).toBeLessThanOrEqual(120);
    expect(last.scope).toBe(next.scope);
    expect(await access(next.access_token)).toMatchObject({ ok: false });
    expect(await access(last.access_token)).toMatchObject({ ok: true });
  });

  test("offline access alone requests only permitted search actions [control:renewal-read-only]", async () => {
    const { token, refresh } = await connect();
    const renew = { scope: "offline_access" };
    const next = Renewable.parse(
      await (await refresh(token.refresh_token, renew)).json(),
    );
    expect(next.scope).toBe("documents:read offline_access");
    const wider = await refresh(next.refresh_token, { scope: "capture:write" });
    expect(await wider.json()).toEqual({ error: "invalid_scope" });
    const retained = Renewable.parse(
      await (await refresh(next.refresh_token)).json(),
    );
    expect(retained.scope).toBe(next.scope);

    const other = await connect();
    const capture = Renewable.parse(
      await (
        await refresh(other.token.refresh_token, { scope: "capture:write" })
      ).json(),
    );
    const empty = await refresh(capture.refresh_token, renew);
    expect(await empty.json()).toEqual({ error: "invalid_scope" });
    const unchanged = Renewable.parse(
      await (await refresh(capture.refresh_token)).json(),
    );
    expect(unchanged.scope).toBe("capture:read capture:write offline_access");
  });

  test("an owner can narrow renewable rights between access tokens [control:renewal-narrow]", async () => {
    const { grant, token, refresh, access } = await connect();
    await spaceDb.client`update private.oauth_tokens set expires_at = now() - interval '1 second' where client_id=${clientId}`;
    expect((await access(token.access_token)).ok).toBe(false);
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      {
        credentialStatus: "expired",
        operations: grant.operations,
        renewableUntil: grant.expiresAt,
      },
    ]);
    const choice = {
      scopeKind: "entire_library" as const,
      operations: ["documents:read"] satisfies ApiScope[],
      expiresAt: grant.expiresAt,
    };
    const { previewKey } = await previewAgentGrant(spaceDb, owner, {
      ...choice,
      replaceId: grant.id,
    });
    const narrowed = await updateAgentGrant(spaceDb, owner, {
      ...choice,
      id: grant.id,
      label: "Reading only",
      previewKey,
    });
    expect(narrowed).toMatchObject({
      operations: choice.operations,
      credentialStatus: null,
      renewableUntil: null,
    });
    expect(await (await refresh(token.refresh_token)).json()).toEqual({
      error: "invalid_grant",
    });
  });

  test("concurrent refresh spends once and replay stops only the original grant [control:renewal-replay]", async () => {
    const otherId = crypto.randomUUID();
    await spaceDb.client`insert into private.oauth_clients (client_id,name,redirect_uris) values (${otherId}, 'Second reader', ${[redirectUri]})`;
    try {
      const other = await connect(otherId);
      const { token, access, refresh, grant } = await connect();
      await expect(
        spaceDb.client`update private.oauth_refresh_tokens
          set grant_id = ${other.grant.id}, consumed_at = statement_timestamp()
          where grant_id = ${grant.id}`,
      ).rejects.toMatchObject({ code: "23503" });
      const responses = await Promise.all([
        refresh(token.refresh_token),
        refresh(token.refresh_token),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 400,
      ]);
      const winner = responses.find((response) => response.ok);
      if (!winner) throw new Error("Missing first rotation");
      const next = Renewable.parse(await winner.json());
      expect(await access(next.access_token)).toMatchObject({ ok: false });
      expect((await refresh(next.refresh_token)).status).toBe(400);
      expect(await other.access(other.token.access_token)).toMatchObject({
        ok: true,
      });
      const replacement = await connect();
      expect((await refresh(token.refresh_token)).status).toBe(400);
      expect(await access(replacement.token.access_token)).toMatchObject({
        ok: true,
      });
    } finally {
      await spaceDb.client`delete from private.oauth_clients where client_id = ${otherId}`;
    }
  });

  test("form revocation stops every rotation but keeps permission and later consent separate [control:renewal-revoke]", async () => {
    for (const field of ["access_token", "refresh_token"] as const) {
      const { token, refresh, access, revoke, grant } = await connect();
      const next = Renewable.parse(
        await (await refresh(token.refresh_token)).json(),
      );
      expect((await revoke(token[field])).status).toBe(200);
      expect(await access(next.access_token)).toMatchObject({ ok: false });
      expect((await refresh(next.refresh_token)).status).toBe(400);
      expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
        {
          id: grant.id,
          status: "active",
          credentialStatus: "revoked",
          renewableUntil: null,
        },
      ]);
      const replacement = await connect();
      const [race, revoked] = await Promise.all([
        replacement.refresh(replacement.token.refresh_token),
        replacement.revoke(replacement.token[field]),
      ]);
      expect(revoked.status).toBe(200);
      expect(await access(replacement.token.access_token)).toMatchObject({
        ok: false,
      });
      if (race.ok) {
        const winner = Renewable.parse(await race.json());
        expect(await access(winner.access_token)).toMatchObject({ ok: false });
        expect((await refresh(winner.refresh_token)).status).toBe(400);
      } else
        expect(await race.json()).toMatchObject({ error: "invalid_grant" });
      const last = await connect();
      await revoke(replacement.token[field]);
      expect(await access(last.token.access_token)).toMatchObject({ ok: true });
      await revokeAgentGrant(spaceDb, owner, last.grant.id);
      expect((await refresh(last.token.refresh_token)).status).toBe(400);
    }
  });

  test("renewal preserves the first error and the ordered transaction across groupings [control:renewal-rollback]", async () => {
    type Step<A, B> = (a: A) => Promise<B>;
    function compose<A, B, C>(
      first: Step<A, B>,
      second: Step<B, C>,
    ): Step<A, C> {
      return async (value) => second(await first(value));
    }
    async function identity<T>(value: T) {
      return value;
    }
    for (const failure of [
      "none",
      "before",
      "access",
      "renewal",
      "rollback",
      "lost",
    ] as const) {
      for (const grouping of ["left", "right", "leftId", "rightId"] as const) {
        const { token, grant, refresh, access } = await connect();
        const command: RenewalRequest = {
          grant_type: "refresh_token",
          refresh_token: token.refresh_token,
          client_id: clientId,
        };
        const effects: string[] = [];
        const issue = new Error(failure);
        const run = async () => {
          const receipt = await spaceDb.db.transaction(async (tx) => {
            const inspect = async (input: RenewalRequest) => {
              effects.push("lock and read");
              return inspectRenewal(tx, input, resource);
            };
            const decide = async (
              facts: Awaited<ReturnType<typeof inspect>>,
            ) => {
              effects.push("decide");
              return decideRenewal(facts);
            };
            const rotate = async (
              decision: ReturnType<typeof decideRenewal>,
            ) => {
              if (failure === "before") throw issue;
              const writes = ["spend", "access", "renewal"];
              const observed = new Proxy(tx, {
                get(target, prop, receiver) {
                  if (prop !== "execute")
                    return Reflect.get(target, prop, receiver);
                  return async (query: Parameters<typeof tx.execute>[0]) => {
                    const step = writes.shift();
                    if (!step) throw new Error("Unexpected renewal write");
                    if (step === failure) throw issue;
                    const result = await target.execute(query);
                    const [stored] = await target.execute(sql`
                      select count(*) filter (where consumed_at is not null)::int as spent,
                        count(*)::int as renewals,
                        (select count(*)::int from private.oauth_tokens
                         where client_id = ${clientId} and revoked_at is null) as access
                      from private.oauth_refresh_tokens where grant_id = ${grant.id}
                    `);
                    expect(stored).toEqual({
                      spent: 1,
                      access: step === "spend" ? 1 : 2,
                      renewals: step === "renewal" ? 2 : 1,
                    });
                    effects.push(step);
                    return result;
                  };
                },
              });
              const result = await commitRenewal(observed, decision);
              if (failure === "rollback") throw issue;
              return Renewable.parse(result);
            };
            const left = compose(compose(inspect, decide), rotate);
            const right = compose(inspect, compose(decide, rotate));
            return {
              left,
              right,
              leftId: compose(identity<RenewalRequest>, left),
              rightId: compose(right, identity<z.infer<typeof Renewable>>),
            }[grouping](command);
          });
          effects.push("commit");
          if (failure === "lost") throw issue;
          return receipt;
        };
        if (failure === "none") {
          const next = await run();
          expect(next.scope).toBe(token.scope);
          expect(await access(next.access_token)).toMatchObject({
            ok: true,
            principal: { grantId: grant.id },
          });
        } else await expect(run()).rejects.toBe(issue);
        const committed = failure === "none" || failure === "lost";
        expect(effects).toEqual([
          "lock and read",
          "decide",
          ...{
            before: [],
            access: ["spend"],
            renewal: ["spend", "access"],
            rollback: ["spend", "access", "renewal"],
            none: ["spend", "access", "renewal"],
            lost: ["spend", "access", "renewal"],
          }[failure],
          ...(committed ? ["commit"] : []),
        ]);
        const rows =
          await spaceDb.client`select consumed_at is not null as used from private.oauth_refresh_tokens where grant_id=${grant.id} order by used desc`;
        expect([...rows]).toEqual(
          committed ? [{ used: true }, { used: false }] : [{ used: false }],
        );
        const active = await spaceDb.client`select id from private.oauth_tokens
          where client_id = ${clientId} and revoked_at is null`;
        expect(active).toHaveLength(committed ? 2 : 1);
        expect((await access(token.access_token)).ok).toBe(!committed);
        expect((await refresh(token.refresh_token)).status).toBe(
          committed ? 400 : 200,
        );
      }
    }
  });

  test("renewal stops on loss of entitlement, client capability or permission [control:renewal-inactive]", async () => {
    const { token, grant, refresh } = await connect();
    const denied = async () => {
      const response = await refresh(token.refresh_token);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_grant" });
    };
    await spaceDb.client`update public.spaces set plan='lapsed' where id=${owner.spaceId}`;
    await denied();
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { renewableUntil: null },
    ]);
    await spaceDb.client`update public.spaces set plan='comp' where id=${owner.spaceId}`;
    await spaceDb.client`update private.oauth_clients set allow_refresh=false where client_id=${clientId}`;
    expect(
      await inspectOAuthClient(spaceDb, owner, { clientId, redirectUri }),
    ).toMatchObject({ allowRefresh: false });
    await denied();
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { renewableUntil: null },
    ]);
    await spaceDb.client`update private.oauth_clients set allow_refresh=true where client_id=${clientId}`;
    await spaceDb.client`update public.agent_grants set created_at=now()-interval '2 days', expires_at=now()-interval '1 day' where id=${grant.id}`;
    await denied();
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { status: "expired", renewableUntil: null },
    ]);
  });

  test("library consent at zero Projects defaults to Read only and a repeated approval issues no second code [control:oauth-approval]", async () => {
    const selection = {
      scopeKind: "entire_library" as const,
      operations: [
        "documents:read",
        "source:read",
        "capture:write",
      ] satisfies ApiScope[],
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    };
    const preview = await previewAgentGrant(spaceDb, owner, {
      ...selection,
      credential: { kind: "oauth_client", clientId },
    });
    expect(preview).toMatchObject({
      operations: ["documents:read"],
      projectCount: 0,
      snapshotsShared: false,
    });
    const input = AuthorizeOAuthClientInputSchema.parse({
      ...selection,
      previewKey: preview.previewKey,
      clientId,
      redirectUri,
      label: "Test assistant",
      codeChallengeMethod: "S256",
      codeChallenge: "A".repeat(43),
    });
    const consent = await authorizeOAuthClient(spaceDb, owner, input, resource);
    expect(consent.grant).toMatchObject({
      scopeKind: "entire_library",
      operations: ["documents:read"],
      projectIds: [],
      projectNames: [],
    });
    await expect(
      authorizeOAuthClient(spaceDb, owner, input, resource),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect([
      ...(await spaceDb.client`select scopes, consumed_at from private.oauth_codes where client_id = ${clientId}`),
    ]).toEqual([{ scopes: ["documents:read"], consumed_at: null }]);
    const { previewKey, ...legacy } = input;
    expect(previewKey).toEqual(preview.previewKey);
    await expect(
      authorizeOAuthClient(spaceDb, owner, legacy, resource),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("OAuth replacement rolls back tokens, invalidates old access when narrowed and closes a pending code at revocation [control:oauth-replacement]", async () => {
    const resolver = createPrincipalResolver(
      spaceDb,
      new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
    );
    const { oauthApp } = createOAuthApps(
      spaceDb,
      resolver,
      "https://api.example.org",
      "https://portal.example.org",
    );
    const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const verifier = "Z".repeat(48);
    const selected = {
      scopeKind: "entire_library" as const,
      expiresAt,
      operations: [
        "documents:archive",
        "source:read",
        "capture:write",
      ] satisfies ApiScope[],
      scopes: ["documents:archive", "source:read"] satisfies ApiScope[],
    };
    const input = AuthorizeOAuthClientInputSchema.parse({
      ...selected,
      label: "Reader",
      clientId,
      redirectUri,
      codeChallengeMethod: "S256",
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const issued = await authorizeOAuthClient(spaceDb, owner, input, resource);
    const exchange = (code: string, codeVerifier: string) =>
      oauthApp.request("/token", {
        method: "POST",
        body: new URLSearchParams({
          code,
          code_verifier: codeVerifier,
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: redirectUri,
        }),
      });
    const response = await exchange(issued.code, verifier);
    const body = await response.json();
    expect(body).not.toHaveProperty("refresh_token");
    const token = z
      .object({ access_token: z.string(), scope: z.string() })
      .parse(body);
    expect(token.scope).toBe("documents:archive documents:read source:read");
    const access = () =>
      resolver.resolvePrincipal(`Bearer ${token.access_token}`);
    const [listed] = await listAgentGrants(spaceDb, owner);
    expect(listed).toMatchObject({
      id: issued.grant.id,
      credentialExpiresAt: expect.any(String),
      expiresAt,
    });
    const narrower = {
      scopeKind: "entire_library" as const,
      operations: ["documents:read"] satisfies ApiScope[],
      expiresAt,
    };
    const { previewKey } = await previewAgentGrant(spaceDb, owner, {
      ...narrower,
      replaceId: issued.grant.id,
    });
    const edit = {
      ...narrower,
      id: issued.grant.id,
      label: "Narrowed",
      previewKey,
    };
    await expect(
      updateAgentGrant(spaceDb, owner, { ...edit, label: "" }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await access()).toMatchObject({
      ok: true,
      principal: { grantId: issued.grant.id },
    });
    const replacement = await updateAgentGrant(spaceDb, owner, edit);
    expect(replacement).toMatchObject({
      label: "Narrowed",
      operations: ["documents:read"],
      credentialExpiresAt: null,
    });
    expect(await access()).toMatchObject({
      ok: false,
      failure: { status: 401 },
    });
    await expect(updateAgentGrant(spaceDb, owner, edit)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const nextVerifier = "X".repeat(48);
    const pending = await authorizeOAuthClient(
      spaceDb,
      owner,
      {
        ...input,
        ...narrower,
        codeChallenge: createHash("sha256")
          .update(nextVerifier)
          .digest("base64url"),
      },
      resource,
    );
    expect(await listAgentGrants(spaceDb, owner)).toEqual([pending.grant]);
    const revoked = await revokeAgentGrant(spaceDb, owner, pending.grant.id);
    expect(await listAgentGrants(spaceDb, owner)).toEqual([revoked]);
    expect((await exchange(pending.code, nextVerifier)).status).toBe(400);
    const [code] =
      await spaceDb.client`select consumed_at is not null as consumed from private.oauth_codes
      where client_id = ${clientId} order by created_at desc limit 1`;
    expect(code?.consumed).toBe(true);
  });

  test("an outdated OAuth action returns invalid_grant without issuing a token [control:legacy-oauth-code]", async () => {
    const { oauthApp } = createOAuthApps(
      spaceDb,
      createPrincipalResolver(
        spaceDb,
        new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
      ),
      "https://api.example.org",
      "https://portal.example.org",
    );
    const verifier = "Q".repeat(48);
    const input = AuthorizeOAuthClientInputSchema.parse({
      scopeKind: "entire_library",
      operations: ["documents:read"],
      label: "Legacy reader",
      clientId,
      redirectUri,
      codeChallengeMethod: "S256",
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
    const issued = await authorizeOAuthClient(spaceDb, owner, input, resource);
    await spaceDb.client`update public.agent_grants set operations=array['documents:write'] where id=${issued.grant.id}`;
    await spaceDb.client`update private.oauth_codes set scopes=array['documents:write'] where client_id=${clientId}`;
    const response = await oauthApp.request("/token", {
      method: "POST",
      body: new URLSearchParams({
        code: issued.code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    expect(
      await spaceDb.client`select id from private.oauth_tokens where client_id=${clientId}`,
    ).toHaveLength(0);
  });

  test("serves discovery metadata, exchanges a scoped PKCE S256 code once and revokes cleanly", async () => {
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
    expect(
      (await app.request("/oauth/authorize?scope=space%3Awrite")).status,
    ).toBe(400);
    expect(
      (await app.request("/oauth/authorize?scope=documents%3Aarchive")).status,
    ).toBe(302);

    const regResp = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Claude Desktop",
        redirectUris: ["http://127.0.0.1:4444/callback"],
      }),
    });
    expect(regResp.status).toBe(201);
    const registration = z
      .object({ clientId: z.string() })
      .parse(await regResp.json());
    const clientId = registration.clientId;

    const codeVerifier = "almetia_pkce_verifier_secret_value_0123456789abcdef";
    const codeChallenge = createHash("sha256")
      .update(codeVerifier, "utf8")
      .digest("base64url");

    const projects = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name)
      select id, 'OAuth Project' from public.spaces where owner_id = ${USER_OAUTH}
      returning id
    `;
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
        scopes: ["projects:read"],
        operations: ["projects:read"],
        projectIds: projects.map(({ id }) => id),
        label: "OAuth Project",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    expect(authzResp.status).toBe(201);
    const { code } = z
      .object({ code: z.string() })
      .parse(await authzResp.json());
    await spaceDb.client`update private.oauth_clients set redirect_uris = '{}' where client_id = ${clientId}`;
    const stale = await app.request("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        code,
        client_id: clientId,
        grant_type: "authorization_code",
        redirect_uri: "http://127.0.0.1:4444/callback",
        code_verifier: codeVerifier,
      }),
    });
    expect(stale.status).toBe(400);
    await spaceDb.client`update private.oauth_clients set redirect_uris = ${["http://127.0.0.1:4444/callback"]} where client_id = ${clientId}`;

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
    const tokenBody = z
      .object({ access_token: z.string() })
      .parse(await tokenResp.json());
    expect(tokenBody.access_token.startsWith("alm_oat_")).toBe(true);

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

    const meResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(meResp.status).toBe(403);
    const listed = await app.request("/v1/projects", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ projects });

    const forbiddenDocs = await app.request("/v1/documents", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(forbiddenDocs.status).toBe(403);

    const revResp = await app.request("/oauth/revoke", {
      method: "POST",
      body: new URLSearchParams({ token: tokenBody.access_token }),
    });
    expect(revResp.status).toBe(200);
    expect(
      (
        await app.request("/oauth/revoke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: tokenBody.access_token }),
        })
      ).status,
    ).toBe(200);

    const afterRevoke = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(afterRevoke.status).toBe(401);
    expect(await listAgentGrants(spaceDb, owner)).toMatchObject([
      { status: "active", credentialStatus: "revoked", operations: [] },
    ]);
    const [active] = await listAgentGrants(spaceDb, owner);
    if (active === undefined) throw new Error("Missing OAuth grant");
    await revokeAgentGrant(spaceDb, owner, active.id);
    const disconnected = await app.request("/v1/projects", {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(disconnected.status).toBe(403);
    expect(await disconnected.json()).toMatchObject({
      error: "grant_inactive",
    });
    await spaceDb.client`delete from private.oauth_clients where client_id = ${clientId}`;
  });
});
