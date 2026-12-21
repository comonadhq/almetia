"use client";

import type {
  ItemSubject,
  LearningEnrolmentStatus,
  LearningSubject,
  ProjectStatus,
} from "@almetia/schemas";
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
  buttonVariants,
  Card,
  CardContent,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Field,
  FieldLabel,
  Input,
  MarkdownContent,
  MarkdownEditor,
  PassageContent,
  Switch,
  SwitchThumb,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  BookOpen,
  BookText,
  Download,
  PauseCircle,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";
import { passageHref } from "@/lib/passage";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import { ProjectEmailAliasCard } from "@/components/projects/project-email-alias-card";
import { ProjectSuggestedInboxCard } from "@/components/routing/project-suggestions-strip";
import {
  addProjectItems,
  ApiClientError,
  bulkPauseProjectLearning,
  createApiClient,
  createSpaceExport,
  type DocumentItem,
  deleteProject,
  fetchSpaceMe,
  fetchTriageQueue,
  type HighlightItem,
  listHighlights,
  listLearningEnrolmentsForSubjects,
  listNotes,
  loadProjectDetail,
  type NoteItem,
  type ProjectDetail,
  type ProjectDetailDocument,
  type ProjectDetailHighlight,
  type ProjectDetailNote,
  removeProjectItems,
  resolveMediaUrls,
  setLearningEnrolment,
  setProjectLearningPaused,
  updateProject,
} from "@/lib/api";
import { createLatestRequestGuard } from "@/lib/latest-request";
import {
  formatBrainStatusLabel,
  formatCount,
  formatMembershipLabel,
  formatReadingStatusLabel,
  formatSourceLabel,
  membershipBadgeVariant,
} from "@/lib/portal-m2";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { downloadExportZip } from "@/lib/zip";

type LoadStatus = "loading" | "ready" | "not_found" | "error";

function AddItemsDialog({
  projectId,
  existingDocumentIds,
  existingExplicitHighlightIds,
  existingNoteIds,
  open,
  onOpenChange,
  onChanged,
}: {
  readonly projectId: string;
  readonly existingDocumentIds: ReadonlySet<string>;
  readonly existingExplicitHighlightIds: ReadonlySet<string>;
  readonly existingNoteIds: ReadonlySet<string>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<"documents" | "highlights" | "notes">(
    "documents",
  );
  const [docs, setDocs] = useState<readonly DocumentItem[]>([]);
  const [highlightsList, setHighlightsList] = useState<
    readonly HighlightItem[]
  >([]);
  const [notesList, setNotesList] = useState<readonly NoteItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [addingKey, setAddingKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    async function loadCandidates() {
      setLoading(true);
      try {
        const client = createApiClient();
        const [docsRes, hlRes, notesRes] = await Promise.allSettled([
          fetchTriageQueue(client, { limit: 100 }),
          listHighlights(client, { limit: 100 }),
          listNotes(client),
        ]);
        if (!active) return;
        setDocs(docsRes.status === "fulfilled" ? docsRes.value.documents : []);
        setHighlightsList(
          hlRes.status === "fulfilled" ? hlRes.value.highlights : [],
        );
        setNotesList(
          notesRes.status === "fulfilled" ? notesRes.value.notes : [],
        );
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }
    void loadCandidates();
    return () => {
      active = false;
    };
  }, [open]);

  async function handleAdd(item: ItemSubject, key: string) {
    setAddingKey(key);
    try {
      const client = createApiClient();
      const res = await addProjectItems(client, {
        projectId,
        items: [item],
      });
      toast.success(
        res.addedCount > 0 ? "Item added to Project." : "Item already added.",
      );
      await onChanged();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not add item to Project.",
      );
    } finally {
      setAddingKey((prev) => (prev === key ? null : prev));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent className="max-w-xl">
        <DialogTitle>Add items to Project</DialogTitle>
        <DialogDescription>
          Attach Documents, Highlights, or Evergreen Notes to this Project.
        </DialogDescription>

        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (
              next === "documents" ||
              next === "highlights" ||
              next === "notes"
            ) {
              setTab(next);
            }
          }}
        >
          <TabsList aria-label="Item type to add">
            <TabsTab value="documents">Documents ({docs.length})</TabsTab>
            <TabsTab value="highlights">
              Highlights ({highlightsList.length})
            </TabsTab>
            <TabsTab value="notes">Notes ({notesList.length})</TabsTab>
          </TabsList>

          <TabsPanel value="documents" className="max-h-80 overflow-y-auto">
            {loading ? (
              <p className="py-4 text-sm text-muted-foreground">
                Loading Documents...
              </p>
            ) : docs.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                No Documents available yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {docs.map((doc) => {
                  const alreadyIn = existingDocumentIds.has(doc.id);
                  const key = `doc:${doc.id}`;
                  return (
                    <li
                      key={doc.id}
                      className="flex items-center justify-between gap-3 rounded-material-base bg-gray-alpha-100 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {doc.title}
                        </p>
                        {doc.author ? (
                          <p className="truncate text-xs text-muted-foreground">
                            {doc.author}
                          </p>
                        ) : null}
                      </div>
                      {alreadyIn ? (
                        <Badge variant="evergreen">Added</Badge>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={addingKey === key}
                          onClick={() =>
                            void handleAdd(
                              { kind: "document", documentId: doc.id },
                              key,
                            )
                          }
                        >
                          {addingKey === key ? "Adding..." : "Add"}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </TabsPanel>

          <TabsPanel value="highlights" className="max-h-80 overflow-y-auto">
            {loading ? (
              <p className="py-4 text-sm text-muted-foreground">
                Loading Highlights...
              </p>
            ) : highlightsList.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                No Highlights available yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {highlightsList.map((hl) => {
                  const alreadyIn = existingExplicitHighlightIds.has(hl.id);
                  const key = `hl:${hl.id}`;
                  return (
                    <li
                      key={hl.id}
                      className="flex items-center justify-between gap-3 rounded-material-base bg-gray-alpha-100 px-3 py-2"
                    >
                      <p className="line-clamp-2 min-w-0 text-sm text-foreground">
                        {hl.text}
                      </p>
                      {alreadyIn ? (
                        <Badge variant="evergreen">Added</Badge>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={addingKey === key}
                          onClick={() =>
                            void handleAdd(
                              { kind: "highlight", highlightId: hl.id },
                              key,
                            )
                          }
                        >
                          {addingKey === key ? "Adding..." : "Add"}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </TabsPanel>

          <TabsPanel value="notes" className="max-h-80 overflow-y-auto">
            {loading ? (
              <p className="py-4 text-sm text-muted-foreground">
                Loading Notes...
              </p>
            ) : notesList.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                No Evergreen Notes available yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {notesList.map((note) => {
                  const alreadyIn = existingNoteIds.has(note.id);
                  const key = `note:${note.id}`;
                  return (
                    <li
                      key={note.id}
                      className="flex items-center justify-between gap-3 rounded-material-base bg-gray-alpha-100 px-3 py-2"
                    >
                      <p className="truncate text-sm font-medium text-foreground">
                        {note.title}
                      </p>
                      {alreadyIn ? (
                        <Badge variant="evergreen">Added</Badge>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={addingKey === key}
                          onClick={() =>
                            void handleAdd(
                              { kind: "note", noteId: note.id },
                              key,
                            )
                          }
                        >
                          {addingKey === key ? "Adding..." : "Add"}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </TabsPanel>
        </Tabs>

        <div className="flex justify-end">
          <DialogClose>Done</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function EditProjectDialog({
  projectId,
  initialName,
  initialDescription,
  open,
  onOpenChange,
  onSaved,
}: {
  readonly projectId: string;
  readonly initialName: string;
  readonly initialDescription: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submittedName = name;
    const submittedDescription = description;
    if (submittedName.trim().length === 0) return;
    setSaving(true);
    setEditError(null);
    try {
      const client = createApiClient();
      await updateProject(client, {
        id: projectId,
        name: submittedName.trim(),
        descriptionMarkdown: submittedDescription.trim(),
      });
      toast.success("Project updated.");
      if (mountedRef.current) {
        onOpenChange(false);
      }
      await onSaved();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (mountedRef.current) {
          setEditError(err.message);
        }
      } else {
        toast.error(
          err instanceof Error ? err.message : "Could not update Project.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent>
        <DialogTitle>Edit Project</DialogTitle>
        <DialogDescription>
          Update this Project name or description.
        </DialogDescription>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-4"
        >
          {editError !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{editError}</span>
            </div>
          ) : null}

          <Field>
            <FieldLabel>Project name</FieldLabel>
            <Input
              required
              disabled={saving}
              value={name}
              onValueChange={setName}
            />
          </Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">
              Description
            </span>
            <MarkdownEditor
              documentKey={`edit-project:${projectId}`}
              value={description}
              onChange={setDescription}
              aria-label="Description"
              toolbar="compact"
              disabled={saving}
              minHeightClassName="min-h-24"
            />
          </div>
          <div className="flex justify-end gap-2">
            <DialogClose disabled={saving}>Cancel</DialogClose>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save changes"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProjectDocumentsSection({
  projectId,
  documents,
  busyKey,
  onRemove,
}: {
  readonly projectId: string;
  readonly documents: readonly ProjectDetailDocument[];
  readonly busyKey: string | null;
  readonly onRemove: (item: ItemSubject, key: string) => void;
}) {
  return (
    <section
      aria-labelledby="project-documents-heading"
      className="flex flex-col gap-3"
    >
      <h2
        id="project-documents-heading"
        className="text-base font-semibold tracking-tight text-foreground"
      >
        Documents ({documents.length})
      </h2>
      {documents.length === 0 ? (
        <p className="rounded-material-base bg-gray-alpha-100 px-4 py-3 text-sm text-muted-foreground">
          No Documents attached to this Project yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {documents.map((doc) => {
            const key = `doc:${doc.id}`;
            const brainLabel = formatBrainStatusLabel(doc.brainStatus);
            return (
              <li key={doc.id}>
                <Card>
                  <CardContent className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <Link
                        data-reader-row={`document:${doc.id}`}
                        href={buildDocumentReaderHref(
                          doc.id,
                          `/projects/${projectId}`,
                        )}
                        className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground hover:underline"
                      >
                        <BookOpen
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="truncate">{doc.title}</span>
                      </Link>
                      {doc.author ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {doc.author}
                        </p>
                      ) : null}
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {brainLabel !== null ? (
                          <Badge
                            variant={
                              doc.brainStatus === "evergreen"
                                ? "evergreen"
                                : "primary"
                            }
                          >
                            {brainLabel}
                          </Badge>
                        ) : null}
                        <Badge variant="outline">
                          {formatReadingStatusLabel(doc.readingStatus)}
                        </Badge>
                        <Badge variant="outline">
                          {formatSourceLabel(doc.kind)}
                        </Badge>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="self-start sm:self-center"
                      disabled={busyKey === key}
                      onClick={() =>
                        onRemove({ kind: "document", documentId: doc.id }, key)
                      }
                    >
                      <X className="size-3.5" aria-hidden="true" />
                      <span>Remove</span>
                    </Button>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ProjectHighlightsSection({
  projectId,
  highlights,
  enrolledHighlightIds,
  busyEnrolmentKey,
  busyKey,
  resolveMediaUrl,
  onToggleEnrolment,
  onRemove,
}: {
  readonly projectId: string;
  readonly highlights: readonly ProjectDetailHighlight[];
  readonly enrolledHighlightIds: ReadonlySet<string>;
  readonly busyEnrolmentKey: string | null;
  readonly busyKey: string | null;
  readonly resolveMediaUrl: (mediaId: string) => string | null;
  readonly onToggleEnrolment: (
    subject: LearningSubject,
    enrol: boolean,
  ) => void;
  readonly onRemove: (item: ItemSubject, key: string) => void;
}) {
  return (
    <section
      aria-labelledby="project-highlights-heading"
      className="flex flex-col gap-3"
    >
      <h2
        id="project-highlights-heading"
        className="text-base font-semibold tracking-tight text-foreground"
      >
        Highlights ({highlights.length})
      </h2>
      {highlights.length === 0 ? (
        <p className="rounded-material-base bg-gray-alpha-100 px-4 py-3 text-sm text-muted-foreground">
          Highlights attached directly or inherited from member Documents appear
          here.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {highlights.map((hl) => {
            const key = `hl:${hl.id}`;
            const canRemoveExplicit =
              hl.membership === "explicit" ||
              hl.membership === "explicit_and_inherited";
            return (
              <li key={hl.id}>
                <Card>
                  <CardContent className="flex flex-col gap-3 pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={membershipBadgeVariant(hl.membership)}>
                          {formatMembershipLabel(hl.membership)}
                        </Badge>
                        {hl.documentId !== null ? (
                          <Link
                            data-reader-row={`source:${hl.id}`}
                            href={passageHref(hl, `/projects/${projectId}`)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                          >
                            <BookOpen className="size-3.5" aria-hidden="true" />
                            <span>{hl.documentTitle ?? "Open Document"}</span>
                          </Link>
                        ) : (
                          <span className="text-xs font-medium text-muted-foreground">
                            {hl.documentTitle ?? "Standalone Highlight"}
                          </span>
                        )}
                      </div>

                      {canRemoveExplicit ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busyKey === key}
                          onClick={() =>
                            onRemove(
                              { kind: "highlight", highlightId: hl.id },
                              key,
                            )
                          }
                        >
                          <X className="size-3.5" aria-hidden="true" />
                          <span>Remove</span>
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          Via Document
                        </span>
                      )}
                    </div>

                    <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed break-words text-highlight-foreground">
                      <Link
                        data-reader-row={key}
                        href={passageHref(hl, `/projects/${projectId}`)}
                        className="block hover:underline underline-offset-4 focus-visible:ring-2"
                      >
                        <PassageContent text={hl.text} />
                      </Link>
                    </blockquote>

                    {hl.note ? (
                      <MarkdownContent
                        content={hl.note}
                        variant="compact"
                        resolveMediaUrl={resolveMediaUrl}
                        className="text-sm text-muted-foreground"
                      />
                    ) : null}

                    <Field className="flex-row items-center justify-between gap-2 border-t border-gray-alpha-100 pt-2">
                      <FieldLabel className="mb-0 text-xs font-medium text-muted-foreground">
                        Enrol in learning
                      </FieldLabel>
                      <Switch
                        checked={enrolledHighlightIds.has(hl.id)}
                        disabled={busyEnrolmentKey === `highlight:${hl.id}`}
                        onCheckedChange={(checked) =>
                          onToggleEnrolment(
                            { kind: "highlight", highlightId: hl.id },
                            checked,
                          )
                        }
                      >
                        <SwitchThumb />
                      </Switch>
                    </Field>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ProjectNotesSection({
  notes,
  enrolledNoteIds,
  busyEnrolmentKey,
  busyKey,
  resolveMediaUrl,
  onToggleEnrolment,
  onRemove,
}: {
  readonly notes: readonly ProjectDetailNote[];
  readonly enrolledNoteIds: ReadonlySet<string>;
  readonly busyEnrolmentKey: string | null;
  readonly busyKey: string | null;
  readonly resolveMediaUrl: (mediaId: string) => string | null;
  readonly onToggleEnrolment: (
    subject: LearningSubject,
    enrol: boolean,
  ) => void;
  readonly onRemove: (item: ItemSubject, key: string) => void;
}) {
  return (
    <section
      aria-labelledby="project-notes-heading"
      className="flex flex-col gap-3"
    >
      <h2
        id="project-notes-heading"
        className="text-base font-semibold tracking-tight text-foreground"
      >
        Evergreen Notes ({notes.length})
      </h2>
      {notes.length === 0 ? (
        <p className="rounded-material-base bg-gray-alpha-100 px-4 py-3 text-sm text-muted-foreground">
          No Evergreen Notes attached to this Project yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {notes.map((note) => {
            const key = `note:${note.id}`;
            return (
              <li key={note.id}>
                <Card>
                  <CardContent className="flex flex-col gap-3 pt-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <Link
                          data-reader-row={key}
                          href={`/notes/${note.id}`}
                          className="inline-flex items-center gap-2 text-sm font-semibold text-foreground hover:underline"
                        >
                          <BookText
                            className="size-4 shrink-0 text-evergreen"
                            aria-hidden="true"
                          />
                          <span>{note.title}</span>
                        </Link>
                        {note.bodyMarkdown.trim().length > 0 ? (
                          <MarkdownContent
                            content={note.bodyMarkdown}
                            variant="compact"
                            resolveMediaUrl={resolveMediaUrl}
                            className="mt-1 line-clamp-3 text-sm text-muted-foreground"
                          />
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busyKey === key}
                        onClick={() =>
                          onRemove({ kind: "note", noteId: note.id }, key)
                        }
                      >
                        <X className="size-3.5" aria-hidden="true" />
                        <span>Remove</span>
                      </Button>
                    </div>
                    <Field className="flex-row items-center justify-between gap-2 border-t border-gray-alpha-100 pt-2">
                      <FieldLabel className="mb-0 text-xs font-medium text-muted-foreground">
                        Enrol in learning
                      </FieldLabel>
                      <Switch
                        checked={enrolledNoteIds.has(note.id)}
                        disabled={busyEnrolmentKey === `note:${note.id}`}
                        onCheckedChange={(checked) =>
                          onToggleEnrolment(
                            { kind: "note", noteId: note.id },
                            checked,
                          )
                        }
                      >
                        <SwitchThumb />
                      </Switch>
                    </Field>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ProjectLearningControlsCard({
  learningPaused,
  activeEnrolmentCount,
  pausedEnrolmentCount,
  busyKey,
  bulkPauseOpen,
  onBulkPauseOpenChange,
  onToggleLearningPaused,
  onBulkPauseStatus,
}: {
  readonly learningPaused: boolean;
  readonly activeEnrolmentCount: number;
  readonly pausedEnrolmentCount: number;
  readonly busyKey: string | null;
  readonly bulkPauseOpen: boolean;
  readonly onBulkPauseOpenChange: (open: boolean) => void;
  readonly onToggleLearningPaused: (paused: boolean) => void;
  readonly onBulkPauseStatus: (status: "paused" | "active") => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                Learning &amp; Review
              </h2>
              <Badge variant={learningPaused ? "outline" : "evergreen"}>
                {learningPaused ? "Learning paused" : "Learning active"}
              </Badge>
              <Badge variant="outline">
                {formatCount(activeEnrolmentCount, "enrolled", "enrolled")}
              </Badge>
              {pausedEnrolmentCount > 0 ? (
                <Badge variant="outline">
                  {formatCount(pausedEnrolmentCount, "paused", "paused")}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              Pausing Project learning pauses this Project review queue and
              excludes Project-only items from global daily review while shared
              active Project items stay active.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-alpha-100 pt-3">
          <Field className="flex-row items-center gap-2.5">
            <FieldLabel className="mb-0 text-xs font-medium text-foreground">
              Pause Project learning
            </FieldLabel>
            <Switch
              checked={learningPaused}
              disabled={busyKey === "learning-paused"}
              onCheckedChange={onToggleLearningPaused}
            >
              <SwitchThumb />
            </Switch>
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            {pausedEnrolmentCount > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyKey === "bulk-learning"}
                onClick={() => onBulkPauseStatus("active")}
              >
                <PlayCircle className="size-3.5" aria-hidden="true" />
                <span>Resume paused enrolments</span>
              </Button>
            ) : null}

            <AlertDialog
              open={bulkPauseOpen}
              onOpenChange={onBulkPauseOpenChange}
            >
              <AlertDialogTrigger
                variant="outline"
                size="sm"
                disabled={busyKey === "bulk-learning"}
              >
                <PauseCircle className="size-3.5" aria-hidden="true" />
                <span>Bulk pause enrolments</span>
              </AlertDialogTrigger>
              <AlertDialogBackdrop />
              <AlertDialogContent>
                <AlertDialogTitle>
                  Pause all enrolments in this Project?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Every active Highlight and Evergreen Note enrolment attached
                  to this Project will switch to paused until you resume them.
                </AlertDialogDescription>
                <div className="flex justify-end gap-2">
                  <AlertDialogClose disabled={busyKey === "bulk-learning"}>
                    Cancel
                  </AlertDialogClose>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={busyKey === "bulk-learning"}
                    onClick={() => onBulkPauseStatus("paused")}
                  >
                    {busyKey === "bulk-learning"
                      ? "Pausing..."
                      : "Confirm bulk pause"}
                  </Button>
                </div>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function subjectEnrolmentKey(subject: LearningSubject): string {
  switch (subject.kind) {
    case "highlight":
      return `highlight:${subject.highlightId}`;
    case "note":
      return `note:${subject.noteId}`;
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export default function ProjectDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const projectId = params.id;

  const [status, setStatus] = useState<LoadStatus>("loading");
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [inboxSlug, setInboxSlug] = useState<string | null>(null);
  const [enrolmentStatusByKey, setEnrolmentStatusByKey] = useState<
    ReadonlyMap<string, LearningEnrolmentStatus>
  >(() => new Map());
  const [busyEnrolmentKey, setBusyEnrolmentKey] = useState<string | null>(null);
  const [bulkPauseOpen, setBulkPauseOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [editOpen, setEditOpen] = useState(false);
  const [editSessionId, setEditSessionId] = useState(0);
  const activeEditSessionRef = useRef(0);
  const [addOpen, setAddOpen] = useState(false);

  function openEditDialog() {
    const nextSession = activeEditSessionRef.current + 1;
    activeEditSessionRef.current = nextSession;
    setEditSessionId(nextSession);
    setEditOpen(true);
  }
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [detailGuard] = useState(() =>
    createLatestRequestGuard<string>(projectId),
  );
  const resolveMediaUrl = useResolvedMarkdownMedia(
    detail === null
      ? []
      : [
          detail.project.descriptionMarkdown,
          ...detail.highlights.map((hl) => hl.note),
          ...detail.notes.map((note) => note.bodyMarkdown),
        ],
  );

  const loadDetailForId = useCallback(
    async (targetId: string, options?: { readonly background?: boolean }) => {
      const token = detailGuard.begin(targetId);
      if (!detailGuard.isCurrent(token, targetId)) {
        return;
      }
      if (!options?.background) {
        setStatus("loading");
      }
      setErrorMessage("");
      try {
        const client = createApiClient();
        const [loaded, spaceMe] = await Promise.all([
          loadProjectDetail(client, targetId),
          fetchSpaceMe(client).catch(() => null),
        ]);
        if (!detailGuard.isCurrent(token, targetId)) {
          return;
        }
        const enrolmentsRes = await listLearningEnrolmentsForSubjects(client, {
          projectId: targetId,
          highlightIds: loaded.highlights.map((hl) => hl.id),
          noteIds: loaded.notes.map((note) => note.id),
        }).catch(() => ({
          enrolments: [],
        }));
        if (detailGuard.isCurrent(token, targetId)) {
          setDetail(loaded);
          if (spaceMe !== null) {
            setInboxSlug(spaceMe.inboxSlug);
          }
          const nextStatuses = new Map<string, LearningEnrolmentStatus>();
          for (const enrolment of enrolmentsRes.enrolments) {
            if (enrolment.highlightId !== null) {
              nextStatuses.set(
                `highlight:${enrolment.highlightId}`,
                enrolment.status,
              );
            } else if (enrolment.noteId !== null) {
              nextStatuses.set(`note:${enrolment.noteId}`, enrolment.status);
            }
          }
          setEnrolmentStatusByKey(nextStatuses);
          setStatus("ready");
        }
      } catch (err) {
        if (!detailGuard.isCurrent(token, targetId)) {
          return;
        }
        if (err instanceof ApiClientError && err.status === 404) {
          setDetail(null);
          setStatus("not_found");
        } else if (options?.background) {
          toast.error(
            err instanceof Error ? err.message : "Could not refresh Project.",
          );
        } else {
          setErrorMessage(
            err instanceof Error ? err.message : "Could not load Project.",
          );
          setStatus("error");
        }
      }
    },
    [detailGuard],
  );

  const loadDetail = useCallback(
    () => loadDetailForId(projectId),
    [loadDetailForId, projectId],
  );

  const refreshDetail = useCallback(
    () => loadDetailForId(projectId, { background: true }),
    [loadDetailForId, projectId],
  );

  useEffect(() => {
    detailGuard.setActiveView(projectId);
    void loadDetailForId(projectId);
    return () => {
      detailGuard.invalidate();
    };
  }, [detailGuard, loadDetailForId, projectId]);

  async function handleToggleStatus() {
    if (detail === null) return;
    const nextStatus: ProjectStatus =
      detail.project.status === "active" ? "archived" : "active";
    setBusyKey("status");
    try {
      const client = createApiClient();
      await updateProject(client, {
        id: detail.project.id,
        status: nextStatus,
      });
      toast.success(
        nextStatus === "archived"
          ? "Project archived."
          : "Project restored to Active.",
      );
      await refreshDetail();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update Project status.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleExportProject() {
    if (detail === null) return;
    setBusyKey("export");
    try {
      const client = createApiClient();
      const bundle = await createSpaceExport(client, {
        projectId: detail.project.id,
      });
      const { filename } = await downloadExportZip(bundle, {
        refreshUrls: async (mediaIds) => {
          const resolved = await resolveMediaUrls(client, mediaIds);
          return new Map(
            resolved.items.map((item) => [item.mediaId, item.url] as const),
          );
        },
      });
      toast.success(`Exported ${filename}.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not export Project.",
      );
    } finally {
      setBusyKey((prev) => (prev === "export" ? null : prev));
    }
  }

  async function handleDelete() {
    if (detail === null) return;
    setDeleting(true);
    try {
      const client = createApiClient();
      await deleteProject(client, detail.project.id);
      toast.success("Project deleted. Member items remain safe in your Space.");
      router.push("/projects");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not delete Project.",
      );
    } finally {
      setDeleting(false);
    }
  }

  async function handleRemoveItem(item: ItemSubject, key: string) {
    if (detail === null) return;
    setBusyKey(key);
    try {
      const client = createApiClient();
      await removeProjectItems(client, {
        projectId: detail.project.id,
        items: [item],
      });
      toast.success("Removed from Project.");
      await refreshDetail();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not remove item.",
      );
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  }

  async function handleToggleLearningPaused(nextPaused: boolean) {
    if (detail === null) return;
    setBusyKey("learning-paused");
    try {
      const client = createApiClient();
      const res = await setProjectLearningPaused(client, {
        projectId: detail.project.id,
        learningPaused: nextPaused,
      });
      setDetail((prev) =>
        prev === null
          ? null
          : {
              ...prev,
              project: {
                ...prev.project,
                learningPaused: res.project.learningPaused,
              },
            },
      );
      toast.success(
        res.project.learningPaused
          ? "Project learning paused for global daily review."
          : "Project learning resumed.",
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not update Project learning pause.",
      );
    } finally {
      setBusyKey((prev) => (prev === "learning-paused" ? null : prev));
    }
  }

  async function handleBulkPauseStatus(nextStatus: "paused" | "active") {
    if (detail === null) return;
    setBusyKey("bulk-learning");
    try {
      const client = createApiClient();
      const res = await bulkPauseProjectLearning(client, {
        projectId: detail.project.id,
        status: nextStatus,
      });
      setBulkPauseOpen(false);
      toast.success(
        nextStatus === "paused"
          ? `Paused ${String(res.updatedCount)} Project enrolment${res.updatedCount === 1 ? "" : "s"}.`
          : `Resumed ${String(res.updatedCount)} Project enrolment${res.updatedCount === 1 ? "" : "s"}.`,
      );
      await refreshDetail();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not update Project enrolments.",
      );
    } finally {
      setBusyKey((prev) => (prev === "bulk-learning" ? null : prev));
    }
  }

  async function handleToggleEnrolment(
    subject: LearningSubject,
    enrol: boolean,
  ) {
    const key = subjectEnrolmentKey(subject);
    setBusyEnrolmentKey(key);
    try {
      const client = createApiClient();
      const res = await setLearningEnrolment(client, {
        subject,
        status: enrol ? "active" : "paused",
      });
      const isActive = res.enrolment.status === "active";
      setEnrolmentStatusByKey((prev) => {
        const next = new Map(prev);
        next.set(key, res.enrolment.status);
        return next;
      });
      toast.success(
        isActive ? "Item enrolled in learning." : "Item paused from learning.",
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not update learning enrolment.",
      );
    } finally {
      setBusyEnrolmentKey((prev) => (prev === key ? null : prev));
    }
  }

  const { entry, capture } = useReaderReturn();
  useRestoreReaderRow(
    entry?.origin.page === "project" && entry.origin.projectId === projectId
      ? entry
      : null,
    status === "ready" && detail?.project.id === projectId,
  );

  if (status === "not_found") {
    return (
      <div className="flex flex-col gap-6">
        <Link
          href="/projects"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>Back to Projects</span>
        </Link>
        <EmptyState
          title="Project not found"
          description="This Project was deleted or does not belong to your Space. Any member Documents, Highlights, and Notes remain safe in your Library."
          action={
            <Link
              href="/projects"
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              Return to Projects
            </Link>
          }
        />
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="flex flex-col gap-6">
        <Link
          href="/projects"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>Back to Projects</span>
        </Link>
        <EmptyState
          title="Could not load Project"
          description={errorMessage}
          action={
            <Button type="button" size="sm" onClick={() => void loadDetail()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Retry</span>
            </Button>
          }
        />
      </div>
    );
  }

  if (status === "loading" || detail === null) {
    return (
      <div className="flex flex-col gap-6">
        <Link
          href="/projects"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>Back to Projects</span>
        </Link>
        <p className="text-sm text-muted-foreground">Loading Project...</p>
      </div>
    );
  }

  const existingDocumentIds = new Set(detail.documents.map((doc) => doc.id));
  const existingExplicitHighlightIds = new Set(
    detail.highlights
      .filter(
        (hl) =>
          hl.membership === "explicit" ||
          hl.membership === "explicit_and_inherited",
      )
      .map((hl) => hl.id),
  );
  const existingNoteIds = new Set(detail.notes.map((note) => note.id));
  const enrolledHighlightIds = new Set<string>();
  const enrolledNoteIds = new Set<string>();
  let pausedEnrolmentCount = 0;
  for (const [key, enrolmentStatus] of enrolmentStatusByKey) {
    if (enrolmentStatus === "active") {
      if (key.startsWith("highlight:")) {
        enrolledHighlightIds.add(key.slice("highlight:".length));
      } else if (key.startsWith("note:")) {
        enrolledNoteIds.add(key.slice("note:".length));
      }
    } else if (enrolmentStatus === "paused") {
      pausedEnrolmentCount += 1;
    }
  }

  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) => capture(event, { page: "project", projectId })}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/projects"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>Back to Projects</span>
        </Link>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/review?projectId=${detail.project.id}`}
            className={buttonVariants({ variant: "evergreen", size: "sm" })}
          >
            <Sparkles className="size-3.5" aria-hidden="true" />
            <span>Review Project</span>
          </Link>
          <Button type="button" size="sm" onClick={() => setAddOpen(true)}>
            <Plus className="size-4" aria-hidden="true" />
            <span>Add items</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openEditDialog}
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            <span>Edit</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey === "export"}
            onClick={() => void handleExportProject()}
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span>
              {busyKey === "export" ? "Exporting..." : "Export Project"}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey === "status"}
            onClick={() => void handleToggleStatus()}
          >
            {detail.project.status === "active" ? (
              <>
                <Archive className="size-3.5" aria-hidden="true" />
                <span>Archive</span>
              </>
            ) : (
              <>
                <ArchiveRestore className="size-3.5" aria-hidden="true" />
                <span>Restore</span>
              </>
            )}
          </Button>
          <AlertDialog>
            <AlertDialogTrigger variant="destructive" size="sm">
              <Trash2 className="size-3.5" aria-hidden="true" />
              <span>Delete</span>
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Delete Project?</AlertDialogTitle>
              <AlertDialogDescription>
                Deleting this Project removes only its grouping links. Member
                Documents, Highlights, and Evergreen Notes remain intact in your
                Library and Highlights.
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose disabled={deleting}>Cancel</AlertDialogClose>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? "Deleting..." : "Delete Project"}
                </Button>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      <header className="flex flex-col gap-2 border-b border-gray-alpha-100 pb-5">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {detail.project.name}
          </h1>
          <Badge
            variant={
              detail.project.status === "active" ? "evergreen" : "default"
            }
          >
            {detail.project.status}
          </Badge>
        </div>
        {detail.project.descriptionMarkdown.trim().length > 0 ? (
          <MarkdownContent
            content={detail.project.descriptionMarkdown}
            resolveMediaUrl={resolveMediaUrl}
            className="max-w-3xl text-sm leading-relaxed text-muted-foreground"
          />
        ) : null}
        <div className="mt-1 flex flex-wrap gap-1.5">
          <Badge variant="outline">
            {formatCount(detail.documents.length, "Document", "Documents")}
          </Badge>
          <Badge variant="outline">
            {formatCount(detail.highlights.length, "Highlight", "Highlights")}
          </Badge>
          <Badge variant="outline">
            {formatCount(detail.notes.length, "Note", "Notes")}
          </Badge>
        </div>
      </header>

      <ProjectEmailAliasCard
        key={`${detail.project.id}:${detail.project.emailAlias ?? ""}`}
        projectId={detail.project.id}
        currentAlias={detail.project.emailAlias ?? null}
        inboxSlug={inboxSlug}
        onUpdated={(nextAlias) => {
          setDetail((prev) =>
            prev === null
              ? null
              : {
                  ...prev,
                  project: {
                    ...prev.project,
                    emailAlias: nextAlias,
                  },
                },
          );
        }}
      />

      <ProjectLearningControlsCard
        learningPaused={detail.project.learningPaused}
        activeEnrolmentCount={enrolledHighlightIds.size + enrolledNoteIds.size}
        pausedEnrolmentCount={pausedEnrolmentCount}
        busyKey={busyKey}
        bulkPauseOpen={bulkPauseOpen}
        onBulkPauseOpenChange={setBulkPauseOpen}
        onToggleLearningPaused={(paused) =>
          void handleToggleLearningPaused(paused)
        }
        onBulkPauseStatus={(nextStatus) =>
          void handleBulkPauseStatus(nextStatus)
        }
      />

      {detail.project.status === "active" ? (
        <ProjectSuggestedInboxCard
          projectId={detail.project.id}
          projectName={detail.project.name}
          projectStatus={detail.project.status}
          refreshKey={detail.documents.length}
          onAdded={async () => {
            await loadDetail();
          }}
        />
      ) : null}

      <ProjectDocumentsSection
        projectId={detail.project.id}
        documents={detail.documents}
        busyKey={busyKey}
        onRemove={(item, key) => void handleRemoveItem(item, key)}
      />

      <ProjectHighlightsSection
        projectId={detail.project.id}
        highlights={detail.highlights}
        enrolledHighlightIds={enrolledHighlightIds}
        busyEnrolmentKey={busyEnrolmentKey}
        busyKey={busyKey}
        resolveMediaUrl={resolveMediaUrl}
        onToggleEnrolment={(subject, enrol) =>
          void handleToggleEnrolment(subject, enrol)
        }
        onRemove={(item, key) => void handleRemoveItem(item, key)}
      />

      <ProjectNotesSection
        notes={detail.notes}
        enrolledNoteIds={enrolledNoteIds}
        busyEnrolmentKey={busyEnrolmentKey}
        busyKey={busyKey}
        resolveMediaUrl={resolveMediaUrl}
        onToggleEnrolment={(subject, enrol) =>
          void handleToggleEnrolment(subject, enrol)
        }
        onRemove={(item, key) => void handleRemoveItem(item, key)}
      />

      <EditProjectDialog
        key={`${detail.project.id}:${String(editSessionId)}`}
        projectId={detail.project.id}
        initialName={detail.project.name}
        initialDescription={detail.project.descriptionMarkdown}
        open={editOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            if (activeEditSessionRef.current !== editSessionId) {
              return;
            }
            activeEditSessionRef.current += 1;
          }
          setEditOpen(nextOpen);
        }}
        onSaved={refreshDetail}
      />

      <AddItemsDialog
        projectId={detail.project.id}
        existingDocumentIds={existingDocumentIds}
        existingExplicitHighlightIds={existingExplicitHighlightIds}
        existingNoteIds={existingNoteIds}
        open={addOpen}
        onOpenChange={setAddOpen}
        onChanged={refreshDetail}
      />
    </div>
  );
}
