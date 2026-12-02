import { randomBytes } from "node:crypto";
import { type AlmetiaDb, type SpaceDb } from "@almetia/db";
import {
  type AuthorizeOAuthClientInput,
  closeGrantOperations,
  type InspectOAuthClientInput,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { sha256Hex, type SpacePrincipal } from "../auth/jwks";
import { assertGrantEntitlement, insertAgentGrant } from "../services/grants";

async function loadClient(tx: AlmetiaDb, input: InspectOAuthClientInput) {
  const [client] = await tx.execute<{
    name: string;
    redirect_uris: string[];
  }>(sql`
    select name, redirect_uris from private.oauth_clients
    where client_id = ${input.clientId}
  `);
  if (
    client === undefined ||
    !client.redirect_uris.includes(input.redirectUri)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown OAuth client or redirect URI",
    });
  }
  return {
    clientId: input.clientId,
    name: client.name,
    redirectUri: input.redirectUri,
  };
}

function requireInteractiveOwner(principal: SpacePrincipal) {
  if (principal.kind !== "jwt") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only interactive owner sessions may authorize OAuth",
    });
  }
}

export async function inspectOAuthClient(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: InspectOAuthClientInput,
) {
  requireInteractiveOwner(principal);
  return loadClient(db.db, input);
}

export async function authorizeOAuthClient(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AuthorizeOAuthClientInput,
  resource: string,
  nowMs: () => number = Date.now,
) {
  requireInteractiveOwner(principal);
  if (input.resource !== undefined && input.resource !== resource) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown OAuth resource",
    });
  }

  const operations = closeGrantOperations(input.operations);
  const requested = new Set(closeGrantOperations(input.scopes ?? []));
  if (
    requested.size > 0 &&
    operations.some((operation) => !requested.has(operation))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selected operations exceed the requested OAuth scopes",
    });
  }
  const code = `alm_code_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(nowMs() + 5 * 60 * 1000).toISOString();
  const grant = await db.db.transaction(async (tx) => {
    await assertGrantEntitlement(tx, principal, nowMs());
    await loadClient(tx, input);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${principal.spaceId + ":" + input.clientId}, 0))`,
    );

    // A new consent replaces the selection while keeping the previous grant's audit history.
    await tx.execute(sql`
      update public.agent_grants set revoked_at = now()
      where space_id = ${principal.spaceId} and oauth_client_id = ${input.clientId} and revoked_at is null
    `);
    await tx.execute(sql`
      update private.oauth_tokens set revoked_at = now()
      where space_id = ${principal.spaceId} and client_id = ${input.clientId} and revoked_at is null
    `);
    await tx.execute(sql`
      update private.oauth_codes set consumed_at = now()
      where space_id = ${principal.spaceId} and client_id = ${input.clientId} and consumed_at is null
    `);
    const value = await insertAgentGrant(tx, principal.spaceId, {
      projectIds: input.projectIds,
      operations,
      label: input.label,
      expiresAt: input.expiresAt,
      credential: { kind: "oauth_client", clientId: input.clientId },
    });
    await tx.execute(sql`
      insert into private.oauth_codes
        (code_hash, client_id, space_id, user_id, redirect_uri, scopes, code_challenge, code_challenge_method, expires_at)
      values
        (${sha256Hex(code)}, ${input.clientId}, ${principal.spaceId}, ${principal.userId}, ${input.redirectUri},
         ${sql.param(operations)}::text[], ${input.codeChallenge}, 'S256', ${expiresAt})
    `);
    return value;
  });
  const redirect = new URL(input.redirectUri);
  redirect.searchParams.set("code", code);
  if (input.state !== undefined)
    redirect.searchParams.set("state", input.state);
  return { code, expiresAt, redirectUrl: redirect.toString(), grant };
}
