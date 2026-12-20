import { createHash, randomBytes } from "node:crypto";
import type { AlmetiaDb } from "@almetia/db";
import {
  AGENT_READ_ONLY_OPERATIONS,
  type AgentGrantId,
  AgentGrantIdSchema,
  AgentOperationSchema,
  closeGrantOperations,
  GrantScopeKindSchema,
  isSpaceEntitled,
  liveGrantOperations,
  OAuthRedirectUriSchema,
  OAuthScopeSchema,
  SpacePlanSchema,
} from "@almetia/schemas";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../auth/jwks";

const tokenFields = {
  client_id: z.string().min(1).max(200),
  resource: z.url().optional(),
};
export const TokenExchangeSchema = z.discriminatedUnion("grant_type", [
  z.object({
    ...tokenFields,
    grant_type: z.literal("authorization_code"),
    redirect_uri: OAuthRedirectUriSchema,
    code: z.string().min(16),
    code_verifier: z.string().regex(/^[A-Za-z0-9.~_-]{43,128}$/),
  }),
  z.object({
    ...tokenFields,
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().min(16),
    scope: z.string().optional(),
  }),
]);
export type RenewalRequest = z.infer<typeof TokenExchangeSchema>;

const CredentialSchema = z.object({
  grant_id: AgentGrantIdSchema,
  user_id: z.uuid(),
  space_id: z.uuid(),
  client_id: z.string(),
  scopes: z.array(AgentOperationSchema).nonempty(),
  scope_kind: GrantScopeKindSchema,
  operations: z.array(z.string()),
  grant_expires: z.coerce.date(),
  expires_at: z.coerce.date(),
  renewable_until: z.coerce.date().nullable(),
  consumed_at: z.coerce.date().nullable(),
  plan: SpacePlanSchema,
  trial_ends_at: z.coerce.date().nullable(),
  now: z.coerce.date(),
});
type Credential = z.infer<typeof CredentialSchema>;
export type RenewalFacts = {
  readonly request: RenewalRequest;
  readonly credential: Credential | null;
  readonly resource: string;
  readonly hash: string;
};

async function lockClient(tx: AlmetiaDb, input: RenewalRequest, hash: string) {
  const rows =
    input.grant_type === "authorization_code"
      ? sql`select space_id from private.oauth_codes where code_hash = ${hash} and client_id = ${input.client_id}`
      : sql`select t.space_id from private.oauth_refresh_tokens r join private.oauth_tokens t on t.id = r.access_token_id
      where r.token_hash = ${hash} and t.client_id = ${input.client_id}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(space_id::text || ':' || ${input.client_id}, 0))
    from (${rows}) binding`);
}

export async function inspectRenewal(
  tx: AlmetiaDb,
  request: RenewalRequest,
  resource: string,
): Promise<RenewalFacts> {
  const hash = sha256Hex(
    request.grant_type === "authorization_code"
      ? request.code
      : request.refresh_token,
  );
  await lockClient(tx, request, hash);
  const fields = sql`g.id as grant_id, g.space_id, g.oauth_client_id as client_id, g.scope_kind,
    g.operations, g.expires_at as grant_expires, s.owner_id as user_id, s.plan, s.trial_ends_at, clock_timestamp() as now`;
  const [row] =
    request.grant_type === "authorization_code"
      ? await tx.execute(sql`
      select ${fields}, c.scopes, c.expires_at, c.consumed_at, c.renewable_until
      from private.oauth_codes c
      join public.agent_grants g on g.space_id = c.space_id and g.oauth_client_id = c.client_id
        and (g.id = c.grant_id or (c.grant_id is null and g.created_at <= c.created_at))
      join public.spaces s on s.id = g.space_id and s.owner_id = c.user_id
      join private.oauth_clients client on client.client_id = c.client_id
      where c.code_hash = ${hash} and c.client_id = ${request.client_id}
        and c.redirect_uri = ${request.redirect_uri} and c.redirect_uri = any(client.redirect_uris)
        and c.code_challenge = ${createHash("sha256").update(request.code_verifier).digest("base64url")}
        and (c.resource is null or c.resource = ${resource})
        and (c.renewable_until is null or client.allow_refresh)
        and g.revoked_at is null
      for update of c for share of g, client, s
    `)
      : await tx.execute(sql`
      select ${fields}, t.scopes, r.expires_at, r.consumed_at, r.expires_at as renewable_until
      from private.oauth_refresh_tokens r
      join private.oauth_tokens t on t.id = r.access_token_id
      join public.agent_grants g on g.id = r.grant_id and g.space_id = t.space_id and g.oauth_client_id = t.client_id
      join public.spaces s on s.id = g.space_id and s.owner_id = t.user_id
      join private.oauth_clients client on client.client_id = t.client_id and client.allow_refresh
      where r.token_hash = ${hash} and t.client_id = ${request.client_id} and r.resource = ${resource}
        and t.revoked_at is null and g.revoked_at is null
      for update of r for share of g, t, client, s
    `);
  const credential = CredentialSchema.safeParse(row);
  return {
    request,
    hash,
    resource,
    credential: credential.success ? credential.data : null,
  };
}

export type RenewalDecision =
  | { kind: "deny"; error: "invalid_scope" | "invalid_grant" }
  | { kind: "replay"; grantId: AgentGrantId }
  | {
      kind: "issue";
      hash: string;
      exchange: RenewalRequest["grant_type"];
      resource: string;
      credential: Credential;
      scopes: Credential["scopes"];
      expiresIn: number;
      renewableUntil: Date | null;
    };

export function decideRenewal({
  request,
  credential,
  resource,
  hash,
}: RenewalFacts): RenewalDecision {
  const invalid = { kind: "deny", error: "invalid_grant" } as const;
  if (credential === null) return invalid;
  if (credential.consumed_at !== null) {
    return request.grant_type === "refresh_token"
      ? { kind: "replay", grantId: credential.grant_id }
      : invalid;
  }
  const now = credential.now.getTime();
  if (
    credential.expires_at <= credential.now ||
    !isSpaceEntitled(
      { plan: credential.plan, trialEndsAt: credential.trial_ends_at },
      now,
    ) ||
    !credential.scopes.every((scope) => credential.operations.includes(scope))
  )
    return invalid;
  const deadline = Math.min(
    credential.grant_expires.getTime(),
    credential.renewable_until?.getTime() ?? Infinity,
  );
  const expiresIn = Math.min(86_400, Math.floor((deadline - now) / 1000));
  if (expiresIn <= 0) return invalid;
  let scopes = credential.scopes;
  if (request.grant_type === "refresh_token" && request.scope !== undefined) {
    const parsed = OAuthScopeSchema.safeParse(request.scope);
    if (!parsed.success) return { kind: "deny", error: "invalid_scope" };
    const requested = closeGrantOperations(
      parsed.data.scopes ??
        AGENT_READ_ONLY_OPERATIONS.filter((scope) =>
          credential.scopes.includes(scope),
        ),
    );
    scopes = liveGrantOperations(
      credential.scopes,
      requested,
      credential.scope_kind,
    );
    if (scopes.length === 0 || scopes.length !== requested.length)
      return { kind: "deny", error: "invalid_scope" };
  }
  return {
    kind: "issue",
    hash,
    exchange: request.grant_type,
    resource,
    credential,
    scopes,
    expiresIn,
    renewableUntil:
      credential.renewable_until === null ? null : new Date(deadline),
  };
}

async function revokeFamily(tx: AlmetiaDb, grantId: AgentGrantId) {
  await tx.execute(sql`
    update private.oauth_tokens t set revoked_at = statement_timestamp()
    from private.oauth_refresh_tokens r
    where r.grant_id = ${grantId} and r.access_token_id = t.id and t.revoked_at is null
  `);
}

export async function commitRenewal(tx: AlmetiaDb, decision: RenewalDecision) {
  if (decision.kind === "deny") return { error: decision.error };
  if (decision.kind === "replay") {
    await revokeFamily(tx, decision.grantId);
    return { error: "invalid_grant" as const };
  }
  const { credential, scopes, expiresIn, renewableUntil, hash } = decision;
  const [spent] =
    decision.exchange === "authorization_code"
      ? await tx.execute(sql`update private.oauth_codes set consumed_at=statement_timestamp()
        where code_hash = ${hash} and consumed_at is null and expires_at > statement_timestamp() returning 1`)
      : await tx.execute(sql`update private.oauth_refresh_tokens set consumed_at=statement_timestamp()
        where token_hash = ${hash} and consumed_at is null and expires_at > statement_timestamp() returning 1`);
  if (!spent) return { error: "invalid_grant" as const };
  const accessToken = `alm_oat_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(credential.now.getTime() + expiresIn * 1000);
  const [access] = await tx.execute(sql`
    insert into private.oauth_tokens (token_hash, client_id, space_id, user_id, scopes, expires_at, created_at)
    values (${sha256Hex(accessToken)}, ${credential.client_id}, ${credential.space_id}, ${credential.user_id},
      ${sql.param(scopes)}::text[], ${expiresAt.toISOString()}, statement_timestamp()) returning id
  `);
  const common = {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
  };
  if (renewableUntil === null) return { ...common, scope: scopes.join(" ") };
  const refreshToken = `alm_ort_${randomBytes(32).toString("base64url")}`;
  await tx.execute(sql`
    insert into private.oauth_refresh_tokens
      (token_hash, space_id, client_id, access_token_id, grant_id, resource, expires_at)
    values (${sha256Hex(refreshToken)}, ${credential.space_id}, ${credential.client_id},
      ${z.uuid().parse(access?.id)}, ${credential.grant_id}, ${decision.resource}, ${renewableUntil.toISOString()})
  `);
  return {
    ...common,
    refresh_token: refreshToken,
    scope: [...scopes, "offline_access"].join(" "),
  };
}

export type RenewalResult = Awaited<ReturnType<typeof commitRenewal>>;

export async function revokeOAuthToken(
  tx: AlmetiaDb,
  token: string,
  clientId?: string,
) {
  const hash = sha256Hex(token);
  const [match] = await tx.execute(sql`
    select t.id, r.grant_id, pg_advisory_xact_lock(hashtextextended(t.space_id::text || ':' || t.client_id, 0))
    from private.oauth_tokens t
    left join private.oauth_refresh_tokens r on r.access_token_id = t.id
    where (t.token_hash = ${hash} or t.id = (
      select access_token_id from private.oauth_refresh_tokens where token_hash = ${hash}
    )) ${clientId === undefined ? sql`` : sql`and t.client_id = ${clientId}`}
  `);
  if (!match) return;
  const { id, grant_id } = z
    .object({ id: z.uuid(), grant_id: AgentGrantIdSchema.nullable() })
    .parse(match);
  if (grant_id !== null) return revokeFamily(tx, grant_id);
  await tx.execute(sql`update private.oauth_tokens set revoked_at = statement_timestamp()
    where id = ${id} and revoked_at is null`);
}
