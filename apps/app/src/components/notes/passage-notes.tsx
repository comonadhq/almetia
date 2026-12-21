"use client";

import {
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  NoteLinkInputSchema,
  parseNoteReferences,
  serializeNoteReference,
  slugifyNoteTitle,
  type SyncPushOpInput,
} from "@almetia/schemas";
import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Field,
  FieldLabel,
  Input,
  MarkdownEditor,
} from "@almetia/ui";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  createApiClient,
  type HighlightItem,
  listNoteBacklinks,
  type NoteItem,
  pushSyncOps,
} from "@/lib/api";
import { isAuthRejectedError } from "@/lib/offline-store";
import { useEditorPassageLink } from "./note-links";
import {
  PortalOwnerContext,
  usePortalSessionActive,
} from "@/components/portal-session";

type CitingNote = Pick<NoteItem, "id" | "title">;
type CreateNote = Extract<SyncPushOpInput, { kind: "note.upsert" }>;

type DraftState =
  | { readonly kind: "closed" | "editing" | "saving" }
  | { readonly kind: "error"; readonly message: string };

function AddPassageNote({
  id,
  onSaved,
  onAccessLost,
}: {
  readonly id: string;
  readonly onSaved: (note: CitingNote) => void;
  readonly onAccessLost: () => void;
}) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const citation = serializeNoteReference({
    label: "Saved passage",
    toType: "highlight",
    toId: id,
  });
  const [draft, setDraft] = useState<DraftState>({ kind: "closed" });
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(citation);
  const submitted = useRef<CreateNote | null>(null);
  const saving = draft.kind === "saving";
  const openPassage = useEditorPassageLink(null, true);

  async function save() {
    if (saving) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setDraft({ kind: "error", message: "Enter a note title." });
      return;
    }
    const citesPassage = parseNoteReferences(body).some(
      (ref) => ref.toType === "highlight" && ref.toId === id,
    );
    const bodyMarkdown = citesPassage ? body : `${citation}\n\n${body}`;
    if (bodyMarkdown.length > NOTE_BODY_MAX_LENGTH) {
      setDraft({
        kind: "error",
        message: "Shorten the note to leave room for the passage link.",
      });
      return;
    }
    let operation = submitted.current;
    if (
      operation?.title !== cleanTitle ||
      operation.bodyMarkdown !== bodyMarkdown
    ) {
      const clientOpId = globalThis.crypto.randomUUID();
      const slug = slugifyNoteTitle(cleanTitle);
      operation = {
        clientOpId,
        kind: "note.upsert",
        createOnly: true,
        title: cleanTitle,
        slug: slug === "note" ? `note-${clientOpId.slice(0, 8)}` : slug,
        bodyMarkdown,
      };
      submitted.current = operation;
    }
    setDraft({ kind: "saving" });
    try {
      const { results } = await pushSyncOps(
        createApiClient({ expectedOwnerId }),
        [operation],
      );
      const [result] = results;
      if (
        results.length !== 1 ||
        result?.clientOpId !== operation.clientOpId ||
        result.kind !== operation.kind
      ) {
        setDraft({
          kind: "error",
          message: "Could not confirm the save. Try again.",
        });
        return;
      }
      if (result.status !== "applied") {
        submitted.current = null;
        setDraft({
          kind: "error",
          message:
            result.reason === "duplicate_name"
              ? "A note with this title already exists. Try another title."
              : result.reason === "not_found"
                ? "A linked item is unavailable. Your draft is still here."
                : "Could not save this note. Try again.",
        });
        return;
      }
      const receipt = NoteLinkInputSchema.shape.toId.safeParse(result.entityId);
      if (!receipt.success) {
        setDraft({
          kind: "error",
          message: "Could not confirm the save. Try again.",
        });
        return;
      }
      submitted.current = null;
      setDraft({ kind: "closed" });
      onSaved({ id: receipt.data, title: cleanTitle });
    } catch (error) {
      if (isAuthRejectedError(error)) {
        onAccessLost();
        return;
      }
      setDraft({
        kind: "error",
        message:
          error instanceof ApiClientError && error.status === 404
            ? "A linked item is unavailable. Your draft is still here."
            : error instanceof ApiClientError && error.status === 409
              ? "A note with this title already exists. Try another title."
              : "Could not save this note. Try again.",
      });
    }
  }

  return (
    <Dialog
      open={draft.kind !== "closed"}
      closeOnOutsidePress={false}
      dismissible={!saving}
      onOpenChange={(open) => {
        if (open) {
          submitted.current = null;
          setTitle("");
          setBody(citation);
        }
        setDraft({ kind: open ? "editing" : "closed" });
      }}
    >
      <DialogTrigger className="min-h-11 gap-1.5 border-0 bg-transparent px-2 text-sm shadow-none">
        <Plus className="size-4" aria-hidden="true" />
        Add note
      </DialogTrigger>
      <DialogBackdrop className="motion-reduce:transition-none" />
      <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 motion-reduce:transition-none sm:p-6">
        <div className="space-y-1">
          <DialogTitle>New note</DialogTitle>
          <DialogDescription>
            This note will link to the saved passage.
          </DialogDescription>
        </div>
        <form
          className="flex min-w-0 flex-col gap-4"
          onClickCapture={openPassage}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Field>
            <FieldLabel>Note title</FieldLabel>
            <Input
              required
              maxLength={NOTE_TITLE_MAX_LENGTH}
              value={title}
              onValueChange={setTitle}
              readOnly={saving}
            />
          </Field>
          <MarkdownEditor
            documentKey={id}
            aria-label="Note body"
            value={body}
            onChange={setBody}
            toolbar="compact"
            minHeightClassName="min-h-32"
            maxLength={NOTE_BODY_MAX_LENGTH}
            readOnly={saving}
          />
          {draft.kind === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {draft.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <DialogClose disabled={saving} className="min-h-11">
              Cancel
            </DialogClose>
            <Button
              type="submit"
              variant="evergreen"
              className="min-h-11"
              disabled={saving}
              focusableWhenDisabled
            >
              {saving ? "Saving..." : "Save note"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type NotesState =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | { readonly kind: "ready"; readonly notes: readonly CitingNote[] };

function CitingNotes({ id }: { readonly id: string }) {
  const [state, setState] = useState<NotesState>({ kind: "loading" });
  const [saved, setSaved] = useState<CitingNote | null>(null);
  const [attempt, setAttempt] = useState(0);
  const unavailable = state.kind === "unavailable";

  useEffect(() => {
    if (unavailable) return;
    let active = true;
    void listNoteBacklinks(createApiClient(), {
      targetType: "highlight",
      targetId: id,
    }).then(
      ({ backlinks }) => {
        if (!active) return;
        const notes = new Map<string, CitingNote>();
        for (const { fromNoteId, fromNoteTitle, relation } of backlinks) {
          if (relation !== "related_ai") {
            notes.set(fromNoteId, { id: fromNoteId, title: fromNoteTitle });
          }
        }
        setState({ kind: "ready", notes: [...notes.values()] });
      },
      (error: unknown) => {
        if (!active) return;
        const missing =
          isAuthRejectedError(error) ||
          (error instanceof ApiClientError && error.status === 404);
        setState({ kind: missing ? "unavailable" : "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [id, saved, attempt, unavailable]);

  if (unavailable) {
    return (
      <p className="text-sm text-muted-foreground">
        Notes are unavailable for this passage.
      </p>
    );
  }
  const notes = state.kind === "ready" ? state.notes : [];
  const visible =
    saved === null || notes.some((note) => note.id === saved.id)
      ? notes
      : [saved, ...notes];
  return (
    <section
      aria-label="Evergreen Notes"
      className="border-t border-border pt-3"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Notes</h2>
        {(state.kind === "ready" || saved !== null) && (
          <AddPassageNote
            id={id}
            onSaved={setSaved}
            onAccessLost={() => setState({ kind: "unavailable" })}
          />
        )}
      </div>
      {state.kind === "loading" && (
        <p className="text-sm text-muted-foreground">Loading notes...</p>
      )}
      {state.kind === "failed" && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          Could not load notes.
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => {
              setState({ kind: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
      {state.kind === "ready" && visible.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No notes cite this passage yet.
        </p>
      )}
      {visible.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {visible.map((note) => (
            <li key={note.id}>
              <Link
                href={`/notes/${note.id}`}
                className="flex min-h-11 items-center rounded-sm py-2 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
              >
                {note.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <span role="status" className="sr-only">
        {saved ? `Saved ${saved.title}.` : ""}
      </span>
    </section>
  );
}

export function PassageNotes({
  highlight,
}: {
  readonly highlight: HighlightItem;
}) {
  const active = usePortalSessionActive();
  const id = NoteLinkInputSchema.shape.toId.safeParse(highlight.id);
  if (!active || !id.success) return null;
  return <CitingNotes key={id.data} id={id.data.toLowerCase()} />;
}
