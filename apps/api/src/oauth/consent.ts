import { randomBytes } from "node:crypto";
import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import {
  type AuthorizeOAuthClientInput,
  decideConsent,
  type GrantDecision,
  type InspectOAuthClientInput,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { sha256Hex, type SpacePrincipal } from "../auth/jwks";
import {
  insertAgentGrant,
  inspectConsent,
  readOAuthClient,
} from "../services/grants";

function requireRedirect(uris: readonly string[], redirect: string) {
  if (!uris.includes(redirect)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown OAuth client or redirect URI",
    });
  }
}

export async function inspectOAuthClient(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: InspectOAuthClientInput,
) {
  if (principal.kind !== "jwt" || principal.grantId !== undefined) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only interactive owner sessions may authorize OAuth",
    });
  }
  const client = await readOAuthClient(db.db, input.clientId);
  requireRedirect(client.redirect_uris, input.redirectUri);
  return { ...input, name: client.name, allowRefresh: client.allow_refresh };
}

export async function commitConsent(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  input: AuthorizeOAuthClientInput,
  facts: Awaited<ReturnType<typeof inspectConsent>>,
  decision: GrantDecision,
  resource: string,
) {
  const [previous] = await tx.execute(sql`
    select 1 from private.oauth_codes
    where space_id = ${principal.spaceId} and client_id = ${input.clientId}
      and code_challenge = ${input.codeChallenge}
  `);
  if (previous !== undefined) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This OAuth request has already been approved",
    });
  }
  if (input.offlineAccess && !facts.client?.allow_refresh) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This client cannot renew access",
    });
  }
  const grant = await insertAgentGrant(tx, principal, facts, decision, input);
  const code = `alm_code_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(
    Math.min(facts.now.getTime() + 5 * 60 * 1000, facts.expiresAt.getTime()),
  ).toISOString();
  await tx.execute(sql`
    insert into private.oauth_codes
      (code_hash, client_id, space_id, user_id, redirect_uri, scopes, code_challenge, code_challenge_method, expires_at, grant_id, resource, renewable_until)
    values
      (${sha256Hex(code)}, ${input.clientId}, ${principal.spaceId}, ${principal.userId}, ${input.redirectUri},
        ${sql.param(decision.operations)}::text[], ${input.codeChallenge}, 'S256', ${expiresAt},
        ${grant.id}, ${resource}, ${input.offlineAccess ? grant.expiresAt : null})
  `);
  const redirect = new URL(input.redirectUri);
  redirect.searchParams.set("code", code);
  if (input.state !== undefined)
    redirect.searchParams.set("state", input.state);
  return { code, expiresAt, redirectUrl: redirect.toString(), grant };
}

export async function authorizeOAuthClient(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AuthorizeOAuthClientInput,
  resource: string,
  nowMs: () => number = Date.now,
) {
  if (input.resource !== undefined && input.resource !== resource) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown OAuth resource",
    });
  }
  return db.db.transaction(async (tx) => {
    const facts = await inspectConsent(
      tx,
      principal,
      {
        ...input,
        credential: { kind: "oauth_client", clientId: input.clientId },
      },
      nowMs,
    );
    requireRedirect(facts.client?.redirect_uris ?? [], input.redirectUri);
    return commitConsent(
      tx,
      principal,
      input,
      facts,
      decideConsent(facts),
      resource,
    );
  });
}
