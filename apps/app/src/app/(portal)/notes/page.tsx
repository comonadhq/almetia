"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  EmptyState,
  Field,
  FieldLabel,
  Input,
  MarkdownContent,
  Skeleton,
  toast,
} from "@almetia/ui";
import {
  BookText,
  CloudOff,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  NoteEditor,
  type NoteMentionTarget,
} from "@/components/notes/note-editor";
import { resolveNoteLinks } from "@/components/notes/note-links";
import { usePortalSessionActive } from "@/components/portal-session";
import {
  LearningControls,
  useLearning,
} from "@/components/review/learning-controls";
import { RemovalButton } from "@/components/removal-dialog";
import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";
import { MemoriseDialog } from "@/components/review/memorise-dialog";
import {
  createApiClient,
  fetchSpaceMe,
  fetchTriageQueue,
  listHighlights,
  listNotes,
  type NoteItem,
  pushSyncOps,
} from "@/lib/api";
import {
  type AppliedOfflineNote,
  buildOfflineDraftKey,
  deleteOfflineNoteDraft,
  ensureOfflineSpace,
  flushOfflineNoteDrafts,
  getOfflineStoreGeneration,
  listOfflineNoteDrafts,
  type OfflineNoteDraft,
  recoverAuthorizedOfflineSpaceId,
} from "@/lib/offline-store";
import { formatReadingStatusLabel } from "@/lib/portal-m2";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";

function OfflineDraftsBanner({
  drafts,
  flushing,
  onFlush,
  onOpenDraft,
  onDiscard,
}: {
  readonly drafts: readonly OfflineNoteDraft[];
  readonly flushing: boolean;
  readonly onFlush: () => void;
  readonly onOpenDraft: (draft: OfflineNoteDraft) => void;
  readonly onDiscard: (draftKey: string) => void;
}) {
  if (drafts.length === 0) return null;
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <CloudOff className="size-4 text-primary" aria-hidden="true" />
            <span>Offline drafts ({drafts.length})</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={flushing}
            onClick={onFlush}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>{flushing ? "Syncing..." : "Sync Queued Drafts"}</span>
          </Button>
        </div>
        <ul className="flex flex-col gap-2">
          {drafts.map((draft) => (
            <li
              key={draft.draftKey}
              className="flex flex-wrap items-center justify-between gap-2 rounded-material-base border border-gray-alpha-200 bg-background-subtle px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  {draft.noteId !== null ? (
                    <Link
                      href={`/notes/${draft.noteId}`}
                      className="text-sm font-medium text-foreground hover:underline"
                    >
                      {draft.title}
                    </Link>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-auto px-0 py-0 text-sm font-medium text-foreground hover:bg-transparent hover:underline"
                      onClick={() => onOpenDraft(draft)}
                    >
                      <span>{draft.title}</span>
                    </Button>
                  )}
                  <Badge
                    variant={
                      draft.status === "queued" ? "primary" : "destructive"
                    }
                  >
                    {draft.status}
                  </Badge>
                </div>
                {draft.errorMessage !== undefined ? (
                  <p className="mt-0.5 text-xs text-destructive">
                    {draft.errorMessage}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                {draft.noteId === null ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`Edit offline draft ${draft.title}`}
                    onClick={() => onOpenDraft(draft)}
                  >
                    <Pencil className="size-3.5" aria-hidden="true" />
                    <span>Edit</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Discard offline draft ${draft.title}`}
                  onClick={() => onDiscard(draft.draftKey)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  <span>Discard</span>
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function NotesCardGrid({
  notes,
  loading,
  targetByKey,
  composerOpen,
  onOpenComposer,
  onDeleted,
}: {
  readonly onDeleted: (id: string) => void;
  readonly notes: readonly NoteItem[];
  readonly loading: boolean;
  readonly targetByKey: ReadonlyMap<string, NoteMentionTarget>;
  readonly composerOpen: boolean;
  readonly onOpenComposer: () => void;
}) {
  const learning = useLearning({ notes });
  const resolveMediaUrl = useResolvedMarkdownMedia(
    notes.map((note) => note.bodyMarkdown),
  );
  if (loading && notes.length === 0) {
    return (
      <div
        className="grid gap-4 md:grid-cols-2"
        aria-busy="true"
        aria-label="Loading Notes"
      >
        <Card>
          <CardContent className="flex flex-col gap-3 pt-4">
            <Skeleton className="h-5 w-44" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-4 w-28" />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-3 pt-4">
            <Skeleton className="h-5 w-52" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-4 w-32" />
          </CardContent>
        </Card>
      </div>
    );
  }
  if (notes.length === 0) {
    return (
      <EmptyState
        title="No Evergreen Notes yet"
        description="Create your first Evergreen Note and use @ mentions to build typed links across Documents, Highlights, and Notes."
        action={
          <Button type="button" variant="evergreen" onClick={onOpenComposer}>
            <Plus className="size-4" aria-hidden="true" />
            <span>New Note</span>
          </Button>
        }
      />
    );
  }
  return (
    <ul className="grid gap-4 md:grid-cols-2">
      {notes.map((note) => (
        <li key={note.id}>
          <Card className="h-full transition-colors hover:border-gray-alpha-300">
            <CardContent className="flex h-full flex-col justify-between gap-3 pt-4">
              <div className="flex flex-col gap-1.5">
                <Link
                  data-reader-row={note.id}
                  href={`/notes/${note.id}`}
                  target={composerOpen ? "_blank" : undefined}
                  rel={composerOpen ? "noopener noreferrer" : undefined}
                  className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground hover:underline"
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
                    resolveAlmetiaLink={resolveNoteLinks(
                      note.id,
                      composerOpen,
                      targetByKey,
                    )}
                    className="mt-1 line-clamp-3 text-sm text-muted-foreground"
                  />
                ) : (
                  <p className="mt-1 text-sm text-muted-foreground">
                    Empty Note
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-gray-alpha-100 pt-2 text-xs text-muted-foreground">
                <Badge variant="default">
                  {String(note.outgoingLinkCount ?? 0)} links
                </Badge>
                <Badge variant="default">
                  {String(note.backlinkCount ?? 0)} backlinks
                </Badge>
                <MemoriseDialog
                  source={{ kind: "note", noteId: note.id }}
                  onAdded={learning.refresh}
                />
                <LearningControls
                  learning={learning}
                  subject={{ kind: "note", noteId: note.id }}
                  compact
                />
                <RemovalButton
                  action={{ kind: "delete_note", noteId: note.id }}
                  disabled={composerOpen}
                  onApplied={() => onDeleted(note.id)}
                />
              </div>
            </CardContent>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export default function NotesIndexPage() {
  const active = usePortalSessionActive();
  if (!active) {
    return (
      <EmptyState
        title="Could not load Notes"
        description="Sign in again to open your notes."
      />
    );
  }
  return <NotesWorkspace />;
}

function NotesWorkspace() {
  const router = useRouter();
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [notes, setNotes] = useState<readonly NoteItem[]>([]);
  const [offlineDrafts, setOfflineDrafts] = useState<
    readonly OfflineNoteDraft[]
  >([]);
  const [linkTargets, setLinkTargets] = useState<readonly NoteMentionTarget[]>(
    [],
  );
  const { entry, capture } = useReaderReturn();
  const saved = entry?.origin.page === "notes" ? entry : null;
  const initialQuery =
    saved?.origin.page === "notes" ? saved.origin.query : undefined;
  const [searchQuery, setSearchQuery] = useState(initialQuery ?? "");
  const [loading, setLoading] = useState(true);
  const restoreAfterRemoval = useRestoreReaderRow(saved, !loading);
  const [flushing, setFlushing] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [activeNewDraft, setActiveNewDraft] = useState<OfflineNoteDraft | null>(
    null,
  );
  const [syncedComposerNote, setSyncedComposerNote] =
    useState<AppliedOfflineNote | null>(null);
  const [composerKey, setComposerKey] = useState("new-note:0");
  const composerCounterRef = useRef(0);

  const openFreshComposer = useCallback(() => {
    composerCounterRef.current += 1;
    setActiveNewDraft(null);
    setSyncedComposerNote(null);
    setComposerKey(`new-note:${String(composerCounterRef.current)}`);
    setComposerOpen(true);
  }, []);

  const openOfflineDraftComposer = useCallback((draft: OfflineNoteDraft) => {
    composerCounterRef.current += 1;
    setActiveNewDraft(draft);
    setSyncedComposerNote(null);
    setComposerKey(`${draft.draftKey}:${String(composerCounterRef.current)}`);
    setComposerOpen(true);
  }, []);

  const loadWorkspaceData = useCallback(async (query?: string) => {
    setLoading(true);
    try {
      const generation = getOfflineStoreGeneration();
      const client = createApiClient();
      const [spaceRes, notesRes, docsRes, highlightsRes] =
        await Promise.allSettled([
          fetchSpaceMe(client),
          listNotes(client, query !== undefined ? { query } : {}),
          fetchTriageQueue(client, { limit: 100 }),
          listHighlights(client, { limit: 100 }),
        ]);

      if (generation !== getOfflineStoreGeneration()) return;
      let resolvedSpaceId: string | null = null;
      if (spaceRes.status === "fulfilled") {
        resolvedSpaceId = spaceRes.value.id;
        await ensureOfflineSpace(resolvedSpaceId, spaceRes.value.ownerId).catch(
          () => undefined,
        );
      } else {
        resolvedSpaceId = await recoverAuthorizedOfflineSpaceId({
          error: spaceRes.reason,
        });
      }
      const loadedNotes =
        notesRes.status === "fulfilled" ? notesRes.value.notes : [];
      setNotes(loadedNotes);

      const targets: NoteMentionTarget[] = [];
      if (docsRes.status === "fulfilled") {
        for (const doc of docsRes.value.documents) {
          targets.push({
            toType: "document",
            toId: doc.id,
            label: doc.title,
            subtitle: doc.author ?? formatReadingStatusLabel(doc.readingStatus),
          });
        }
      }
      if (highlightsRes.status === "fulfilled") {
        for (const hl of highlightsRes.value.highlights) {
          const snippet =
            hl.text.length > 64 ? `${hl.text.slice(0, 61)}...` : hl.text;
          targets.push({
            toType: "highlight",
            toId: hl.id,
            label: snippet,
            subtitle: hl.documentTitle ?? hl.attributedWork ?? "Highlight",
          });
        }
      }
      for (const note of loadedNotes) {
        targets.push({
          toType: "note",
          toId: note.id,
          label: note.title,
          subtitle: "Evergreen Note",
        });
      }
      setLinkTargets(targets);

      if (resolvedSpaceId !== null) {
        setSpaceId(resolvedSpaceId);
        setOfflineDrafts(
          await listOfflineNoteDrafts(resolvedSpaceId).catch(() => []),
        );
      } else {
        setSpaceId(null);
        setOfflineDrafts([]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaceData(initialQuery);
  }, [loadWorkspaceData, initialQuery]);

  const handleFlushDrafts = useCallback(async () => {
    if (spaceId === null) return;
    setFlushing(true);
    try {
      const client = createApiClient();
      const result = await flushOfflineNoteDrafts({
        spaceId,
        pushSyncOps: (ops) => pushSyncOps(client, ops),
      });
      const nextDrafts = await listOfflineNoteDrafts(spaceId);
      setOfflineDrafts(nextDrafts);
      if (
        composerOpen &&
        (activeNewDraft !== null || syncedComposerNote !== null)
      ) {
        const appliedActive =
          result.appliedNotes.find(
            (applied) =>
              (activeNewDraft !== null &&
                applied.draftKey === activeNewDraft.draftKey) ||
              (syncedComposerNote !== null &&
                applied.noteId === syncedComposerNote.noteId),
          ) ?? null;
        if (appliedActive !== null) {
          const remainingForActive =
            nextDrafts.find(
              (entry) => entry.draftKey === appliedActive.draftKey,
            ) ?? null;
          setActiveNewDraft(remainingForActive);
          setSyncedComposerNote(appliedActive);
        }
      }
      if (result.flushedCount > 0) {
        toast.success(
          `Synced ${String(result.flushedCount)} queued Note draft${result.flushedCount === 1 ? "" : "s"}.`,
        );
        await loadWorkspaceData(searchQuery);
      } else if (result.conflictCount > 0 || result.errorCount > 0) {
        toast.error("One or more offline Note drafts could not sync.");
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not sync queued drafts.",
      );
    } finally {
      setFlushing(false);
    }
  }, [
    activeNewDraft,
    composerOpen,
    loadWorkspaceData,
    searchQuery,
    spaceId,
    syncedComposerNote,
  ]);

  const onWindowOnline = useEffectEvent(() => {
    void handleFlushDrafts();
  });

  useEffect(() => {
    if (typeof window === "undefined" || spaceId === null) return;
    const listener = () => onWindowOnline();
    window.addEventListener("online", listener);
    return () => window.removeEventListener("online", listener);
  }, [spaceId]);

  const handleDiscardDraft = useCallback(
    async (draftKey: string) => {
      await deleteOfflineNoteDraft(draftKey);
      if (activeNewDraft?.draftKey === draftKey) {
        setActiveNewDraft(null);
        setSyncedComposerNote(null);
        setComposerOpen(false);
      }
      if (spaceId !== null) {
        setOfflineDrafts(await listOfflineNoteDrafts(spaceId));
      }
      toast.success("Offline draft discarded.");
    },
    [activeNewDraft?.draftKey, spaceId],
  );

  const targetByKey = useMemo(() => {
    const map = new Map<string, NoteMentionTarget>();
    for (const target of linkTargets) {
      map.set(`${target.toType}:${target.toId.toLowerCase()}`, target);
    }
    return map;
  }, [linkTargets]);

  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) =>
        capture(event, { page: "notes", query: searchQuery })
      }
    >
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Evergreen Notes
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Write canonical Markdown Notes with typed @ mentions, backlinks, and
            Space-scoped offline drafts.
          </p>
        </div>
        <Button
          type="button"
          variant={composerOpen ? "outline" : "evergreen"}
          onClick={() => {
            if (composerOpen) {
              setComposerOpen(false);
              setActiveNewDraft(null);
              setSyncedComposerNote(null);
            } else {
              openFreshComposer();
            }
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          <span>{composerOpen ? "Close Editor" : "New Note"}</span>
        </Button>
      </header>

      {composerOpen ? (
        <NoteEditor
          key={composerKey}
          mode={syncedComposerNote !== null ? "edit" : "create"}
          spaceId={spaceId}
          noteId={syncedComposerNote?.noteId ?? null}
          initialTitle=""
          initialSlug=""
          initialBodyMarkdown=""
          initialSyncSeq={syncedComposerNote?.syncSeq}
          initialUpdatedAt={syncedComposerNote?.updatedAt}
          offlineDraft={activeNewDraft}
          linkTargets={linkTargets}
          onSaved={(detail, meta) => {
            setActiveNewDraft(null);
            if (spaceId !== null) {
              void listOfflineNoteDrafts(spaceId)
                .then(setOfflineDrafts)
                .catch(() => undefined);
            }
            if (meta.hasUnsavedChanges) {
              setSyncedComposerNote({
                draftKey: buildOfflineDraftKey({
                  noteId: detail.note.id,
                  slug: detail.note.slug,
                }),
                noteId: detail.note.id,
                slug: detail.note.slug,
                title: detail.note.title,
                bodyMarkdown: detail.note.bodyMarkdown,
                syncSeq: detail.note.syncSeq,
                updatedAt: detail.note.updatedAt,
              });
              void loadWorkspaceData(searchQuery);
              return;
            }
            setSyncedComposerNote(null);
            setComposerOpen(false);
            router.push(`/notes/${detail.note.id}`);
          }}
          onOfflineDraftSaved={(draft) => {
            setActiveNewDraft(draft);
            if (spaceId !== null) {
              void listOfflineNoteDrafts(spaceId)
                .then(setOfflineDrafts)
                .catch(() => undefined);
            }
          }}
          onFlushed={(result, meta) => {
            if (spaceId !== null) {
              void listOfflineNoteDrafts(spaceId)
                .then(setOfflineDrafts)
                .catch(() => undefined);
            }
            if (meta.currentNoteFlushed) {
              if (!meta.hasUnsavedChanges && meta.remainingDraft === null) {
                setActiveNewDraft(null);
                setSyncedComposerNote(null);
                setComposerOpen(false);
              } else if (meta.appliedNote !== null) {
                setActiveNewDraft(meta.remainingDraft);
                setSyncedComposerNote(meta.appliedNote);
              }
            }
            if (result.flushedCount > 0) {
              void loadWorkspaceData(searchQuery);
            }
          }}
          onDeleted={() => {
            setActiveNewDraft(null);
            setSyncedComposerNote(null);
            setComposerOpen(false);
            void loadWorkspaceData(searchQuery);
          }}
        />
      ) : null}

      <OfflineDraftsBanner
        drafts={offlineDrafts}
        flushing={flushing}
        onFlush={() => void handleFlushDrafts()}
        onOpenDraft={openOfflineDraftComposer}
        onDiscard={(draftKey) => void handleDiscardDraft(draftKey)}
      />

      <Card>
        <CardContent className="pt-4">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void loadWorkspaceData(searchQuery);
            }}
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
          >
            <Field className="min-w-0 flex-1">
              <FieldLabel>Filter Notes</FieldLabel>
              <Input
                value={searchQuery}
                onValueChange={setSearchQuery}
                placeholder="Search by Note title or Markdown text..."
              />
            </Field>
            <Button type="submit" variant="outline" disabled={loading}>
              <Search className="size-4" aria-hidden="true" />
              <span>Filter</span>
            </Button>
          </form>
        </CardContent>
      </Card>

      <NotesCardGrid
        notes={notes}
        loading={loading}
        targetByKey={targetByKey}
        composerOpen={composerOpen}
        onOpenComposer={openFreshComposer}
        onDeleted={(id) => {
          restoreAfterRemoval(id);
          setNotes((previous) => previous.filter((note) => note.id !== id));
          void loadWorkspaceData(searchQuery);
        }}
      />
    </div>
  );
}
