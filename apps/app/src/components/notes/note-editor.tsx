"use client";

import {
  type KnowledgeEntityType,
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  NoteSlugSchema,
  parseNoteReferences,
  slugifyNoteTitle,
  USER_KNOWLEDGE_RELATIONS,
  type UserKnowledgeRelation,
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
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldLabel,
  HoverCard,
  HoverCardArrow,
  HoverCardContent,
  HoverCardTrigger,
  Input,
  MarkdownEditor,
  type MarkdownEditorMentionConfig,
  type MarkdownMentionItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from "@almetia/ui";
import { CloudOff, Link2, RefreshCw, Save, Trash2 } from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ApiClientError,
  createApiClient,
  createNote,
  deleteNote,
  type NoteBacklinkDto,
  type NoteDetailResponse,
  type NoteOutgoingLinkDto,
  pushSyncOps,
  updateNote,
} from "@/lib/api";
import {
  type AppliedOfflineNote,
  buildOfflineDraftKey,
  deleteOfflineNoteDraft,
  type FlushOfflineNoteDraftsResult,
  flushOfflineNoteDrafts,
  getOfflineNoteDraft,
  type OfflineNoteDraft,
  saveOfflineNoteDraft,
} from "@/lib/offline-store";
import {
  formatRelationLabel,
  NoteBacklinks,
  relationBadgeVariant,
} from "./note-backlinks";
import { noteTargetHref, useEditorPassageLink } from "./note-links";

export interface NoteMentionTarget {
  readonly toType: KnowledgeEntityType;
  readonly toId: string;
  readonly label: string;
  readonly subtitle: string;
}

const RELATION_OPTIONS: {
  value: UserKnowledgeRelation;
  label: string;
}[] = [
  { value: "backlink", label: "Backlink" },
  { value: "supports", label: "Supports" },
  { value: "contradicts", label: "Contradicts" },
];

function isUserKnowledgeRelation(
  value: unknown,
): value is UserKnowledgeRelation {
  return (
    typeof value === "string" &&
    USER_KNOWLEDGE_RELATIONS.some((rel) => rel === value)
  );
}

function entityTypeBadgeLabel(toType: KnowledgeEntityType): string {
  switch (toType) {
    case "document":
      return "Document";
    case "highlight":
      return "Highlight";
    case "note":
      return "Note";
    default: {
      const unhandled: never = toType;
      return unhandled;
    }
  }
}

function isOfflineNetworkFailure(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  if (error instanceof ApiClientError) {
    return error.status === 0 || error.status >= 502;
  }
  return error instanceof TypeError;
}

function validateNoteDraftFields(
  title: string,
  slugInput: string,
  bodyMarkdown: string,
):
  | { readonly ok: true; readonly title: string; readonly slug: string }
  | { readonly ok: false; readonly message: string } {
  const cleanTitle = title.trim();
  if (cleanTitle.length === 0) {
    return { ok: false, message: "Note title is required." };
  }
  if (cleanTitle.length > NOTE_TITLE_MAX_LENGTH) {
    return {
      ok: false,
      message: `Note title must be ${String(NOTE_TITLE_MAX_LENGTH)} characters or fewer.`,
    };
  }
  if (bodyMarkdown.length > NOTE_BODY_MAX_LENGTH) {
    return {
      ok: false,
      message: `Note Markdown body must be ${NOTE_BODY_MAX_LENGTH.toLocaleString("en-US")} characters or fewer.`,
    };
  }
  const candidateSlug =
    slugInput.trim().length > 0
      ? slugInput.trim()
      : slugifyNoteTitle(cleanTitle);
  const slugResult = NoteSlugSchema.safeParse(candidateSlug);
  if (!slugResult.success) {
    return {
      ok: false,
      message:
        "Slug must contain only lowercase letters, numbers, and hyphens.",
    };
  }
  return { ok: true, title: cleanTitle, slug: slugResult.data };
}

function OutgoingLinksStrip({
  outgoingLinks,
  noteId,
  openInNewTab,
}: {
  readonly outgoingLinks: readonly NoteOutgoingLinkDto[];
  readonly noteId: string | null;
  readonly openInNewTab: boolean;
}) {
  if (outgoingLinks.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 rounded-material-base border border-gray-alpha-200 bg-background-subtle p-3">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Link2 className="size-3.5" aria-hidden="true" />
        <span>Outgoing links ({outgoingLinks.length})</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {outgoingLinks.map((link) => (
          <HoverCard key={link.id} delay={150} closeDelay={100}>
            <HoverCardTrigger
              render={<Link href={noteTargetHref(link, noteId)} />}
              target={openInNewTab ? "_blank" : undefined}
              rel={openInNewTab ? "noopener noreferrer" : undefined}
              className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-material-base border border-gray-alpha-200 bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
            >
              <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
                {link.toTitle}
              </span>
              <Badge variant={relationBadgeVariant(link.relation)}>
                {formatRelationLabel(link.relation)}
              </Badge>
            </HoverCardTrigger>
            <HoverCardContent className="max-w-xs">
              <HoverCardArrow />
              <div className="flex flex-col gap-1">
                <p className="text-xs font-semibold text-foreground">
                  {link.toTitle}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {entityTypeBadgeLabel(link.toType)} ·{" "}
                  {formatRelationLabel(link.relation)}
                </p>
              </div>
            </HoverCardContent>
          </HoverCard>
        ))}
      </div>
    </div>
  );
}

function NoteMentionBodyField({
  documentKey,
  bodyMarkdown,
  mentionRelation,
  linkTargets,
  targetByKey,
  onBodyChange,
}: {
  readonly documentKey: string;
  readonly bodyMarkdown: string;
  readonly mentionRelation: UserKnowledgeRelation;
  readonly linkTargets: readonly NoteMentionTarget[];
  readonly targetByKey: ReadonlyMap<string, NoteMentionTarget>;
  readonly onBodyChange: (next: string) => void;
}) {
  const mentionItems = useMemo<readonly MarkdownMentionItem[]>(
    () =>
      linkTargets.map((target) => ({
        value: `${target.toType}:${target.toId}`,
        label: target.label,
        subtitle: target.subtitle.length > 0 ? target.subtitle : undefined,
        badge: entityTypeBadgeLabel(target.toType),
        keywords: [target.toType, target.subtitle],
      })),
    [linkTargets],
  );

  const mentions = useMemo<MarkdownEditorMentionConfig>(
    () => ({
      items: mentionItems,
      emptyMessage: "No matching Documents, Highlights, or Notes",
      formatInsert: (item) => {
        const target = targetByKey.get(item.value);
        if (target === undefined) {
          return { label: item.label, href: "" };
        }
        const normalizedId = target.toId.toLowerCase();
        const query =
          mentionRelation === "backlink" ? "" : `?rel=${mentionRelation}`;
        return {
          label: target.label,
          href: `almetia://${target.toType}/${normalizedId}${query}`,
        };
      },
    }),
    [mentionItems, mentionRelation, targetByKey],
  );

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-foreground">Note body</span>
      <MarkdownEditor
        documentKey={documentKey}
        value={bodyMarkdown}
        onChange={onBodyChange}
        aria-label="Note body"
        toolbar="full"
        maxLength={NOTE_BODY_MAX_LENGTH}
        minHeightClassName="min-h-60"
        placeholder="Write canonical Markdown or type @ to cite a source..."
        mentions={mentions}
      />
    </div>
  );
}

function NoteEditorActions({
  mode,
  noteId,
  spaceId,
  hasDraft,
  canUseServerVersion,
  saving,
  flushing,
  deleting,
  onSaveOffline,
  onFlushQueued,
  onUseServerVersion,
  onConfirmDelete,
}: {
  readonly mode: "create" | "edit";
  readonly noteId: string | null;
  readonly spaceId: string | null;
  readonly hasDraft: boolean;
  readonly canUseServerVersion: boolean;
  readonly saving: boolean;
  readonly flushing: boolean;
  readonly deleting: boolean;
  readonly onSaveOffline: () => void;
  readonly onFlushQueued: () => void;
  readonly onUseServerVersion: () => void;
  readonly onConfirmDelete: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-alpha-100 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="evergreen" disabled={saving}>
          <Save className="size-4" aria-hidden="true" />
          <span>
            {saving
              ? "Saving..."
              : mode === "edit"
                ? "Save Note"
                : "Create Note"}
          </span>
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={saving || spaceId === null}
          onClick={onSaveOffline}
        >
          <CloudOff className="size-4" aria-hidden="true" />
          <span>Save Offline Draft</span>
        </Button>
        {hasDraft && spaceId !== null ? (
          <Button
            type="button"
            variant="secondary"
            disabled={flushing}
            onClick={onFlushQueued}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            <span>{flushing ? "Syncing..." : "Sync Queued Drafts"}</span>
          </Button>
        ) : null}
        {hasDraft && canUseServerVersion ? (
          <Button
            type="button"
            variant="ghost"
            disabled={saving || flushing}
            onClick={onUseServerVersion}
          >
            <span>Use Server Version</span>
          </Button>
        ) : null}
      </div>

      {mode === "edit" && noteId !== null ? (
        <AlertDialog>
          <AlertDialogTrigger
            variant="ghost"
            size="sm"
            disabled={deleting}
            className="text-destructive hover:text-destructive"
          >
            <Trash2 className="size-4" aria-hidden="true" />
            <span>{deleting ? "Deleting..." : "Delete Note"}</span>
          </AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Delete Evergreen Note?</AlertDialogTitle>
            <AlertDialogDescription>
              This soft-deletes the Note along with its outgoing and incoming
              knowledge links.
            </AlertDialogDescription>
            <div className="mt-4 flex justify-end gap-2">
              <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
              <Button
                type="button"
                variant="destructive"
                disabled={deleting}
                onClick={onConfirmDelete}
              >
                Confirm Delete
              </Button>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}

export interface NoteFlushMeta {
  readonly currentNoteFlushed: boolean;
  readonly hasUnsavedChanges: boolean;
  readonly isEditorDirty: () => boolean;
  readonly appliedNote: AppliedOfflineNote | null;
  readonly remainingDraft: OfflineNoteDraft | null;
}

export interface NoteSaveMeta {
  readonly hasUnsavedChanges: boolean;
  readonly isEditorDirty: () => boolean;
}

type NoteFields = Pick<
  NoteDetailResponse["note"],
  "title" | "slug" | "bodyMarkdown"
>;

function fieldsDiffer(current: NoteFields, saved: NoteFields): boolean {
  return (
    current.title !== saved.title ||
    current.slug !== saved.slug ||
    current.bodyMarkdown !== saved.bodyMarkdown
  );
}

export function NoteEditor({
  mode,
  spaceId,
  noteId = null,
  initialTitle,
  initialSlug,
  initialBodyMarkdown,
  initialSyncSeq,
  initialUpdatedAt,
  outgoingLinks = [],
  backlinks,
  linkTargets,
  offlineDraft = null,
  onSaved,
  onOfflineDraftSaved,
  onUseServerVersion,
  onDeleted,
  onFlushed,
}: {
  readonly mode: "create" | "edit";
  readonly spaceId: string | null;
  readonly noteId?: string | null;
  readonly initialTitle: string;
  readonly initialSlug: string;
  readonly initialBodyMarkdown: string;
  readonly initialSyncSeq?: number | undefined;
  readonly initialUpdatedAt?: string | undefined;
  readonly outgoingLinks?: readonly NoteOutgoingLinkDto[];
  readonly backlinks?: readonly NoteBacklinkDto[];
  readonly linkTargets: readonly NoteMentionTarget[];
  readonly offlineDraft?: OfflineNoteDraft | null;
  readonly onSaved?: (detail: NoteDetailResponse, meta: NoteSaveMeta) => void;
  readonly onOfflineDraftSaved?: (draft: OfflineNoteDraft) => void;
  readonly onUseServerVersion?: (() => void) | undefined;
  readonly onDeleted?: (() => void) | undefined;
  readonly onFlushed?:
    | ((result: FlushOfflineNoteDraftsResult, meta: NoteFlushMeta) => void)
    | undefined;
}) {
  const [initialNoteId] = useState(noteId);
  const [editorSessionKey] = useState(
    () => noteId ?? offlineDraft?.draftKey ?? "create",
  );
  const editorDocumentKey =
    noteId !== null && initialNoteId !== null && noteId !== editorSessionKey
      ? noteId
      : editorSessionKey;
  const persisted = {
    title: offlineDraft?.title ?? initialTitle,
    slug: offlineDraft?.slug ?? initialSlug,
    bodyMarkdown: offlineDraft?.bodyMarkdown ?? initialBodyMarkdown,
  };
  const [title, setTitle] = useState(persisted.title);
  const [slug, setSlug] = useState(persisted.slug);
  const slugEditedRef = useRef(
    mode === "edit" ||
      initialSlug.length > 0 ||
      (offlineDraft !== null && offlineDraft.slug.length > 0),
  );
  const [bodyMarkdown, setBodyMarkdown] = useState(persisted.bodyMarkdown);
  const dirty = fieldsDiffer({ title, slug, bodyMarkdown }, persisted);
  const openPassage = useEditorPassageLink(noteId, dirty);
  const liveFieldsRef = useRef(persisted);
  const savedSnapshotRef = useRef(persisted);
  const isEditorDirty = useCallback(
    () => fieldsDiffer(liveFieldsRef.current, savedSnapshotRef.current),
    [],
  );
  const [mentionRelation, setMentionRelation] =
    useState<UserKnowledgeRelation>("backlink");
  const [saving, setSaving] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [activeDraft, setActiveDraft] = useState<OfflineNoteDraft | null>(
    offlineDraft,
  );
  const effectiveActiveDraft =
    activeDraft !== null && (noteId === null || activeDraft.noteId === noteId)
      ? activeDraft
      : null;
  const [errorBanner, setErrorBanner] = useState<string | null>(
    offlineDraft?.errorMessage ?? null,
  );

  const targetByKey = useMemo(() => {
    const map = new Map<string, NoteMentionTarget>();
    for (const target of linkTargets) {
      map.set(`${target.toType}:${target.toId}`, target);
    }
    return map;
  }, [linkTargets]);

  const parsedLinkCount = useMemo(
    () => parseNoteReferences(bodyMarkdown).length,
    [bodyMarkdown],
  );

  const handleFlushQueued = useCallback(async () => {
    if (spaceId === null) return;
    setFlushing(true);
    setErrorBanner(null);
    try {
      const client = createApiClient();
      const result = await flushOfflineNoteDrafts({
        spaceId,
        pushSyncOps: (ops) => pushSyncOps(client, ops),
      });
      const processedCount =
        result.flushedCount + result.conflictCount + result.errorCount;
      if (processedCount === 0) {
        return;
      }
      const appliedCurrentNote =
        result.appliedNotes.find(
          (applied) =>
            (effectiveActiveDraft !== null &&
              applied.draftKey === effectiveActiveDraft.draftKey) ||
            (noteId !== null && applied.noteId === noteId),
        ) ?? null;
      const currentNoteFlushed = appliedCurrentNote !== null;
      let remainingDraft: OfflineNoteDraft | null = null;
      if (currentNoteFlushed) {
        remainingDraft =
          effectiveActiveDraft !== null
            ? await getOfflineNoteDraft(spaceId, effectiveActiveDraft.draftKey)
            : null;
        setActiveDraft(remainingDraft);
      } else if (
        effectiveActiveDraft !== null &&
        (result.conflictCount > 0 || result.errorCount > 0)
      ) {
        remainingDraft = await getOfflineNoteDraft(
          spaceId,
          effectiveActiveDraft.draftKey,
        );
        setActiveDraft(remainingDraft);
      }
      const latestHasUnsavedChanges = isEditorDirty();
      if (result.flushedCount > 0) {
        toast.success(
          currentNoteFlushed &&
            (latestHasUnsavedChanges || remainingDraft !== null)
            ? "Queued draft synced. Your newer edits stay in the editor."
            : `Synced ${String(result.flushedCount)} offline Note draft${result.flushedCount === 1 ? "" : "s"}.`,
        );
      } else if (result.conflictCount > 0) {
        setErrorBanner(
          "A queued Note draft conflicted with a newer server version.",
        );
      } else if (result.errorCount > 0) {
        setErrorBanner("A queued Note draft was rejected by the server.");
      }
      onFlushed?.(result, {
        currentNoteFlushed,
        hasUnsavedChanges: latestHasUnsavedChanges,
        isEditorDirty,
        appliedNote: appliedCurrentNote,
        remainingDraft,
      });
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Could not sync queued drafts.",
      );
    } finally {
      setFlushing(false);
    }
  }, [effectiveActiveDraft, isEditorDirty, noteId, onFlushed, spaceId]);

  const onWindowOnline = useEffectEvent(() => {
    void handleFlushQueued();
  });

  useEffect(() => {
    if (typeof window === "undefined" || spaceId === null) return;
    const listener = () => onWindowOnline();
    window.addEventListener("online", listener);
    return () => window.removeEventListener("online", listener);
  }, [spaceId]);

  async function persistOfflineDraft(): Promise<OfflineNoteDraft | null> {
    if (spaceId === null) {
      setErrorBanner("Active Space is not loaded yet.");
      return null;
    }
    const validated = validateNoteDraftFields(title, slug, bodyMarkdown);
    if (!validated.ok) {
      setErrorBanner(validated.message);
      return null;
    }
    const baseSyncSeq =
      effectiveActiveDraft !== null
        ? effectiveActiveDraft.baseSyncSeq
        : initialSyncSeq;
    const baseUpdatedAt =
      effectiveActiveDraft !== null
        ? effectiveActiveDraft.baseUpdatedAt
        : initialUpdatedAt;
    const existingNoteSlugs = new Set<string>();
    for (const target of linkTargets) {
      if (target.toType !== "note" || target.toId === noteId) continue;
      const targetSlug = target.subtitle.startsWith("/")
        ? target.subtitle.slice(1)
        : target.subtitle;
      if (targetSlug.length > 0) {
        existingNoteSlugs.add(targetSlug);
      }
    }
    const autoAllocateSlug =
      effectiveActiveDraft === null &&
      noteId === null &&
      !slugEditedRef.current;
    try {
      const draft = await saveOfflineNoteDraft({
        spaceId,
        ...(effectiveActiveDraft !== null
          ? { draftKey: effectiveActiveDraft.draftKey }
          : {}),
        noteId,
        title: validated.title,
        slug: validated.slug,
        bodyMarkdown,
        autoAllocateSlug,
        extraOccupiedSlugs: existingNoteSlugs,
        ...(baseSyncSeq !== undefined ? { baseSyncSeq } : {}),
        ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
      });
      liveFieldsRef.current = {
        ...liveFieldsRef.current,
        slug: draft.slug,
      };
      setSlug(draft.slug);
      setActiveDraft(draft);
      setErrorBanner(null);
      savedSnapshotRef.current = {
        title: validated.title,
        slug: draft.slug,
        bodyMarkdown,
      };
      onOfflineDraftSaved?.(draft);
      toast.success("Saved offline draft. It will sync when online.");
      return draft;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Could not save offline Note draft.";
      setErrorBanner(message);
      return null;
    }
  }

  async function handleUseServerVersion() {
    if (effectiveActiveDraft !== null) {
      await deleteOfflineNoteDraft(effectiveActiveDraft.draftKey).catch(
        () => undefined,
      );
    }
    setActiveDraft(null);
    setErrorBanner(null);
    onUseServerVersion?.();
    toast.success("Loaded server version and discarded local draft.");
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorBanner(null);

    const validated = validateNoteDraftFields(title, slug, bodyMarkdown);
    if (!validated.ok) {
      setErrorBanner(validated.message);
      return;
    }

    const submittedFields = {
      title,
      slug,
      bodyMarkdown,
    };

    setSaving(true);
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        await persistOfflineDraft();
        return;
      }
      const client = createApiClient();
      const detail =
        mode === "edit" && noteId !== null
          ? await updateNote(client, {
              id: noteId,
              title: validated.title,
              slug: validated.slug,
              bodyMarkdown,
            })
          : await createNote(client, {
              title: validated.title,
              slug: validated.slug,
              bodyMarkdown,
            });

      const draftKey =
        effectiveActiveDraft?.draftKey ??
        buildOfflineDraftKey({
          noteId: detail.note.id,
          slug: detail.note.slug,
        });
      await deleteOfflineNoteDraft(draftKey).catch(() => undefined);
      setActiveDraft(null);
      slugEditedRef.current = true;
      savedSnapshotRef.current = {
        title: detail.note.title,
        slug: detail.note.slug,
        bodyMarkdown: detail.note.bodyMarkdown,
      };
      const hasUnsavedChanges = fieldsDiffer(
        liveFieldsRef.current,
        submittedFields,
      );
      toast.success(
        hasUnsavedChanges
          ? mode === "edit"
            ? "Evergreen Note updated. Your newer edits stay in the editor."
            : "Evergreen Note created. Your newer edits stay in the editor."
          : mode === "edit"
            ? "Evergreen Note updated."
            : "Evergreen Note created.",
      );
      onSaved?.(detail, { hasUnsavedChanges, isEditorDirty });
    } catch (err) {
      if (isOfflineNetworkFailure(err) && spaceId !== null) {
        await persistOfflineDraft();
        return;
      }
      const message =
        err instanceof Error ? err.message : "Could not save Evergreen Note.";
      setErrorBanner(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteConfirmed() {
    if (noteId === null) return;
    setDeleting(true);
    setErrorBanner(null);
    try {
      const client = createApiClient();
      await deleteNote(client, noteId);
      if (effectiveActiveDraft !== null) {
        await deleteOfflineNoteDraft(effectiveActiveDraft.draftKey).catch(
          () => undefined,
        );
      }
      toast.success("Evergreen Note deleted.");
      onDeleted?.();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not delete Note.";
      setErrorBanner(message);
      toast.error(message);
    } finally {
      setDeleting(false);
    }
  }

  const editor = (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle level={2} className="text-base">
          {mode === "edit"
            ? "Edit Evergreen Note"
            : effectiveActiveDraft !== null
              ? "Resume Offline Note Draft"
              : "New Evergreen Note"}
        </CardTitle>
        {effectiveActiveDraft !== null ? (
          <Badge
            variant={
              effectiveActiveDraft.status === "queued"
                ? "primary"
                : "destructive"
            }
          >
            <CloudOff className="mr-1 size-3" aria-hidden="true" />
            <span>
              {effectiveActiveDraft.status === "queued"
                ? "Offline draft queued"
                : effectiveActiveDraft.status === "conflict"
                  ? "Sync conflict"
                  : "Sync error"}
            </span>
          </Badge>
        ) : null}
      </CardHeader>

      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          onClickCapture={openPassage}
          className="flex flex-col gap-4"
        >
          {errorBanner !== null ? (
            <div
              role="alert"
              className="rounded-material-base border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errorBanner}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel>Note title</FieldLabel>
              <Input
                required
                value={title}
                onValueChange={(nextTitle) => {
                  liveFieldsRef.current = {
                    ...liveFieldsRef.current,
                    title: nextTitle,
                  };
                  setTitle(nextTitle);
                  if (!slugEditedRef.current) {
                    const nextSlug = slugifyNoteTitle(nextTitle);
                    liveFieldsRef.current = {
                      ...liveFieldsRef.current,
                      slug: nextSlug,
                    };
                    setSlug(nextSlug);
                  }
                }}
                placeholder="Spaced Repetition and Retrieval"
              />
            </Field>
            <Field>
              <FieldLabel>Slug</FieldLabel>
              <Input
                value={slug}
                onValueChange={(nextSlug) => {
                  slugEditedRef.current = true;
                  liveFieldsRef.current = {
                    ...liveFieldsRef.current,
                    slug: nextSlug,
                  };
                  setSlug(nextSlug);
                }}
                placeholder="spaced-repetition-and-retrieval"
              />
            </Field>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <Field className="sm:w-52">
              <FieldLabel>Mention relation</FieldLabel>
              <Select
                items={RELATION_OPTIONS}
                value={mentionRelation}
                onValueChange={(next) => {
                  if (isUserKnowledgeRelation(next)) {
                    setMentionRelation(next);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RELATION_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <p className="text-xs text-muted-foreground">
              Type{" "}
              <kbd className="rounded bg-muted px-1 py-0.5 font-mono">@</kbd> in
              Markdown to link a Document, Highlight, or Note ({parsedLinkCount}{" "}
              canonical link{parsedLinkCount === 1 ? "" : "s"}).
            </p>
          </div>

          <NoteMentionBodyField
            documentKey={editorDocumentKey}
            bodyMarkdown={bodyMarkdown}
            mentionRelation={mentionRelation}
            linkTargets={linkTargets}
            targetByKey={targetByKey}
            onBodyChange={(nextBody) => {
              liveFieldsRef.current = {
                ...liveFieldsRef.current,
                bodyMarkdown: nextBody,
              };
              setBodyMarkdown(nextBody);
            }}
          />

          <OutgoingLinksStrip
            outgoingLinks={outgoingLinks}
            noteId={noteId}
            openInNewTab={dirty}
          />

          <NoteEditorActions
            mode={mode}
            noteId={noteId}
            spaceId={spaceId}
            hasDraft={effectiveActiveDraft !== null}
            canUseServerVersion={
              mode === "edit" && onUseServerVersion !== undefined
            }
            saving={saving}
            flushing={flushing}
            deleting={deleting}
            onSaveOffline={() => void persistOfflineDraft()}
            onFlushQueued={() => void handleFlushQueued()}
            onUseServerVersion={() => void handleUseServerVersion()}
            onConfirmDelete={() => void handleDeleteConfirmed()}
          />
        </form>
      </CardContent>
    </Card>
  );
  if (backlinks === undefined) return editor;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      {editor}
      <aside className="flex flex-col gap-4">
        <NoteBacklinks backlinks={backlinks} openInNewTab={dirty} />
      </aside>
    </div>
  );
}
