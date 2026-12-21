"use client";
import { ReviewSource } from "./review-source";

import {
  allocateAvailableNoteSlug,
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  type NoteLinkInput,
  NoteSlugSchema,
  parseNoteReferences,
  type ReflectReviewEventInput,
  serializeNoteReference,
  slugifyNoteTitle,
  USER_KNOWLEDGE_RELATIONS,
  type UserKnowledgeRelation,
} from "@almetia/schemas";
import {
  ariaKeyshortcuts,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldLabel,
  type HotkeyCatalog,
  Input,
  MarkdownContent,
  MarkdownEditor,
  type MarkdownEditorMentionConfig,
  type MarkdownMentionItem,
  PassageContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  useHotkeys,
  useShortcutHint,
} from "@almetia/ui";
import { PenLine, Save, SkipForward } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { NoteMentionTarget } from "@/components/notes/note-editor";
import {
  ApiClientError,
  assertReviewEventAccepted,
  createApiClient,
  createClientEventId,
  createNote,
  type DailyReviewReflectItem,
  isOfflineNetworkFailure,
  type NoteDetailResponse,
  recordReviewEvents,
} from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { ReviewPinQuoteButton } from "./pin-quote-button";
import {
  type BrowserSessionIdentity,
  computeNextReflectRecoveryStep,
  enqueueOfflineReviewEvent,
  getOfflineStoreGeneration,
  isMissingLinkTargetError,
  isOfflineOwnerAuthorized,
  type OfflineNoteDraft,
  type OfflineNoteDraftRecovery,
  OfflineStoreStaleGenerationError,
  pruneCachedDailyReviewPlans,
  type ReflectRecoveryAttemptStage,
  saveOfflineNoteDraft,
  stripNoteReferences,
} from "@/lib/offline-store";

const REFLECT_HOTKEYS = {
  saveReflect: {
    keys: "mod+enter",
    description: "Save reflection Note",
    group: "Review",
    allowInInput: true,
  },
} as const satisfies HotkeyCatalog;

const RELATION_OPTIONS: {
  value: UserKnowledgeRelation;
  label: string;
}[] = [
  { value: "supports", label: "Supports" },
  { value: "backlink", label: "Backlink" },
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

export interface ReflectDraftInput {
  readonly spaceId: string;
  readonly ownerId?: string | null | undefined;
  readonly item: DailyReviewReflectItem;
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly durationMs?: number | undefined;
  readonly existingSlugs?: ReadonlySet<string> | undefined;
  readonly event?: ReflectReviewEventInput | undefined;
  readonly eventAlreadyRecorded?: boolean | undefined;
  readonly expectedGeneration?: number | undefined;
  readonly readSessionIdentity?:
    (() => Promise<BrowserSessionIdentity>) | undefined;
  readonly onEventAccepted?:
    ((event: ReflectReviewEventInput) => void) | undefined;
}

export interface SavedReflectNote {
  readonly mode: "online" | "offline";
  readonly event: ReflectReviewEventInput;
  readonly reviewEventStatus?:
    "recorded" | "queued_offline" | "skipped_subject_not_found" | undefined;
  readonly noteDetail?: NoteDetailResponse | undefined;
  readonly offlineDraft?: OfflineNoteDraft | undefined;
}

export interface ReflectCardDraft {
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly mentionRelation: UserKnowledgeRelation;
  readonly pendingEvent: ReflectReviewEventInput | null;
  readonly eventRecorded: boolean;
}

function buildDisambiguatedSlug(
  baseSlug: string,
  clientEventId: string,
): string {
  const suffix = clientEventId.slice(0, 8).toLowerCase();
  const trimmedBase = baseSlug.slice(0, 110).replace(/-+$/, "");
  const candidate =
    trimmedBase.length > 0
      ? `${trimmedBase}-${suffix}`
      : `reflection-${suffix}`;
  const parsed = NoteSlugSchema.safeParse(candidate);
  return parsed.success ? parsed.data : `reflection-${suffix}`;
}

export function buildReflectSourceLink(
  subject: DailyReviewReflectItem["subject"],
): NoteLinkInput {
  switch (subject.kind) {
    case "highlight":
      return {
        toType: "highlight",
        toId: subject.highlightId.toLowerCase(),
        relation: "supports",
      };
    case "note":
      return {
        toType: "note",
        toId: subject.noteId.toLowerCase(),
        relation: "supports",
      };
    default: {
      const unhandled: never = subject;
      return unhandled;
    }
  }
}

export function ensureReflectSourceCitation(
  bodyMarkdown: string,
  subject: DailyReviewReflectItem["subject"],
): {
  readonly bodyMarkdown: string;
  readonly sourceLink: NoteLinkInput;
  readonly citationInserted: boolean;
} {
  const sourceLink = buildReflectSourceLink(subject);
  const existingRefs = parseNoteReferences(bodyMarkdown);
  const existingSourceRef = existingRefs.find(
    (ref) => ref.toType === sourceLink.toType && ref.toId === sourceLink.toId,
  );
  if (existingSourceRef !== undefined) {
    return {
      bodyMarkdown,
      sourceLink: {
        toType: sourceLink.toType,
        toId: sourceLink.toId,
        relation: existingSourceRef.relation,
      },
      citationInserted: false,
    };
  }
  const citation = serializeNoteReference({
    label: "Source",
    toType: sourceLink.toType,
    toId: sourceLink.toId,
    relation: sourceLink.relation,
  });
  const trimmedEnd = bodyMarkdown.trimEnd();
  const appended =
    trimmedEnd.length > 0 ? `${trimmedEnd}\n\n${citation}` : citation;
  const appendedParsed = parseNoteReferences(appended).some(
    (ref) => ref.toType === sourceLink.toType && ref.toId === sourceLink.toId,
  );
  return {
    bodyMarkdown: appendedParsed ? appended : `${citation}\n\n${bodyMarkdown}`,
    sourceLink,
    citationInserted: true,
  };
}

async function createReflectNoteWithRecovery(params: {
  readonly client: ReturnType<typeof createApiClient>;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly links: readonly NoteLinkInput[];
  readonly sourceLink: NoteLinkInput;
  readonly sourceKnownMissing: boolean;
  readonly clientEventId: string;
  readonly assertActiveSaveSession: () => Promise<void>;
}): Promise<NoteDetailResponse> {
  const createWithSlugRetry = async (
    bodyMarkdown: string,
    links?: readonly NoteLinkInput[] | undefined,
  ): Promise<NoteDetailResponse> => {
    try {
      return await createNote(params.client, {
        title: params.title,
        slug: params.slug,
        bodyMarkdown,
        ...(links !== undefined && links.length > 0 ? { links } : {}),
      });
    } catch (firstErr) {
      if (firstErr instanceof ApiClientError && firstErr.status === 409) {
        await params.assertActiveSaveSession();
        const retrySlug = buildDisambiguatedSlug(
          params.slug,
          params.clientEventId,
        );
        return createNote(params.client, {
          title: params.title,
          slug: retrySlug,
          bodyMarkdown,
          ...(links !== undefined && links.length > 0 ? { links } : {}),
        });
      }
      throw firstErr;
    }
  };

  let stage: ReflectRecoveryAttemptStage = "initial";
  let currentBody = params.bodyMarkdown;
  let includeLinks = params.links.length > 0;

  if (params.sourceKnownMissing) {
    const initialCandidate = computeNextReflectRecoveryStep({
      originalBodyMarkdown: params.bodyMarkdown,
      sourceLinks: [params.sourceLink],
      currentStage: "initial",
    });
    if (initialCandidate !== null) {
      stage = initialCandidate.stage;
      currentBody = initialCandidate.bodyMarkdown;
      includeLinks = initialCandidate.includeLinks;
    }
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await createWithSlugRetry(
        currentBody,
        includeLinks ? params.links : undefined,
      );
    } catch (err) {
      const hasLinks =
        (includeLinks && params.links.length > 0) ||
        parseNoteReferences(currentBody).length > 0;
      if (
        !(err instanceof ApiClientError) ||
        err.status !== 404 ||
        !isMissingLinkTargetError(
          { reason: "not_found", message: err.message },
          { hasLinks, isNewNote: true },
        )
      ) {
        throw err;
      }

      let nextCandidate = computeNextReflectRecoveryStep({
        originalBodyMarkdown: params.bodyMarkdown,
        sourceLinks: [params.sourceLink],
        currentStage: stage,
      });
      if (
        params.sourceKnownMissing &&
        nextCandidate?.stage === "stripped_non_source"
      ) {
        nextCandidate = computeNextReflectRecoveryStep({
          originalBodyMarkdown: params.bodyMarkdown,
          sourceLinks: [params.sourceLink],
          currentStage: "stripped_non_source",
        });
      }
      if (nextCandidate === null) {
        throw err;
      }
      await params.assertActiveSaveSession();
      stage = nextCandidate.stage;
      currentBody = nextCandidate.bodyMarkdown;
      includeLinks = nextCandidate.includeLinks;
    }
  }

  const autoSourceKey = `${params.sourceLink.toType}:${params.sourceLink.toId}`;
  return createWithSlugRetry(
    stripNoteReferences(params.bodyMarkdown, {
      removeTrailingAutoSourceKey: autoSourceKey,
    }),
  );
}

export async function submitReflectWithCitation(
  input: ReflectDraftInput,
): Promise<SavedReflectNote> {
  const title = input.title.trim();
  if (title.length === 0) {
    throw new Error("Reflection Note title is required.");
  }
  if (title.length > NOTE_TITLE_MAX_LENGTH) {
    throw new Error(
      `Note title must be ${String(NOTE_TITLE_MAX_LENGTH)} characters or fewer.`,
    );
  }
  if (input.bodyMarkdown.trim().length === 0) {
    throw new Error("Write a short reflection before saving.");
  }
  if (input.bodyMarkdown.length > NOTE_BODY_MAX_LENGTH) {
    throw new Error(
      `Note Markdown body must be ${NOTE_BODY_MAX_LENGTH.toLocaleString("en-US")} characters or fewer.`,
    );
  }

  const cited = ensureReflectSourceCitation(
    input.bodyMarkdown,
    input.item.subject,
  );
  if (cited.bodyMarkdown.length > NOTE_BODY_MAX_LENGTH) {
    throw new Error(
      `Reflection text plus source citation must be ${NOTE_BODY_MAX_LENGTH.toLocaleString("en-US")} characters or fewer.`,
    );
  }
  const bodyMarkdownWithCitation = cited.bodyMarkdown;
  const explicitLinks: readonly NoteLinkInput[] = [cited.sourceLink];

  const event: ReflectReviewEventInput = input.event ?? {
    mode: "reflect",
    clientEventId: createClientEventId(),
    subject: input.item.subject,
    reviewedAt: new Date().toISOString(),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
  };
  const baseSlug = slugifyNoteTitle(title);
  const parsedSlug = NoteSlugSchema.safeParse(baseSlug);
  const rawSlug = parsedSlug.success
    ? parsedSlug.data
    : `reflection-${event.clientEventId.slice(0, 8).toLowerCase()}`;
  const slug =
    input.existingSlugs !== undefined && input.existingSlugs.has(rawSlug)
      ? allocateAvailableNoteSlug(rawSlug, input.existingSlugs)
      : rawSlug;

  const saveDraftOffline = async (
    includeReviewEvent: boolean,
    initialRecovery?: Omit<OfflineNoteDraftRecovery, "clientOpId"> | undefined,
  ): Promise<SavedReflectNote> => {
    const offlineDraft = await saveOfflineNoteDraft({
      spaceId: input.spaceId,
      noteId: null,
      title,
      slug,
      bodyMarkdown: bodyMarkdownWithCitation,
      links: explicitLinks,
      ...(initialRecovery !== undefined ? { initialRecovery } : {}),
      autoAllocateSlug: true,
      ...(input.existingSlugs !== undefined
        ? { extraOccupiedSlugs: input.existingSlugs }
        : {}),
      ...(input.expectedGeneration !== undefined
        ? { expectedGeneration: input.expectedGeneration }
        : {}),
    });
    if (includeReviewEvent) {
      await enqueueOfflineReviewEvent({
        spaceId: input.spaceId,
        event,
        ...(input.expectedGeneration !== undefined
          ? { expectedGeneration: input.expectedGeneration }
          : {}),
      });
    } else {
      await pruneCachedDailyReviewPlans({
        spaceId: input.spaceId,
        events: [event],
        ...(input.expectedGeneration !== undefined
          ? { expectedGeneration: input.expectedGeneration }
          : {}),
      }).catch(() => undefined);
    }
    return {
      mode: "offline",
      event,
      reviewEventStatus: includeReviewEvent
        ? "queued_offline"
        : sourceDeletedBeforeSave
          ? "skipped_subject_not_found"
          : "recorded",
      offlineDraft,
    };
  };

  let sourceDeletedBeforeSave = false;

  const assertActiveSaveSession = async (): Promise<void> => {
    if (
      input.expectedGeneration !== undefined &&
      input.expectedGeneration !== getOfflineStoreGeneration()
    ) {
      throw new OfflineStoreStaleGenerationError();
    }
    const authorized = await isOfflineOwnerAuthorized(
      input.ownerId,
      input.readSessionIdentity !== undefined
        ? { readSessionIdentity: input.readSessionIdentity }
        : undefined,
    );
    if (!authorized) {
      throw new OfflineStoreStaleGenerationError();
    }
    if (
      input.expectedGeneration !== undefined &&
      input.expectedGeneration !== getOfflineStoreGeneration()
    ) {
      throw new OfflineStoreStaleGenerationError();
    }
  };

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    await assertActiveSaveSession();
    return saveDraftOffline(input.eventAlreadyRecorded !== true);
  }

  let eventAccepted = input.eventAlreadyRecorded === true;
  try {
    await assertActiveSaveSession();
    const client = createApiClient({ expectedOwnerId: input.ownerId });
    if (!eventAccepted) {
      const response = await recordReviewEvents(client, [event]);
      await assertActiveSaveSession();
      const outcome = response.outcomes.find(
        (entry) => entry.clientEventId === event.clientEventId,
      );
      if (
        outcome !== undefined &&
        outcome.status === "rejected" &&
        outcome.reason === "subject_not_found"
      ) {
        sourceDeletedBeforeSave = true;
      } else {
        assertReviewEventAccepted(response, event.clientEventId);
        eventAccepted = true;
        input.onEventAccepted?.(event);
      }
    }

    await assertActiveSaveSession();
    const noteDetail = await createReflectNoteWithRecovery({
      client,
      title,
      slug,
      bodyMarkdown: bodyMarkdownWithCitation,
      links: explicitLinks,
      sourceLink: cited.sourceLink,
      sourceKnownMissing: sourceDeletedBeforeSave,
      clientEventId: event.clientEventId,
      assertActiveSaveSession,
    });

    await assertActiveSaveSession();
    await pruneCachedDailyReviewPlans({
      spaceId: input.spaceId,
      events: [event],
      ...(input.expectedGeneration !== undefined
        ? { expectedGeneration: input.expectedGeneration }
        : {}),
    }).catch(() => undefined);
    return {
      mode: "online",
      event,
      reviewEventStatus: sourceDeletedBeforeSave
        ? "skipped_subject_not_found"
        : "recorded",
      noteDetail,
    };
  } catch (err) {
    if (
      err instanceof OfflineStoreStaleGenerationError ||
      (err instanceof ApiClientError && err.reason === "owner_changed") ||
      (input.expectedGeneration !== undefined &&
        input.expectedGeneration !== getOfflineStoreGeneration())
    ) {
      throw new OfflineStoreStaleGenerationError();
    }
    if (isOfflineNetworkFailure(err)) {
      await assertActiveSaveSession();
      if (sourceDeletedBeforeSave) {
        const strippedCandidate = computeNextReflectRecoveryStep({
          originalBodyMarkdown: bodyMarkdownWithCitation,
          sourceLinks: [cited.sourceLink],
          currentStage: "initial",
        });
        return saveDraftOffline(
          false,
          strippedCandidate !== null
            ? {
                stage:
                  strippedCandidate.stage === "stripped_all"
                    ? "stripped_all"
                    : "stripped_source_deleted",
                bodyMarkdown: strippedCandidate.bodyMarkdown,
                includeLinks: false,
              }
            : undefined,
        );
      }
      return saveDraftOffline(!eventAccepted);
    }
    throw err;
  }
}

export function ReflectCard({
  spaceId,
  ownerId,
  item,
  remaining,
  linkTargets,
  existingSlugs,
  startedAtMs,
  initialDraft,
  saving: controlledSaving,
  externalErrorMessage,
  quotePinned = false,
  quotePinBusy = false,
  quotePinDisabled = false,
  onToggleQuotePin,
  onTryStartSave,
  onFinishSave,
  onErrorChange,
  onDraftChange,
  onSaved,
  onSkip,
}: {
  readonly spaceId: string | null;
  readonly ownerId?: string | null | undefined;
  readonly item: DailyReviewReflectItem;
  readonly remaining: number;
  readonly linkTargets: readonly NoteMentionTarget[];
  readonly existingSlugs: ReadonlySet<string>;
  readonly startedAtMs: number;
  readonly initialDraft?: ReflectCardDraft | undefined;
  readonly saving?: boolean | undefined;
  readonly externalErrorMessage?: string | null | undefined;
  readonly quotePinned?: boolean;
  readonly quotePinBusy?: boolean;
  readonly quotePinDisabled?: boolean;
  readonly onToggleQuotePin?: () => void;
  readonly onTryStartSave?: (() => boolean) | undefined;
  readonly onFinishSave?: (() => void) | undefined;
  readonly onErrorChange?: ((message: string | null) => void) | undefined;
  readonly onDraftChange?: ((draft: ReflectCardDraft) => void) | undefined;
  readonly onSaved: (saved: SavedReflectNote) => void;
  readonly onSkip: () => void;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia([item.text, item.note], {
    ownerId,
  });
  const defaultTitle =
    item.title !== null && item.title.trim().length > 0
      ? `Reflection on ${item.title.trim()}`.slice(0, NOTE_TITLE_MAX_LENGTH)
      : "Daily Reflection";

  const initialBodyMarkdown = initialDraft?.bodyMarkdown ?? "";
  const [title, setTitle] = useState(initialDraft?.title ?? defaultTitle);
  const [bodyMarkdown, setBodyMarkdown] = useState(initialBodyMarkdown);
  const [mentionRelation, setMentionRelation] = useState<UserKnowledgeRelation>(
    initialDraft?.mentionRelation ?? "supports",
  );
  const [localSaving, setLocalSaving] = useState(false);
  const localSavingRef = useRef(false);
  const [localErrorMessage, setLocalErrorMessage] = useState<string | null>(
    null,
  );
  const pendingEventRef = useRef<ReflectReviewEventInput | null>(
    initialDraft?.pendingEvent ?? null,
  );
  const eventRecordedRef = useRef(initialDraft?.eventRecorded ?? false);

  const isSaving = controlledSaving ?? localSaving;
  const errorMessage =
    externalErrorMessage !== undefined
      ? externalErrorMessage
      : localErrorMessage;

  function setError(message: string | null): void {
    if (onErrorChange !== undefined) {
      onErrorChange(message);
    } else {
      setLocalErrorMessage(message);
    }
  }

  function notifyDraft(next: Partial<ReflectCardDraft>): void {
    onDraftChange?.({
      title: next.title ?? title,
      bodyMarkdown: next.bodyMarkdown ?? bodyMarkdown,
      mentionRelation: next.mentionRelation ?? mentionRelation,
      pendingEvent:
        next.pendingEvent !== undefined
          ? next.pendingEvent
          : pendingEventRef.current,
      eventRecorded: next.eventRecorded ?? eventRecordedRef.current,
    });
  }

  const targetByKey = useMemo(() => {
    const map = new Map<string, NoteMentionTarget>();
    for (const target of linkTargets) {
      map.set(`${target.toType}:${target.toId}`, target);
    }
    return map;
  }, [linkTargets]);

  const mentionItems = useMemo<readonly MarkdownMentionItem[]>(
    () =>
      linkTargets.map((target) => ({
        value: `${target.toType}:${target.toId}`,
        label: target.label,
        subtitle: target.subtitle.length > 0 ? target.subtitle : undefined,
        badge:
          target.toType === "document"
            ? "Document"
            : target.toType === "highlight"
              ? "Highlight"
              : "Note",
        keywords: [target.toType, target.subtitle],
      })),
    [linkTargets],
  );

  const mentions = useMemo<MarkdownEditorMentionConfig>(
    () => ({
      items: mentionItems,
      emptyMessage: "No matching Highlights, Documents, or Notes",
      formatInsert: (menuItem) => {
        const target = targetByKey.get(menuItem.value);
        if (target === undefined) {
          return { label: menuItem.label, href: "" };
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

  const reflectDocumentKey =
    item.subject.kind === "highlight"
      ? `reflect:highlight:${item.subject.highlightId}`
      : `reflect:note:${item.subject.noteId}`;

  const citedCount = useMemo(
    () => parseNoteReferences(bodyMarkdown).length,
    [bodyMarkdown],
  );
  const saveShortcut = useShortcutHint("mod+enter");

  async function submitReflection() {
    if (isSaving || localSavingRef.current) {
      return;
    }
    if (spaceId === null) {
      setError("Active Space is not loaded yet.");
      return;
    }
    if (onTryStartSave !== undefined) {
      if (!onTryStartSave()) {
        return;
      }
    } else {
      localSavingRef.current = true;
      setLocalSaving(true);
    }
    const storeGeneration = getOfflineStoreGeneration();
    setError(null);
    try {
      const durationMs = Math.max(
        0,
        Math.min(3_600_000, Date.now() - startedAtMs),
      );
      pendingEventRef.current ??= {
        mode: "reflect",
        clientEventId: createClientEventId(),
        subject: item.subject,
        reviewedAt: new Date().toISOString(),
        durationMs,
      };
      notifyDraft({ pendingEvent: pendingEventRef.current });
      const saved = await submitReflectWithCitation({
        spaceId,
        ownerId,
        item,
        title,
        bodyMarkdown,
        durationMs,
        existingSlugs,
        event: pendingEventRef.current,
        eventAlreadyRecorded: eventRecordedRef.current,
        expectedGeneration: storeGeneration,
        onEventAccepted: (accepted) => {
          pendingEventRef.current = accepted;
          eventRecordedRef.current = true;
          notifyDraft({ pendingEvent: accepted, eventRecorded: true });
        },
      });
      if (storeGeneration !== getOfflineStoreGeneration()) {
        return;
      }
      onSaved(saved);
    } catch (err) {
      if (
        err instanceof OfflineStoreStaleGenerationError ||
        (err instanceof ApiClientError && err.reason === "owner_changed") ||
        storeGeneration !== getOfflineStoreGeneration()
      ) {
        return;
      }
      if (
        !eventRecordedRef.current &&
        err instanceof ApiClientError &&
        err.status === 409
      ) {
        pendingEventRef.current = null;
        notifyDraft({ pendingEvent: null });
      }
      setError(
        err instanceof Error ? err.message : "Could not save Reflect Note.",
      );
    } finally {
      if (onFinishSave !== undefined) {
        onFinishSave();
      } else {
        localSavingRef.current = false;
        setLocalSaving(false);
      }
    }
  }

  useHotkeys(REFLECT_HOTKEYS, {
    saveReflect:
      !isSaving && spaceId !== null
        ? () => {
            void submitReflection();
          }
        : false,
  });

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await submitReflection();
  }

  return (
    <Card className="mx-auto w-full max-w-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant="default">
            <PenLine className="size-3" aria-hidden="true" />
            <span>Reflect</span>
          </Badge>
          <div className="flex flex-wrap items-center gap-2">
            {onToggleQuotePin !== undefined ? (
              <ReviewPinQuoteButton
                pinned={quotePinned}
                busy={quotePinBusy}
                disabled={quotePinDisabled}
                onToggle={onToggleQuotePin}
              />
            ) : null}
            <span className="text-xs text-muted-foreground">
              {remaining} remaining in session
            </span>
          </div>
        </div>
        <CardTitle
          level={2}
          className="mt-2 text-sm font-medium text-muted-foreground"
        >
          <ReviewSource
            subject={item.subject}
            documentId={item.documentId}
            label={
              [item.title, item.author].filter(Boolean).join(" · ") ||
              "Open source"
            }
            submitting={isSaving}
          />
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {item.subject.kind === "note" ? (
          <div className="rounded-material-base bg-background p-5 font-serif text-lg leading-relaxed text-foreground">
            <MarkdownContent
              content={item.text}
              resolveMediaUrl={resolveMediaUrl}
            />
          </div>
        ) : (
          <blockquote className="rounded-material-base bg-background p-5 font-serif text-lg leading-relaxed text-foreground">
            <PassageContent text={item.text} />
          </blockquote>
        )}

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-4"
        >
          {errorMessage !== null ? (
            <div
              role="alert"
              className="rounded-material-base border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errorMessage}
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
            <Field>
              <FieldLabel>Reflection Note title</FieldLabel>
              <Input
                required
                value={title}
                onValueChange={(next) => {
                  setTitle(next);
                  notifyDraft({ title: next });
                }}
                placeholder="Synthesize this idea in your own words"
              />
            </Field>

            <Field>
              <FieldLabel>Citation relation</FieldLabel>
              <Select
                items={RELATION_OPTIONS}
                value={mentionRelation}
                onValueChange={(next) => {
                  if (isUserKnowledgeRelation(next)) {
                    setMentionRelation(next);
                    notifyDraft({ mentionRelation: next });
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
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">
              Reflection answer
            </span>
            <MarkdownEditor
              documentKey={reflectDocumentKey}
              value={bodyMarkdown}
              onChange={(next) => {
                setBodyMarkdown(next);
                notifyDraft({ bodyMarkdown: next });
              }}
              aria-label="Reflection answer"
              toolbar="compact"
              disabled={isSaving}
              maxLength={NOTE_BODY_MAX_LENGTH}
              minHeightClassName="min-h-32"
              placeholder="Connect this passage to what you know. Type @ to cite Highlights, Documents, or Notes..."
              mentions={mentions}
              onSubmitShortcut={() => {
                void submitReflection();
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-xs text-muted-foreground">
              {citedCount} canonical link{citedCount === 1 ? "" : "s"} · Saves
              as an Evergreen Note and records a Reflect event without changing
              FSRS.
            </p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-keyshortcuts={ariaKeyshortcuts("s")}
                disabled={isSaving}
                onClick={onSkip}
              >
                <SkipForward className="size-3.5" aria-hidden="true" />
                <span>Skip</span>
                <kbd
                  aria-hidden="true"
                  className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
                >
                  s
                </kbd>
              </Button>
              <Button
                type="submit"
                variant="evergreen"
                aria-keyshortcuts={saveShortcut.ariaKeyshortcuts}
                disabled={isSaving || spaceId === null}
              >
                <Save className="size-4" aria-hidden="true" />
                <span>{isSaving ? "Saving..." : "Save Reflection Note"}</span>
                <kbd
                  aria-hidden="true"
                  className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
                >
                  {saveShortcut.text}
                </kbd>
              </Button>
            </div>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
