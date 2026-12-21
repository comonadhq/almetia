"use client";

import {
  type MemoriseDraft,
  MemoriseDraftSchema,
  type MemoriseInput,
  type MemoriseSource,
  missingPhrase,
  type PreviewRecallInput,
  type PreviewRecallResult,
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
  FieldDescription,
  FieldLabel,
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Textarea,
  toast,
} from "@almetia/ui";
import { Brain } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { PortalOwnerContext } from "@/components/portal-session";
import {
  ApiClientError,
  createApiClient,
  memorise,
  previewRecall,
} from "@/lib/api";
import {
  getOfflineStoreGeneration,
  isAuthRejectedError,
} from "@/lib/offline-store";

interface Edits {
  readonly question?: string;
  readonly answer?: string;
  readonly phrase?: string;
}

type Stage =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | {
      readonly kind: "ready" | "saving" | "stale";
      readonly preview: PreviewRecallResult;
    }
  | {
      readonly kind: "retry";
      readonly preview: PreviewRecallResult;
      readonly input: MemoriseInput;
    };

interface Editor {
  readonly request: PreviewRecallInput;
  readonly edits: Edits;
  readonly stage: Stage;
}

function suggestedFields(suggestion: MemoriseDraft | null): Edits {
  if (!suggestion) return {};
  return suggestion.mode === "qa"
    ? { question: suggestion.front, answer: suggestion.back }
    : { phrase: missingPhrase(suggestion.front) ?? "" };
}

function clozeMarker(phrase: string) {
  return `{{c1::${phrase}}}`;
}

function clozeFront({ text, suggestion }: PreviewRecallResult, phrase: string) {
  const at = text.indexOf(phrase);
  if (!phrase || at === -1) return "";
  if (
    suggestion?.mode === "cloze" &&
    missingPhrase(suggestion.front) === phrase
  )
    return suggestion.front;

  const before = text.slice(0, at);
  const after = text.slice(at + phrase.length);
  const prefix = before.split("\n\n").at(-1) ?? "";
  const suffix = after.split("\n\n", 1)[0] ?? "";
  return prefix + clozeMarker(phrase) + suffix;
}

function cardFields({ request, edits, stage }: Editor) {
  const preview = "preview" in stage ? stage.preview : null;
  const { question = "", answer = "", phrase = "" } = edits;
  const draft = MemoriseDraftSchema.safeParse(
    request.mode === "qa"
      ? { mode: "qa", front: question, back: answer }
      : {
          mode: "cloze",
          front: preview ? clozeFront(preview, phrase.trim()) : "",
        },
  ).data;
  return { preview, question, answer, phrase, draft };
}

function SourcePreview({
  preview,
  source,
}: {
  readonly preview: PreviewRecallResult;
  readonly source: MemoriseSource;
}) {
  return (
    <figure className="space-y-1.5 border-l-2 border-evergreen pl-3 [overflow-wrap:anywhere]">
      <blockquote
        className="max-h-28 overflow-y-auto font-serif text-base leading-relaxed whitespace-pre-wrap focus-visible:ring-2 focus-visible:ring-ring"
        tabIndex={0}
      >
        {preview.text}
      </blockquote>
      <figcaption className="text-xs text-muted-foreground">
        {source.kind === "note" && "Saved Note · "}
        {preview.title}
        {preview.author && ` · ${preview.author}`}
      </figcaption>
    </figure>
  );
}

function CardFields({
  mode,
  fields,
  readOnly,
  onEdit,
}: {
  readonly mode: MemoriseDraft["mode"];
  readonly fields: ReturnType<typeof cardFields>;
  readonly readOnly: boolean;
  readonly onEdit: (change: Edits) => void;
}) {
  if (mode === "qa") {
    return (
      <>
        <Field>
          <FieldLabel>Question</FieldLabel>
          <Textarea
            className="min-h-16"
            rows={2}
            required
            readOnly={readOnly}
            value={fields.question}
            onValueChange={(question) => onEdit({ question })}
          />
        </Field>
        <Field>
          <FieldLabel>Answer</FieldLabel>
          <Textarea
            className="min-h-16"
            rows={2}
            required
            readOnly={readOnly}
            value={fields.answer}
            onValueChange={(answer) => onEdit({ answer })}
          />
        </Field>
        {fields.question.trim() && fields.answer.trim() && !fields.draft && (
          <p role="alert">Shorten the question or answer to fit on a card.</p>
        )}
      </>
    );
  }
  const invalid =
    fields.preview !== null && fields.phrase !== "" && !fields.draft;
  return (
    <>
      <Field invalid={invalid} className="group/phrase">
        <FieldLabel>Missing phrase</FieldLabel>
        <Textarea
          className="min-h-16"
          rows={2}
          required
          readOnly={readOnly}
          value={fields.phrase}
          onValueChange={(phrase) => onEdit({ phrase })}
        />
        <FieldDescription className="group-data-invalid/phrase:text-destructive">
          {invalid && fields.preview?.text.includes(fields.phrase.trim())
            ? "Choose a shorter passage without braces or use a question."
            : "Enter the exact words to hide in the passage."}
        </FieldDescription>
      </Field>
      {fields.draft && (
        <p className="max-h-28 overflow-y-auto whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {fields.draft.front.replace(
            clozeMarker(fields.phrase.trim()),
            "____",
          )}
        </p>
      )}
    </>
  );
}

function DraftPanel({
  editor,
  fields,
  onMode,
  onEdit,
}: {
  readonly editor: Editor;
  readonly fields: ReturnType<typeof cardFields>;
  readonly onMode: (mode: PreviewRecallInput["mode"]) => void;
  readonly onEdit: (change: Edits) => void;
}) {
  const { request, stage } = editor;
  const { preview } = fields;
  const locked = stage.kind === "saving" || stage.kind === "retry";
  if (stage.kind === "unavailable") {
    return <p role="alert">You no longer have access to this source.</p>;
  }
  return (
    <div className="-mx-1 min-h-0 space-y-3 overflow-y-auto px-1 py-1">
      {preview && <SourcePreview preview={preview} source={request.source} />}
      <SegmentedControl
        aria-label="Card type"
        className="h-11 w-full"
        disabled={locked}
        value={request.mode}
        onValueChange={(mode) => {
          if (mode === "qa" || mode === "cloze") onMode(mode);
        }}
      >
        <SegmentedControlIndicator className="motion-reduce:transition-none" />
        <SegmentedControlItem
          value="qa"
          className="h-10 flex-1 px-1 whitespace-normal"
        >
          Question &amp; answer
        </SegmentedControlItem>
        <SegmentedControlItem
          value="cloze"
          className="h-10 flex-1 px-1 whitespace-normal"
        >
          Missing phrase
        </SegmentedControlItem>
      </SegmentedControl>
      {stage.kind === "loading" && (
        <p role="status">Loading the source. You can start typing.</p>
      )}
      {preview?.suggestion === null && (
        <p role="status">No suggestion available. Write your own card.</p>
      )}
      <CardFields
        mode={request.mode}
        fields={fields}
        readOnly={locked}
        onEdit={onEdit}
      />
      {preview && (
        <div className="space-y-1 text-muted-foreground">
          {preview.paused && (
            <p>Learning is paused. Adding this card will resume it.</p>
          )}
          <p>
            {preview.eligible
              ? "This card can appear in daily Review."
              : "This document is unread. Choose “Mark as read” to archive it or “Keep in Second Brain” to include this card in daily Review."}
          </p>
        </div>
      )}
      {stage.kind === "failed" && (
        <p role="alert">
          Could not load the source. Retry before adding this card.
        </p>
      )}
      {stage.kind === "stale" && (
        <p role="alert">
          The source changed. Check the latest version before you add this card.
        </p>
      )}
      {stage.kind === "retry" && (
        <p role="alert">
          Could not confirm the save. Retry to check without adding a second
          card.
        </p>
      )}
    </div>
  );
}

export function MemoriseDialog({
  source,
  disabled,
  onAdded,
}: {
  readonly source: MemoriseSource;
  readonly disabled?: boolean;
  readonly onAdded?: () => void;
}) {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [editor, setEditor] = useState<Editor | null>(null);
  const active = useRef<PreviewRecallInput | null>(null);
  useEffect(
    () => () => {
      active.current = null;
    },
    [],
  );

  function close() {
    active.current = null;
    setEditor(null);
  }

  async function load(mode: PreviewRecallInput["mode"], edits: Edits) {
    const request = { source, mode };
    active.current = request;
    setEditor({ request, edits, stage: { kind: "loading" } });
    const generation = getOfflineStoreGeneration();
    let stage: Stage;
    try {
      const preview = await previewRecall(
        createApiClient({ expectedOwnerId }),
        request,
      );
      stage = { kind: "ready", preview };
    } catch (error) {
      stage = { kind: isAuthRejectedError(error) ? "unavailable" : "failed" };
    }
    if (
      active.current !== request ||
      generation !== getOfflineStoreGeneration()
    )
      return;
    const defaults =
      stage.kind === "ready" ? suggestedFields(stage.preview.suggestion) : {};
    setEditor((current) =>
      current?.request === request
        ? { request, stage, edits: { ...defaults, ...current.edits } }
        : current,
    );
  }

  const fields = editor && cardFields(editor);
  const preview = fields?.preview;
  const stage = editor?.stage;
  const saving = stage?.kind === "saving";
  const retry = stage?.kind === "retry" ? stage.input : null;

  async function add() {
    if (
      !editor ||
      !preview ||
      !fields?.draft ||
      saving ||
      stage?.kind === "stale"
    )
      return;
    const input = retry ?? {
      operationId: globalThis.crypto.randomUUID(),
      source: editor.request.source,
      version: preview.version,
      draft: fields.draft,
    };
    const generation = getOfflineStoreGeneration();
    const current = () =>
      active.current === editor.request &&
      generation === getOfflineStoreGeneration();
    setEditor({ ...editor, stage: { kind: "saving", preview } });
    try {
      await memorise(createApiClient({ expectedOwnerId }), input);
    } catch (error) {
      if (!current()) return;
      const failure: Stage = isAuthRejectedError(error)
        ? { kind: "unavailable" }
        : error instanceof ApiClientError && error.status === 409
          ? { kind: "stale", preview }
          : { kind: "retry", preview, input };
      setEditor({ ...editor, stage: failure });
      return;
    }
    if (!current()) return;
    close();
    toast.success("Added to Review.");
    onAdded?.();
  }

  return (
    <Dialog
      open={editor !== null}
      closeOnOutsidePress={false}
      dismissible={!saving}
      onOpenChange={(open) => {
        if (open) void load("qa", {});
        else close();
      }}
    >
      <DialogTrigger disabled={disabled} className="min-h-11 px-2.5 text-sm">
        <Brain aria-hidden="true" />
        Memorise
      </DialogTrigger>
      <DialogBackdrop className="motion-reduce:transition-none" />
      <DialogContent
        initialFocus="content"
        className="max-h-[calc(100dvh-2rem)] p-4 font-sans text-sm motion-reduce:transition-none sm:p-6"
      >
        <div className="space-y-1">
          <DialogTitle>Memorise</DialogTitle>
          <DialogDescription>
            {source.kind === "selection"
              ? "“Add to Review” saves this Highlight and one card together."
              : "Edit one card before you add it to Review."}
          </DialogDescription>
        </div>
        {editor && fields && stage && (
          <>
            <DraftPanel
              editor={editor}
              fields={fields}
              onMode={(mode) => void load(mode, editor.edits)}
              onEdit={(change) =>
                setEditor(
                  (current) =>
                    current && {
                      ...current,
                      edits: { ...current.edits, ...change },
                    },
                )
              }
            />
            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose disabled={saving} className="min-h-11">
                Cancel
              </DialogClose>
              {stage.kind === "failed" || stage.kind === "stale" ? (
                <Button
                  type="button"
                  className="min-h-11"
                  onClick={() => load(editor.request.mode, editor.edits)}
                >
                  Retry preview
                </Button>
              ) : (
                stage.kind !== "unavailable" && (
                  <Button
                    type="button"
                    className="min-h-11"
                    variant="evergreen"
                    disabled={!preview || !fields.draft || saving}
                    focusableWhenDisabled={saving}
                    data-agent-confirm="Adds this card to Review and resumes learning for its source"
                    onClick={add}
                  >
                    {saving ? "Adding..." : retry ? "Retry" : "Add to Review"}
                  </Button>
                )
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
