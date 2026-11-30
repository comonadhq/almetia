import type {
  LocalSpaceStore,
  OutboxItem,
  OutboxKind,
} from "@almetia/sqlite-sync";
import { z } from "zod";

const OutboxPayloadSummarySchema = z.object({
  url: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  cardId: z.string().min(1).optional(),
});

export interface FailedOutboxEntry {
  readonly id: string;
  readonly kind: OutboxKind;
  readonly label: string;
  readonly detail: string | null;
  readonly reason: string;
  readonly createdAt: string;
}

function parsePayloadSummary(payloadJson: string): {
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly cardId?: string | undefined;
} {
  try {
    const parsed = OutboxPayloadSummarySchema.safeParse(
      JSON.parse(payloadJson),
    );
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function formatFailedOutboxEntry(item: OutboxItem): FailedOutboxEntry {
  const payload = parsePayloadSummary(item.payload_json);
  const reason = item.error_reason ?? "Sync rejected this change.";

  switch (item.kind) {
    case "save_url":
      return {
        id: item.id,
        kind: item.kind,
        label: "Saved link",
        detail: payload.title ?? payload.url ?? null,
        reason,
        createdAt: item.created_at,
      };
    case "create_highlight":
      return {
        id: item.id,
        kind: item.kind,
        label: "Highlight",
        detail:
          payload.text !== undefined
            ? payload.text.length > 120
              ? `${payload.text.slice(0, 117)}...`
              : payload.text
            : null,
        reason,
        createdAt: item.created_at,
      };
    case "submit_review":
      return {
        id: item.id,
        kind: item.kind,
        label: "Recall review",
        detail: payload.cardId !== undefined ? `Card ${payload.cardId}` : null,
        reason,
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
