import {
  type AlmetiaDb,
  type SpaceDb,
  removalRequests,
  withSpaceTransaction,
} from "@almetia/db";
import {
  type ApplyRemovalInput,
  type RemovalAction,
  RemovalActionSchema,
  type RemovalImpact,
  RemovalImpactSchema,
  type RemovalPreview,
  type RemovalReceipt,
  decideRemoval,
  removalMaterial,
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

function sameAction(action: RemovalAction, stored: unknown) {
  return (
    JSON.stringify(RemovalActionSchema.parse(action)) ===
    JSON.stringify(RemovalActionSchema.parse(stored))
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
        !sameAction(action, receipt.action) ||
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
