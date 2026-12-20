import { randomBytes } from "node:crypto";
import {
  type AlmetiaDb,
  agentGrantEvents,
  agentGrantProjects,
  agentGrants,
  documents,
  highlights,
  notes,
  projectItems,
  projects,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  AGENT_FULL_OPERATIONS,
  AGENT_READ_ONLY_OPERATIONS,
  type AgentGrantCreateInput,
  AgentGrantCreateInputSchema,
  type AgentGrantEventsInput,
  type AgentGrantId,
  AgentGrantIdSchema,
  type AgentGrantPreviewInput,
  type AgentGrantUpdateInput,
  type ApiScope,
  ApiScopeSchema,
  closeGrantOperations,
  decideConsent,
  type GrantCallOutcome,
  type GrantCredential,
  GrantCredentialSchema,
  type GrantDecision,
  type GrantFacts,
  GrantScopeKindSchema,
  grantStatus,
  isSpaceEntitled,
  liveGrantOperations,
  SpacePlanSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type DoorScopeRequirement,
  principalHasScope,
  sessionClaimsForPrincipal,
  sha256Hex,
  type SpacePrincipal,
} from "../auth/jwks";

export type AgentPolicy =
  | { readonly access: "owner_only" }
  | {
      readonly access: "granted";
      readonly operation: ApiScope;
      readonly requires?: DoorScopeRequirement;
      readonly projectTarget:
        "rls" | "input_project_id" | "input_destination_project_id";
    }
  | {
      readonly access: "granted";
      readonly operation: {
        readonly anyOf: readonly [ApiScope, ApiScope, ...ApiScope[]];
      };
      readonly requires?: never;
      readonly projectTarget: "rls";
    };

function grantHoldsOperation(
  principal: SpacePrincipal,
  operation: DoorScopeRequirement,
): boolean {
  const candidates =
    typeof operation === "string" ? [operation] : operation.anyOf;
  return candidates.some(
    (scope) =>
      principalHasScope(principal, scope) &&
      principal.grantOperations?.includes(scope) === true,
  );
}

export function agentGrantAllows(
  principal: SpacePrincipal,
  policy: AgentPolicy,
): boolean {
  if (principal.grantId === undefined) return true;
  return (
    policy.access === "granted" &&
    grantHoldsOperation(principal, policy.operation) &&
    (policy.requires === undefined ||
      grantHoldsOperation(principal, policy.requires))
  );
}

export async function enforceGrantBoundary(
  db: SpaceDb,
  principal: SpacePrincipal,
  policy: AgentPolicy,
  rawInput: () => Promise<unknown>,
): Promise<void> {
  if (!agentGrantAllows(principal, policy)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Operation is outside the Agent Grant",
    });
  }
  if (
    principal.grantId === undefined ||
    policy.access !== "granted" ||
    policy.projectTarget === "rls"
  )
    return;

  const input = await rawInput();
  const key =
    policy.projectTarget === "input_project_id"
      ? "projectId"
      : "destinationProjectId";
  const value =
    typeof input === "object" && input !== null
      ? Reflect.get(input, key)
      : undefined;
  if (
    value === undefined &&
    policy.operation === "capture:write" &&
    policy.projectTarget === "input_project_id" &&
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input)
  ) {
    const [library] = await withSpaceTransaction(
      db,
      sessionClaimsForPrincipal(principal),
      (tx) =>
        tx.execute(sql`
        select 1 from private.live_agent_scope('capture:write')
        where space_id = ${principal.spaceId} and scope_kind = 'entire_library'
      `),
    );
    if (library !== undefined) return;
  }
  if (typeof value !== "string") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "The Agent Grant requires a destination Project",
    });
  }
  const [project] = await withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    (tx) =>
      tx.execute(
        sql`select 1 from private.granted_project_ids(${policy.operation}) as p(id) where p.id::text = ${value.toLowerCase()}`,
      ),
  );
  if (project === undefined) {
    if (policy.operation === "capture:write") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Destination Project is outside the Agent Grant",
      });
    }
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  }
}

export async function recordGrantCall(
  db: SpaceDb,
  principal: Pick<SpacePrincipal, "userId" | "grantId">,
  door: string,
  outcome: GrantCallOutcome,
): Promise<void> {
  await withSpaceTransaction(db, sessionClaimsForPrincipal(principal), (tx) =>
    tx.execute(sql`select private.record_grant_call(${door}, ${outcome})`),
  );
}

function requireOwner(principal: SpacePrincipal): void {
  if (principal.kind !== "jwt" || principal.grantId !== undefined) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Agent Grants require an interactive owner session",
    });
  }
}

const TimestampSchema = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value));
const GrantDetailsSchema = z.object({
  id: AgentGrantIdSchema,
  label: z.string(),
  api_token_id: z.uuid().nullable(),
  oauth_client_id: z.string().nullable(),
  scope_kind: GrantScopeKindSchema,
  operations: z.array(ApiScopeSchema),
  expires_at: TimestampSchema,
  created_at: TimestampSchema,
  revoked_at: TimestampSchema.nullable(),
  project_ids: z.array(z.uuid()),
  project_names: z.array(z.string()),
  last_used_at: TimestampSchema.nullable(),
  credential_expires_at: TimestampSchema.nullable(),
  credential_revoked_at: TimestampSchema.nullable(),
  renewable_until: TimestampSchema.nullable(),
  plan: SpacePlanSchema,
  trial_ends_at: TimestampSchema.nullable(),
  credential_scopes: z.array(ApiScopeSchema).nullable(),
});

function grantDto(row: z.infer<typeof GrantDetailsSchema>) {
  const now = new Date();
  const status = grantStatus(
    { expiresAt: row.expires_at, revokedAt: row.revoked_at },
    now,
  );
  const credentialStatus =
    row.credential_scopes === null
      ? null
      : grantStatus(
          {
            expiresAt: row.credential_expires_at,
            revokedAt: row.credential_revoked_at,
          },
          now,
        );
  const renewableUntil =
    status === "active" &&
    credentialStatus !== "revoked" &&
    row.renewable_until !== null &&
    row.renewable_until > now &&
    isSpaceEntitled(
      { plan: row.plan, trialEndsAt: row.trial_ends_at },
      now.getTime(),
    )
      ? new Date(
          Math.min(row.expires_at.getTime(), row.renewable_until.getTime()),
        ).toISOString()
      : null;
  return {
    id: row.id,
    label: row.label,
    credential: GrantCredentialSchema.parse(
      row.api_token_id === null
        ? { kind: "oauth_client", clientId: row.oauth_client_id }
        : { kind: "pat", apiTokenId: row.api_token_id },
    ),
    status,
    credentialStatus,
    scopeKind: row.scope_kind,
    projectIds: row.project_ids,
    projectNames: row.project_names,
    operations:
      status === "active" &&
      (credentialStatus === null ||
        credentialStatus === "active" ||
        renewableUntil !== null)
        ? liveGrantOperations(
            row.operations,
            row.credential_scopes ?? row.operations,
            row.scope_kind,
          )
        : [],
    expiresAt: row.expires_at.toISOString(),
    credentialExpiresAt: row.credential_expires_at?.toISOString() ?? null,
    renewableUntil,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

export type GrantState = ReturnType<typeof grantDto>;

async function readGrants(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  id?: string,
) {
  const rows = await tx.execute(sql`
    select g.id, g.label, g.api_token_id, g.oauth_client_id, g.scope_kind, g.operations,
           g.expires_at, g.revoked_at, g.created_at,
           coalesce(m.ids, '{}') as project_ids, coalesce(m.names, '{}') as project_names,
           coalesce(t.scopes, o.scopes) as credential_scopes,
           coalesce(t.expires_at, o.expires_at) as credential_expires_at,
           coalesce(t.revoked_at, o.revoked_at) as credential_revoked_at,
           s.plan, s.trial_ends_at, r.expires_at as renewable_until,
           greatest(case when t.last_used_at between g.created_at and coalesce(g.revoked_at, now()) then t.last_used_at end,
             (select max(e.occurred_at) from public.agent_grant_events e
              where e.space_id = g.space_id and e.grant_id = g.id and e.kind = 'call')) as last_used_at
    from (
      select distinct on (api_token_id, oauth_client_id) *
      from public.agent_grants
      where space_id = ${principal.spaceId} ${id === undefined ? sql`` : sql`and id = ${id}`}
      order by api_token_id, oauth_client_id, (revoked_at is null) desc, created_at desc, id desc
    ) g
    join public.spaces s on s.id = g.space_id and s.owner_id = ${principal.userId}
    left join private.api_tokens t on t.space_id = g.space_id and t.id = g.api_token_id
    left join lateral (
      select id, scopes, expires_at, revoked_at from private.oauth_tokens
      where space_id = g.space_id and user_id = s.owner_id and client_id = g.oauth_client_id
        and created_at >= g.created_at and (g.revoked_at is null or created_at < g.revoked_at)
      order by created_at desc, id desc limit 1
    ) o on true
    left join private.oauth_refresh_tokens r
      on r.grant_id = g.id and r.access_token_id = o.id and r.consumed_at is null
        and exists (select 1 from private.oauth_clients c where c.client_id = g.oauth_client_id and c.allow_refresh)
    left join lateral (
      select array_agg(p.id order by p.id) as ids, array_agg(p.name order by p.id) as names
      from public.agent_grant_projects gp join public.projects p
        on p.space_id = gp.space_id and p.id = gp.project_id and p.deleted_at is null
      where gp.space_id = g.space_id and gp.grant_id = g.id
    ) m on true
    order by g.created_at desc, g.id desc
  `);
  return GrantDetailsSchema.array().parse(rows).map(grantDto);
}

async function readGrant(tx: AlmetiaDb, principal: SpacePrincipal, id: string) {
  const [grant] = await readGrants(tx, principal, id);
  if (grant === undefined)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Agent Grant not found",
    });
  return grant;
}

export async function listAgentGrants(db: SpaceDb, principal: SpacePrincipal) {
  requireOwner(principal);
  return readGrants(db.db, principal);
}

const CountsSchema = z.object({
  projects: z.number(),
  documents: z.number(),
  highlights: z.number(),
  notes: z.number(),
  cards: z.number(),
  revision: z.string(),
});

async function countContent(
  tx: AlmetiaDb,
  spaceId: string,
  library: boolean,
  projectIds: readonly string[],
) {
  const [counts] = await tx.execute(sql`
    with selected_projects as (
      select id, sync_seq from public.projects where space_id = ${spaceId}
        and deleted_at is null and (${library} or id = any(${sql.param(projectIds)}::uuid[]))
    ), members as (
      select document_id, highlight_id, note_id from public.project_items
      where not ${library} and space_id = ${spaceId} and deleted_at is null
        and project_id in (select id from selected_projects)
    ), shared_documents as (
      select id, sync_seq from public.documents
      where space_id = ${spaceId} and deleted_at is null and reading_status <> 'discarded'
        and (${library} or id in (select document_id from members))
    ), shared_highlights as (
      select id, sync_seq from public.highlights
      where space_id = ${spaceId} and deleted_at is null
        and ((${library} and document_id is null) or id in (select highlight_id from members)
          or document_id in (select id from shared_documents))
    ), shared_notes as (
      select id, sync_seq from public.notes
      where space_id = ${spaceId} and deleted_at is null
        and (${library} or id in (select note_id from members))
    ), shared_cards as (
      select id, sync_seq from public.recall_cards where space_id = ${spaceId} and deleted_at is null
        and (highlight_id in (select id from shared_highlights) or note_id in (select id from shared_notes))
    ), visible(kind, id, sync_seq) as (
      select 'project', id, sync_seq from selected_projects
      union all select 'document', id, sync_seq from shared_documents
      union all select 'highlight', id, sync_seq from shared_highlights
      union all select 'note', id, sync_seq from shared_notes
      union all select 'card', id, sync_seq from shared_cards
    )
    select
      count(*) filter (where kind = 'project')::int as projects,
      count(*) filter (where kind = 'document')::int as documents,
      count(*) filter (where kind = 'highlight')::int as highlights,
      count(*) filter (where kind = 'note')::int as notes,
      count(*) filter (where kind = 'card')::int as cards,
      encode(sha256(convert_to(coalesce(
        string_agg(kind || ':' || id || ':' || sync_seq, ',' order by kind, id), ''
      ), 'UTF8')), 'hex') as revision
    from visible
  `);
  return CountsSchema.parse(counts);
}

export type GrantCommand = AgentGrantPreviewInput;

const TokenSchema = z.object({
  scopes: z.array(ApiScopeSchema),
  expires_at: TimestampSchema.nullable(),
  revoked_at: TimestampSchema.nullable(),
});

const ClientSchema = z.object({
  name: z.string(),
  redirect_uris: z.array(z.string()),
  allow_refresh: z.boolean(),
});

export async function readOAuthClient(tx: AlmetiaDb, clientId: string) {
  const [client] = await tx.execute(sql`
    select name, redirect_uris, allow_refresh from private.oauth_clients where client_id = ${clientId} for share
  `);
  if (client === undefined)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown OAuth client",
    });
  return ClientSchema.parse(client);
}

function binding(credential: GrantCredential) {
  return credential.kind === "pat"
    ? credential.apiTokenId.toLowerCase()
    : credential.clientId;
}

async function lockGrant(
  tx: AlmetiaDb,
  spaceId: string,
  credential: GrantCredential,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${spaceId + ":" + binding(credential)}, 0))`,
  );
  const [row] = await tx
    .select()
    .from(agentGrants)
    .where(
      and(
        eq(agentGrants.spaceId, spaceId),
        credential.kind === "pat"
          ? eq(agentGrants.apiTokenId, credential.apiTokenId)
          : eq(agentGrants.oauthClientId, credential.clientId),
      ),
    )
    .orderBy(
      desc(sql`${agentGrants.revokedAt} is null`),
      desc(agentGrants.createdAt),
      desc(agentGrants.id),
    )
    .limit(1)
    .for("update");
  return row;
}

async function inspectCredential(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  input: GrantCommand,
) {
  const { spaceId, userId } = principal;
  const target =
    input.replaceId === undefined
      ? undefined
      : await readGrant(tx, principal, input.replaceId);
  const credential = target?.credential ?? input.credential;
  if (credential === undefined) {
    return {
      credential,
      previous: undefined,
      token: undefined,
      client: undefined,
    };
  }
  if (
    input.credential !== undefined &&
    (credential.kind !== input.credential.kind ||
      binding(credential) !== binding(input.credential))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The credential belongs to a different grant",
    });
  }
  const previous = await lockGrant(tx, spaceId, credential);
  if (
    target !== undefined &&
    (previous?.id !== target.id || previous.revokedAt !== null)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This Agent Grant has changed",
    });
  }
  if (credential.kind === "pat") {
    if (previous !== undefined && target === undefined) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This token already has an Agent Grant",
      });
    }
    const [row] = await tx.execute(sql`
      select scopes, expires_at, revoked_at from private.api_tokens
      where space_id = ${spaceId} and id = ${credential.apiTokenId} for update
    `);
    if (row === undefined)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Personal access token not found",
      });
    return {
      credential,
      previous,
      token: TokenSchema.parse(row),
      client: undefined,
    };
  }
  const client = await readOAuthClient(tx, credential.clientId);
  if (target === undefined)
    return { credential, previous, client, token: undefined };
  const [token] = await tx.execute(sql`
    select t.scopes, t.revoked_at,
      case when r.expires_at is null then t.expires_at
        else least(g.expires_at, r.expires_at) end as expires_at
    from private.oauth_tokens t
    join public.agent_grants g on g.space_id = t.space_id and g.oauth_client_id = t.client_id
      and g.id = ${target.id} and t.created_at >= g.created_at
    left join private.oauth_refresh_tokens r on r.access_token_id = t.id
      and r.grant_id = g.id and r.consumed_at is null and ${client.allow_refresh}
    where t.space_id = ${spaceId} and t.user_id = ${userId} and t.client_id = ${credential.clientId}
    order by t.created_at desc, t.id desc limit 1 for update of t
  `);
  return {
    credential,
    previous,
    client,
    token: TokenSchema.optional().parse(token),
  };
}

const SpaceSchema = z.object({
  plan: SpacePlanSchema,
  trial_ends_at: TimestampSchema.nullable(),
});

export async function inspectConsent(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  input: GrantCommand,
  nowMs: () => number = Date.now,
) {
  requireOwner(principal);
  const { spaceId, userId } = principal;
  const [row] = await tx.execute(sql`
    select plan, trial_ends_at from public.spaces
    where id = ${spaceId} and owner_id = ${userId} for share
  `);
  if (row === undefined)
    throw new TRPCError({ code: "FORBIDDEN", message: "Space not found" });
  const space = SpaceSchema.parse(row);
  const { credential, previous, token, client } = await inspectCredential(
    tx,
    principal,
    input,
  );
  const scopeKind = input.scopeKind ?? "selected_projects";
  const library = scopeKind === "entire_library";
  const projectIds =
    input.projectIds?.map((id) => id.toLowerCase()).sort() ?? [];
  if (library !== (input.projectIds === undefined)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid Project selection",
    });
  }
  if (projectIds.length > 0) {
    const available = await tx.execute(sql`
      select id from public.projects where space_id = ${spaceId}
        and id = any(${sql.param(projectIds)}::uuid[]) and deleted_at is null order by id for share
    `);
    if (available.length !== projectIds.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "One or more Projects are unavailable",
      });
    }
  }
  const counts = await countContent(tx, spaceId, library, projectIds);
  const now = new Date(nowMs());
  if (
    token !== undefined &&
    (token.revoked_at !== null ||
      (token.expires_at !== null && token.expires_at <= now))
  ) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "The credential has expired or was revoked",
    });
  }
  const expiresAt = new Date(
    input.expiresAt ?? now.getTime() + 90 * 86_400_000,
  );
  const requestedScopes =
    credential?.kind === "oauth_client"
      ? input.replaceId === undefined
        ? (input.scopes ?? AGENT_READ_ONLY_OPERATIONS)
        : ApiScopeSchema.array().parse(previous?.operations)
      : (input.scopes ?? AGENT_FULL_OPERATIONS);
  const facts: GrantFacts = {
    scopeKind,
    operations:
      !library && projectIds.length === 0
        ? []
        : closeGrantOperations(input.operations),
    credentialScopes:
      token === undefined
        ? AGENT_FULL_OPERATIONS
        : closeGrantOperations(token.scopes),
    requestedScopes: closeGrantOperations(requestedScopes),
    expiresAt,
    revokedAt: null,
    now,
  };
  const previewKey = sha256Hex(
    JSON.stringify({
      spaceId,
      userId,
      scopeKind,
      projectIds,
      credential:
        credential === undefined
          ? null
          : [credential.kind, binding(credential)],
      previous,
      client,
      token,
      counts,
      replaceId: input.replaceId,
      operations: facts.operations,
      requestedScopes: facts.requestedScopes,
      offlineAccess: input.offlineAccess ?? false,
      expiresAt,
    }),
  );
  return {
    ...facts,
    legacyPat:
      credential?.kind === "pat" &&
      input.scopeKind === undefined &&
      input.replaceId === undefined,
    previewKey,
    counts,
    projectIds,
    previous,
    credential,
    client,
    entitled: isSpaceEntitled(
      { plan: space.plan, trialEndsAt: space.trial_ends_at },
      now.getTime(),
    ),
  };
}

type Consent = Awaited<ReturnType<typeof inspectConsent>>;

export async function previewAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantPreviewInput,
) {
  const facts = await db.db.transaction((tx) =>
    inspectConsent(tx, principal, input),
  );
  const { counts, expiresAt, previewKey } = facts;
  const decision = decideConsent(facts);
  const operations: ApiScope[] = [...decision.operations];
  return {
    previewKey,
    operations,
    preset: decision.preset,
    expiresAt: expiresAt.toISOString(),
    projectCount: operations.includes("projects:read") ? counts.projects : 0,
    documentCount: operations.includes("documents:read") ? counts.documents : 0,
    highlightCount:
      operations.includes("highlights:read") ||
      operations.includes("brain:read")
        ? counts.highlights
        : 0,
    noteCount: operations.includes("brain:read") ? counts.notes : 0,
    recallCardCount: operations.includes("recall:read") ? counts.cards : 0,
    snapshotsShared: decision.snapshotsShared,
    documentChunksShared: decision.documentChunksShared,
  };
}

async function invalidateOAuth(
  tx: AlmetiaDb,
  spaceId: string,
  clientId: string,
) {
  await tx.execute(sql`
    update private.oauth_tokens set revoked_at = statement_timestamp()
    where space_id = ${spaceId} and client_id = ${clientId} and revoked_at is null
  `);
  await tx.execute(sql`
    update private.oauth_codes set consumed_at = statement_timestamp()
    where space_id = ${spaceId} and client_id = ${clientId} and consumed_at is null
  `);
}

export async function insertAgentGrant(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  facts: Consent,
  decision: GrantDecision,
  input: { readonly label: string; readonly previewKey?: string | undefined },
) {
  const { spaceId } = principal;
  const { credential, previous, projectIds, scopeKind, expiresAt } = facts;
  if (!facts.entitled) {
    throw new TRPCError({
      code: "PAYMENT_REQUIRED",
      message: "An active Space plan is required to share your library",
    });
  }
  if (input.previewKey !== undefined && input.previewKey !== facts.previewKey) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Access has changed. Check a new preview.",
    });
  }
  const operations =
    facts.legacyPat &&
    facts.operations.every((operation) =>
      facts.credentialScopes.includes(operation),
    )
      ? facts.operations
      : decision.operations;
  if (
    credential === undefined ||
    (scopeKind === "selected_projects" && projectIds.length === 0) ||
    decision.status !== "active" ||
    operations.length === 0
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose available content, actions and a future expiry",
    });
  }
  if (previous?.revokedAt === null) {
    await tx
      .update(agentGrants)
      .set({ revokedAt: facts.now })
      .where(
        and(eq(agentGrants.spaceId, spaceId), eq(agentGrants.id, previous.id)),
      );
  }
  let rawToken: string | undefined;
  if (credential.kind === "oauth_client") {
    await invalidateOAuth(tx, spaceId, credential.clientId);
  } else if (previous !== undefined) {
    rawToken = `alm_pat_${randomBytes(24).toString("hex")}`;
    await tx.execute(sql`
      update private.api_tokens set token_hash = ${sha256Hex(rawToken)}, last_used_at = null
      where space_id = ${spaceId} and id = ${credential.apiTokenId}
    `);
  }
  const [row] = await tx
    .insert(agentGrants)
    .values({
      spaceId,
      scopeKind,
      label: input.label,
      apiTokenId: credential.kind === "pat" ? credential.apiTokenId : null,
      oauthClientId:
        credential.kind === "oauth_client" ? credential.clientId : null,
      operations: [...operations],
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ id: agentGrants.id });
  if (row === undefined) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This credential already has an Agent Grant",
    });
  }
  if (scopeKind === "selected_projects") {
    await tx.insert(agentGrantProjects).values(
      projectIds.map((projectId) => ({
        spaceId,
        grantId: row.id,
        projectId,
      })),
    );
  }
  const grant = await readGrant(tx, principal, row.id);
  return rawToken === undefined ? grant : { ...grant, rawToken };
}

export async function createAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantCreateInput,
) {
  requireOwner(principal);
  const choice = AgentGrantCreateInputSchema.parse(input);
  if (choice.credential.kind !== "pat") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "OAuth clients create Agent Grants through consent",
    });
  }
  return db.db.transaction(async (tx) => {
    const facts = await inspectConsent(tx, principal, choice);
    return insertAgentGrant(tx, principal, facts, decideConsent(facts), choice);
  });
}

export async function updateAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantUpdateInput,
): Promise<GrantState & { readonly rawToken?: string }> {
  requireOwner(principal);
  if ("operations" in input) {
    return db.db.transaction(async (tx) => {
      const facts = await inspectConsent(tx, principal, {
        ...input,
        replaceId: input.id,
      });
      return insertAgentGrant(
        tx,
        principal,
        facts,
        decideConsent(facts),
        input,
      );
    });
  }
  return withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const target = and(
        eq(agentGrants.spaceId, principal.spaceId),
        eq(agentGrants.id, input.id),
      );
      const [row] = await tx
        .select()
        .from(agentGrants)
        .where(target)
        .for("update");
      if (row === undefined)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Agent Grant not found",
        });
      if (row.revokedAt !== null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This Agent Grant has been revoked",
        });
      }
      const expiresAt =
        input.expiresAt === undefined ? undefined : new Date(input.expiresAt);
      if (
        expiresAt !== undefined &&
        expiresAt.getTime() > row.createdAt.getTime() + 365 * 86_400_000
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Expiry cannot exceed 365 days from grant creation",
        });
      }
      if (input.label !== undefined || expiresAt !== undefined) {
        await tx
          .update(agentGrants)
          .set({
            ...(input.label === undefined ? {} : { label: input.label }),
            ...(expiresAt === undefined ? {} : { expiresAt }),
          })
          .where(target);
      }
    },
  ).then(() => readGrant(db.db, principal, input.id));
}

export async function revokeAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  id: AgentGrantId,
) {
  requireOwner(principal);
  return db.db.transaction(async (tx) => {
    const { spaceId } = principal;
    const target = await readGrant(tx, principal, id);
    const { credential } = target;
    const current = await lockGrant(tx, spaceId, credential);
    if (current?.id === target.id && current.revokedAt === null) {
      await tx
        .update(agentGrants)
        .set({ revokedAt: new Date() })
        .where(and(eq(agentGrants.spaceId, spaceId), eq(agentGrants.id, id)));
      if (credential.kind === "oauth_client")
        await invalidateOAuth(tx, spaceId, credential.clientId);
    }
    return readGrant(tx, principal, id);
  });
}

export async function listAgentGrantEvents(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantEventsInput,
) {
  requireOwner(principal);
  const rows = await withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    (tx) =>
      tx
        .select({
          event: agentGrantEvents,
          source: documents.title,
          note: notes.title,
          project: projects.name,
        })
        .from(agentGrantEvents)
        .leftJoin(
          highlights,
          and(
            eq(agentGrantEvents.tableName, "highlights"),
            eq(highlights.spaceId, agentGrantEvents.spaceId),
            eq(highlights.id, agentGrantEvents.rowId),
            isNull(highlights.deletedAt),
          ),
        )
        .leftJoin(
          documents,
          and(
            eq(documents.spaceId, agentGrantEvents.spaceId),
            or(
              and(
                eq(agentGrantEvents.tableName, "documents"),
                eq(documents.id, agentGrantEvents.rowId),
              ),
              eq(documents.id, highlights.documentId),
            ),
            isNull(documents.deletedAt),
            ne(documents.readingStatus, "discarded"),
          ),
        )
        .leftJoin(
          notes,
          and(
            eq(agentGrantEvents.tableName, "notes"),
            eq(notes.spaceId, agentGrantEvents.spaceId),
            eq(notes.id, agentGrantEvents.rowId),
            isNull(notes.deletedAt),
          ),
        )
        .leftJoin(
          projectItems,
          and(
            eq(agentGrantEvents.tableName, "project_items"),
            eq(projectItems.spaceId, agentGrantEvents.spaceId),
            eq(projectItems.id, agentGrantEvents.rowId),
          ),
        )
        .leftJoin(
          projects,
          and(
            eq(projects.spaceId, agentGrantEvents.spaceId),
            eq(projects.id, projectItems.projectId),
            isNull(projects.deletedAt),
          ),
        )
        .where(
          and(
            eq(agentGrantEvents.spaceId, principal.spaceId),
            sql`${agentGrantEvents.grantId} in (
              select history.id from public.agent_grants current_grant
              join public.agent_grants history on history.space_id = current_grant.space_id
                and (history.api_token_id = current_grant.api_token_id
                  or history.oauth_client_id = current_grant.oauth_client_id)
              where current_grant.space_id = ${principal.spaceId} and current_grant.id = ${input.id}
            )`,
          ),
        )
        .orderBy(desc(agentGrantEvents.occurredAt), desc(agentGrantEvents.id))
        .limit(input.limit),
  );
  return rows.map(({ event, source, note, project }) => ({
    ...event,
    targetTitle: source ?? note ?? project,
    occurredAt: event.occurredAt.toISOString(),
  }));
}
