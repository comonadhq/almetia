import {
  type AlmetiaDb,
  type SpaceDb,
  removalRequests,
  withSpaceTransaction,
} from "@almetia/db";
import {
  type ApplyRemovalInput,
  type AgentRequestStatus,
  AgentRequestStatusSchema,
  AgentRequestsSchema,
  PausedSubjectsSchema,
  type ProposeRemovalInput,
  type ResolveAgentRequestInput,
  type RemovalAction,
  RemovalActionSchema,
  type RemovalConfirmSyncOp,
  type RemovalImpact,
  RemovalImpactSchema,
  type RemovalPreview,
  type RemovalReceipt,
  decideRemoval,
  removalMaterial,
  sameRemovalAction,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type SpacePrincipal,
  sessionClaimsForPrincipal,
  sha256Hex,
} from "../auth/jwks";
import {
  deleteDocumentConvertingHighlights,
  deleteHighlightById,
} from "./brain";
import { retireLearning } from "./learning";
import { deleteNoteById } from "./notes";

function ownerSession(actor: SpacePrincipal) {
  if (actor.kind !== "jwt" || actor.grantId !== undefined)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Open Almetia to review this change.",
    });
  return sessionClaimsForPrincipal(actor);
}

function conflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message:
      "The selection changed or expired. Review the current impact before confirming.",
  });
}

function counts({ highlightCount, cardCount, enrolmentCount }: RemovalImpact) {
  return { highlightCount, cardCount, enrolmentCount };
}

function targetIds(action: RemovalAction) {
  const target = action.kind === "end_learning" ? action.subject : action;
  return {
    doc: "documentId" in target ? target.documentId : null,
    passage: "highlightId" in target ? target.highlightId : null,
    note: "noteId" in target ? target.noteId : null,
  };
}

const TargetRow = z.object({ id: z.uuid(), title: z.string() });
async function inspectRemoval(
  tx: AlmetiaDb,
  spaceId: string,
  action: RemovalAction,
  lock: boolean,
) {
  const { doc, passage, note } = targetIds(action);
  if (passage && lock) {
    await tx.execute(sql`select d.id from public.documents d
     join public.highlights h on h.space_id=d.space_id and h.document_id=d.id
     where h.id=${passage} and h.space_id=${spaceId} and h.deleted_at is null for share of d`);
  }
  const clause = lock ? sql`for update` : sql`for share`;
  const [row] = doc
    ? await tx.execute(sql`
   select id,title from public.documents where id=${doc} and space_id=${spaceId} and deleted_at is null ${clause}`)
    : passage
      ? await tx.execute(sql`
   select id,text as title from public.highlights where id=${passage} and space_id=${spaceId} and deleted_at is null ${clause}`)
      : await tx.execute(sql`
   select id,title from public.notes where id=${note} and space_id=${spaceId} and deleted_at is null ${clause}`);
  if (!row) return null;
  const { title } = TargetRow.parse(row);
  const passages = doc
    ? z
        .array(z.object({ id: z.uuid() }))
        .parse(
          await tx.execute(sql`
   select id from public.highlights where document_id=${doc} and space_id=${spaceId} and deleted_at is null order by id ${clause}`),
        )
        .map((h) => h.id)
    : passage
      ? [passage]
      : [];
  if (lock) {
    if (doc) {
      await tx.execute(sql`select id from public.document_snapshots
        where space_id=${spaceId} and document_id=${doc} and deleted_at is null order by id for update`);
    }
    const match = sql`space_id=${spaceId} and (note_id=${note}::uuid or highlight_id=any(${sql.param(passages)}::uuid[]))`;
    await tx.execute(
      sql`select id from public.pending_agent_reviews where ${match} and status='pending' order by id for update`,
    );
    await tx.execute(
      sql`select id from public.recall_cards where ${match} and deleted_at is null order by id for update`,
    );
    await tx.execute(
      sql`select id from public.learning_enrolments where ${match} and deleted_at is null order by id for update`,
    );
    if (action.kind !== "end_learning") {
      await tx.execute(sql`select id from public.project_items where space_id=${spaceId} and deleted_at is null and
      (document_id=${doc}::uuid or note_id=${note}::uuid or highlight_id=any(${sql.param(passages)}::uuid[])) order by id for update`);
      await tx.execute(
        sql`select space_id from public.daily_quotes where ${match} for update`,
      );
      const ids = sql.param([
        ...(doc ? [doc] : []),
        ...(note ? [note] : []),
        ...passages,
      ]);
      await tx.execute(sql`select id from public.knowledge_links where space_id=${spaceId} and deleted_at is null and
      (from_id=any(${ids}::uuid[]) or to_id=any(${ids}::uuid[])) order by id for update`);
    }
  }
  const [facts] = await tx.execute(
    sql`select util.removal_impact(${spaceId}::uuid,${JSON.stringify(action)}::jsonb) as impact`,
  );
  const impact = RemovalImpactSchema.parse(facts?.impact);
  if (
    action.kind === "end_learning" &&
    !impact.enrolmentCount &&
    !impact.cardCount
  )
    return null;
  return { title, impact, passages };
}

type Inspection = NonNullable<Awaited<ReturnType<typeof inspectRemoval>>>;

function previewKey(
  spaceId: string,
  action: RemovalAction,
  impact: RemovalImpact,
  expiresAt: string,
) {
  return sha256Hex(
    JSON.stringify([expiresAt, removalMaterial(spaceId, action, impact.rows)]),
  );
}

export function previewRemoval(
  db: SpaceDb,
  actor: SpacePrincipal,
  action: RemovalAction,
): Promise<RemovalPreview> {
  const { spaceId } = actor;
  return withSpaceTransaction(db, ownerSession(actor), async (tx) => {
    const result = await inspectRemoval(tx, spaceId, action, false);
    if (!result)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "This item is no longer available.",
      });
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    return {
      action,
      ...counts(result.impact),
      title: result.title,
      expiresAt,
      previewKey: previewKey(spaceId, action, result.impact, expiresAt),
    };
  });
}

async function applyRemoval(
  tx: AlmetiaDb,
  spaceId: string,
  action: RemovalAction,
  current: Inspection,
  now: Date,
) {
  switch (action.kind) {
    case "end_learning": {
      const removed = await retireLearning(tx, spaceId, action.subject, now);
      if (
        removed.cardCount !== current.impact.cardCount ||
        removed.enrolmentCount !== current.impact.enrolmentCount
      )
        conflict();
      return;
    }
    case "delete_document": {
      if (action.includeHighlights) {
        for (const id of current.passages) {
          if (!(await deleteHighlightById(tx, spaceId, id))) conflict();
        }
      }
      const deleted = await deleteDocumentConvertingHighlights(
        tx,
        spaceId,
        action.documentId,
      );
      if (
        !deleted ||
        deleted.convertedHighlightCount !==
          (action.includeHighlights ? 0 : current.impact.highlightCount)
      )
        conflict();
      return;
    }
    case "delete_highlight":
      if (!(await deleteHighlightById(tx, spaceId, action.highlightId)))
        conflict();
      return;
    case "delete_note":
      if ((await deleteNoteById(tx, spaceId, action.noteId)).kind !== "ok")
        conflict();
      return;
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export async function applyOfflineRemoval(
  tx: AlmetiaDb,
  { spaceId, action, basis }: RemovalConfirmSyncOp,
) {
  const current = await inspectRemoval(tx, spaceId, action, true);
  if (!current) return null;
  const now = new Date();
  if (basis.kind === "preview") {
    if (
      decideRemoval({
        authorized: true,
        now: now.getTime(),
        expiresAt: Date.parse(basis.expiresAt),
        expectedKey: basis.previewKey,
        actualKey: previewKey(spaceId, action, current.impact, basis.expiresAt),
      }) !== "apply"
    )
      return null;
  } else {
    const versions = basis.rows.map((row) => {
      const base = [row.kind, row.id, row.syncSeq].join(":");
      if (row.kind !== "highlight") return base;
      return [
        base,
        row.documentId ?? "-",
        ...(row.convertedFromDocumentId ? [row.convertedFromDocumentId] : []),
      ].join(":");
    });
    if (sha256Hex(versions.sort().join(",")) !== current.impact.rows[0])
      return null;
  }
  await applyRemoval(tx, spaceId, action, current, now);
  const { doc, passage, note } = targetIds(action);
  return {
    entityId: doc ?? passage ?? note,
    serverRecord: {
      action,
      spaceId,
      appliedAt: now.toISOString(),
      ...counts(current.impact),
    },
  };
}

async function lockOperation(
  tx: AlmetiaDb,
  spaceId: string,
  operationId: string,
  grantId?: string,
) {
  const key = JSON.stringify(["removal", spaceId, grantId, operationId]);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`,
  );
}

export function confirmRemoval(
  db: SpaceDb,
  actor: SpacePrincipal,
  input: ApplyRemovalInput,
): Promise<RemovalReceipt> {
  const { spaceId } = actor;
  const { action, operationId, expiresAt } = input;
  return withSpaceTransaction(db, ownerSession(actor), async (tx) => {
    await lockOperation(tx, spaceId, operationId);
    const [receipt] = await tx
      .select()
      .from(removalRequests)
      .where(
        and(
          eq(removalRequests.spaceId, spaceId),
          isNull(removalRequests.grantId),
          eq(removalRequests.operationId, operationId),
        ),
      )
      .limit(1);
    if (receipt) {
      if (
        !sameRemovalAction(action, receipt.action) ||
        receipt.previewKey !== input.previewKey ||
        receipt.expiresAt.toISOString() !== expiresAt ||
        !receipt.decidedAt
      )
        conflict();
      return {
        action,
        operationId,
        appliedAt: receipt.decidedAt.toISOString(),
        ...counts(RemovalImpactSchema.parse(receipt.impact)),
      };
    }
    const current = await inspectRemoval(tx, spaceId, action, true);
    const now = new Date();
    if (
      !current ||
      decideRemoval({
        authorized: true,
        now: now.getTime(),
        expiresAt: Date.parse(expiresAt),
        expectedKey: input.previewKey,
        actualKey: previewKey(spaceId, action, current.impact, expiresAt),
      }) !== "apply"
    )
      conflict();
    await applyRemoval(tx, spaceId, action, current, now);
    await tx.insert(removalRequests).values({
      spaceId,
      operationId,
      action,
      impact: current.impact,
      previewKey: input.previewKey,
      status: "approved",
      decidedAt: now,
      createdAt: now,
      expiresAt: new Date(expiresAt),
    });
    return {
      action,
      operationId,
      appliedAt: now.toISOString(),
      ...counts(current.impact),
    };
  });
}

function requestStatus(row: {
  id: string;
  status: string;
  expiresAt: Date;
}): AgentRequestStatus {
  return AgentRequestStatusSchema.parse({
    id: row.id,
    status:
      row.status === "pending" && row.expiresAt.getTime() <= Date.now()
        ? "expired"
        : row.status,
    expiresAt: row.expiresAt.toISOString(),
  });
}

function denied(): never {
  throw new TRPCError({
    code: "FORBIDDEN",
    message: "This request is outside the connection's access.",
  });
}

export async function proposeRemoval(
  db: SpaceDb,
  actor: SpacePrincipal,
  input: ProposeRemovalInput,
) {
  const { grantId, tokenId, spaceId } = actor;
  if (!grantId || !tokenId) return denied();
  const { operationId, action } = input;
  try {
    return await withSpaceTransaction(
      db,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        await lockOperation(tx, spaceId, operationId, grantId);
        const [prior] = await tx
          .select({
            id: removalRequests.id,
            action: removalRequests.action,
            status: removalRequests.status,
            expiresAt: removalRequests.expiresAt,
          })
          .from(removalRequests)
          .where(
            and(
              eq(removalRequests.spaceId, spaceId),
              eq(removalRequests.grantId, grantId),
              eq(removalRequests.operationId, operationId),
            ),
          );
        if (prior) {
          if (!sameRemovalAction(action, prior.action)) conflict();
          return requestStatus(prior);
        }
        const [row] = await tx.execute(sql`
      insert into public.removal_requests(space_id,grant_id,token_id,operation_id,action)
      values(${spaceId},${grantId},${tokenId},${operationId},${JSON.stringify(action)}::jsonb)
      returning id,status,expires_at as "expiresAt"`);
        return requestStatus(
          z
            .object({
              id: z.uuid(),
              status: z.string(),
              expiresAt: z.coerce.date(),
            })
            .parse(row),
        );
      },
    );
  } catch (error) {
    if (
      z
        .object({ cause: z.object({ code: z.literal("42501") }) })
        .safeParse(error).success
    )
      return denied();
    throw error;
  }
}

export function listAgentRequests(db: SpaceDb, actor: SpacePrincipal) {
  const { spaceId } = actor;
  return withSpaceTransaction(db, ownerSession(actor), async (tx) => {
    const requests = await tx.execute(sql`
   select r.id,r.action,g.label as "clientName",coalesce(d.title,n.title,h.text,'No longer available') as title,
     (r.impact->>'highlightCount')::int as "highlightCount",(r.impact->>'cardCount')::int as "cardCount",
     (r.impact->>'enrolmentCount')::int as "enrolmentCount",
     case when r.status<>'pending' then r.status when r.expires_at<=now() then 'expired'
       when g.revoked_at is not null or g.expires_at<=now() then 'revoked' else 'pending' end as status,
     to_char(r.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
     to_char(r.expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "expiresAt"
    from public.removal_requests r join public.agent_grants g on g.id=r.grant_id and g.space_id=r.space_id
    left join public.documents d on d.id=(r.action->>'documentId')::uuid and d.space_id=r.space_id and d.deleted_at is null
    left join public.notes n on n.id=(coalesce(r.action->'subject',r.action)->>'noteId')::uuid and n.space_id=r.space_id and n.deleted_at is null
    left join public.highlights h on h.id=(coalesce(r.action->'subject',r.action)->>'highlightId')::uuid and h.space_id=r.space_id and h.deleted_at is null
    where r.space_id=${spaceId} and (r.status='pending' or r.decided_at>now()-interval '7 days')
    order by (r.status='pending' and r.expires_at>now() and g.revoked_at is null) desc,r.created_at desc,r.id
    limit 100`);
    return AgentRequestsSchema.parse({ requests });
  });
}

export async function resolveAgentRequest(
  db: SpaceDb,
  actor: SpacePrincipal,
  input: ResolveAgentRequestInput,
) {
  const { spaceId } = actor;
  return withSpaceTransaction(db, ownerSession(actor), async (tx) => {
    await lockOperation(tx, spaceId, input.id, "decision");
    const [stored] = await tx
      .select()
      .from(removalRequests)
      .where(
        and(
          eq(removalRequests.id, input.id),
          eq(removalRequests.spaceId, spaceId),
        ),
      )
      .limit(1);
    if (!stored?.grantId)
      throw new TRPCError({ code: "NOT_FOUND", message: "Request not found." });
    if (stored.status !== "pending") return requestStatus(stored);
    const action = RemovalActionSchema.parse(stored.action);
    const original = RemovalImpactSchema.parse(stored.impact);
    let status: AgentRequestStatus["status"];
    if (stored.expiresAt.getTime() <= Date.now()) status = "expired";
    else if (input.decision === "decline") status = "declined";
    else {
      const current = await inspectRemoval(tx, spaceId, action, true);
      const [access] = await tx.execute(
        sql`select util.check_removal_access(${stored.id}) as live`,
      );
      const now = new Date();
      const decision = decideRemoval({
        expectedKey: removalMaterial(spaceId, action, original.rows),
        actualKey: current
          ? removalMaterial(spaceId, action, current.impact.rows)
          : "",
        now: now.getTime(),
        expiresAt: stored.expiresAt.getTime(),
        authorized: access?.live === true,
      });
      if (decision === "apply") {
        if (!current) conflict();
        await applyRemoval(tx, spaceId, action, current, now);
        status = "approved";
      } else status = decision;
    }
    const [result] = await tx
      .update(removalRequests)
      .set({ status, decidedAt: new Date() })
      .where(
        and(
          eq(removalRequests.spaceId, spaceId),
          eq(removalRequests.id, stored.id),
          eq(removalRequests.status, "pending"),
        ),
      )
      .returning();
    if (!result) conflict();
    return requestStatus(result);
  });
}

export function listPausedSubjects(db: SpaceDb, actor: SpacePrincipal) {
  return withSpaceTransaction(db, ownerSession(actor), async (tx) => {
    const subjects = await tx.execute(sql`
    select e.id as "enrolmentId",coalesce(h.text,n.title) as title,
     nullif(concat_ws(' · ',coalesce(d.title,h.attributed_work),coalesce(d.author,h.attributed_to)),'') as source,
     case when e.highlight_id is not null then jsonb_build_object('kind','highlight','highlightId',e.highlight_id)
       else jsonb_build_object('kind','note','noteId',e.note_id) end as subject,
     (select count(*)::int from public.recall_cards c where c.space_id=e.space_id and c.deleted_at is null
       and (c.highlight_id=e.highlight_id or c.note_id=e.note_id)) as "cardCount"
    from public.learning_enrolments e
    left join public.highlights h on h.space_id=e.space_id and h.id=e.highlight_id and h.deleted_at is null
    left join public.documents d on d.space_id=h.space_id and d.id=h.document_id and d.deleted_at is null
    left join public.notes n on n.space_id=e.space_id and n.id=e.note_id and n.deleted_at is null
    where e.space_id=${actor.spaceId} and e.deleted_at is null and e.status='paused' and (h.id is not null or n.id is not null)
    order by e.updated_at desc,e.id`);
    return PausedSubjectsSchema.parse({ subjects });
  });
}
