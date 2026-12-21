"use client";

import {
  type ApplyRemovalInput,
  type ItemSubject,
  isSameLearningSubject,
  type RemovalAction,
  type RemovalPreview,
  type RemovalReceipt,
} from "@almetia/schemas";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
  Field,
  FieldControl,
  FieldLabel,
  toast,
} from "@almetia/ui";
import { Trash2 } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { PortalOwnerContext } from "@/components/portal-session";
import {
  ApiClientError,
  applyRemoval,
  createApiClient,
  previewRemoval,
} from "@/lib/api";
import {
  getOfflineStore,
  getOfflineStoreGeneration,
  isAuthRejectedError,
  subscribeOfflineStoreClear,
} from "@/lib/offline-store";
import { removalImpact } from "@/lib/removal-impact";

type Stage =
  | { readonly kind: "loading" | "failed" | "stale" | "unavailable" }
  | { readonly kind: "ready"; readonly preview: RemovalPreview }
  | {
      readonly kind: "saving" | "retry";
      readonly preview: RemovalPreview;
      readonly input: ApplyRemovalInput;
    };

const errors = {
  unavailable:
    "This source is unavailable. Refresh the page to check your access.",
  failed: "Could not load the preview. Check your connection and try again.",
  stale:
    "The content changed or the preview expired. Check a new preview before you confirm.",
  retry:
    "Could not confirm the change. Check your connection and retry the same request.",
};

function targetOf(action: RemovalAction): ItemSubject {
  switch (action.kind) {
    case "delete_document":
      return { kind: "document", documentId: action.documentId };
    case "delete_highlight":
      return { kind: "highlight", highlightId: action.highlightId };
    case "delete_note":
      return { kind: "note", noteId: action.noteId };
    case "end_learning":
      return action.subject;
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

function sameAction(action: RemovalAction, other: RemovalAction) {
  switch (action.kind) {
    case "delete_document":
      return (
        other.kind === action.kind &&
        other.documentId === action.documentId &&
        other.includeHighlights === action.includeHighlights
      );
    case "delete_highlight":
      return (
        other.kind === action.kind && other.highlightId === action.highlightId
      );
    case "delete_note":
      return other.kind === action.kind && other.noteId === action.noteId;
    case "end_learning":
      return (
        other.kind === action.kind &&
        isSameLearningSubject(action.subject, other.subject)
      );
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

const labels = {
  delete_document: "Delete document",
  delete_highlight: "Delete Highlight",
  delete_note: "Delete Note",
  end_learning: "Remove from memory",
} satisfies Record<RemovalAction["kind"], string>;

interface RemovalProps {
  readonly action: RemovalAction;
  readonly onApplied: (receipt: RemovalReceipt) => void;
}

function unavailable(error: unknown) {
  return (
    isAuthRejectedError(error) ||
    (error instanceof ApiClientError && error.status === 404)
  );
}

function RemovalImpact({
  stage,
  action,
  refresh,
}: {
  readonly stage: Stage;
  readonly action: RemovalAction;
  readonly refresh: (action: RemovalAction) => void;
}) {
  const error =
    stage.kind === "loading" ||
    stage.kind === "ready" ||
    stage.kind === "saving"
      ? null
      : errors[stage.kind];
  return (
    <>
      <div
        role="status"
        aria-atomic="true"
        className="space-y-2 [overflow-wrap:anywhere]"
      >
        {stage.kind === "loading" && "Checking what will change…"}
        {"preview" in stage && (
          <>
            <p className="border-l-2 border-evergreen pl-3 font-serif text-base leading-relaxed">
              {stage.preview.title}
            </p>
            <p>{removalImpact(stage.preview)}</p>
          </>
        )}
      </div>
      {action.kind === "delete_document" &&
        (!("preview" in stage) || stage.preview.highlightCount > 0) &&
        stage.kind !== "unavailable" &&
        stage.kind !== "stale" && (
          <Field className="min-h-11 flex-row items-center gap-2">
            <FieldControl
              type="checkbox"
              name="includeHighlights"
              className="size-5 shrink-0 accent-destructive focus-visible:ring-2 focus-visible:ring-ring"
              checked={action.includeHighlights}
              disabled={stage.kind === "saving" || stage.kind === "retry"}
              onChange={(event) =>
                refresh({
                  ...action,
                  includeHighlights: event.currentTarget.checked,
                })
              }
            />
            <FieldLabel className="flex min-h-11 cursor-pointer items-center">
              Also delete these Highlights
            </FieldLabel>
          </Field>
        )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function RemovalDialog({
  action: initial,
  onApplied,
  onClose,
  finalFocus,
}: RemovalProps & {
  readonly onClose: () => void;
  readonly finalFocus?: string;
}) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [action, setAction] = useState(initial);
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const active = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const saving = stage.kind === "saving";
  const preview = "preview" in stage ? stage.preview : null;
  const label = labels[action.kind];
  const confirm =
    action.kind === "delete_document" && action.includeHighlights
      ? "Delete document and Highlights"
      : label;

  useEffect(() => {
    active.current = true;
    const unsubscribe = subscribeOfflineStoreClear(() => {
      active.current = false;
      setStage({ kind: "unavailable" });
    });
    return () => {
      active.current = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    let current = true;
    void previewRemoval(createApiClient({ expectedOwnerId }), action).then(
      (preview) => {
        if (current && active.current)
          setStage(
            sameAction(action, preview.action)
              ? { kind: "ready", preview }
              : { kind: "stale" },
          );
      },
      (error: unknown) => {
        if (current && active.current)
          setStage({ kind: unavailable(error) ? "unavailable" : "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [action, expectedOwnerId]);

  function refresh(next: RemovalAction) {
    setStage({ kind: "loading" });
    setAction(next);
  }

  async function apply() {
    if (!preview || saving) return;
    if (stage.kind !== "retry" && Date.parse(preview.expiresAt) <= Date.now()) {
      setStage({ kind: "stale" });
      return;
    }
    const input =
      stage.kind === "retry"
        ? stage.input
        : {
            action,
            previewKey: preview.previewKey,
            expiresAt: preview.expiresAt,
            operationId: globalThis.crypto.randomUUID(),
          };
    const generation = getOfflineStoreGeneration();
    const current = () =>
      active.current && generation === getOfflineStoreGeneration();
    setStage({ kind: "saving", preview, input });
    let receipt: RemovalReceipt;
    try {
      receipt = await applyRemoval(createApiClient({ expectedOwnerId }), input);
      if (
        receipt.operationId !== input.operationId ||
        !sameAction(action, receipt.action)
      ) {
        if (current()) setStage({ kind: "retry", preview, input });
        return;
      }
    } catch (error) {
      if (!current()) return;
      if (unavailable(error)) setStage({ kind: "unavailable" });
      else if (
        error instanceof ApiClientError &&
        (error.status === 409 || error.status === 410)
      )
        setStage({ kind: "stale" });
      else setStage({ kind: "retry", preview, input });
      return;
    }
    if (!current()) return;
    await getOfflineStore()
      .invalidateReviewPlans(targetOf(action))
      .catch(() => {
        toast.error(
          "Could not clear offline questions. Refresh Review while online.",
        );
      });
    if (!current()) return;
    onClose();
    toast.success(
      action.kind === "end_learning"
        ? "Removed from memory. Text kept."
        : "Deleted from your library.",
    );
    onApplied(receipt);
  }

  return (
    <AlertDialog
      open
      dismissible={!saving}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <AlertDialogBackdrop className="motion-reduce:transition-none" />
      <AlertDialogContent
        finalFocus={finalFocus}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-4 font-sans text-sm motion-reduce:transition-none sm:p-6"
      >
        <div className="space-y-1">
          <AlertDialogTitle>{label}?</AlertDialogTitle>
          <AlertDialogDescription>
            {action.kind === "end_learning"
              ? "Pause instead to keep the current schedule."
              : "This removes saved content from your whole library."}
          </AlertDialogDescription>
        </div>
        <RemovalImpact stage={stage} action={action} refresh={refresh} />
        <div className="flex flex-wrap justify-end gap-2">
          <AlertDialogClose ref={cancel} className="min-h-11" disabled={saving}>
            Cancel
          </AlertDialogClose>
          {stage.kind === "stale" || stage.kind === "failed" ? (
            <Button
              type="button"
              className="min-h-11"
              onClick={() => {
                cancel.current?.focus();
                refresh({ ...initial });
              }}
            >
              Refresh preview
            </Button>
          ) : (
            stage.kind !== "unavailable" && (
              <Button
                type="button"
                className="min-h-11"
                variant="destructive"
                disabled={!preview || saving}
                focusableWhenDisabled={saving}
                data-agent-confirm={confirm}
                onClick={apply}
              >
                {saving
                  ? "Saving..."
                  : stage.kind === "retry"
                    ? "Retry"
                    : confirm}
              </Button>
            )
          )}
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RemovalButton({
  action,
  onApplied,
  disabled,
  label,
}: RemovalProps & {
  readonly disabled?: boolean;
  readonly label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="min-h-11"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {action.kind !== "end_learning" && (
          <Trash2 className="size-3.5" aria-hidden="true" />
        )}
        {label ?? labels[action.kind]}
      </Button>
      {open && (
        <RemovalDialog
          action={action}
          onApplied={onApplied}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
