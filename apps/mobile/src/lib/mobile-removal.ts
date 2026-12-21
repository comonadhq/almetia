import {
  canonicalSyncPushOpMaterial,
  RemovalConfirmSyncOpSchema,
  type RemovalAction,
  type RemovalBasis,
  type RemovalCounts,
  type RemovalPreview,
  type RemovalRevision,
  type Result,
  sameRemovalAction,
} from "@almetia/schemas";
import { removalFromOutbox } from "./removal-outbox";
import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import {
  type AuthorizedMobileSpaceScopeParams,
  notifyMobileSpaceViewChange,
  withAuthorizedMobileSpaceSnapshot,
} from "./mobile-space-view";
import { notifyMobileOutboxEnqueued } from "./sync-lifecycle";

export interface MobileRemovalIntent {
  readonly action: RemovalAction;
  readonly clientOpId: string;
  readonly preview?: RemovalPreview;
  readonly replaces?: string;
}

export interface MobileRemovalFacts extends MobileRemovalIntent {
  readonly spaceId: string;
  readonly title: string;
  readonly rows: RemovalRevision[] | null;
}

export interface MobileRemovalDecision extends MobileRemovalFacts {
  readonly counts: RemovalCounts;
  readonly basis: RemovalBasis | null;
}

type MobileRemovalError = {
  kind: "unauthorized" | "missing" | "conflict" | "storage_error";
  message: string;
};
type MobileRemovalResult = { kind: "queued" | "review"; clientOpId: string };
type Outcome<T> = Result<T, MobileRemovalError>;

function fail(kind: MobileRemovalError["kind"], message: string) {
  return { ok: false, error: { kind, message } } as const;
}
function denied() {
  return fail("unauthorized", "Open the original Space to review this change.");
}
function changed() {
  return fail(
    "conflict",
    "This selection changed. Review the current details.",
  );
}
function storageError(error: unknown) {
  return fail(
    "storage_error",
    error instanceof Error
      ? error.message
      : "Could not save this change on this device.",
  );
}

export function readRemoval(
  scope: AuthorizedMobileSpaceScopeParams,
  intent: MobileRemovalIntent,
): Outcome<MobileRemovalFacts> {
  try {
    return withAuthorizedMobileSpaceSnapshot<
      Outcome<MobileRemovalFacts>,
      Outcome<MobileRemovalFacts>
    >(scope, denied, (store, spaceId) => {
      const { action, preview } = intent;
      if (preview && !sameRemovalAction(action, preview.action))
        return changed();
      const target = action.kind === "end_learning" ? action.subject : action;
      const title =
        "documentId" in target
          ? store.getDocumentById(target.documentId)?.title
          : "noteId" in target
            ? store.getNoteById(target.noteId)?.title
            : store.getHighlightById(target.highlightId, spaceId)?.text;
      if (title === undefined && !preview)
        return fail(
          "missing",
          "This item is unavailable. Sync to check the source.",
        );
      const rows = preview ? null : store.removalRevisions(action);
      return {
        ok: true,
        value: {
          ...intent,
          spaceId,
          title: preview?.title ?? title ?? "",
          rows,
        },
      };
    });
  } catch (error) {
    return storageError(error);
  }
}

export function planRemoval(facts: MobileRemovalFacts): MobileRemovalDecision {
  const { rows, preview } = facts;
  const counts = preview
    ? {
        highlightCount: preview.highlightCount,
        cardCount: preview.cardCount,
        enrolmentCount: preview.enrolmentCount,
      }
    : {
        highlightCount:
          rows?.filter((row) => row.kind === "highlight").length ?? 0,
        cardCount: rows?.filter((row) => row.kind === "card").length ?? 0,
        enrolmentCount:
          rows?.filter((row) => row.kind === "enrolment").length ?? 0,
      };
  const basis: RemovalBasis | null = preview
    ? {
        kind: "preview",
        previewKey: preview.previewKey,
        expiresAt: preview.expiresAt,
      }
    : rows &&
        rows.length > 0 &&
        rows.length <= 2000 &&
        rows.every((row) => row.syncSeq > 0)
      ? { kind: "cached", rows }
      : null;
  return { ...facts, counts, basis };
}

function saveChoice(
  store: LocalSpaceStore,
  spaceId: string,
  choice: MobileRemovalDecision,
): Outcome<MobileRemovalResult> {
  if (spaceId !== choice.spaceId) return denied();
  const { action, basis, clientOpId, replaces } = choice;
  const kind = "removal.confirm";
  const op = { kind, clientOpId, spaceId, action } as const;
  const previous = store.getOutboxItem(clientOpId);
  if (previous) {
    if (
      previous.space_id !== spaceId ||
      previous.kind !== kind ||
      !basis ||
      previous.status !== "queued"
    )
      return changed();
    const parsed = RemovalConfirmSyncOpSchema.safeParse(
      JSON.parse(previous.payload_json),
    );
    if (
      !parsed.success ||
      canonicalSyncPushOpMaterial(parsed.data) !==
        canonicalSyncPushOpMaterial({ ...op, basis })
    )
      return changed();
    return { ok: true, value: { kind: "queued", clientOpId } };
  }
  if (replaces) {
    const failed = store.getOutboxItem(replaces);
    if (
      !failed ||
      failed.space_id !== spaceId ||
      failed.status !== "failed" ||
      !choice.preview
    )
      return changed();
    const old = removalFromOutbox(failed);
    if (
      !old ||
      !(
        (old.kind === "delete_document" &&
          action.kind === "delete_document" &&
          old.documentId === action.documentId) ||
        sameRemovalAction(action, old)
      )
    )
      return changed();
  }
  if (basis === null) {
    store.enqueueOutbox(clientOpId, kind, op, {
      spaceId,
      awaitingRevision: true,
    });
    store.markFailed(
      clientOpId,
      "Sync, then review this change. This device lacks a complete copy.",
    );
    return { ok: true, value: { kind: "review", clientOpId } };
  }
  if (
    basis.kind === "cached" &&
    JSON.stringify(store.removalRevisions(action)) !==
      JSON.stringify(basis.rows)
  )
    return changed();
  const parsed = RemovalConfirmSyncOpSchema.safeParse({ ...op, basis });
  if (!parsed.success) return changed();
  store.enqueueSyncOp(parsed.data, { spaceId });
  const saved = store.getOutboxItem(clientOpId);
  if (saved?.status !== "queued") {
    if (saved?.status === "failed") store.discard(saved.id);
    return changed();
  }
  if (replaces) store.discard(replaces);
  return { ok: true, value: { kind: "queued", clientOpId } };
}

export function queueRemoval(
  scope: AuthorizedMobileSpaceScopeParams,
  choice: MobileRemovalDecision,
): Outcome<MobileRemovalResult> {
  let outcome: Outcome<MobileRemovalResult>;
  try {
    outcome = withAuthorizedMobileSpaceSnapshot(
      scope,
      denied,
      (store, spaceId) => saveChoice(store, spaceId, choice),
    );
  } catch (error) {
    return storageError(error);
  }
  if (outcome.ok) {
    notifyMobileSpaceViewChange();
    if (outcome.value.kind === "queued") notifyMobileOutboxEnqueued();
  }
  return outcome;
}

export function discardPendingRemoval(
  scope: AuthorizedMobileSpaceScopeParams,
  id: string,
): boolean {
  const removed = withAuthorizedMobileSpaceSnapshot(
    scope,
    () => false,
    (store, spaceId) => {
      const row = store.getOutboxItem(id);
      if (
        !row ||
        row.space_id !== spaceId ||
        !removalFromOutbox(row) ||
        row.status !== "queued" ||
        row.attempt_count !== 0 ||
        row.dispatched !== 0 ||
        store.isOutboxInFlight(id)
      )
        return false;
      store.discard(id);
      return true;
    },
  );
  if (removed) notifyMobileSpaceViewChange();
  return removed;
}
