"use client";

import type { ResolvedHighlightAnchor } from "@almetia/schemas";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  FieldLabel,
  MarkdownContent,
  MarkdownEditor,
  PassageContent,
  Switch,
  SwitchThumb,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  Highlighter,
  LocateFixed,
  Pencil,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { passageHref } from "@/lib/passage";
import { PassageLink } from "./reader-return";
import {
  createApiClient,
  createHighlight,
  deleteHighlight,
  type HighlightItem,
  updateHighlight,
  upgradeRecallCard,
} from "@/lib/api";
import { normalizeOptionalText, parseTargetConflict } from "@/lib/portal-m2";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";

function HighlightStatusBadge({
  resolved,
}: {
  readonly resolved: ResolvedHighlightAnchor | undefined;
}) {
  if (resolved === undefined || resolved.status === "exact") {
    return null;
  }
  if (resolved.status === "reanchored") {
    return <Badge variant="outline">Re-anchored</Badge>;
  }
  return <Badge variant="destructive">Unanchored</Badge>;
}

export function DocumentHighlightsSidebar({
  from,
  documentId,
  highlights,
  resolvedByHighlightId,
  enrolledHighlightIds,
  busyEnrolmentId = null,
  onToggleEnrolment,
  onHighlightEnrolled,
  onLocateHighlight,
  onHighlightsChanged,
}: {
  readonly from?: string;
  readonly documentId: string;
  readonly highlights: readonly HighlightItem[];
  readonly resolvedByHighlightId: ReadonlyMap<string, ResolvedHighlightAnchor>;
  readonly enrolledHighlightIds?: ReadonlySet<string> | undefined;
  readonly busyEnrolmentId?: string | null | undefined;
  readonly onToggleEnrolment?:
    ((highlightId: string, nextEnrolled: boolean) => void) | undefined;
  readonly onHighlightEnrolled?: ((highlightId: string) => void) | undefined;
  readonly onLocateHighlight: (highlightId: string) => void;
  readonly onHighlightsChanged: () => Promise<void>;
}) {
  const [highlightText, setHighlightText] = useState("");
  const [highlightNote, setHighlightNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [editingHighlight, setEditingHighlight] =
    useState<HighlightItem | null>(null);
  const [editText, setEditText] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editConflictMessage, setEditConflictMessage] = useState<string | null>(
    null,
  );
  const [deletingHighlightId, setDeletingHighlightId] = useState<string | null>(
    null,
  );
  const resolveMediaUrl = useResolvedMarkdownMedia(
    highlights.map((hl) => hl.note),
  );

  async function handleAddHighlight(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (highlightText.trim().length === 0) return;
    setSubmitting(true);
    try {
      const client = createApiClient();
      const res = await createHighlight(client, {
        documentId,
        text: highlightText.trim(),
        ...(highlightNote.trim().length > 0
          ? { note: highlightNote.trim() }
          : {}),
        color: "amber",
      });
      setHighlightText("");
      setHighlightNote("");
      toast.success(
        res.recallCardCreated
          ? "Highlight saved and enrolled in Review."
          : "Highlight saved.",
      );
      await onHighlightsChanged();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save Highlight.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpgrade(highlightId: string, mode: "cloze" | "qa") {
    try {
      const client = createApiClient();
      const res = await upgradeRecallCard(client, { highlightId, mode });
      onHighlightEnrolled?.(highlightId);
      toast.success(
        `Created active ${res.card.mode} Recall Card: ${res.card.front.slice(0, 72)}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to upgrade card.",
      );
    }
  }

  function openEditDialog(item: HighlightItem) {
    setEditingHighlight(item);
    setEditText(item.text);
    setEditNote(item.note ?? "");
    setEditConflictMessage(null);
  }

  async function handleEditSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editingHighlight === null || editText.trim().length === 0) return;
    setEditSaving(true);
    setEditConflictMessage(null);
    try {
      const client = createApiClient();
      await updateHighlight(client, {
        id: editingHighlight.id,
        text: editText.trim(),
        note: normalizeOptionalText(editNote),
      });
      setEditingHighlight(null);
      toast.success("Highlight updated.");
      await onHighlightsChanged();
    } catch (err) {
      const conflict = parseTargetConflict(err);
      if (conflict !== null) {
        setEditConflictMessage(conflict.message);
      } else {
        toast.error(
          err instanceof Error ? err.message : "Failed to update Highlight.",
        );
      }
    } finally {
      setEditSaving(false);
    }
  }

  async function handleDeleteHighlight(highlightId: string) {
    setDeletingHighlightId(highlightId);
    try {
      const client = createApiClient();
      await deleteHighlight(client, highlightId);
      toast.success("Highlight deleted.");
      await onHighlightsChanged();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to delete Highlight.",
      );
    } finally {
      setDeletingHighlightId((prev) => (prev === highlightId ? null : prev));
    }
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle level={2} className="flex items-center gap-2 text-sm">
            <Highlighter
              className="size-4 text-foreground"
              aria-hidden="true"
            />
            <span>Capture Highlight</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => void handleAddHighlight(event)}
            className="flex flex-col gap-3"
          >
            <Field>
              <FieldLabel>Highlight passage</FieldLabel>
              <Textarea
                required
                value={highlightText}
                onValueChange={setHighlightText}
                placeholder="Paste or type a passage worth keeping..."
              />
            </Field>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                Reflection note
              </span>
              <MarkdownEditor
                documentKey="doc-hl-capture"
                value={highlightNote}
                onChange={setHighlightNote}
                aria-label="Reflection note"
                toolbar="compact"
                disabled={submitting}
                minHeightClassName="min-h-20"
                placeholder="Optional reflection note"
              />
            </div>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? "Saving..." : "Save Highlight"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-muted-foreground">
          Highlights ({highlights.length})
        </h2>
        {highlights.map((hl) => {
          const resolved = resolvedByHighlightId.get(hl.id);
          const canLocate =
            resolved !== undefined && resolved.status !== "unanchored";
          const isDeleting = deletingHighlightId === hl.id;
          return (
            <Card key={hl.id}>
              <CardContent className="flex flex-col gap-2.5 pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <HighlightStatusBadge resolved={resolved} />
                  <PassageLink
                    href={passageHref({ id: hl.id, documentId: null }, from)}
                    className="inline-flex min-h-10 items-center text-xs text-accent hover:underline focus-visible:ring-2"
                  >
                    Notes and Projects
                  </PassageLink>
                  {canLocate ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => onLocateHighlight(hl.id)}
                    >
                      <LocateFixed className="size-3" aria-hidden="true" />
                      <span>Locate</span>
                    </Button>
                  ) : null}
                </div>
                <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm break-words text-highlight-foreground">
                  <PassageContent text={hl.text} />
                </blockquote>
                {hl.note ? (
                  <MarkdownContent
                    content={hl.note}
                    variant="compact"
                    resolveMediaUrl={resolveMediaUrl}
                    className="text-xs text-muted-foreground"
                  />
                ) : null}
                {onToggleEnrolment !== undefined ? (
                  <Field className="flex-row items-center justify-between gap-2 border-t border-gray-alpha-100 pt-2">
                    <FieldLabel className="mb-0 text-xs font-medium text-muted-foreground">
                      Enrol in learning
                    </FieldLabel>
                    <Switch
                      checked={enrolledHighlightIds?.has(hl.id) ?? false}
                      disabled={busyEnrolmentId === hl.id}
                      onCheckedChange={(checked) =>
                        onToggleEnrolment(hl.id, checked)
                      }
                    >
                      <SwitchThumb />
                    </Switch>
                  </Field>
                ) : null}
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isDeleting}
                    onClick={() => openEditDialog(hl)}
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                    <span>Edit</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isDeleting}
                    onClick={() => void handleUpgrade(hl.id, "cloze")}
                  >
                    <Sparkles className="size-3" aria-hidden="true" />
                    <span>Make Cloze</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isDeleting}
                    onClick={() => void handleUpgrade(hl.id, "qa")}
                  >
                    <span>Make Q&amp;A</span>
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger
                      variant="ghost"
                      size="sm"
                      disabled={isDeleting}
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                      <span>Delete</span>
                    </AlertDialogTrigger>
                    <AlertDialogBackdrop />
                    <AlertDialogContent>
                      <AlertDialogTitle>Delete Highlight?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This removes the Highlight and its linked Recall Cards.
                        Repeat imports will not bring this Highlight back.
                      </AlertDialogDescription>
                      <div className="flex justify-end gap-2">
                        <AlertDialogClose variant="outline">
                          Cancel
                        </AlertDialogClose>
                        <AlertDialogClose
                          variant="destructive"
                          value="confirm"
                          data-agent-confirm="Soft-deletes the Document Highlight and its Recall Cards"
                          disabled={isDeleting}
                          onClick={() => void handleDeleteHighlight(hl.id)}
                        >
                          {isDeleting ? "Deleting..." : "Delete Highlight"}
                        </AlertDialogClose>
                      </div>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Dialog
        open={editingHighlight !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditingHighlight(null);
            setEditConflictMessage(null);
          }
        }}
      >
        <DialogBackdrop />
        <DialogContent className="max-w-lg">
          <DialogTitle>Edit Highlight</DialogTitle>
          <DialogDescription>
            Update passage text or reflection note. Repeat imports keep your
            edits intact.
          </DialogDescription>
          <form
            onSubmit={(event) => void handleEditSubmit(event)}
            className="flex flex-col gap-3"
          >
            {editConflictMessage !== null ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
              >
                <AlertCircle
                  className="mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{editConflictMessage}</span>
              </div>
            ) : null}
            <Field>
              <FieldLabel>Highlight passage</FieldLabel>
              <Textarea
                required
                disabled={editSaving}
                value={editText}
                onValueChange={setEditText}
              />
            </Field>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                Reflection note
              </span>
              <MarkdownEditor
                documentKey={`doc-hl-edit:${editingHighlight?.id ?? "none"}`}
                value={editNote}
                onChange={setEditNote}
                aria-label="Reflection note"
                toolbar="compact"
                disabled={editSaving}
                minHeightClassName="min-h-20"
                placeholder="Optional reflection note"
              />
            </div>
            <div className="mt-2 flex justify-end gap-2">
              <DialogClose disabled={editSaving}>Cancel</DialogClose>
              <Button type="submit" disabled={editSaving}>
                {editSaving ? "Saving..." : "Save changes"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
