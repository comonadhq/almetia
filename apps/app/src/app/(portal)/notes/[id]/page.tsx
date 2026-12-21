"use client";

import { Button, EmptyState } from "@almetia/ui";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  NoteEditor,
  type NoteMentionTarget,
} from "@/components/notes/note-editor";
import { usePortalSessionActive } from "@/components/portal-session";
import { useReaderReturn } from "@/components/reader/reader-return";
import {
  LearningControls,
  useLearning,
} from "@/components/review/learning-controls";
import { MemoriseDialog } from "@/components/review/memorise-dialog";
import { backHref, resolveReaderBackOrigin } from "@/lib/passage";
import {
  ApiClientError,
  createApiClient,
  fetchSpaceMe,
  fetchTriageQueue,
  getNoteDetail,
  listHighlights,
  listNotes,
  type NoteDetailResponse,
} from "@/lib/api";
import {
  clearOfflineStore,
  ensureOfflineSpace,
  getOfflineNoteDraft,
  getOfflineStoreGeneration,
  isAuthRejectedError,
  type OfflineNoteDraft,
  recoverAuthorizedOfflineSpaceId,
} from "@/lib/offline-store";
import { formatReadingStatusLabel } from "@/lib/portal-m2";

type LoadStatus = "loading" | "ready" | "not_found" | "error";

export default function NoteDetailPage() {
  const params = useParams<{ id?: string }>();
  const noteId = typeof params.id === "string" ? params.id : "";
  const active = usePortalSessionActive();
  if (!active) {
    return (
      <EmptyState
        title="Could not load Note"
        description="Sign in again to open this note."
      />
    );
  }
  return <NoteDetail key={noteId} noteId={noteId} />;
}

function NoteDetail({ noteId }: { readonly noteId: string }) {
  const router = useRouter();
  const { entry } = useReaderReturn();
  const origin =
    entry?.destination === `/notes/${noteId}` ? entry.origin : null;
  const back = resolveReaderBackOrigin(
    origin?.page === "review"
      ? origin.projectId === "__all__"
        ? "/review"
        : `/review?projectId=${encodeURIComponent(origin.projectId)}`
      : origin?.page === "search"
        ? `/search?q=${encodeURIComponent(origin.query)}`
        : origin?.page === "project"
          ? `/projects/${origin.projectId}`
          : origin?.page === "today"
            ? "/"
            : "/notes",
  );
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NoteDetailResponse | null>(null);
  const [serverLoaded, setServerLoaded] = useState(false);
  const subject = { kind: "note", noteId } as const;
  const learning = useLearning({ subject: serverLoaded ? subject : undefined });
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [offlineDraft, setOfflineDraft] = useState<OfflineNoteDraft | null>(
    null,
  );
  const [linkTargets, setLinkTargets] = useState<readonly NoteMentionTarget[]>(
    [],
  );

  const loadNote = useCallback(async () => {
    if (noteId.length === 0) {
      setStatus("not_found");
      return;
    }
    setStatus("loading");
    setErrorMessage(null);
    try {
      const generation = getOfflineStoreGeneration();
      const client = createApiClient();
      const [spaceRes, detailRes, docsRes, highlightsRes, notesRes] =
        await Promise.allSettled([
          fetchSpaceMe(client),
          getNoteDetail(client, noteId),
          fetchTriageQueue(client, { limit: 100 }),
          listHighlights(client, { limit: 100 }),
          listNotes(client, { limit: 100 }),
        ]);

      if (generation !== getOfflineStoreGeneration()) return;
      const authRejected =
        (spaceRes.status === "rejected" &&
          isAuthRejectedError(spaceRes.reason)) ||
        (detailRes.status === "rejected" &&
          isAuthRejectedError(detailRes.reason));

      let resolvedSpaceId: string | null = null;
      if (authRejected) {
        await clearOfflineStore();
        return;
      } else if (spaceRes.status === "fulfilled") {
        resolvedSpaceId = spaceRes.value.id;
        setSpaceId(resolvedSpaceId);
        await ensureOfflineSpace(resolvedSpaceId, spaceRes.value.ownerId).catch(
          () => undefined,
        );
      } else if (
        detailRes.status === "fulfilled" &&
        detailRes.value.note.spaceId !== undefined
      ) {
        resolvedSpaceId = detailRes.value.note.spaceId;
        setSpaceId(resolvedSpaceId);
        await ensureOfflineSpace(resolvedSpaceId).catch(() => undefined);
      } else {
        resolvedSpaceId = await recoverAuthorizedOfflineSpaceId({
          error: spaceRes.status === "rejected" ? spaceRes.reason : undefined,
        });
        setSpaceId(resolvedSpaceId);
      }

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
      if (notesRes.status === "fulfilled") {
        for (const item of notesRes.value.notes) {
          if (item.id === noteId) continue;
          targets.push({
            toType: "note",
            toId: item.id,
            label: item.title,
            subtitle: "Evergreen Note",
          });
        }
      }
      setLinkTargets(targets);

      if (detailRes.status === "fulfilled") {
        setDetail(detailRes.value);
        setServerLoaded(true);
        if (resolvedSpaceId !== null) {
          const draft = await getOfflineNoteDraft(
            resolvedSpaceId,
            noteId,
          ).catch(() => null);
          setOfflineDraft(draft);
        } else {
          setOfflineDraft(null);
        }
        setStatus("ready");
        return;
      }

      const reason = detailRes.reason;
      if (reason instanceof ApiClientError && reason.status === 404) {
        setStatus("not_found");
        return;
      }

      if (resolvedSpaceId !== null) {
        const draft = await getOfflineNoteDraft(resolvedSpaceId, noteId);
        if (draft !== null) {
          setServerLoaded(false);
          setOfflineDraft(draft);
          setDetail({
            note: {
              id: draft.noteId ?? noteId,
              spaceId: resolvedSpaceId,
              title: draft.title,
              slug: draft.slug,
              bodyMarkdown: draft.bodyMarkdown,
              ...(draft.baseSyncSeq !== undefined
                ? { syncSeq: draft.baseSyncSeq }
                : {}),
              createdAt: draft.updatedAt,
              updatedAt: draft.baseUpdatedAt ?? draft.updatedAt,
            },
            outgoingLinks: [],
            backlinks: [],
          });
          setStatus("ready");
          return;
        }
      }

      setErrorMessage(
        reason instanceof Error ? reason.message : "Could not load Note.",
      );
      setStatus("error");
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not load Note.",
      );
      setStatus("error");
    }
  }, [noteId]);

  const refreshNoteInBackground = useCallback(
    async ({
      preserveEditor,
      isEditorDirty,
    }: {
      readonly preserveEditor: boolean;
      readonly isEditorDirty?: (() => boolean) | undefined;
    }) => {
      if (noteId.length === 0) return;
      try {
        const client = createApiClient();
        const freshDetail = await getNoteDetail(client, noteId);
        setDetail(freshDetail);
        setServerLoaded(true);
        const remainingDraft =
          spaceId !== null
            ? await getOfflineNoteDraft(spaceId, noteId).catch(() => null)
            : null;
        setOfflineDraft(remainingDraft);
        if (
          !preserveEditor &&
          !(isEditorDirty?.() ?? false) &&
          remainingDraft === null
        ) {
          setEditorGeneration((gen) => gen + 1);
        }
      } catch {
        return;
      }
    },
    [noteId, spaceId],
  );

  useEffect(() => {
    void loadNote();
  }, [loadNote]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <Link
          href={backHref(back)}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>{back.label}</span>
        </Link>
      </div>

      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading Note...</p>
      ) : status === "not_found" ? (
        <EmptyState
          title="Evergreen Note not found"
          description="This Note may have been deleted or belongs to another Space."
          action={
            <Link
              href="/notes"
              className="text-sm font-medium text-foreground underline"
            >
              Return to Notes
            </Link>
          }
        />
      ) : status === "error" || detail === null ? (
        <EmptyState
          title="Could not load Note"
          description={errorMessage ?? "An unexpected error occurred."}
          action={
            <Button
              type="button"
              variant="outline"
              onClick={() => void loadNote()}
            >
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <header className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="min-w-0 text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">
              {offlineDraft?.title ?? detail.note.title}
            </h1>
            {serverLoaded && (
              <div className="flex flex-wrap items-center gap-2">
                <MemoriseDialog source={subject} onAdded={learning.refresh} />
                <LearningControls
                  learning={learning}
                  subject={subject}
                  compact
                />
              </div>
            )}
          </header>

          <NoteEditor
            key={`${detail.note.id}:${String(editorGeneration)}`}
            mode="edit"
            spaceId={spaceId}
            noteId={detail.note.id}
            initialTitle={detail.note.title}
            initialSlug={detail.note.slug}
            initialBodyMarkdown={detail.note.bodyMarkdown}
            initialSyncSeq={detail.note.syncSeq}
            initialUpdatedAt={detail.note.updatedAt}
            outgoingLinks={detail.outgoingLinks}
            linkTargets={linkTargets}
            backlinks={detail.backlinks}
            offlineDraft={offlineDraft}
            onSaved={(updated) => {
              setDetail(updated);
              setServerLoaded(true);
              setOfflineDraft(null);
            }}
            onOfflineDraftSaved={(draft) => {
              setOfflineDraft(draft);
            }}
            onUseServerVersion={
              serverLoaded
                ? () => {
                    setOfflineDraft(null);
                    setEditorGeneration((gen) => gen + 1);
                  }
                : undefined
            }
            onFlushed={(_result, meta) => {
              if (!meta.currentNoteFlushed) {
                return;
              }
              setOfflineDraft(meta.remainingDraft);
              void refreshNoteInBackground({
                preserveEditor:
                  meta.hasUnsavedChanges || meta.remainingDraft !== null,
                isEditorDirty: meta.isEditorDirty,
              });
            }}
            onDeleted={() => {
              router.replace(backHref(back));
            }}
          />
        </>
      )}
    </div>
  );
}
