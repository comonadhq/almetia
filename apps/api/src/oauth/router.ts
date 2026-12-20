import { randomBytes } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import {
  AGENT_FULL_OPERATIONS,
  AuthorizeOAuthClientInputSchema,
  isSpaceEntitled,
  OAuthRedirectUriSchema,
  OAuthScopeSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { Hono } from "hono";
import { z } from "zod";
import type { PrincipalResolver } from "../auth/jwks";
import { authorizeOAuthClient } from "./consent";
import {
  commitRenewal,
  decideRenewal,
  inspectRenewal,
  revokeOAuthToken,
  TokenExchangeSchema,
} from "./renewal";

const grantTypes = ["authorization_code", "refresh_token"] as const;

const RegisterClientSchema = z.object({
  client_name: z.string().trim().min(1).max(120),
  redirect_uris: z.array(OAuthRedirectUriSchema).min(1).max(10),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z
    .array(z.enum(grantTypes))
    .refine((types) => types.includes("authorization_code"))
    .default([...grantTypes]),
});

const RevokeTokenSchema = z.object({
  token: z.string().min(1),
  client_id: z.string().min(1).optional(),
});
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
    const params = new URLSearchParams(await request.text());
    if (new Set(params.keys()).size !== params.size) return null;
    return Object.fromEntries(params);
  }
  return jsonPayload(request).catch(() => null);
}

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
    scopes_supported: [...AGENT_FULL_OPERATIONS, "offline_access"],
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
      grant_types_supported: grantTypes,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...AGENT_FULL_OPERATIONS, "offline_access"],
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
      insert into private.oauth_clients (client_id, name, redirect_uris, allow_refresh)
      values (${clientId}, ${name}, ${redirectUris}, ${parsed.data.grant_types.includes("refresh_token")})
    `;
    return c.json(
      {
        client_id: clientId,
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: parsed.data.grant_types,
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
      scopes.some((value) => !OAuthScopeSchema.safeParse(value).success)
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

    const result = await spaceDb.db.transaction(async (tx) => {
      const facts = await inspectRenewal(tx, input, resource);
      return commitRenewal(tx, decideRenewal(facts));
    });
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    return "error" in result ? c.json(result, 400) : c.json(result);
  });

  oauthApp.post("/revoke", async (c) => {
    const raw = await tokenPayload(c.req.raw);
    const parsed = RevokeTokenSchema.safeParse(raw);
    if (!parsed.success)
      return c.json(
        { error: "invalid_request", message: parsed.error.message },
        400,
      );
    await spaceDb.db.transaction((tx) =>
      revokeOAuthToken(tx, parsed.data.token, parsed.data.client_id),
    );
    return c.json({ revoked: true });
  });

  return { wellKnownApp, oauthApp };
}
