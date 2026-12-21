import {
  DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX,
  type LocalSpaceStore,
  type OutboxItem,
  type OutboxKind,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import { removalFromOutbox, removalLabel } from "./removal-outbox";

const OutboxPayloadSummarySchema = z.object({
  url: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  cardId: z.string().min(1).optional(),
  documentId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  readingProgress: z.number().optional(),
  event: z
    .object({
      mode: z.string().min(1).optional(),
      cardId: z.string().min(1).optional(),
    })
    .optional(),
});

export interface FailedOutboxEntry {
  readonly id: string;
  readonly kind: OutboxKind;
  readonly label: string;
  readonly detail: string | null;
  readonly reason: string;
  readonly retryable: boolean;
  readonly createdAt: string;
}

export function isFailedOutboxEntryRetryable(item: OutboxItem): boolean {
  if (
    item.kind === "removal.confirm" ||
    ((item.kind === "highlight.delete" ||
      item.kind === "learning.enrolment.set") &&
      item.error_reason?.includes("stale_base"))
  )
    return false;
  return !(
    item.error_reason !== null &&
    item.error_reason.startsWith(DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX)
  );
}

type ParsedPayloadSummary = z.infer<typeof OutboxPayloadSummarySchema>;

function parsePayloadSummary(payloadJson: string): ParsedPayloadSummary {
  try {
    const parsed = OutboxPayloadSummarySchema.safeParse(
      JSON.parse(payloadJson),
    );
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function truncateExcerpt(text: string | undefined): string | null {
  if (text === undefined) return null;
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function formatFailedOutboxEntry(item: OutboxItem): FailedOutboxEntry {
  const payload = parsePayloadSummary(item.payload_json);
  const reason = item.error_reason ?? "Sync rejected this change.";
  const retryable = isFailedOutboxEntryRetryable(item);

  switch (item.kind) {
    case "save_url":
    case "capture.create":
      return {
        id: item.id,
        kind: item.kind,
        label: "Saved link",
        detail: payload.title ?? payload.url ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "create_highlight":
    case "highlight.create":
    case "highlight.standalone.create":
      return {
        id: item.id,
        kind: item.kind,
        label: "Highlight",
        detail: truncateExcerpt(payload.text),
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "highlight.update":
    case "highlight.standalone.update":
      return {
        id: item.id,
        kind: item.kind,
        label: "Highlight edit",
        detail: truncateExcerpt(payload.text) ?? payload.id ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "removal.confirm": {
      const action = removalFromOutbox(item);
      return {
        id: item.id,
        kind: item.kind,
        label: action ? removalLabel(action) : "Removal",
        detail: "Review the current details before you confirm again.",
        reason,
        retryable,
        createdAt: item.created_at,
      };
    }
    case "highlight.delete":
      return {
        id: item.id,
        kind: item.kind,
        label: "Highlight delete",
        detail: payload.id ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "submit_review":
    case "recall.review":
      return {
        id: item.id,
        kind: item.kind,
        label: "Recall review",
        detail: payload.cardId !== undefined ? `Card ${payload.cardId}` : null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.create":
      return {
        id: item.id,
        kind: item.kind,
        label: "New Project",
        detail: payload.name ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.update":
      return {
        id: item.id,
        kind: item.kind,
        label: "Project edit",
        detail: payload.name ?? payload.id ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.delete":
      return {
        id: item.id,
        kind: item.kind,
        label: "Delete Project",
        detail: payload.id ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.items.add":
      return {
        id: item.id,
        kind: item.kind,
        label: "Add to Project",
        detail: payload.projectId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.items.remove":
      return {
        id: item.id,
        kind: item.kind,
        label: "Remove from Project",
        detail: payload.projectId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "document.triage":
      return {
        id: item.id,
        kind: item.kind,
        label: "Document triage",
        detail: payload.documentId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "document.update_progress":
      return {
        id: item.id,
        kind: item.kind,
        label: "Reading progress",
        detail:
          payload.readingProgress !== undefined
            ? `${Math.round(payload.readingProgress * 100)}%`
            : (payload.documentId ?? null),
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "document.delete":
      return {
        id: item.id,
        kind: item.kind,
        label: "Delete Document",
        detail: payload.documentId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "note.upsert":
      return {
        id: item.id,
        kind: item.kind,
        label: "Evergreen Note",
        detail: payload.title ?? payload.slug ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "learning.enrolment.set":
      return {
        id: item.id,
        kind: item.kind,
        label: "Learning enrolment",
        detail: payload.status ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "learning.enrolment.bulk_pause":
      return {
        id: item.id,
        kind: item.kind,
        label: "Bulk Project learning pause",
        detail: payload.projectId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "project.learning_pause.set":
      return {
        id: item.id,
        kind: item.kind,
        label: "Project learning pause",
        detail: payload.projectId ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    case "review.event.record":
      return {
        id: item.id,
        kind: item.kind,
        label: "Review event",
        detail: payload.event?.cardId ?? payload.event?.mode ?? null,
        reason,
        retryable,
        createdAt: item.created_at,
      };
    default: {
      const unhandled: never = item.kind;
      return unhandled;
    }
  }
}

export function listFailedOutboxEntries(
  store: LocalSpaceStore,
  spaceId?: string,
): readonly FailedOutboxEntry[] {
  const targetSpaceId = spaceId ?? store.getActiveSpaceId() ?? "";
  return store
    .listOutbox({
      spaceId: targetSpaceId,
      status: "failed",
    })
    .map(formatFailedOutboxEntry);
}

export async function retryFailedOutboxEntry(options: {
  readonly store: LocalSpaceStore;
  readonly id: string;
  readonly spaceId?: string;
  readonly sync?: () => Promise<void>;
}): Promise<readonly FailedOutboxEntry[]> {
  const row = options.store.getOutboxItem(options.id);
  if (
    !row ||
    row.space_id !== (options.spaceId ?? options.store.getActiveSpaceId()) ||
    !isFailedOutboxEntryRetryable(row) ||
    options.store.isDeduplicatedDeleteProtected(options.id)
  ) {
    return listFailedOutboxEntries(options.store, options.spaceId);
  }
  options.store.retry(options.id);
  if (options.sync !== undefined) {
    await options.sync();
  }
  return listFailedOutboxEntries(options.store, options.spaceId);
}

export interface FailedOutboxControlState {
  readonly isRetrying: boolean;
  readonly isDisabled: boolean;
}

export function getFailedOutboxControlState(
  itemId: string,
  busyId: string | null,
  isSyncing = false,
): FailedOutboxControlState {
  return {
    isRetrying: busyId === itemId,
    isDisabled: busyId !== null || isSyncing,
  };
}

export function discardFailedOutboxEntry(
  store: LocalSpaceStore,
  id: string,
  spaceId?: string,
): readonly FailedOutboxEntry[] {
  store.discard(id);
  return listFailedOutboxEntries(store, spaceId);
}
