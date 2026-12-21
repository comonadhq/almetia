"use client";

import type { PausedSubject } from "@almetia/schemas";
import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  toast,
} from "@almetia/ui";
import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import { PortalOwnerContext } from "@/components/portal-session";
import { RemovalButton } from "@/components/removal-dialog";
import {
  ApiClientError,
  createApiClient,
  listPausedSubjects,
  setLearningEnrolment,
} from "@/lib/api";
import {
  getOfflineStoreGeneration,
  subscribeOfflineStoreClear,
} from "@/lib/offline-store";

type Stage =
  | { readonly kind: "loading" | "failed" | "stale" }
  | {
      readonly kind: "ready";
      readonly subjects: readonly PausedSubject[];
      readonly saving?: string;
    };

export function PausedSubjects({
  disabled,
  onChanged,
}: {
  readonly disabled: boolean;
  readonly onChanged: () => void;
}) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [stage, setStage] = useState<Stage | null>(null);
  const request = useRef(0);
  const saving = stage?.kind === "ready" && stage.saving !== undefined;
  function close() {
    request.current++;
    setStage(null);
  }
  useEffect(() => {
    const unsubscribe = subscribeOfflineStoreClear(close);
    return () => {
      request.current++;
      unsubscribe();
    };
  }, []);

  async function load() {
    const id = ++request.current;
    setStage({ kind: "loading" });
    try {
      const { subjects } = await listPausedSubjects(
        createApiClient({ expectedOwnerId }),
      );
      if (id === request.current) setStage({ kind: "ready", subjects });
    } catch {
      if (id === request.current) setStage({ kind: "failed" });
    }
  }

  function changed() {
    close();
    onChanged();
  }

  async function resume({ subject, enrolmentId }: PausedSubject) {
    if (stage?.kind !== "ready" || saving) return;
    const generation = getOfflineStoreGeneration();
    const id = ++request.current;
    const current = () =>
      generation === getOfflineStoreGeneration() && id === request.current;
    setStage({ ...stage, saving: enrolmentId });
    try {
      await setLearningEnrolment(createApiClient({ expectedOwnerId }), {
        subject,
        enrolmentId,
        status: "active",
      });
    } catch (error) {
      if (!current()) return;
      if (
        error instanceof ApiClientError &&
        (error.status === 409 || error.status === 404)
      ) {
        setStage({ kind: "stale" });
      } else {
        setStage(stage);
        toast.error("Could not resume practice. Check your connection.");
      }
      return;
    }
    if (!current()) return;
    toast.success("Practice resumed.");
    changed();
  }

  return (
    <Dialog
      open={stage !== null}
      dismissible={!saving}
      onOpenChange={(open) => {
        if (open) void load();
        else if (!saving) close();
      }}
    >
      <DialogTrigger className="min-h-11 px-3 text-sm" disabled={disabled}>
        Paused subjects
      </DialogTrigger>
      <DialogBackdrop className="motion-reduce:transition-none" />
      <DialogContent
        initialFocus="content"
        className="max-h-[calc(100dvh-2rem)] motion-reduce:transition-none"
      >
        <div className="space-y-1">
          <DialogTitle>Paused subjects</DialogTitle>
          <DialogDescription>
            Resume a Highlight or Note on its saved schedule. This list covers
            all Projects.
          </DialogDescription>
        </div>
        {stage?.kind === "loading" && (
          <p role="status">Loading paused subjects…</p>
        )}
        {stage?.kind === "ready" &&
          (stage.subjects.length ? (
            <ul className="min-h-0 divide-y divide-gray-alpha-200 overflow-auto">
              {stage.subjects.map((row) => (
                <li key={row.enrolmentId} className="space-y-2 py-3">
                  <Link
                    href={
                      row.subject.kind === "note"
                        ? `/notes/${row.subject.noteId}`
                        : `/highlights/${row.subject.highlightId}`
                    }
                    className="block rounded-sm font-serif underline decoration-gray-alpha-300 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-current"
                  >
                    {row.title}
                  </Link>
                  {row.source && (
                    <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                      {row.source}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {row.subject.kind === "note"
                      ? "Evergreen Note"
                      : "Highlight"}{" "}
                    ·{" "}
                    <span>
                      {row.cardCount} {row.cardCount === 1 ? "card" : "cards"}
                    </span>
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      disabled={saving}
                      focusableWhenDisabled={stage.saving === row.enrolmentId}
                      onClick={() => void resume(row)}
                    >
                      {stage.saving === row.enrolmentId
                        ? "Resuming..."
                        : "Resume"}
                    </Button>
                    <RemovalButton
                      disabled={saving}
                      action={{ kind: "end_learning", subject: row.subject }}
                      onApplied={changed}
                    />
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">No paused subjects.</p>
          ))}
        {(stage?.kind === "failed" || stage?.kind === "stale") && (
          <>
            <p role="alert">
              {stage.kind === "stale"
                ? "Practice changed. Refresh this list before you resume."
                : "Could not load paused subjects. Check your connection."}
            </p>
            <Button type="button" onClick={load}>
              Refresh paused subjects
            </Button>
          </>
        )}
        <DialogClose className="min-h-11 self-end" disabled={saving}>
          Done
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
