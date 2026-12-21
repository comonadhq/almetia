"use client";

import type { LearningSubject, RemovalAction } from "@almetia/schemas";
import {
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Switch,
  SwitchThumb,
  toast,
} from "@almetia/ui";
import { MoreHorizontal, Trash2 } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { PortalOwnerContext } from "@/components/portal-session";
import { RemovalButton, RemovalDialog } from "@/components/removal-dialog";
import {
  ApiClientError,
  createApiClient,
  type LearningEnrolment,
  listLearningEnrolmentsForSubjects,
  setLearningEnrolment,
} from "@/lib/api";
import {
  getOfflineStore,
  getOfflineStoreGeneration,
} from "@/lib/offline-store";
import { learningSubjectKey } from "./review-session";

interface Target {
  readonly id: string;
}

interface LearningScope {
  readonly highlights?: readonly Target[] | undefined;
  readonly notes?: readonly Target[] | undefined;
  readonly projectId?: string | undefined;
  readonly subject?: LearningSubject | undefined;
}

export function useLearning({
  highlights,
  notes,
  projectId,
  subject,
}: LearningScope) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [revision, setRevision] = useState(0);
  const highlightId =
    subject?.kind === "highlight" ? subject.highlightId : undefined;
  const noteId = subject?.kind === "note" ? subject.noteId : undefined;
  const scope = useMemo(
    () => ({
      projectId,
      highlightIds: highlightId
        ? [highlightId]
        : highlights?.map((item) => item.id),
      noteIds: noteId ? [noteId] : notes?.map((item) => item.id),
    }),
    [projectId, highlights, notes, highlightId, noteId],
  );
  const [result, setResult] = useState<{
    readonly scope: typeof scope;
    readonly rows: ReadonlyMap<string, LearningEnrolment> | null;
  }>();
  useEffect(() => {
    let active = true;
    const generation = getOfflineStoreGeneration();
    const current = () => active && generation === getOfflineStoreGeneration();
    void listLearningEnrolmentsForSubjects(
      createApiClient({ expectedOwnerId }),
      scope,
    ).then(
      ({ enrolments }) => {
        if (!current()) return;
        const rows = new Map<string, LearningEnrolment>();
        for (const row of enrolments) {
          if (row.highlightId !== null)
            rows.set("highlight:" + row.highlightId, row);
          else if (row.noteId !== null) rows.set("note:" + row.noteId, row);
        }
        setResult({ scope, rows });
      },
      () => {
        if (current()) setResult({ scope, rows: null });
      },
    );
    return () => {
      active = false;
    };
  }, [scope, revision, expectedOwnerId]);
  return {
    rows: result?.scope === scope ? result.rows : undefined,
    refresh: () => setRevision((value) => value + 1),
    update(key: string, enrolment: LearningEnrolment | null) {
      setResult((previous) => {
        if (previous?.scope !== scope) return previous;
        const rows = new Map(previous.rows);
        if (enrolment) rows.set(key, enrolment);
        else rows.delete(key);
        return { scope, rows };
      });
    },
  };
}

export type Learning = ReturnType<typeof useLearning>;

export function LearningControls({
  learning,
  subject,
  compact,
  onReviewChanged,
  disabled,
}: {
  readonly learning: Learning;
  readonly subject: LearningSubject;
  readonly compact?: boolean;
  readonly onReviewChanged?: () => void;
  readonly disabled?: boolean;
}) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [busy, setBusy] = useState(false);
  const key = learningSubjectKey(subject);
  const enrolment = learning.rows?.get(key);
  const active = enrolment?.status === "active";
  const controls = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!enrolment && returnTo.current) {
      returnTo.current.focus();
      returnTo.current = null;
    }
  }, [enrolment]);
  async function change(enrol: boolean) {
    if (busy || !learning.rows) return;
    const generation = getOfflineStoreGeneration();
    setBusy(true);
    try {
      const response = await setLearningEnrolment(
        createApiClient({ expectedOwnerId }),
        {
          subject,
          status: enrol ? "active" : "paused",
          enrolmentId: enrolment?.id ?? null,
        },
      );
      if (generation !== getOfflineStoreGeneration()) return;
      if (!enrol) {
        await getOfflineStore()
          .invalidateReviewPlans(subject)
          .catch(() => {
            toast.error(
              "Could not clear offline questions. Refresh Review while online.",
            );
          });
        if (generation !== getOfflineStoreGeneration()) return;
      }
      learning.update(key, response.enrolment);
      toast.success(
        enrol
          ? enrolment
            ? "Practice resumed."
            : "Enrolled in learning."
          : "Practice paused. Schedule kept.",
      );
      onReviewChanged?.();
    } catch (error) {
      if (generation !== getOfflineStoreGeneration()) return;
      if (
        error instanceof ApiClientError &&
        (error.status === 409 || error.status === 404)
      ) {
        toast.error("Practice changed. Check the current schedule.");
        learning.refresh();
        onReviewChanged?.();
      } else {
        toast.error("Could not update practice. Check your connection.");
      }
    } finally {
      setBusy(false);
    }
  }

  if (learning.rows === null) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={learning.refresh}
      >
        Retry learning status
      </Button>
    );
  }
  if (!learning.rows || (compact && !enrolment)) return null;
  return (
    <div ref={controls} className="flex flex-wrap items-center gap-2">
      {compact ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={busy || disabled}
          onClick={() => void change(!active)}
        >
          {active ? "Pause" : "Resume"}
        </Button>
      ) : (
        <Field className="flex-row flex-wrap items-center gap-x-2">
          <FieldLabel className="text-xs font-medium text-muted-foreground">
            Enrol in learning
          </FieldLabel>
          <Switch
            checked={active}
            disabled={busy || disabled}
            onCheckedChange={(checked) => void change(checked)}
          >
            <SwitchThumb />
          </Switch>
          {enrolment && (
            <FieldDescription>
              {active
                ? "Turn off to pause and keep your schedule."
                : "Paused. Turn on to resume."}
            </FieldDescription>
          )}
        </Field>
      )}
      {onReviewChanged ? (
        <PracticeMenu
          subject={subject}
          disabled={busy || disabled === true}
          onChanged={onReviewChanged}
        />
      ) : (
        enrolment && (
          <RemovalButton
            action={{ kind: "end_learning", subject }}
            disabled={busy || disabled}
            onApplied={() => {
              returnTo.current =
                controls.current?.querySelector<HTMLElement>(
                  '[role="switch"]',
                ) ??
                controls.current
                  ?.closest('[data-slot="card"], article, header')
                  ?.querySelector<HTMLElement>(
                    'a[data-reader-row], [data-slot="dialog-trigger"]',
                  ) ??
                null;
              learning.update(key, null);
            }}
          />
        )
      )}
    </div>
  );
}

interface PracticeActions {
  readonly subject: LearningSubject;
  readonly disabled: boolean;
  readonly onChanged: () => void;
}

function PracticeMenu({ subject, disabled, onChanged }: PracticeActions) {
  const [choice, setChoice] = useState<RemovalAction | null>(null);
  return (
    <>
      <Menu>
        <MenuTrigger
          aria-label="More practice actions"
          data-practice-options=""
          variant="ghost"
          size="sm"
          className="size-11"
          disabled={disabled}
        >
          <MoreHorizontal className="size-5" aria-hidden="true" />
        </MenuTrigger>
        <MenuContent align="end" className="w-56 [&_[role=menuitem]]:min-h-11">
          <MenuItem
            value="end"
            onSelect={() => setChoice({ kind: "end_learning", subject })}
          >
            Remove from memory
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            value="delete"
            onSelect={() =>
              setChoice(
                subject.kind === "highlight"
                  ? {
                      kind: "delete_highlight",
                      highlightId: subject.highlightId,
                    }
                  : { kind: "delete_note", noteId: subject.noteId },
              )
            }
          >
            <Trash2 className="size-4" aria-hidden="true" />
            {subject.kind === "highlight" ? "Delete Highlight" : "Delete Note"}
          </MenuItem>
        </MenuContent>
      </Menu>
      {choice && (
        <RemovalDialog
          action={choice}
          finalFocus="[data-practice-options]"
          onApplied={onChanged}
          onClose={() => setChoice(null)}
        />
      )}
    </>
  );
}

export function ReviewSubjectActions({
  subject,
  disabled,
  onChanged,
}: PracticeActions) {
  const learning = useLearning({ subject });
  return (
    <div className="mx-auto flex w-full max-w-2xl justify-center">
      <LearningControls
        learning={learning}
        subject={subject}
        compact
        disabled={disabled}
        onReviewChanged={onChanged}
      />
    </div>
  );
}
