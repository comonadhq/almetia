import { createHash, randomBytes } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import { isSpaceEntitled } from "@almetia/schemas";
import { Hono } from "hono";
import { z } from "zod";
import { ALL_SCOPES, type PrincipalResolver, sha256Hex } from "../auth/jwks";

const RegisterClientSchema = z.strictObject({
  name: z.string().min(1).max(120),
  redirectUris: z.array(z.url()).min(1).max(10),
});

const AuthorizeRequestSchema = z.strictObject({
  clientId: z.string().min(1),
  redirectUri: z.url(),
  codeChallenge: z.string().min(43).max(128),
  codeChallengeMethod: z.literal("S256"),
  scopes: z.array(z.enum(ALL_SCOPES)).min(1),
});

const TokenExchangeSchema = z.strictObject({
  grantType: z.literal("authorization_code"),
  clientId: z.string().min(1),
  redirectUri: z.url(),
  code: z.string().min(16),
  codeVerifier: z.string().min(43).max(128),
});

const RevokeTokenSchema = z.strictObject({
  token: z.string().min(16),
});

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function createOAuthApps(
  spaceDb: SpaceDb,
  resolver: PrincipalResolver,
  issuerBaseUrl: string,
  nowMs: () => number = Date.now,
): { readonly wellKnownApp: Hono; readonly oauthApp: Hono } {
  const wellKnownApp = new Hono();

  wellKnownApp.get("/oauth-protected-resource", (c) =>
    c.json({
      resource: `${issuerBaseUrl}/mcp`,
      authorization_servers: [issuerBaseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: [...ALL_SCOPES],
    }),
  );

  wellKnownApp.get("/oauth-authorization-server", (c) =>
    c.json({
      issuer: issuerBaseUrl,
      authorization_endpoint: `${issuerBaseUrl}/oauth/authorize`,
      token_endpoint: `${issuerBaseUrl}/oauth/token`,
      revocation_endpoint: `${issuerBaseUrl}/oauth/revoke`,
      registration_endpoint: `${issuerBaseUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...ALL_SCOPES],
    }),
  );

  const oauthApp = new Hono();

  oauthApp.post("/register", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json(
        { error: "invalid_request", message: "Malformed JSON" },
        400,
      );
    }
    const parsed = RegisterClientSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "invalid_client_metadata", message: parsed.error.message },
        400,
      );
    }
    const clientId = `alm_cli_${randomBytes(12).toString("hex")}`;
    await spaceDb.client`
      insert into private.oauth_clients (client_id, name, redirect_uris)
      values (${clientId}, ${parsed.data.name}, ${parsed.data.redirectUris})
    `;
    return c.json(
      {
        clientId,
        name: parsed.data.name,
        redirectUris: parsed.data.redirectUris,
      },
      201,
    );
  });

  oauthApp.post("/authorize", async (c) => {
    const auth = await resolver.resolvePrincipal(c.req.header("authorization"));
    if (!auth.ok) {
      return c.json(
        { error: "unauthorized", message: auth.failure.message },
        auth.failure.status,
      );
    }
    if (auth.principal.kind !== "jwt") {
      return c.json(
        {
          error: "forbidden",
          message: "Only interactive user sessions may authorize OAuth",
        },
        403,
      );
    }
    if (
      !isSpaceEntitled(
        { plan: auth.principal.plan, trialEndsAt: auth.principal.trialEndsAt },
        nowMs(),
      )
    ) {
      return c.json(
        {
          error: "payment_required",
          message:
            "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to authorize new OAuth apps.",
        },
        402,
      );
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json(
        { error: "invalid_request", message: "Malformed JSON" },
        400,
      );
    }
    const parsed = AuthorizeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    }

    const clients = await spaceDb.client<{ redirect_uris: string[] }[]>`
      select redirect_uris from private.oauth_clients where client_id = ${parsed.data.clientId} limit 1
    `;
    const client = clients[0];
    if (
      client === undefined ||
      !client.redirect_uris.includes(parsed.data.redirectUri)
    ) {
      return c.json(
        { error: "invalid_client", message: "Unknown client or redirect URI" },
        400,
      );
    }

    const code = `alm_code_${randomBytes(24).toString("base64url")}`;
    const codeHash = sha256Hex(code);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    await spaceDb.client`
      insert into private.oauth_codes
        (code_hash, client_id, space_id, user_id, redirect_uri, scopes, code_challenge, code_challenge_method, expires_at)
      values
        (${codeHash}, ${parsed.data.clientId}, ${auth.principal.spaceId}, ${auth.principal.userId},
         ${parsed.data.redirectUri}, ${parsed.data.scopes}, ${parsed.data.codeChallenge}, 'S256', ${expiresAt})
    `;

    return c.json({ code, expiresAt }, 201);
  });

  oauthApp.post("/token", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json(
        { error: "invalid_request", message: "Malformed JSON" },
        400,
      );
    }
    const parsed = TokenExchangeSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    }

    const codeHash = sha256Hex(parsed.data.code);
    const consumed = await spaceDb.client<
      {
        client_id: string;
        space_id: string;
        user_id: string;
        redirect_uri: string;
        scopes: string[];
        code_challenge: string;
      }[]
    >`
      update private.oauth_codes
      set consumed_at = now()
      where code_hash = ${codeHash}
        and consumed_at is null
        and expires_at > now()
      returning client_id, space_id, user_id, redirect_uri, scopes, code_challenge
    `;

    const record = consumed[0];
    if (
      record === undefined ||
      record.client_id !== parsed.data.clientId ||
      record.redirect_uri !== parsed.data.redirectUri ||
      pkceS256(parsed.data.codeVerifier) !== record.code_challenge
    ) {
      return c.json(
        { error: "invalid_grant", message: "Invalid code or PKCE verifier" },
        400,
      );
    }

    const accessToken = `alm_oat_${randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(accessToken);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    await spaceDb.client`
      insert into private.oauth_tokens
        (token_hash, client_id, space_id, user_id, scopes, expires_at)
      values
        (${tokenHash}, ${record.client_id}, ${record.space_id}, ${record.user_id}, ${record.scopes}, ${expiresAt})
    `;

    return c.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 86_400,
      scope: record.scopes.join(" "),
    });
  });

  oauthApp.post("/revoke", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json(
        { error: "invalid_request", message: "Malformed JSON" },
        400,
      );
    }
    const parsed = RevokeTokenSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    }
    const hash = sha256Hex(parsed.data.token);
    await spaceDb.client`
      update private.oauth_tokens
      set revoked_at = now()
      where token_hash = ${hash} and revoked_at is null
    `;
    return c.json({ revoked: true });
  });

  return { wellKnownApp, oauthApp };
}
