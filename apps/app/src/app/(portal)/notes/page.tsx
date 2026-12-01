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
  toast,
} from "@almetia/ui";
import {
  BookText,
  CloudOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import {
  NoteEditor,
  type NoteMentionTarget,
} from "@/components/notes/note-editor";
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
  deleteOfflineNoteDraft,
  ensureOfflineSpace,
  flushOfflineNoteDrafts,
  listOfflineNoteDrafts,
  type OfflineNoteDraft,
  recoverAuthorizedOfflineSpaceId,
} from "@/lib/offline-store";

function OfflineDraftsBanner({
  drafts,
  flushing,
  onFlush,
  onDiscard,
}: {
  readonly drafts: readonly OfflineNoteDraft[];
  readonly flushing: boolean;
  readonly onFlush: () => void;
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
                    <span className="text-sm font-medium text-foreground">
                      {draft.title}
                    </span>
                  )}
                  <Badge
                    variant={
                      draft.status === "queued" ? "primary" : "destructive"
                    }
                  >
                    {draft.status}
                  </Badge>
                </div>
                <p className="font-mono text-xs text-muted-foreground">
                  /{draft.slug}
                </p>
                {draft.errorMessage !== undefined ? (
                  <p className="mt-0.5 text-xs text-destructive">
                    {draft.errorMessage}
                  </p>
                ) : null}
              </div>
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
  onOpenComposer,
}: {
  readonly notes: readonly NoteItem[];
  readonly loading: boolean;
  readonly onOpenComposer: () => void;
}) {
  if (loading && notes.length === 0) {
    return <p className="text-sm text-muted-foreground">Loading Notes...</p>;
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
                  href={`/notes/${note.id}`}
                  className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground hover:underline"
                >
                  <BookText
                    className="size-4 shrink-0 text-evergreen"
                    aria-hidden="true"
                  />
                  <span>{note.title}</span>
                </Link>
                <p className="font-mono text-xs text-muted-foreground">
                  /{note.slug}
                </p>
                <p className="mt-1 line-clamp-3 text-sm text-muted-foreground">
                  {note.bodyMarkdown.length > 0
                    ? note.bodyMarkdown
                    : "Empty Note"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-gray-alpha-100 pt-2 text-xs text-muted-foreground">
                <Badge variant="default">
                  {String(note.outgoingLinkCount ?? 0)} links
                </Badge>
                <Badge variant="default">
                  {String(note.backlinkCount ?? 0)} backlinks
                </Badge>
              </div>
            </CardContent>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export default function NotesIndexPage() {
  const router = useRouter();
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [notes, setNotes] = useState<readonly NoteItem[]>([]);
  const [offlineDrafts, setOfflineDrafts] = useState<
    readonly OfflineNoteDraft[]
  >([]);
  const [linkTargets, setLinkTargets] = useState<readonly NoteMentionTarget[]>(
    [],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [flushing, setFlushing] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);

  const loadWorkspaceData = useCallback(async (query?: string) => {
    setLoading(true);
    try {
      const client = createApiClient();
      const [spaceRes, notesRes, docsRes, highlightsRes] =
        await Promise.allSettled([
          fetchSpaceMe(client),
          listNotes(client, query !== undefined ? { query } : {}),
          fetchTriageQueue(client, { limit: 100 }),
          listHighlights(client, { limit: 100 }),
        ]);

      let resolvedSpaceId: string | null = null;
      if (spaceRes.status === "fulfilled") {
        resolvedSpaceId = spaceRes.value.id;
        await ensureOfflineSpace(resolvedSpaceId, spaceRes.value.ownerId);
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
            subtitle: doc.author ?? doc.readingStatus,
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
            subtitle: hl.attributedWork ?? "Highlight",
          });
        }
      }
      for (const note of loadedNotes) {
        targets.push({
          toType: "note",
          toId: note.id,
          label: note.title,
          subtitle: `/${note.slug}`,
        });
      }
      setLinkTargets(targets);

      if (resolvedSpaceId !== null) {
        setSpaceId(resolvedSpaceId);
        setOfflineDrafts(await listOfflineNoteDrafts(resolvedSpaceId));
      } else {
        setSpaceId(null);
        setOfflineDrafts([]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  const handleFlushDrafts = useCallback(async () => {
    if (spaceId === null) return;
    setFlushing(true);
    try {
      const client = createApiClient();
      const result = await flushOfflineNoteDrafts({
        spaceId,
        pushSyncOps: (ops) => pushSyncOps(client, ops),
      });
      setOfflineDrafts(await listOfflineNoteDrafts(spaceId));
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
  }, [loadWorkspaceData, searchQuery, spaceId]);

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
      if (spaceId !== null) {
        setOfflineDrafts(await listOfflineNoteDrafts(spaceId));
      }
      toast.success("Offline draft discarded.");
    },
    [spaceId],
  );

  return (
    <div className="flex flex-col gap-6">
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
          onClick={() => setComposerOpen((open) => !open)}
        >
          <Plus className="size-4" aria-hidden="true" />
          <span>{composerOpen ? "Close Editor" : "New Note"}</span>
        </Button>
      </header>

      {composerOpen ? (
        <NoteEditor
          mode="create"
          spaceId={spaceId}
          initialTitle=""
          initialSlug=""
          initialBodyMarkdown=""
          linkTargets={linkTargets}
          onSaved={(detail) => {
            setComposerOpen(false);
            router.push(`/notes/${detail.note.id}`);
          }}
          onOfflineDraftSaved={() => {
            setComposerOpen(false);
            if (spaceId !== null) {
              void listOfflineNoteDrafts(spaceId).then(setOfflineDrafts);
            }
          }}
          onFlushed={(result) => {
            if (spaceId !== null) {
              void listOfflineNoteDrafts(spaceId).then(setOfflineDrafts);
            }
            if (result.flushedCount > 0) {
              void loadWorkspaceData(searchQuery);
            }
          }}
        />
      ) : null}

      <OfflineDraftsBanner
        drafts={offlineDrafts}
        flushing={flushing}
        onFlush={() => void handleFlushDrafts()}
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
                placeholder="Search by Note title, slug, or Markdown text..."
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
        onOpenComposer={() => setComposerOpen(true)}
      />
    </div>
  );
}
