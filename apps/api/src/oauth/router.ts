import { createHash, randomBytes } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import {
  AGENT_FULL_OPERATIONS,
  AgentOperationSchema,
  AuthorizeOAuthClientInputSchema,
  isSpaceEntitled,
  OAuthRedirectUriSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type PrincipalResolver, sha256Hex } from "../auth/jwks";
import { authorizeOAuthClient } from "./consent";

const RegisterClientSchema = z.object({
  client_name: z.string().trim().min(1).max(120),
  redirect_uris: z.array(OAuthRedirectUriSchema).min(1).max(10),
  token_endpoint_auth_method: z.literal("none").optional(),
});

const TokenExchangeSchema = z.object({
  grant_type: z.literal("authorization_code"),
  client_id: z.string().min(1),
  redirect_uri: OAuthRedirectUriSchema,
  code: z.string().min(16),
  code_verifier: z.string().regex(/^[A-Za-z0-9.~_-]{43,128}$/),
  resource: z.url().optional(),
});

const RevokeTokenSchema = z.object({ token: z.string().min(16) });
const PayloadSchema = z.record(z.string(), z.unknown());

async function jsonPayload(request: Request): Promise<Record<string, unknown>> {
  return PayloadSchema.parse(await request.json());
}

async function tokenPayload(
  request: Request,
): Promise<Record<string, unknown> | null> {
  if (
    request.headers
      .get("content-type")
      ?.startsWith("application/x-www-form-urlencoded")
  ) {
    return Object.fromEntries(new URLSearchParams(await request.text()));
  }
  return jsonPayload(request).catch(() => null);
}

const CodeSchema = z.object({
  user_id: z.uuid(),
  scopes: z.array(AgentOperationSchema).min(1),
});

export function createOAuthApps(
  spaceDb: SpaceDb,
  resolver: PrincipalResolver,
  issuerBaseUrl: string,
  portalBaseUrl: string,
  nowMs: () => number = Date.now,
): { readonly wellKnownApp: Hono; readonly oauthApp: Hono } {
  const resource = `${issuerBaseUrl}/mcp`;
  const wellKnownApp = new Hono();
  const protectedResource = {
    resource,
    authorization_servers: [issuerBaseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: AGENT_FULL_OPERATIONS,
  };
  wellKnownApp.get("/oauth-protected-resource", (c) =>
    c.json(protectedResource),
  );
  wellKnownApp.get("/oauth-protected-resource/mcp", (c) =>
    c.json(protectedResource),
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
      scopes_supported: AGENT_FULL_OPERATIONS,
    }),
  );

  const oauthApp = new Hono();

  oauthApp.post("/register", async (c) => {
    const raw = await jsonPayload(c.req.raw).catch(() => null);
    if (raw === null)
      return c.json(
        { error: "invalid_request", message: "Malformed JSON" },
        400,
      );
    const parsed = RegisterClientSchema.safeParse({
      ...raw,
      client_name: raw.client_name ?? raw.name,
      redirect_uris: raw.redirect_uris ?? raw.redirectUris,
    });
    if (!parsed.success) {
      return c.json(
        { error: "invalid_client_metadata", message: parsed.error.message },
        400,
      );
    }
    const clientId = `alm_cli_${randomBytes(12).toString("hex")}`;
    const { client_name: name, redirect_uris: redirectUris } = parsed.data;
    await spaceDb.client`
      insert into private.oauth_clients (client_id, name, redirect_uris)
      values (${clientId}, ${name}, ${redirectUris})
    `;
    return c.json(
      {
        client_id: clientId,
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        clientId,
        name,
        redirectUris,
      },
      201,
    );
  });

  oauthApp.get("/authorize", (c) => {
    const request = new URL(c.req.url);
    const scopes = request.searchParams.getAll("scope");
    if (
      scopes.length > 1 ||
      scopes.some(
        (value) =>
          !CodeSchema.shape.scopes.safeParse(value.trim().split(/\s+/)).success,
      )
    ) {
      return c.json(
        { error: "invalid_scope", message: "Unsupported OAuth scope" },
        400,
      );
    }
    const portal = new URL("/oauth/authorize", portalBaseUrl);
    portal.search = request.search;
    return c.redirect(portal.toString(), 302);
  });

  oauthApp.post("/authorize", async (c) => {
    const auth = await resolver.resolvePrincipal(c.req.header("authorization"));
    if (!auth.ok) {
      return c.json(
        { error: auth.failure.kind, message: auth.failure.message },
        auth.failure.status,
      );
    }
    if (auth.principal.kind !== "jwt") {
      return c.json(
        {
          error: "forbidden",
          message: "Only interactive owner sessions may authorize OAuth",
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
          message: "An active Space plan is required to share Projects",
        },
        402,
      );
    }
    const raw = await jsonPayload(c.req.raw).catch(() => null);
    const parsed = AuthorizeOAuthClientInputSchema.safeParse(raw);
    if (!parsed.success)
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    try {
      return c.json(
        await authorizeOAuthClient(
          spaceDb,
          auth.principal,
          parsed.data,
          resource,
          nowMs,
        ),
        201,
      );
    } catch (error) {
      if (error instanceof TRPCError) {
        if (error.code === "CONFLICT")
          return c.json(
            { error: "invalid_request", message: error.message },
            409,
          );
        if (error.code === "FORBIDDEN")
          return c.json({ error: "forbidden", message: error.message }, 403);
        if (error.code === "PAYMENT_REQUIRED")
          return c.json(
            { error: "payment_required", message: error.message },
            402,
          );
        if (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST") {
          return c.json(
            { error: "invalid_request", message: error.message },
            400,
          );
        }
      }
      throw error;
    }
  });

  oauthApp.post("/token", async (c) => {
    const raw = await tokenPayload(c.req.raw);
    if (raw === null)
      return c.json(
        { error: "invalid_request", message: "Malformed token request" },
        400,
      );
    const normalized: Record<string, unknown> = raw;
    const parsed = TokenExchangeSchema.safeParse({
      ...normalized,
      grant_type: normalized.grant_type ?? normalized.grantType,
      client_id: normalized.client_id ?? normalized.clientId,
      redirect_uri: normalized.redirect_uri ?? normalized.redirectUri,
      code_verifier: normalized.code_verifier ?? normalized.codeVerifier,
    });
    if (!parsed.success)
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    const input = parsed.data;
    if (input.resource !== undefined && input.resource !== resource) {
      return c.json(
        { error: "invalid_target", message: "Unknown OAuth resource" },
        400,
      );
    }

    const codeHash = sha256Hex(input.code);
    const challenge = createHash("sha256")
      .update(input.code_verifier, "utf8")
      .digest("base64url");
    const accessToken = `alm_oat_${randomBytes(32).toString("base64url")}`;
    const scopes = await spaceDb.db.transaction(async (tx) => {
      const [code] = await tx.execute(sql`
        select space_id from private.oauth_codes
        where code_hash = ${codeHash} and client_id = ${input.client_id}
      `);
      if (code === undefined) return null;
      const spaceId = z.uuid().parse(code.space_id);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${spaceId + ":" + input.client_id}, 0))`,
      );
      const [row] = await tx.execute(sql`
        update private.oauth_codes c set consumed_at = statement_timestamp()
        where c.code_hash = ${codeHash} and c.space_id = ${spaceId} and c.client_id = ${input.client_id}
          and c.redirect_uri = ${input.redirect_uri}
          and c.code_challenge = ${challenge}
          and c.consumed_at is null and c.expires_at > statement_timestamp()
          and cardinality(c.scopes) > 0 and c.scopes <@ ${sql.param(AGENT_FULL_OPERATIONS)}::text[]
          and exists (
            select 1 from public.agent_grants g
            join public.spaces s on s.id = g.space_id and s.owner_id = c.user_id
            join private.oauth_clients client on client.client_id = g.oauth_client_id
            where g.space_id = c.space_id and g.oauth_client_id = c.client_id
              and c.redirect_uri = any(client.redirect_uris)
              and g.revoked_at is null and g.expires_at > statement_timestamp()
              and g.created_at <= c.created_at and c.scopes <@ g.operations
          )
        returning c.user_id, c.scopes
      `);
      if (row === undefined) return null;
      const record = CodeSchema.parse(row);

      await tx.execute(sql`
        insert into private.oauth_tokens (token_hash, client_id, space_id, user_id, scopes, expires_at)
        values (${sha256Hex(accessToken)}, ${input.client_id}, ${spaceId}, ${record.user_id},
          ${sql.param(record.scopes)}::text[], statement_timestamp() + interval '24 hours')
      `);
      return record.scopes;
    });
    if (scopes === null)
      return c.json(
        { error: "invalid_grant", message: "Invalid code or PKCE verifier" },
        400,
      );
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    return c.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 86_400,
      scope: scopes.join(" "),
    });
  });

  oauthApp.post("/revoke", async (c) => {
    const raw = await tokenPayload(c.req.raw);
    const parsed = RevokeTokenSchema.safeParse(raw);
    if (!parsed.success)
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    await spaceDb.client`
      update private.oauth_tokens set revoked_at = now()
      where token_hash = ${sha256Hex(parsed.data.token)} and revoked_at is null
    `;
    return c.json({ revoked: true });
  });

  return { wellKnownApp, oauthApp };
}
