import {
  type AgentGrantsRow,
  type AlmetiaDb,
  agentGrantEvents,
  agentGrantProjects,
  agentGrants,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  type AgentGrantCreateInput,
  type AgentGrantEventsInput,
  type AgentGrantId,
  AgentGrantIdSchema,
  type AgentGrantPreviewInput,
  type AgentGrantUpdateInput,
  type ApiScope,
  ApiScopeSchema,
  closeGrantOperations,
  type GrantCallOutcome,
  type GrantCredential,
  grantStatus,
  isSpaceEntitled,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  principalHasScope,
  sessionClaimsForPrincipal,
  type SpacePrincipal,
} from "../auth/jwks";

export type AgentPolicy =
  | { readonly access: "owner_only" }
  | {
      readonly access: "granted";
      readonly operation: ApiScope;
      readonly projectTarget:
        "rls" | "input_project_id" | "input_destination_project_id";
    }
  | {
      readonly access: "granted";
      readonly operation: {
        readonly anyOf: readonly [ApiScope, ApiScope, ...ApiScope[]];
      };
      readonly projectTarget: "rls";
    };

type GrantedAgentPolicy = Extract<AgentPolicy, { readonly access: "granted" }>;

function grantHoldsOperation(
  principal: SpacePrincipal,
  operation: GrantedAgentPolicy["operation"],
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
    grantHoldsOperation(principal, policy.operation)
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

function grantDto(row: AgentGrantsRow, projectIds: readonly string[]) {
  const credential: GrantCredential =
    row.apiTokenId !== null
      ? { kind: "pat", apiTokenId: row.apiTokenId }
      : { kind: "oauth_client", clientId: row.oauthClientId ?? "" };
  return {
    id: AgentGrantIdSchema.parse(row.id),
    label: row.label,
    credential,
    status: grantStatus(row, new Date()),
    projectIds,
    operations: row.operations.map((value) => ApiScopeSchema.parse(value)),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listAgentGrants(db: SpaceDb, principal: SpacePrincipal) {
  requireOwner(principal);
  return withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const rows = await tx
        .select()
        .from(agentGrants)
        .where(eq(agentGrants.spaceId, principal.spaceId))
        .orderBy(desc(agentGrants.createdAt), desc(agentGrants.id));
      const memberships = await tx
        .select()
        .from(agentGrantProjects)
        .where(eq(agentGrantProjects.spaceId, principal.spaceId));
      const byGrant = new Map<string, string[]>();
      for (const row of memberships) {
        const ids = byGrant.get(row.grantId) ?? [];
        ids.push(row.projectId);
        byGrant.set(row.grantId, ids);
      }
      return rows.map((row) => grantDto(row, byGrant.get(row.id) ?? []));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function previewAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantPreviewInput,
) {
  requireOwner(principal);
  const operations = closeGrantOperations(input.operations);
  const includes = (operation: ApiScope) => operations.includes(operation);
  const [counts] = await withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    (tx) =>
      tx.execute<{
        project_count: number;
        document_count: number;
        highlight_count: number;
        note_count: number;
        recall_count: number;
      }>(sql`
      with selected_projects as (
        select id from public.projects
        where space_id = ${principal.spaceId} and id = any(${sql.param(input.projectIds)}::uuid[]) and deleted_at is null
      ), members as (
        select document_id, highlight_id, note_id from public.project_items
        where space_id = ${principal.spaceId} and project_id in (select id from selected_projects) and deleted_at is null
      ), shared_documents as (
        select id from public.documents
        where space_id = ${principal.spaceId} and id in (select document_id from members) and deleted_at is null
      ), shared_highlights as (
        select id from public.highlights
        where space_id = ${principal.spaceId} and deleted_at is null
          and (id in (select highlight_id from members) or document_id in (select id from shared_documents))
      ), shared_notes as (
        select id from public.notes
        where space_id = ${principal.spaceId} and id in (select note_id from members) and deleted_at is null
      )
      select
        (select count(*)::int from selected_projects) as project_count,
        (select count(*)::int from shared_documents) as document_count,
        (select count(*)::int from shared_highlights) as highlight_count,
        (select count(*)::int from shared_notes) as note_count,
        (select count(*)::int from public.recall_cards
         where space_id = ${principal.spaceId} and deleted_at is null
           and (highlight_id in (select id from shared_highlights) or note_id in (select id from shared_notes))) as recall_count
    `),
  );
  return {
    projectCount: includes("projects:read") ? (counts?.project_count ?? 0) : 0,
    documentCount: includes("documents:read")
      ? (counts?.document_count ?? 0)
      : 0,
    highlightCount:
      includes("highlights:read") || includes("brain:read")
        ? (counts?.highlight_count ?? 0)
        : 0,
    noteCount: includes("brain:read") ? (counts?.note_count ?? 0) : 0,
    recallCardCount: includes("recall:read") ? (counts?.recall_count ?? 0) : 0,
    snapshotsShared: includes("source:read"),
    documentChunksShared:
      includes("source:read") &&
      (includes("brain:read") || includes("documents:read")),
  };
}

export async function insertAgentGrant(
  tx: AlmetiaDb,
  spaceId: string,
  input: AgentGrantCreateInput,
) {
  const projectIds = [...new Set(input.projectIds)];
  const available = await tx.execute(sql`
    select id from public.projects
    where space_id = ${spaceId} and id = any(${sql.param(projectIds)}::uuid[]) and deleted_at is null
    order by id for share
  `);
  if (available.length !== projectIds.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "One or more Projects are unavailable",
    });
  }
  const [row] = await tx
    .insert(agentGrants)
    .values({
      spaceId,
      label: input.label,
      apiTokenId:
        input.credential.kind === "pat" ? input.credential.apiTokenId : null,
      oauthClientId:
        input.credential.kind === "oauth_client"
          ? input.credential.clientId
          : null,
      operations: closeGrantOperations(input.operations),
      expiresAt: new Date(input.expiresAt),
    })
    .onConflictDoNothing()
    .returning();
  if (row === undefined) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This credential already has an Agent Grant",
    });
  }
  await tx.insert(agentGrantProjects).values(
    projectIds.map((projectId) => ({
      spaceId,
      grantId: row.id,
      projectId,
    })),
  );
  return grantDto(row, projectIds);
}

export async function createAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantCreateInput,
) {
  requireOwner(principal);
  if (input.credential.kind !== "pat") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "OAuth clients create Agent Grants through consent",
    });
  }
  const operations = closeGrantOperations(input.operations);
  const [token] = await db.client<{ scopes: string[] }[]>`
    select scopes from private.api_tokens
    where space_id = ${principal.spaceId} and id = ${input.credential.apiTokenId}
      and revoked_at is null and (expires_at is null or expires_at > now())
  `;
  if (token === undefined)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Personal access token not found",
    });
  if (operations.some((scope) => !token.scopes.includes(scope))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Operations must be included in the personal access token scopes",
    });
  }
  return withSpaceTransaction(db, sessionClaimsForPrincipal(principal), (tx) =>
    insertAgentGrant(tx, principal.spaceId, input),
  );
}

export async function assertGrantEntitlement(
  tx: AlmetiaDb,
  principal: SpacePrincipal,
  now: number,
) {
  const [space] = await tx.execute<{
    plan: SpacePrincipal["plan"];
    trial_ends_at: string | null;
  }>(sql`
    select plan, trial_ends_at from public.spaces
    where id = ${principal.spaceId} and owner_id = ${principal.userId} for share
  `);
  if (
    space === undefined ||
    !isSpaceEntitled(
      {
        plan: space.plan,
        trialEndsAt:
          space.trial_ends_at === null ? null : new Date(space.trial_ends_at),
      },
      now,
    )
  ) {
    throw new TRPCError({
      code: "PAYMENT_REQUIRED",
      message: "An active Space plan is required to share Projects",
    });
  }
}

async function changeGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  id: AgentGrantId,
  change: (
    row: AgentGrantsRow,
  ) => Partial<Pick<AgentGrantsRow, "label" | "expiresAt" | "revokedAt">>,
) {
  requireOwner(principal);
  return withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const target = and(
        eq(agentGrants.spaceId, principal.spaceId),
        eq(agentGrants.id, id),
      );
      const [existing] = await tx
        .select()
        .from(agentGrants)
        .where(target)
        .for("update");
      if (existing === undefined) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Agent Grant not found",
        });
      }
      const patch = change(existing);
      const [row] =
        Object.keys(patch).length === 0
          ? [existing]
          : await tx.update(agentGrants).set(patch).where(target).returning();
      if (row === undefined) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Agent Grant not found",
        });
      }
      const memberships = await tx
        .select()
        .from(agentGrantProjects)
        .where(
          and(
            eq(agentGrantProjects.spaceId, principal.spaceId),
            eq(agentGrantProjects.grantId, id),
          ),
        );
      return grantDto(
        row,
        memberships.map((membership) => membership.projectId),
      );
    },
  );
}

export function updateAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  input: AgentGrantUpdateInput,
) {
  return changeGrant(db, principal, input.id, (row) => {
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
    return {
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  });
}

export function revokeAgentGrant(
  db: SpaceDb,
  principal: SpacePrincipal,
  id: AgentGrantId,
) {
  return changeGrant(db, principal, id, (row) =>
    row.revokedAt === null ? { revokedAt: new Date() } : {},
  );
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
        .select()
        .from(agentGrantEvents)
        .where(
          and(
            eq(agentGrantEvents.spaceId, principal.spaceId),
            eq(agentGrantEvents.grantId, input.id),
          ),
        )
        .orderBy(desc(agentGrantEvents.occurredAt), desc(agentGrantEvents.id))
        .limit(input.limit),
  );
  return rows.map((row) => ({
    ...row,
    occurredAt: row.occurredAt.toISOString(),
  }));
}
