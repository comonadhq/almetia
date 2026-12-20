import { createHash, randomUUID } from "node:crypto";
import {
  type AlmetiaDb,
  type CaptureEventsRow,
  captureEvents,
  captureUploads,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  highlights,
  notes,
  projectItems,
  projects,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  chunkAndEmbedSnapshot,
  type EmbedTextsFn,
  embedDocumentTitleCandidates,
  replaceDocumentSnapshotChunks,
  titleEmbeddingFor,
} from "@almetia/domain-ingestion";
import { dispatchJob, type JobTransport } from "@almetia/jobs";
import { runPlainEffect } from "@almetia/runtime";
import {
  type AgentCaptureReceipt,
  AgentCaptureReceiptSchema,
  buildImageDocumentSnapshotMarkdown,
  type CaptureCreateInput,
  type CaptureEventDetail,
  type CaptureEventState,
  CaptureEventStateSchema,
  type CaptureEventSummary,
  CaptureIdInputSchema,
  type CaptureListInput,
  type CaptureProvider,
  CaptureProviderSchema,
  canonicalizeCaptureValue,
  DEFAULT_CAPTURE_LEASE_SECONDS,
  DEFAULT_CAPTURE_MAX_RETRIES,
  deriveImageDocumentTitle,
  FetchStatusSchema,
  type HighlightAnchor,
  HighlightAnchorSchema,
  type HighlightProvenance,
  HighlightProvenanceSchema,
  type ImageCaptureInput,
  type ImageCaptureResult,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  type PageCaptureInput,
  type PageCaptureResult,
} from "@almetia/schemas";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  effectivePrincipalScopes,
  sessionClaimsForPrincipal,
  type SpacePrincipal,
} from "../auth/jwks";
import { embedBatchTexts } from "./brain";
import { resolveVisibleCitations } from "./citations";
import {
  CANONICAL_URL_DOCUMENT_FIELDS,
  type CanonicalUrlDocumentRow,
  tryCanonicalizeUrl,
} from "./ingestion";

export interface CaptureActor extends Pick<
  SpacePrincipal,
  "grantId" | "tokenId"
> {
  readonly userId: string;
  readonly spaceId: string;
}

export type CaptureRecordOutcome =
  | {
      readonly kind: "claimed";
      readonly event: CaptureEventDetail;
      readonly claimToken: string;
      readonly destinationProjectId: string | null;
      readonly resolvedToInbox: boolean;
    }
  | {
      readonly kind: "existing";
      readonly event: CaptureEventDetail;
    }
  | {
      readonly kind: "payload_conflict";
      readonly event: CaptureEventDetail;
      readonly message: string;
    }
  | {
      readonly kind: "project_not_found";
      readonly event: CaptureEventDetail;
      readonly message: string;
    };

export type CaptureCompleteInput = {
  readonly eventId: string;
  readonly claimToken: string;
  readonly resultDocumentId?: string | null;
  readonly resultHighlightId?: string | null;
  readonly resultNoteId?: string | null;
  readonly resultSummary?: Readonly<Record<string, unknown>> | null;
  readonly resolvedToInbox?: boolean;
  readonly clearDestinationProject?: boolean;
};

export type CaptureTransitionInput =
  | ({ readonly kind: "complete" } & CaptureCompleteInput)
  | {
      readonly kind: "fail";
      readonly eventId: string;
      readonly claimToken: string;
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly resolvedToInbox?: boolean;
      readonly clearDestinationProject?: boolean;
    };

export type FencedCaptureMutationResult<
  TCompleted,
  TNotCompleted = TCompleted,
> =
  | {
      readonly complete: true;
      readonly value: TCompleted;
      readonly resultDocumentId?: string | null;
      readonly resultHighlightId?: string | null;
      readonly resultNoteId?: string | null;
      readonly resultSummary?: Readonly<Record<string, unknown>> | null;
      readonly resolvedToInbox?: boolean;
      readonly clearDestinationProject?: boolean;
    }
  | { readonly complete: false; readonly value: TNotCompleted };

export type FencedCaptureMutationOutcome<
  TCompleted,
  TNotCompleted = TCompleted,
> =
  | {
      readonly kind: "completed";
      readonly value: TCompleted;
      readonly event: CaptureEventDetail;
    }
  | { readonly kind: "not_completed"; readonly value: TNotCompleted }
  | { readonly kind: "fenced_out" };

export type FencedCaptureLinkResult<TLinked, TNotLinked = TLinked> =
  | {
      readonly link: true;
      readonly reconcileDocument?: boolean;
      readonly value: TLinked;
      readonly resultDocumentId: string;
      readonly resolvedToInbox?: boolean;
      readonly clearDestinationProject?: boolean;
      readonly leaseSeconds?: number;
    }
  | {
      readonly link: false;
      readonly value: TNotLinked;
      readonly rollback?: boolean;
    };

export type FencedCaptureLinkOutcome<TLinked, TNotLinked = TLinked> =
  | {
      readonly kind: "linked";
      readonly value: TLinked;
      readonly event: CaptureEventDetail;
    }
  | { readonly kind: "not_linked"; readonly value: TNotLinked }
  | { readonly kind: "fenced_out" };

class CaptureClaimFencedError extends Error {
  constructor() {
    super("Capture Event claim is no longer active");
    this.name = "CaptureClaimFencedError";
  }
}

class CaptureRollbackValueError<T> extends Error {
  readonly value: T;

  constructor(value: T) {
    super("Capture transaction rolled back without linking");
    this.name = "CaptureRollbackValueError";
    this.value = value;
  }
}

export type CaptureTransitionOutcome =
  | { readonly kind: "updated"; readonly event: CaptureEventDetail }
  | { readonly kind: "fenced_out" };

export type CaptureRetryOutcome =
  | {
      readonly kind: "ok";
      readonly event: CaptureEventDetail;
      readonly jobQueued: boolean;
    }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly code:
        "capture_terminal" | "retry_limit_reached" | "capture_in_progress";
      readonly message: string;
    };

export type CaptureDiscardOutcome =
  | { readonly kind: "ok"; readonly event: CaptureEventDetail }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

const SqlCaptureRowSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  provider: CaptureProviderSchema,
  idempotency_key: z.string(),
  payload_digest: z.string(),
  state: CaptureEventStateSchema,
  payload: z.record(z.string(), z.unknown()).nullable(),
  payload_purged_at: z.string().nullable(),
  upload_id: z.string().nullable(),
  destination_project_id: z.string().nullable(),
  fallback_to_inbox: z.boolean(),
  resolved_to_inbox: z.boolean(),
  result_document_id: z.string().nullable(),
  result_highlight_id: z.string().nullable(),
  result_note_id: z.string().nullable(),
  result_summary: z.record(z.string(), z.unknown()).nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  retry_count: z.coerce.number().int().nonnegative(),
  claim_token: z.string().nullable(),
  lease_expires_at: z.string().nullable(),
  sync_seq: z.coerce.number().int().nonnegative(),
  sync_xid: z.coerce.number().int().nonnegative(),
  created_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullable(),
});

type SqlCaptureRow = z.infer<typeof SqlCaptureRowSchema>;

const SQL_CAPTURE_COLUMNS = sql`
  id::text as id,
  space_id::text as space_id,
  provider,
  idempotency_key,
  payload_digest,
  state,
  payload,
  to_char(payload_purged_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as payload_purged_at,
  upload_id::text as upload_id,
  destination_project_id::text as destination_project_id,
  fallback_to_inbox,
  resolved_to_inbox,
  result_document_id::text as result_document_id,
  result_highlight_id::text as result_highlight_id,
  result_note_id::text as result_note_id,
  result_summary,
  error_code,
  error_message,
  retry_count,
  claim_token::text as claim_token,
  to_char(lease_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as lease_expires_at,
  sync_seq,
  sync_xid,
  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
  to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
  to_char(completed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as completed_at
`;

function sqlRowToDetail(row: SqlCaptureRow): CaptureEventDetail {
  return {
    id: row.id,
    spaceId: row.space_id,
    provider: row.provider,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    destinationProjectId: row.destination_project_id,
    fallbackToInbox: row.fallback_to_inbox,
    resolvedToInbox: row.resolved_to_inbox,
    resultDocumentId: row.result_document_id,
    resultHighlightId: row.result_highlight_id,
    resultNoteId: row.result_note_id,
    uploadId: row.upload_id,
    resultSummary: row.result_summary,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    retryCount: row.retry_count,
    payloadPurgedAt: row.payload_purged_at,
    syncSeq: row.sync_seq,
    syncXid: row.sync_xid,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    payload: row.payload,
    leaseExpiresAt: row.lease_expires_at,
  };
}

const CAPTURE_RECEIPT_COLUMNS = {
  id: captureEvents.id,
  provider: captureEvents.provider,
  state: captureEvents.state,
  destinationProjectId: captureEvents.destinationProjectId,
  resolvedToInbox: captureEvents.resolvedToInbox,
  resultDocumentId: captureEvents.resultDocumentId,
  resultHighlightId: captureEvents.resultHighlightId,
  resultNoteId: captureEvents.resultNoteId,
  errorCode: captureEvents.errorCode,
  retryCount: captureEvents.retryCount,
  createdAt: captureEvents.createdAt,
  updatedAt: captureEvents.updatedAt,
  completedAt: captureEvents.completedAt,
};

const CAPTURE_SUMMARY_COLUMNS = {
  ...CAPTURE_RECEIPT_COLUMNS,
  spaceId: captureEvents.spaceId,
  idempotencyKey: captureEvents.idempotencyKey,
  fallbackToInbox: captureEvents.fallbackToInbox,
  uploadId: captureEvents.uploadId,
  resultSummary: captureEvents.resultSummary,
  errorMessage: captureEvents.errorMessage,
  payloadPurgedAt: captureEvents.payloadPurgedAt,
  syncSeq: captureEvents.syncSeq,
  syncXid: captureEvents.syncXid,
};

type CaptureSummaryRow = Pick<
  CaptureEventsRow,
  keyof typeof CAPTURE_SUMMARY_COLUMNS
>;

function drizzleRowToSummary(row: CaptureSummaryRow): CaptureEventSummary {
  const provider = CaptureProviderSchema.parse(row.provider);
  const state = CaptureEventStateSchema.parse(row.state);
  return {
    id: row.id,
    spaceId: row.spaceId,
    provider,
    idempotencyKey: row.idempotencyKey,
    state,
    destinationProjectId: row.destinationProjectId,
    fallbackToInbox: row.fallbackToInbox,
    resolvedToInbox: row.resolvedToInbox,
    resultDocumentId: row.resultDocumentId,
    resultHighlightId: row.resultHighlightId,
    resultNoteId: row.resultNoteId,
    uploadId: row.uploadId,
    resultSummary: row.resultSummary,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    retryCount: row.retryCount,
    payloadPurgedAt: row.payloadPurgedAt?.toISOString() ?? null,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

function drizzleRowToDetail(row: CaptureEventsRow): CaptureEventDetail {
  return {
    ...drizzleRowToSummary(row),
    payload: row.payload,
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
  };
}

export function computeCapturePayloadDigest(
  payload: Readonly<Record<string, unknown>>,
): string {
  return createHash("sha256")
    .update(canonicalizeCaptureValue(payload), "utf8")
    .digest("hex");
}

export function deriveCaptureIdempotencyKey(
  provider: CaptureProvider,
  payload: Readonly<Record<string, unknown>>,
  explicitKey?: string,
): string {
  if (explicitKey !== undefined && explicitKey.trim().length > 0) {
    return explicitKey.trim().slice(0, 256);
  }
  const digest = computeCapturePayloadDigest(payload).slice(0, 40);
  return `auto:${provider}:${digest}`;
}

async function resolveProjectForCapture(
  tx: AlmetiaDb,
  spaceId: string,
  requestedProjectId: string | null | undefined,
): Promise<
  | { readonly status: "none" }
  | { readonly status: "valid"; readonly projectId: string }
  | { readonly status: "missing" }
> {
  if (requestedProjectId === undefined || requestedProjectId === null) {
    return { status: "none" };
  }
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, requestedProjectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  if (rows[0] !== undefined) {
    return { status: "valid", projectId: rows[0].id };
  }
  return { status: "missing" };
}

export async function recordCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: CaptureCreateInput,
  options?: {
    readonly leaseSeconds?: number;
    readonly claimToken?: string;
  },
): Promise<CaptureRecordOutcome> {
  const leaseSeconds = options?.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const claimToken = options?.claimToken ?? randomUUID();
  const fallbackToInbox = input.fallbackToInbox ?? true;
  const payloadDigest = computeCapturePayloadDigest(input.payload);
  const idempotencyKey = deriveCaptureIdempotencyKey(
    input.provider,
    input.payload,
    input.idempotencyKey,
  );

  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const projectCheck = await resolveProjectForCapture(
        tx,
        actor.spaceId,
        input.destinationProjectId,
      );
      const storedProjectId =
        projectCheck.status === "valid" ? projectCheck.projectId : null;
      const missingProject = projectCheck.status === "missing";
      const resolvedToInbox = missingProject && fallbackToInbox;

      const rawInserted = await tx.execute(sql`
        insert into public.capture_events (
          space_id,
          provider,
          idempotency_key,
          payload_digest,
          payload,
          upload_id,
          destination_project_id,
          fallback_to_inbox
        ) values (
          ${actor.spaceId}::uuid,
          ${input.provider}::text,
          ${idempotencyKey}::text,
          ${payloadDigest}::text,
          ${JSON.stringify(input.payload)}::jsonb,
          ${input.uploadId ?? null}::uuid,
          ${storedProjectId}::uuid,
          ${fallbackToInbox}::boolean
        )
        on conflict (space_id, provider, idempotency_key) do nothing
        returning ${SQL_CAPTURE_COLUMNS}
      `);
      const insertedRows = z
        .array(SqlCaptureRowSchema)
        .parse(Array.from(rawInserted));

      let targetRow: SqlCaptureRow | undefined = insertedRows[0];
      const insertedFresh = targetRow !== undefined;

      if (targetRow === undefined) {
        const rawExisting = await tx.execute(sql`
          select ${SQL_CAPTURE_COLUMNS}
          from public.capture_events
          where space_id = ${actor.spaceId}::uuid
            and provider = ${input.provider}::text
            and idempotency_key = ${idempotencyKey}::text
          limit 1
        `);
        const existingRows = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawExisting));
        targetRow = existingRows[0];
      }

      if (targetRow === undefined) {
        throw new Error("Capture event insert conflict did not resolve row");
      }

      if (!insertedFresh) {
        if (targetRow.payload_digest !== payloadDigest) {
          return {
            kind: "payload_conflict",
            event: sqlRowToDetail(targetRow),
            message:
              "Idempotency key was already used with a different capture payload",
          };
        }
        const leaseExpired =
          targetRow.state === "processing" &&
          targetRow.lease_expires_at !== null &&
          Date.parse(targetRow.lease_expires_at) < Date.now();
        if (targetRow.state !== "received" && !leaseExpired) {
          return {
            kind: "existing",
            event: sqlRowToDetail(targetRow),
          };
        }
      }

      const rawClaimed = await tx.execute(sql`
        select ${SQL_CAPTURE_COLUMNS}
        from public.begin_capture_processing(
          ${actor.spaceId}::uuid,
          ${targetRow.id}::uuid,
          ${claimToken}::uuid,
          ${leaseSeconds}::integer
        )
      `);
      const claimedRows = z
        .array(SqlCaptureRowSchema)
        .parse(Array.from(rawClaimed));
      const claimed = claimedRows[0];

      if (claimed === undefined) {
        const latest = await getCaptureEvent(tx, actor.spaceId, targetRow.id);
        return {
          kind: "existing",
          event: latest ?? sqlRowToDetail(targetRow),
        };
      }

      if (missingProject && !fallbackToInbox) {
        const rawFailed = await tx.execute(sql`
          select ${SQL_CAPTURE_COLUMNS}
          from public.fail_capture_event(
            ${actor.spaceId}::uuid,
            ${claimed.id}::uuid,
            ${claimToken}::uuid,
            ${"project_not_found"}::text,
            ${"Destination Project not found or deleted"}::text,
            ${false}::boolean,
            ${true}::boolean
          )
        `);
        const failedRows = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawFailed));
        const failedRow = failedRows[0] ?? claimed;
        return {
          kind: "project_not_found",
          event: sqlRowToDetail(failedRow),
          message: "Destination Project not found",
        };
      }

      return {
        kind: "claimed",
        event: sqlRowToDetail(claimed),
        claimToken,
        destinationProjectId: storedProjectId,
        resolvedToInbox,
      };
    },
  );
}

export async function linkCaptureEventResultInTx(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly resultDocumentId?: string | null;
    readonly resolvedToInbox?: boolean;
    readonly clearDestinationProject?: boolean;
    readonly leaseSeconds?: number;
  },
): Promise<CaptureTransitionOutcome> {
  const leaseSeconds = input.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const raw = await tx.execute(sql`
    select ${SQL_CAPTURE_COLUMNS}
    from public.link_capture_event_result(
      ${spaceId}::uuid,
      ${input.eventId}::uuid,
      ${input.claimToken}::uuid,
      ${input.resultDocumentId ?? null}::uuid,
      ${input.resolvedToInbox ?? false}::boolean,
      ${input.clearDestinationProject ?? false}::boolean,
      ${leaseSeconds}::integer
    )
  `);
  const rows = z.array(SqlCaptureRowSchema).parse(Array.from(raw));
  if (rows[0] === undefined) {
    return { kind: "fenced_out" };
  }
  return { kind: "updated", event: sqlRowToDetail(rows[0]) };
}

export async function linkCaptureEventAndReconcileDocumentInTx(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly resultDocumentId: string;
    readonly resolvedToInbox?: boolean;
    readonly clearDestinationProject?: boolean;
    readonly leaseSeconds?: number;
  },
): Promise<CaptureTransitionOutcome> {
  const leaseSeconds = input.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const resolvedToInbox = input.resolvedToInbox ?? false;
  const clearDestinationProject = input.clearDestinationProject ?? false;
  const docRows = await tx
    .select({
      fetchStatus: documents.fetchStatus,
      fetchError: documents.fetchError,
    })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, input.resultDocumentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1)
    .for("share");

  const linked = await linkCaptureEventResultInTx(tx, spaceId, {
    eventId: input.eventId,
    claimToken: input.claimToken,
    resultDocumentId: input.resultDocumentId,
    resolvedToInbox,
    clearDestinationProject,
    leaseSeconds,
  });
  if (linked.kind === "fenced_out") {
    return { kind: "fenced_out" };
  }

  const docState = docRows[0];
  if (docState?.fetchStatus === "ready") {
    return completeCaptureEventInTx(tx, spaceId, {
      eventId: input.eventId,
      claimToken: input.claimToken,
      resultDocumentId: input.resultDocumentId,
      resolvedToInbox,
      clearDestinationProject,
    });
  }
  if (docState?.fetchStatus === "failed") {
    const errorMessage = docState.fetchError ?? "Document caching failed";
    const errorCode = errorMessage.split(":")[0]?.trim() || errorMessage;
    const failedRaw = await tx.execute(sql`
      select ${SQL_CAPTURE_COLUMNS}
      from public.fail_capture_event(
        ${spaceId}::uuid,
        ${input.eventId}::uuid,
        ${input.claimToken}::uuid,
        ${errorCode}::text,
        ${errorMessage}::text,
        ${resolvedToInbox}::boolean,
        ${clearDestinationProject}::boolean
      )
    `);
    const failedRows = z
      .array(SqlCaptureRowSchema)
      .parse(Array.from(failedRaw));
    return failedRows[0] === undefined
      ? { kind: "fenced_out" }
      : { kind: "updated", event: sqlRowToDetail(failedRows[0]) };
  }
  return linked;
}

export async function runFencedCaptureLinkMutation<
  TLinked,
  TNotLinked = TLinked,
>(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly mutate: (
      tx: AlmetiaDb,
    ) => Promise<FencedCaptureLinkResult<TLinked, TNotLinked>>;
  },
): Promise<FencedCaptureLinkOutcome<TLinked, TNotLinked>> {
  let rollbackResult: { readonly value: TNotLinked } | undefined;
  try {
    return await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        const outcome = await input.mutate(tx);
        if (!outcome.link) {
          if (outcome.rollback === true) {
            rollbackResult = { value: outcome.value };
            throw new CaptureRollbackValueError(outcome.value);
          }
          return { kind: "not_linked" as const, value: outcome.value };
        }
        const linkParams = {
          eventId: input.eventId,
          claimToken: input.claimToken,
          resultDocumentId: outcome.resultDocumentId,
          ...(outcome.resolvedToInbox !== undefined
            ? { resolvedToInbox: outcome.resolvedToInbox }
            : {}),
          ...(outcome.clearDestinationProject !== undefined
            ? { clearDestinationProject: outcome.clearDestinationProject }
            : {}),
          ...(outcome.leaseSeconds !== undefined
            ? { leaseSeconds: outcome.leaseSeconds }
            : {}),
        };
        const linked =
          outcome.reconcileDocument === true
            ? await linkCaptureEventAndReconcileDocumentInTx(
                tx,
                actor.spaceId,
                linkParams,
              )
            : await linkCaptureEventResultInTx(tx, actor.spaceId, linkParams);
        if (linked.kind === "fenced_out") {
          throw new CaptureClaimFencedError();
        }
        return {
          kind: "linked" as const,
          value: outcome.value,
          event: linked.event,
        };
      },
    );
  } catch (error) {
    if (error instanceof CaptureClaimFencedError) {
      return { kind: "fenced_out" };
    }
    if (
      error instanceof CaptureRollbackValueError &&
      rollbackResult !== undefined
    ) {
      return { kind: "not_linked", value: rollbackResult.value };
    }
    throw error;
  }
}

export async function completeCaptureEventInTx(
  tx: AlmetiaDb,
  spaceId: string,
  input: CaptureCompleteInput,
): Promise<CaptureTransitionOutcome> {
  const resultSummaryJson =
    input.resultSummary !== undefined && input.resultSummary !== null
      ? JSON.stringify(input.resultSummary)
      : null;
  const raw = await tx.execute(sql`
    select ${SQL_CAPTURE_COLUMNS}
    from public.complete_capture_event(
      ${spaceId}::uuid,
      ${input.eventId}::uuid,
      ${input.claimToken}::uuid,
      ${input.resultDocumentId ?? null}::uuid,
      ${input.resultHighlightId ?? null}::uuid,
      ${input.resultNoteId ?? null}::uuid,
      ${input.resolvedToInbox ?? false}::boolean,
      ${input.clearDestinationProject ?? false}::boolean,
      ${resultSummaryJson}::jsonb
    )
  `);
  const rows = z.array(SqlCaptureRowSchema).parse(Array.from(raw));
  if (rows[0] === undefined) {
    return { kind: "fenced_out" };
  }
  return { kind: "updated", event: sqlRowToDetail(rows[0]) };
}

export async function runFencedCaptureMutation<
  TCompleted,
  TNotCompleted = TCompleted,
>(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly mutate: (
      tx: AlmetiaDb,
    ) => Promise<FencedCaptureMutationResult<TCompleted, TNotCompleted>>;
  },
): Promise<FencedCaptureMutationOutcome<TCompleted, TNotCompleted>> {
  try {
    return await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        const outcome = await input.mutate(tx);
        if (!outcome.complete) {
          return { kind: "not_completed" as const, value: outcome.value };
        }
        const completed = await completeCaptureEventInTx(tx, actor.spaceId, {
          eventId: input.eventId,
          claimToken: input.claimToken,
          ...(outcome.resultDocumentId !== undefined
            ? { resultDocumentId: outcome.resultDocumentId }
            : {}),
          ...(outcome.resultHighlightId !== undefined
            ? { resultHighlightId: outcome.resultHighlightId }
            : {}),
          ...(outcome.resultNoteId !== undefined
            ? { resultNoteId: outcome.resultNoteId }
            : {}),
          ...(outcome.resultSummary !== undefined
            ? { resultSummary: outcome.resultSummary }
            : {}),
          ...(outcome.resolvedToInbox !== undefined
            ? { resolvedToInbox: outcome.resolvedToInbox }
            : {}),
          ...(outcome.clearDestinationProject !== undefined
            ? { clearDestinationProject: outcome.clearDestinationProject }
            : {}),
        });
        if (completed.kind === "fenced_out") {
          throw new CaptureClaimFencedError();
        }
        return {
          kind: "completed" as const,
          value: outcome.value,
          event: completed.event,
        };
      },
    );
  } catch (error) {
    if (error instanceof CaptureClaimFencedError) {
      return { kind: "fenced_out" };
    }
    throw error;
  }
}

export async function transitionCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: CaptureTransitionInput,
): Promise<CaptureTransitionOutcome> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      switch (input.kind) {
        case "complete":
          return completeCaptureEventInTx(tx, actor.spaceId, input);
        case "fail": {
          const raw = await tx.execute(sql`
            select ${SQL_CAPTURE_COLUMNS}
            from public.fail_capture_event(
              ${actor.spaceId}::uuid,
              ${input.eventId}::uuid,
              ${input.claimToken}::uuid,
              ${input.errorCode}::text,
              ${input.errorMessage}::text,
              ${input.resolvedToInbox ?? false}::boolean,
              ${input.clearDestinationProject ?? false}::boolean
            )
          `);
          const rows = z.array(SqlCaptureRowSchema).parse(Array.from(raw));
          if (rows[0] === undefined) {
            return { kind: "fenced_out" };
          }
          return { kind: "updated", event: sqlRowToDetail(rows[0]) };
        }
        default: {
          const exhaustive: never = input;
          return exhaustive;
        }
      }
    },
  );
}

function captureFilter(spaceId: string, input: CaptureListInput) {
  const conditions = [eq(captureEvents.spaceId, spaceId)];
  if (input.state !== undefined) {
    if (input.state === "failed" && input.includeExpiredProcessing === true) {
      const recoveryFilter = or(
        eq(captureEvents.state, "failed"),
        and(
          eq(captureEvents.state, "processing"),
          isNotNull(captureEvents.leaseExpiresAt),
          lt(captureEvents.leaseExpiresAt, sql`now()`),
        ),
      );
      if (recoveryFilter !== undefined) {
        conditions.push(recoveryFilter);
      }
    } else {
      conditions.push(eq(captureEvents.state, input.state));
    }
  }
  if (input.provider !== undefined) {
    conditions.push(eq(captureEvents.provider, input.provider));
  }
  return and(...conditions);
}

export async function listCaptureEvents(
  tx: AlmetiaDb,
  spaceId: string,
  input: CaptureListInput,
): Promise<readonly CaptureEventSummary[]> {
  const rows = await tx
    .select(CAPTURE_SUMMARY_COLUMNS)
    .from(captureEvents)
    .where(captureFilter(spaceId, input))
    .orderBy(desc(captureEvents.updatedAt), desc(captureEvents.id))
    .limit(input.limit);

  return rows.map(drizzleRowToSummary);
}

export async function listSpaceCaptureEvents(
  spaceDb: SpaceDb,
  actor: SpacePrincipal,
  input: CaptureListInput,
  portalBaseUrl?: string,
): Promise<readonly CaptureEventSummary[] | readonly AgentCaptureReceipt[]> {
  if (actor.grantId !== undefined) {
    return agentCaptureReceipts(spaceDb, actor, input, portalBaseUrl);
  }
  return withSpaceTransaction(spaceDb, sessionClaimsForPrincipal(actor), (tx) =>
    listCaptureEvents(tx, actor.spaceId, input),
  );
}

export async function getCaptureEvent(
  tx: AlmetiaDb,
  spaceId: string,
  eventId: string,
): Promise<CaptureEventDetail | null> {
  const rows = await tx
    .select()
    .from(captureEvents)
    .where(
      and(eq(captureEvents.spaceId, spaceId), eq(captureEvents.id, eventId)),
    )
    .limit(1);
  if (rows[0] === undefined) {
    return null;
  }
  return drizzleRowToDetail(rows[0]);
}

export async function getSpaceCaptureEvent(
  spaceDb: SpaceDb,
  actor: SpacePrincipal,
  eventId: string,
  portalBaseUrl?: string,
): Promise<CaptureEventDetail | AgentCaptureReceipt | null> {
  if (actor.grantId !== undefined) {
    const [receipt] = await agentCaptureReceipts(
      spaceDb,
      actor,
      { id: eventId },
      portalBaseUrl,
    );
    return receipt ?? null;
  }
  return withSpaceTransaction(spaceDb, sessionClaimsForPrincipal(actor), (tx) =>
    getCaptureEvent(tx, actor.spaceId, eventId),
  );
}

export interface ReclaimedDocumentCapture {
  readonly eventId: string;
  readonly claimToken: string;
  readonly resolvedToInbox: boolean;
}

export async function reclaimFailedCapturesForDocumentInTx(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  leaseSeconds = DEFAULT_CAPTURE_LEASE_SECONDS,
): Promise<readonly ReclaimedDocumentCapture[]> {
  const failedRows = await tx
    .select({
      id: captureEvents.id,
      retryCount: captureEvents.retryCount,
    })
    .from(captureEvents)
    .where(
      and(
        eq(captureEvents.spaceId, spaceId),
        eq(captureEvents.resultDocumentId, documentId),
        eq(captureEvents.state, "failed"),
      ),
    );

  const reclaimed: ReclaimedDocumentCapture[] = [];
  for (const row of failedRows) {
    const claimToken = randomUUID();
    const maxRetries = Math.max(
      DEFAULT_CAPTURE_MAX_RETRIES,
      row.retryCount + 1,
    );
    const raw = await tx.execute(sql`
      select ${SQL_CAPTURE_COLUMNS}
      from public.claim_capture_retry(
        ${spaceId}::uuid,
        ${row.id}::uuid,
        ${claimToken}::uuid,
        ${maxRetries}::integer,
        ${leaseSeconds}::integer
      )
    `);
    const claimed = z.array(SqlCaptureRowSchema).parse(Array.from(raw))[0];
    if (claimed !== undefined) {
      reclaimed.push({
        eventId: claimed.id,
        claimToken,
        resolvedToInbox: claimed.resolved_to_inbox,
      });
    }
  }
  return reclaimed;
}

export async function reclaimFailedCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  eventId: string,
  options?: {
    readonly maxRetries?: number;
    readonly leaseSeconds?: number;
    readonly claimToken?: string;
  },
): Promise<
  | {
      readonly kind: "claimed";
      readonly event: CaptureEventDetail;
      readonly claimToken: string;
    }
  | { readonly kind: "blocked"; readonly event: CaptureEventDetail | null }
> {
  const maxRetries = options?.maxRetries ?? DEFAULT_CAPTURE_MAX_RETRIES;
  const leaseSeconds = options?.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const claimToken = options?.claimToken ?? randomUUID();

  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rawClaimed = await tx.execute(sql`
        select ${SQL_CAPTURE_COLUMNS}
        from public.claim_capture_retry(
          ${actor.spaceId}::uuid,
          ${eventId}::uuid,
          ${claimToken}::uuid,
          ${maxRetries}::integer,
          ${leaseSeconds}::integer
        )
      `);
      const claimedRows = z
        .array(SqlCaptureRowSchema)
        .parse(Array.from(rawClaimed));
      if (claimedRows[0] !== undefined) {
        return {
          kind: "claimed" as const,
          event: sqlRowToDetail(claimedRows[0]),
          claimToken,
        };
      }
      const latest = await getCaptureEvent(tx, actor.spaceId, eventId);
      return { kind: "blocked" as const, event: latest };
    },
  );
}

export async function retryCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  jobTransport: JobTransport,
  eventId: string,
  options?: {
    readonly maxRetries?: number;
    readonly leaseSeconds?: number;
    readonly claimToken?: string;
  },
): Promise<CaptureRetryOutcome> {
  const maxRetries = options?.maxRetries ?? DEFAULT_CAPTURE_MAX_RETRIES;
  const leaseSeconds = options?.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const claimToken = options?.claimToken ?? randomUUID();

  const claimResult = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rawClaimed = await tx.execute(sql`
        select ${SQL_CAPTURE_COLUMNS}
        from public.claim_capture_retry(
          ${actor.spaceId}::uuid,
          ${eventId}::uuid,
          ${claimToken}::uuid,
          ${maxRetries}::integer,
          ${leaseSeconds}::integer
        )
      `);
      const claimedRows = z
        .array(SqlCaptureRowSchema)
        .parse(Array.from(rawClaimed));
      if (claimedRows[0] !== undefined) {
        return {
          kind: "claimed" as const,
          event: sqlRowToDetail(claimedRows[0]),
        };
      }

      const existing = await getCaptureEvent(tx, actor.spaceId, eventId);
      if (existing === null) {
        return { kind: "not_found" as const };
      }
      return { kind: "blocked" as const, existing };
    },
  );

  if (claimResult.kind === "not_found") {
    return { kind: "not_found", message: "Capture Event not found" };
  }

  if (claimResult.kind === "blocked") {
    const state: CaptureEventState = claimResult.existing.state;
    if (state === "completed" || state === "discarded") {
      return {
        kind: "conflict",
        code: "capture_terminal",
        message: `Cannot retry a ${state} Capture Event`,
      };
    }
    if (claimResult.existing.retryCount >= maxRetries) {
      return {
        kind: "conflict",
        code: "retry_limit_reached",
        message: `Capture Event reached the retry limit (${maxRetries})`,
      };
    }
    return {
      kind: "conflict",
      code: "capture_in_progress",
      message: "Capture Event is already processing",
    };
  }

  const dispatched = await runPlainEffect(
    dispatchJob(
      jobTransport,
      "capture.replay",
      {
        spaceId: actor.spaceId,
        captureEventId: eventId,
        claimToken,
      },
      { retryNonce: claimToken },
    ),
  );

  if (dispatched.ok) {
    return {
      kind: "ok",
      event: claimResult.event,
      jobQueued: true,
    };
  }

  const errorMessage = dispatched.message;
  const reverted = await transitionCaptureEvent(spaceDb, actor, {
    kind: "fail",
    eventId,
    claimToken,
    errorCode: "dispatch_failed",
    errorMessage,
    resolvedToInbox: claimResult.event.resolvedToInbox,
  });

  return {
    kind: "ok",
    event: reverted.kind === "updated" ? reverted.event : claimResult.event,
    jobQueued: false,
  };
}

export async function discardCaptureEvent(
  tx: AlmetiaDb,
  spaceId: string,
  eventId: string,
): Promise<CaptureDiscardOutcome> {
  const raw = await tx.execute(sql`
    select ${SQL_CAPTURE_COLUMNS}
    from public.discard_capture_event(
      ${spaceId}::uuid,
      ${eventId}::uuid
    )
  `);
  const rows = z.array(SqlCaptureRowSchema).parse(Array.from(raw));
  if (rows[0] !== undefined) {
    return { kind: "ok", event: sqlRowToDetail(rows[0]) };
  }

  const existing = await getCaptureEvent(tx, spaceId, eventId);
  if (existing === null) {
    return { kind: "not_found", message: "Capture Event not found" };
  }
  return {
    kind: "conflict",
    message: `Cannot discard a ${existing.state} Capture Event`,
  };
}

export async function discardSpaceCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  eventId: string,
): Promise<CaptureDiscardOutcome> {
  return withSpaceTransaction(spaceDb, sessionClaimsForPrincipal(actor), (tx) =>
    discardCaptureEvent(tx, actor.spaceId, eventId),
  );
}

export async function discardClaimedSpaceCaptureEvent(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  eventId: string,
  claimToken: string,
): Promise<CaptureDiscardOutcome> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const raw = await tx.execute(sql`
        select ${SQL_CAPTURE_COLUMNS}
        from public.discard_claimed_capture_event(
          ${actor.spaceId}::uuid,
          ${eventId}::uuid,
          ${claimToken}::uuid
        )
      `);
      const rows = z.array(SqlCaptureRowSchema).parse(Array.from(raw));
      if (rows[0] !== undefined) {
        return { kind: "ok", event: sqlRowToDetail(rows[0]) };
      }
      const existing = await getCaptureEvent(tx, actor.spaceId, eventId);
      if (existing === null) {
        return { kind: "not_found", message: "Capture Event not found" };
      }
      return {
        kind: "conflict",
        message: "Capture Event claim token is no longer active",
      };
    },
  );
}

export interface CapturedNoteRecord {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export async function getCapturedNoteById(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  noteId: string,
): Promise<CapturedNoteRecord | null> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rows = await tx
        .select({
          id: notes.id,
          title: notes.title,
          slug: notes.slug,
          bodyMarkdown: notes.bodyMarkdown,
          createdAt: notes.createdAt,
          updatedAt: notes.updatedAt,
        })
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, actor.spaceId),
            eq(notes.id, noteId),
            isNull(notes.deletedAt),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      return {
        id: row.id,
        title: row.title,
        slug: row.slug,
        bodyMarkdown: row.bodyMarkdown,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  );
}

export interface CapturedHighlightRecord {
  readonly id: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly provenance: HighlightProvenance | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly anchor: HighlightAnchor | null;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly createdAt: string;
}

export async function getCapturedHighlightById(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  highlightId: string,
): Promise<CapturedHighlightRecord | null> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rows = await tx
        .select()
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, actor.spaceId),
            eq(highlights.id, highlightId),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      const parsedProvenance = HighlightProvenanceSchema.safeParse(
        row.provenance,
      );
      const parsedAnchor = HighlightAnchorSchema.safeParse(row.anchor);
      return {
        id: row.id,
        documentId: row.documentId,
        text: row.text,
        note: row.note,
        color: row.color,
        locationStart: row.locationStart,
        provenance: parsedProvenance.success ? parsedProvenance.data : null,
        attributedTo: row.attributedTo,
        attributedWork: row.attributedWork,
        attributedUrl: row.attributedUrl,
        attributedLocator: row.attributedLocator,
        convertedFromDocumentId: row.convertedFromDocumentId,
        anchor: parsedAnchor.success ? parsedAnchor.data : null,
        syncSeq: row.syncSeq,
        syncXid: row.syncXid,
        updatedAt: row.updatedAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
      };
    },
  );
}

export async function getCapturedDocumentById(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  documentId: string,
): Promise<CanonicalUrlDocumentRow | null> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rows = await tx
        .select(CANONICAL_URL_DOCUMENT_FIELDS)
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, actor.spaceId),
            eq(documents.id, documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
  );
}

export async function attachDocumentToProject(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
  documentId: string,
): Promise<"attached" | "project_not_found"> {
  const activeProject = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (activeProject[0] === undefined) {
    return "project_not_found";
  }
  await tx
    .insert(projectItems)
    .values({
      spaceId,
      projectId,
      documentId,
      highlightId: null,
      noteId: null,
    })
    .onConflictDoNothing();
  return "attached";
}

export async function attachHighlightToProject(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
  highlightId: string,
): Promise<"attached" | "project_not_found"> {
  const activeProject = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (activeProject[0] === undefined) {
    return "project_not_found";
  }
  await tx
    .insert(projectItems)
    .values({
      spaceId,
      projectId,
      documentId: null,
      highlightId,
      noteId: null,
    })
    .onConflictDoNothing();
  return "attached";
}

export async function attachNoteToProject(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
  noteId: string,
): Promise<"attached" | "project_not_found"> {
  const activeProject = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (activeProject[0] === undefined) {
    return "project_not_found";
  }
  await tx
    .insert(projectItems)
    .values({
      spaceId,
      projectId,
      documentId: null,
      highlightId: null,
      noteId,
    })
    .onConflictDoNothing();
  return "attached";
}

export type AgentCaptureOutcome =
  | {
      readonly kind: "submitted";
      readonly event: AgentCaptureReceipt;
      readonly deduplicated: boolean;
      readonly jobQueued: boolean;
    }
  | {
      readonly kind: "payload_conflict";
      readonly message: string;
    }
  | {
      readonly kind: "forbidden";
      readonly message: string;
    };

function captureTargetUnavailable(errorCode: string | null): boolean {
  return (
    errorCode === "document_outside_grant" ||
    errorCode === "highlight_outside_grant" ||
    errorCode === "slug_conflict"
  );
}

function agentCaptureError(
  state: string,
  errorCode: string | null,
  webCopyStatus: AgentCaptureReceipt["webCopyStatus"],
): AgentCaptureReceipt["errorCode"] {
  if (state !== "failed") return null;
  if (errorCode === "dispatch_failed") return "dispatch_failed";
  if (captureTargetUnavailable(errorCode)) return "cannot_save_here";
  return webCopyStatus === "failed" ? "web_copy_failed" : "capture_failed";
}

async function agentCaptureReceipts(
  spaceDb: SpaceDb,
  actor: SpacePrincipal,
  input: CaptureListInput | { readonly id: string },
  portalBaseUrl?: string,
): Promise<readonly AgentCaptureReceipt[]> {
  const allowedScopes = new Set(effectivePrincipalScopes(actor));
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const rows = await tx
        .select({
          ...CAPTURE_RECEIPT_COLUMNS,
          fetchStatus: documents.fetchStatus,
        })
        .from(captureEvents)
        .leftJoin(
          documents,
          and(
            eq(documents.spaceId, captureEvents.spaceId),
            eq(documents.id, captureEvents.resultDocumentId),
            isNull(documents.deletedAt),
          ),
        )
        .where(
          "id" in input
            ? and(
                eq(captureEvents.spaceId, actor.spaceId),
                eq(captureEvents.id, input.id),
              )
            : captureFilter(actor.spaceId, input),
        )
        .orderBy(desc(captureEvents.updatedAt), desc(captureEvents.id))
        .limit("id" in input ? 1 : input.limit);

      const canReadDocuments = allowedScopes.has("documents:read");
      const citations = await resolveVisibleCitations(
        tx,
        actor.spaceId,
        {
          documentIds: canReadDocuments
            ? rows.flatMap((row) => row.resultDocumentId ?? [])
            : [],
          highlightIds: allowedScopes.has("highlights:read")
            ? rows.flatMap((row) => row.resultHighlightId ?? [])
            : [],
          noteIds: allowedScopes.has("brain:read")
            ? rows.flatMap((row) => row.resultNoteId ?? [])
            : [],
        },
        { allowedScopes },
      );
      return rows.map(({ fetchStatus, ...row }) => {
        const status =
          canReadDocuments && fetchStatus !== null
            ? FetchStatusSchema.parse(fetchStatus)
            : null;
        const webCopyStatus = status === "fetching" ? "pending" : status;
        const citation =
          row.resultDocumentId !== null
            ? citations.documents.get(row.resultDocumentId)
            : row.resultHighlightId !== null
              ? citations.highlights.get(row.resultHighlightId)
              : row.resultNoteId !== null
                ? citations.notes.get(row.resultNoteId)
                : null;
        const appUrl = citation
          ? citations.appUrl(citation, portalBaseUrl)
          : null;
        return AgentCaptureReceiptSchema.parse({
          ...row,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
          completedAt: row.completedAt?.toISOString() ?? null,
          errorCode: agentCaptureError(row.state, row.errorCode, webCopyStatus),
          webCopyStatus,
          citation: appUrl === null ? null : citation,
          appUrl,
        });
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function isPgPrivilegeError(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if ("code" in current && current.code === "42501") {
        return true;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return false;
}

export async function submitAgentCapture(
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  actor: SpacePrincipal & {
    readonly grantId: NonNullable<CaptureActor["grantId"]>;
  },
  input: {
    readonly provider: "web_clip" | "standalone_highlight" | "note";
    readonly destinationProjectId: string | null;
    readonly idempotencyKey?: string | undefined;
    readonly payload: Readonly<Record<string, unknown>>;
  },
  options?: {
    readonly leaseSeconds?: number;
    readonly claimToken?: string;
    readonly portalBaseUrl?: string | undefined;
  },
): Promise<AgentCaptureOutcome> {
  const leaseSeconds = options?.leaseSeconds ?? DEFAULT_CAPTURE_LEASE_SECONDS;
  const claimToken = options?.claimToken ?? randomUUID();
  const payloadDigest = computeCapturePayloadDigest({
    destinationProjectId: input.destinationProjectId,
    payload: input.payload,
  });
  const idempotencyKey = deriveCaptureIdempotencyKey(
    input.provider,
    {
      destinationProjectId: input.destinationProjectId,
      payload: input.payload,
    },
    input.idempotencyKey,
  );

  let agentStep:
    | {
        readonly kind: "new" | "resume" | "reclaim_failed" | "existing";
        readonly eventId: string;
      }
    | { readonly kind: "payload_conflict"; readonly message: string };

  try {
    agentStep = await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        const rawInserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id,
            grant_id,
            provider,
            idempotency_key,
            payload_digest,
            payload,
            destination_project_id,
            fallback_to_inbox
          ) values (
            ${actor.spaceId}::uuid,
            ${actor.grantId}::uuid,
            ${input.provider}::text,
            ${idempotencyKey}::text,
            ${payloadDigest}::text,
            ${JSON.stringify(input.payload)}::jsonb,
            ${input.destinationProjectId}::uuid,
            false
          )
          on conflict (space_id, provider, idempotency_key) do nothing
          returning id
        `);
        const [inserted] = z
          .array(CaptureIdInputSchema)
          .parse(Array.from(rawInserted));
        if (inserted !== undefined) {
          return { kind: "new" as const, eventId: inserted.id };
        }

        const [existing] = await tx
          .select({
            id: captureEvents.id,
            payloadDigest: captureEvents.payloadDigest,
            destinationProjectId: captureEvents.destinationProjectId,
            state: captureEvents.state,
            leaseExpiresAt: captureEvents.leaseExpiresAt,
            errorCode: captureEvents.errorCode,
          })
          .from(captureEvents)
          .where(
            and(
              eq(captureEvents.spaceId, actor.spaceId),
              eq(captureEvents.provider, input.provider),
              eq(captureEvents.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);
        if (existing === undefined) {
          return {
            kind: "payload_conflict" as const,
            message: "Idempotency key is already in use",
          };
        }
        if (
          existing.payloadDigest !== payloadDigest ||
          existing.destinationProjectId !== input.destinationProjectId
        ) {
          return {
            kind: "payload_conflict" as const,
            message:
              "Idempotency key was already used with a different capture payload",
          };
        }
        if (
          existing.state === "failed" &&
          !captureTargetUnavailable(existing.errorCode)
        ) {
          return { kind: "reclaim_failed" as const, eventId: existing.id };
        }
        const leaseExpired =
          existing.state === "processing" &&
          existing.leaseExpiresAt !== null &&
          existing.leaseExpiresAt.getTime() < Date.now();
        if (existing.state === "received" || leaseExpired) {
          return { kind: "resume" as const, eventId: existing.id };
        }
        return { kind: "existing" as const, eventId: existing.id };
      },
    );
  } catch (error) {
    if (isPgPrivilegeError(error)) {
      return {
        kind: "forbidden",
        message: "Destination Project is outside the Agent Grant",
      };
    }
    throw error;
  }

  if (agentStep.kind === "payload_conflict") {
    return agentStep;
  }

  const ownerActor: CaptureActor = {
    userId: actor.userId,
    spaceId: actor.spaceId,
  };
  const { eventId } = agentStep;
  let claimed = false;
  if (agentStep.kind === "reclaim_failed") {
    const reclaimed = await reclaimFailedCaptureEvent(
      spaceDb,
      ownerActor,
      eventId,
      { leaseSeconds, claimToken },
    );
    claimed = reclaimed.kind === "claimed";
  } else if (agentStep.kind === "new" || agentStep.kind === "resume") {
    claimed = await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(ownerActor),
      async (tx) => {
        const rawClaimed = await tx.execute(sql`
          select id
          from public.begin_capture_processing(
            ${actor.spaceId}::uuid,
            ${eventId}::uuid,
            ${claimToken}::uuid,
            ${leaseSeconds}::integer
          )
        `);
        return rawClaimed.length === 1;
      },
    );
  }

  let jobQueued = false;
  if (claimed) {
    const dispatched = await runPlainEffect(
      dispatchJob(
        jobTransport,
        "capture.replay",
        { spaceId: actor.spaceId, captureEventId: eventId, claimToken },
        { retryNonce: claimToken },
      ),
    );
    jobQueued = dispatched.ok;
    if (!dispatched.ok) {
      await transitionCaptureEvent(spaceDb, ownerActor, {
        kind: "fail",
        eventId,
        claimToken,
        errorCode: "dispatch_failed",
        errorMessage: dispatched.message,
        resolvedToInbox: false,
      });
    }
  }

  const [event] = await agentCaptureReceipts(
    spaceDb,
    actor,
    { id: eventId },
    options?.portalBaseUrl,
  );
  if (event === undefined) {
    return { kind: "forbidden", message: "Capture Event unavailable" };
  }
  return {
    kind: "submitted",
    event,
    deduplicated: agentStep.kind !== "new",
    jobQueued,
  };
}

export type CreatePageCaptureOutcome =
  | { readonly kind: "ok"; readonly result: PageCaptureResult }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

class PageCaptureInsertConflictError extends Error {
  constructor() {
    super("Concurrent page capture insert lost race");
    this.name = "PageCaptureInsertConflictError";
  }
}

export async function createPageCapture(
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  actor: CaptureActor,
  input: PageCaptureInput,
): Promise<CreatePageCaptureOutcome> {
  let pageUrl: string;
  try {
    const parsedPageUrl = new URL(input.url.trim());
    if (
      parsedPageUrl.protocol !== "http:" &&
      parsedPageUrl.protocol !== "https:"
    ) {
      return { kind: "bad_request", message: "Invalid URL" };
    }
    parsedPageUrl.hash = "";
    parsedPageUrl.username = "";
    parsedPageUrl.password = "";
    pageUrl = parsedPageUrl.href;
  } catch {
    return { kind: "bad_request", message: "Invalid URL" };
  }
  const canonicalUrl = tryCanonicalizeUrl(pageUrl);
  if (canonicalUrl === null) {
    return { kind: "bad_request", message: "Invalid URL" };
  }

  let htmlByteSize = 0;
  let htmlSha256: string | null = null;
  let normalizedUploadedMedia: readonly {
    readonly sourceUrl: string;
    readonly mediaId: string;
  }[] = [];
  let normalizedRemoteMediaUrls: readonly string[] = [];

  if (input.mode === "page_as_seen") {
    htmlByteSize = Buffer.byteLength(input.html, "utf8");
    if (htmlByteSize < 1 || htmlByteSize > MAX_WEB_CLIP_UPLOAD_BYTES) {
      return {
        kind: "bad_request",
        message: "HTML content must be between 1 byte and 5 MB UTF-8",
      };
    }
    htmlSha256 = createHash("sha256").update(input.html, "utf8").digest("hex");

    const seenSourceUrls = new Set<string>();
    const dedupUploaded: {
      readonly sourceUrl: string;
      readonly mediaId: string;
    }[] = [];
    for (const item of input.uploadedMedia) {
      const sourceUrl = item.sourceUrl.trim();
      if (seenSourceUrls.has(sourceUrl)) continue;
      seenSourceUrls.add(sourceUrl);
      dedupUploaded.push({ sourceUrl, mediaId: item.mediaId.toLowerCase() });
    }
    normalizedUploadedMedia = dedupUploaded;
    normalizedRemoteMediaUrls = Array.from(
      new Set(input.remoteMediaUrls.map((u) => u.trim())),
    );
  }

  const requestedProjectId = input.projectId ?? null;
  const capturePayload: Record<string, unknown> =
    input.mode === "page_as_seen"
      ? {
          kind: "web_clip",
          mode: "page_as_seen",
          url: canonicalUrl,
          pageUrl,
          title: input.title ?? null,
          readingStatus: input.readingStatus,
          requestedProjectId,
          fallbackToInbox: input.fallbackToInbox,
          htmlSha256,
          htmlByteSize,
          uploadedMedia: normalizedUploadedMedia,
          remoteMediaUrls: normalizedRemoteMediaUrls,
        }
      : {
          kind: "web_clip",
          mode: "url_only",
          url: canonicalUrl,
          title: input.title ?? null,
          readingStatus: input.readingStatus,
          requestedProjectId,
          fallbackToInbox: input.fallbackToInbox,
        };

  const payloadDigest = computeCapturePayloadDigest(capturePayload);
  let idempotencyKey = deriveCaptureIdempotencyKey(
    "web_clip",
    capturePayload,
    input.idempotencyKey,
  );
  const distinctMediaIds = Array.from(
    new Set(normalizedUploadedMedia.map((entry) => entry.mediaId)),
  );

  type TxStep =
    | { readonly kind: "bad_request"; readonly message: string }
    | { readonly kind: "not_found"; readonly message: string }
    | { readonly kind: "conflict"; readonly message: string }
    | {
        readonly kind: "duplicate";
        readonly event: CaptureEventDetail;
        readonly resolvedToInbox: boolean;
      }
    | {
        readonly kind: "claimed";
        readonly event: CaptureEventDetail;
        readonly claimToken: string;
        readonly resolvedToInbox: boolean;
      }
    | { readonly kind: "retry_fresh_key" };

  const attemptTransaction = async (key: string): Promise<TxStep> => {
    const claimToken = randomUUID();
    const leaseSeconds = DEFAULT_CAPTURE_LEASE_SECONDS;
    return withSpaceTransaction<TxStep>(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        const rawExisting = await tx.execute(sql`
          select ${SQL_CAPTURE_COLUMNS}
          from public.capture_events
          where space_id = ${actor.spaceId}::uuid
            and provider = 'web_clip'
            and idempotency_key = ${key}::text
          limit 1
        `);
        const existingRow = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawExisting))[0];

        if (existingRow !== undefined) {
          if (existingRow.payload_digest !== payloadDigest) {
            return {
              kind: "conflict",
              message:
                "Idempotency key was already used with a different capture payload",
            };
          }
          const existingDetail = sqlRowToDetail(existingRow);

          if (input.idempotencyKey === undefined) {
            if (existingDetail.state === "discarded") {
              return { kind: "retry_fresh_key" };
            }
            if (existingDetail.resultDocumentId !== null) {
              const docRows = await tx
                .select({ id: documents.id })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, actor.spaceId),
                    eq(documents.id, existingDetail.resultDocumentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              if (docRows[0] === undefined) {
                return { kind: "retry_fresh_key" };
              }
            }
          }

          if (
            existingDetail.state === "failed" &&
            existingDetail.retryCount < DEFAULT_CAPTURE_MAX_RETRIES
          ) {
            const rawReclaimed = await tx.execute(sql`
              select ${SQL_CAPTURE_COLUMNS}
              from public.claim_capture_retry(
                ${actor.spaceId}::uuid,
                ${existingDetail.id}::uuid,
                ${claimToken}::uuid,
                ${DEFAULT_CAPTURE_MAX_RETRIES}::integer,
                ${leaseSeconds}::integer
              )
            `);
            const reclaimed = z
              .array(SqlCaptureRowSchema)
              .parse(Array.from(rawReclaimed))[0];
            if (reclaimed !== undefined) {
              return {
                kind: "claimed",
                event: sqlRowToDetail(reclaimed),
                claimToken,
                resolvedToInbox: reclaimed.resolved_to_inbox,
              };
            }
          }

          return {
            kind: "duplicate",
            event: existingDetail,
            resolvedToInbox: existingDetail.resolvedToInbox,
          };
        }

        const projectCheck = await resolveProjectForCapture(
          tx,
          actor.spaceId,
          requestedProjectId,
        );
        const missingProject = projectCheck.status === "missing";
        if (missingProject && !input.fallbackToInbox) {
          return {
            kind: "not_found",
            message: "Destination Project not found",
          };
        }
        const storedProjectId =
          projectCheck.status === "valid" ? projectCheck.projectId : null;
        const resolvedToInbox = missingProject && input.fallbackToInbox;

        if (distinctMediaIds.length > 0) {
          const readyMediaRows = await tx
            .select({ id: documentMedia.id })
            .from(documentMedia)
            .where(
              and(
                eq(documentMedia.spaceId, actor.spaceId),
                inArray(documentMedia.id, distinctMediaIds),
                eq(documentMedia.status, "ready"),
                isNull(documentMedia.deletedAt),
                or(
                  isNull(documentMedia.expiresAt),
                  sql`${documentMedia.expiresAt} > now()`,
                ),
              ),
            );
          if (readyMediaRows.length !== distinctMediaIds.length) {
            return {
              kind: "bad_request",
              message:
                "One or more uploadedMedia references are invalid or unavailable",
            };
          }
        }

        let uploadId: string | null = null;
        if (input.mode === "page_as_seen" && htmlSha256 !== null) {
          const [insertedUpload] = await tx
            .insert(captureUploads)
            .values({
              spaceId: actor.spaceId,
              provider: "web_clip",
              filename: "page.html",
              contentType: "text/html",
              byteSize: htmlByteSize,
              sha256: htmlSha256,
              contentText: input.html,
            })
            .returning({ id: captureUploads.id });
          if (insertedUpload === undefined) {
            throw new Error("Failed to store web_clip capture upload");
          }
          uploadId = insertedUpload.id;
        }

        const rawInserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id,
            provider,
            idempotency_key,
            payload_digest,
            payload,
            upload_id,
            destination_project_id,
            fallback_to_inbox
          ) values (
            ${actor.spaceId}::uuid,
            'web_clip',
            ${key}::text,
            ${payloadDigest}::text,
            ${JSON.stringify(capturePayload)}::jsonb,
            ${uploadId}::uuid,
            ${storedProjectId}::uuid,
            ${input.fallbackToInbox}::boolean
          )
          on conflict (space_id, provider, idempotency_key) do nothing
          returning ${SQL_CAPTURE_COLUMNS}
        `);
        const insertedRow = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawInserted))[0];
        if (insertedRow === undefined) {
          throw new PageCaptureInsertConflictError();
        }

        const rawClaimed = await tx.execute(sql`
          select ${SQL_CAPTURE_COLUMNS}
          from public.begin_capture_processing(
            ${actor.spaceId}::uuid,
            ${insertedRow.id}::uuid,
            ${claimToken}::uuid,
            ${leaseSeconds}::integer
          )
        `);
        const claimedRow = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawClaimed))[0];
        if (claimedRow === undefined) {
          return {
            kind: "duplicate",
            event: sqlRowToDetail(insertedRow),
            resolvedToInbox,
          };
        }

        return {
          kind: "claimed",
          event: sqlRowToDetail(claimedRow),
          claimToken,
          resolvedToInbox,
        };
      },
    );
  };

  let step: TxStep;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      step = await attemptTransaction(idempotencyKey);
    } catch (err) {
      if (err instanceof PageCaptureInsertConflictError && attempt < 2) {
        continue;
      }
      throw err;
    }
    if (step.kind === "retry_fresh_key") {
      idempotencyKey = `web_clip:${randomUUID()}`;
      continue;
    }
    switch (step.kind) {
      case "bad_request":
        return step;
      case "not_found":
        return step;
      case "conflict":
        return step;
      case "duplicate":
        return {
          kind: "ok",
          result: {
            captureEventId: step.event.id,
            documentId: step.event.resultDocumentId,
            uploadId: step.event.uploadId ?? null,
            mode: input.mode,
            duplicate: true,
            jobQueued: false,
            resolvedToInbox: step.resolvedToInbox,
          },
        };
      case "claimed": {
        const dispatched = await runPlainEffect(
          dispatchJob(
            jobTransport,
            "capture.replay",
            {
              spaceId: actor.spaceId,
              captureEventId: step.event.id,
              claimToken: step.claimToken,
            },
            { retryNonce: step.claimToken },
          ),
        );
        if (dispatched.ok) {
          return {
            kind: "ok",
            result: {
              captureEventId: step.event.id,
              documentId: step.event.resultDocumentId,
              uploadId: step.event.uploadId ?? null,
              mode: input.mode,
              duplicate: false,
              jobQueued: true,
              resolvedToInbox: step.resolvedToInbox,
            },
          };
        }
        await transitionCaptureEvent(spaceDb, actor, {
          kind: "fail",
          eventId: step.event.id,
          claimToken: step.claimToken,
          errorCode: "dispatch_failed",
          errorMessage: dispatched.message,
          resolvedToInbox: step.resolvedToInbox,
        });
        return {
          kind: "ok",
          result: {
            captureEventId: step.event.id,
            documentId: step.event.resultDocumentId,
            uploadId: step.event.uploadId ?? null,
            mode: input.mode,
            duplicate: false,
            jobQueued: false,
            resolvedToInbox: step.resolvedToInbox,
          },
        };
      }
      default: {
        const exhaustive: never = step;
        return exhaustive;
      }
    }
  }

  return { kind: "conflict", message: "Could not resolve page capture race" };
}

export type ImageCaptureOutcome =
  | { readonly kind: "ok"; readonly result: ImageCaptureResult }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

class ImageCaptureInsertConflictError extends Error {
  constructor() {
    super("Image capture insert conflict");
    this.name = "ImageCaptureInsertConflictError";
  }
}

export async function captureImageDocument(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: ImageCaptureInput,
  options?: { readonly embedTexts?: EmbedTextsFn | undefined },
): Promise<ImageCaptureOutcome> {
  const mediaId = input.mediaId.toLowerCase();
  const requestedProjectId = input.projectId ?? null;
  const trimmedTitle = input.title?.trim() ?? null;
  const trimmedCaption = input.caption?.trim() ?? null;
  const normalizedCaption =
    trimmedCaption !== null && trimmedCaption.length > 0
      ? trimmedCaption
      : null;
  const resolvedTitle = deriveImageDocumentTitle(
    trimmedTitle,
    normalizedCaption,
  );
  const markdownContent = buildImageDocumentSnapshotMarkdown(
    mediaId,
    normalizedCaption,
  );
  const embedTexts = options?.embedTexts ?? ((texts) => embedBatchTexts(texts));
  const titleIdentity = { title: resolvedTitle, author: null };
  const titleCandidates = await embedDocumentTitleCandidates(embedTexts, [
    titleIdentity,
  ]);
  const snapshotChunks = await chunkAndEmbedSnapshot(
    embedTexts,
    markdownContent,
  );
  const capturePayload: Record<string, unknown> = {
    kind: "image_capture",
    mediaId,
    title: trimmedTitle,
    caption: normalizedCaption,
    readingStatus: input.readingStatus,
    requestedProjectId,
    fallbackToInbox: input.fallbackToInbox,
  };
  const payloadDigest = computeCapturePayloadDigest(capturePayload);
  let idempotencyKey = deriveCaptureIdempotencyKey(
    input.provider,
    capturePayload,
    input.idempotencyKey,
  );

  type TxStep = ImageCaptureOutcome | { readonly kind: "retry_fresh_key" };

  const attemptTransaction = async (key: string): Promise<TxStep> => {
    const claimToken = randomUUID();
    const leaseSeconds = DEFAULT_CAPTURE_LEASE_SECONDS;
    return withSpaceTransaction<TxStep>(
      spaceDb,
      sessionClaimsForPrincipal(actor),
      async (tx) => {
        const rawExisting = await tx.execute(sql`
          select ${SQL_CAPTURE_COLUMNS}
          from public.capture_events
          where space_id = ${actor.spaceId}::uuid
            and provider = ${input.provider}::text
            and idempotency_key = ${key}::text
          limit 1
        `);
        const existingRow = z
          .array(SqlCaptureRowSchema)
          .parse(Array.from(rawExisting))[0];

        let claimedEvent: CaptureEventDetail | null = null;
        let resolvedToInbox = false;
        let storedProjectId: string | null = null;

        if (existingRow !== undefined) {
          if (existingRow.payload_digest !== payloadDigest) {
            return {
              kind: "conflict",
              message:
                "Idempotency key was already used with a different capture payload",
            };
          }
          const existingDetail = sqlRowToDetail(existingRow);
          if (input.idempotencyKey === undefined) {
            if (existingDetail.state === "discarded") {
              return { kind: "retry_fresh_key" };
            }
            if (existingDetail.resultDocumentId !== null) {
              const docRows = await tx
                .select({ id: documents.id })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, actor.spaceId),
                    eq(documents.id, existingDetail.resultDocumentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              if (docRows[0] === undefined) {
                return { kind: "retry_fresh_key" };
              }
            }
          }

          if (
            existingDetail.state === "completed" &&
            existingDetail.resultDocumentId !== null
          ) {
            const snapRows = await tx
              .select({ id: documentSnapshots.id })
              .from(documentSnapshots)
              .where(
                and(
                  eq(documentSnapshots.spaceId, actor.spaceId),
                  eq(
                    documentSnapshots.documentId,
                    existingDetail.resultDocumentId,
                  ),
                  isNull(documentSnapshots.deletedAt),
                ),
              )
              .orderBy(desc(documentSnapshots.capturedAt))
              .limit(1);
            const existingSnap = snapRows[0];
            if (existingSnap !== undefined) {
              return {
                kind: "ok",
                result: {
                  captureEventId: existingDetail.id,
                  documentId: existingDetail.resultDocumentId,
                  snapshotId: existingSnap.id,
                  mediaId,
                  duplicate: true,
                  resolvedToInbox: existingDetail.resolvedToInbox,
                },
              };
            }
          }

          if (
            existingDetail.state === "failed" &&
            existingDetail.retryCount < DEFAULT_CAPTURE_MAX_RETRIES
          ) {
            const rawReclaimed = await tx.execute(sql`
              select ${SQL_CAPTURE_COLUMNS}
              from public.claim_capture_retry(
                ${actor.spaceId}::uuid,
                ${existingDetail.id}::uuid,
                ${claimToken}::uuid,
                ${DEFAULT_CAPTURE_MAX_RETRIES}::integer,
                ${leaseSeconds}::integer
              )
            `);
            const reclaimed = z
              .array(SqlCaptureRowSchema)
              .parse(Array.from(rawReclaimed))[0];
            if (reclaimed !== undefined) {
              claimedEvent = sqlRowToDetail(reclaimed);
              resolvedToInbox = reclaimed.resolved_to_inbox;
            }
          }

          if (claimedEvent === null) {
            return {
              kind: "conflict",
              message: "Image capture is already in progress or closed",
            };
          }
        }

        const projectCheck = await resolveProjectForCapture(
          tx,
          actor.spaceId,
          requestedProjectId,
        );
        const missingProject = projectCheck.status === "missing";
        if (missingProject && !input.fallbackToInbox) {
          return {
            kind: "not_found",
            message: "Destination Project not found",
          };
        }
        storedProjectId =
          projectCheck.status === "valid" ? projectCheck.projectId : null;
        resolvedToInbox =
          resolvedToInbox || (missingProject && input.fallbackToInbox);

        const readyMediaRows = await tx
          .select({ id: documentMedia.id })
          .from(documentMedia)
          .where(
            and(
              eq(documentMedia.spaceId, actor.spaceId),
              eq(documentMedia.id, mediaId),
              eq(documentMedia.status, "ready"),
              isNull(documentMedia.deletedAt),
              or(
                isNull(documentMedia.expiresAt),
                sql`${documentMedia.expiresAt} > now()`,
              ),
            ),
          )
          .limit(1);
        if (readyMediaRows[0] === undefined) {
          return {
            kind: "bad_request",
            message: "Referenced Document Media is invalid or unavailable",
          };
        }

        if (claimedEvent === null) {
          const rawInserted = await tx.execute(sql`
            insert into public.capture_events (
              space_id,
              provider,
              idempotency_key,
              payload_digest,
              payload,
              destination_project_id,
              fallback_to_inbox
            ) values (
              ${actor.spaceId}::uuid,
              ${input.provider}::text,
              ${key}::text,
              ${payloadDigest}::text,
              ${JSON.stringify(capturePayload)}::jsonb,
              ${storedProjectId}::uuid,
              ${input.fallbackToInbox}::boolean
            )
            on conflict (space_id, provider, idempotency_key) do nothing
            returning ${SQL_CAPTURE_COLUMNS}
          `);
          const insertedRow = z
            .array(SqlCaptureRowSchema)
            .parse(Array.from(rawInserted))[0];
          if (insertedRow === undefined) {
            throw new ImageCaptureInsertConflictError();
          }

          const rawClaimed = await tx.execute(sql`
            select ${SQL_CAPTURE_COLUMNS}
            from public.begin_capture_processing(
              ${actor.spaceId}::uuid,
              ${insertedRow.id}::uuid,
              ${claimToken}::uuid,
              ${leaseSeconds}::integer
            )
          `);
          const claimedRow = z
            .array(SqlCaptureRowSchema)
            .parse(Array.from(rawClaimed))[0];
          if (claimedRow === undefined) {
            throw new ImageCaptureInsertConflictError();
          }
          claimedEvent = sqlRowToDetail(claimedRow);
        }

        const [createdDoc] = await tx
          .insert(documents)
          .values({
            spaceId: actor.spaceId,
            kind: "image",
            title: resolvedTitle,
            titleEmbedding: titleEmbeddingFor(titleCandidates, titleIdentity),
            canonicalUrl: null,
            readingStatus: input.readingStatus,
            brainStatus: "none",
            fetchStatus: "ready",
            metadata: { mediaId },
          })
          .returning({ id: documents.id });
        if (createdDoc === undefined) {
          throw new Error("Failed to insert image Document");
        }

        const contentHash = createHash("sha256")
          .update(markdownContent)
          .digest("hex");
        const [createdSnap] = await tx
          .insert(documentSnapshots)
          .values({
            spaceId: actor.spaceId,
            documentId: createdDoc.id,
            markdownContent,
            sanitizedHtml: null,
            extractedWith: "image_capture",
            contentHash,
          })
          .returning({ id: documentSnapshots.id });
        if (createdSnap === undefined) {
          throw new Error("Failed to insert image Snapshot");
        }
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: actor.spaceId,
          documentId: createdDoc.id,
          markdownContent,
          chunks: snapshotChunks.chunks,
          embeddings: snapshotChunks.embeddings,
        });

        await tx
          .insert(documentMediaLinks)
          .values({
            spaceId: actor.spaceId,
            mediaId,
            documentId: createdDoc.id,
            snapshotId: createdSnap.id,
          })
          .onConflictDoNothing();

        if (storedProjectId !== null) {
          await tx
            .insert(projectItems)
            .values({
              spaceId: actor.spaceId,
              projectId: storedProjectId,
              documentId: createdDoc.id,
            })
            .onConflictDoNothing();
        }

        const completed = await completeCaptureEventInTx(tx, actor.spaceId, {
          eventId: claimedEvent.id,
          claimToken,
          resultDocumentId: createdDoc.id,
          resolvedToInbox,
          clearDestinationProject: resolvedToInbox,
          resultSummary: {
            documentId: createdDoc.id,
            snapshotId: createdSnap.id,
            mediaId,
          },
        });
        if (completed.kind !== "updated") {
          throw new Error("Failed to complete image Capture Event");
        }

        return {
          kind: "ok",
          result: {
            captureEventId: claimedEvent.id,
            documentId: createdDoc.id,
            snapshotId: createdSnap.id,
            mediaId,
            duplicate: false,
            resolvedToInbox,
          },
        };
      },
    );
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const step = await attemptTransaction(idempotencyKey);
      if (step.kind === "retry_fresh_key") {
        idempotencyKey = `${input.provider}:${randomUUID()}`;
        continue;
      }
      return step;
    } catch (error) {
      if (error instanceof ImageCaptureInsertConflictError && attempt < 2) {
        continue;
      }
      throw error;
    }
  }

  return {
    kind: "conflict",
    message: "Could not resolve image capture race",
  };
}
