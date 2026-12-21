import { DocumentTriageSyncOpSchema, type Result } from "@almetia/schemas";
import { createClientOpId } from "@almetia/sqlite-sync";
import {
  type AuthorizedMobileSpaceScopeParams,
  notifyMobileSpaceViewChange,
  type ReaderTriage,
  readReaderTriage,
  withAuthorizedMobileSpaceSnapshot,
} from "./mobile-space-view";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

const ARCHIVE_PREFIX = "reader-archive:";

type ArchiveResult = Result<
  "queued" | "cancelled",
  | "unauthorized"
  | "stale"
  | "sent"
  | { readonly kind: "storage"; readonly cause: unknown }
>;

export function canUndoArchive(triage: ReaderTriage): boolean {
  return (
    triage.state === "pending" &&
    triage.canCancel &&
    triage.readingStatus === "archived" &&
    triage.clientOpId.startsWith(ARCHIVE_PREFIX)
  );
}

export function changeReaderArchive(
  params: Pick<
    AuthorizedMobileSpaceScopeParams,
    "sessionUserId" | "getStore"
  > & {
    readonly action: "archive" | "undo";
    readonly selection: ReaderTriage;
  },
): ArchiveResult {
  const { selection, action } = params;
  const denied = (): ArchiveResult => ({ ok: false, error: "unauthorized" });
  let result: ArchiveResult;
  try {
    result = withAuthorizedMobileSpaceSnapshot(
      params,
      denied,
      (store, spaceId): ArchiveResult => {
        if (spaceId !== selection.spaceId) return denied();
        const current = readReaderTriage(store, spaceId, selection.documentId);
        if (
          current === null ||
          current.baseSyncSeq !== selection.baseSyncSeq ||
          current.baseUpdatedAt !== selection.baseUpdatedAt ||
          current.readingStatus !== selection.readingStatus ||
          current.clientOpId !== selection.clientOpId
        ) {
          return { ok: false, error: "stale" };
        }
        if (action === "undo") {
          if (current.clientOpId === null || !canUndoArchive(selection)) {
            return { ok: false, error: "stale" };
          }
          if (
            !canUndoArchive(current) ||
            store.isOutboxInFlight(current.clientOpId)
          ) {
            return { ok: false, error: "sent" };
          }
          store.deleteOutboxItem(current.clientOpId);
          return { ok: true, value: "cancelled" };
        }
        if (current.baseSyncSeq <= 0 || current.readingStatus === "archived") {
          return { ok: false, error: "stale" };
        }
        const op = DocumentTriageSyncOpSchema.safeParse({
          kind: "document.triage",
          clientOpId: ARCHIVE_PREFIX + createClientOpId(),
          documentId: selection.documentId,
          baseSyncSeq: selection.baseSyncSeq,
          baseUpdatedAt: selection.baseUpdatedAt,
          readingStatus: "archived",
        });
        if (!op.success) return { ok: false, error: "stale" };
        store.enqueueSyncOp(op.data, { spaceId });
        return { ok: true, value: "queued" };
      },
    );
  } catch (cause) {
    return { ok: false, error: { kind: "storage", cause } };
  }
  notifyMobileSpaceViewChange();
  if (result.ok && result.value === "queued") notifyMobileOutboxEnqueued();
  return result;
}
