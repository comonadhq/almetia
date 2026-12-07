"use client";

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
  FieldControl,
  FieldLabel,
  type HotkeyCatalog,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TriggerMenu,
  TriggerMenuContent,
  type TriggerMenuDataItem,
  TriggerMenuEmpty,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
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
import {
  type BrowserSessionIdentity,
  enqueueOfflineReviewEvent,
  getOfflineStoreGeneration,
  isMissingLinkTargetError,
  isOfflineOwnerAuthorized,
  type OfflineNoteDraft,
  OfflineStoreStaleGenerationError,
  pruneCachedDailyReviewPlans,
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

function isTriggerMenuDataItem(
  item: unknown,
): item is TriggerMenuDataItem<string> {
  return (
    typeof item === "object" &&
    item !== null &&
    "value" in item &&
    typeof item.value === "string" &&
    "label" in item &&
    typeof item.label === "string"
  );
}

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
  const alreadyCited = existingRefs.some(
    (ref) => ref.toType === sourceLink.toType && ref.toId === sourceLink.toId,
  );
  if (alreadyCited) {
    return {
      bodyMarkdown,
      sourceLink,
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
  return {
    bodyMarkdown:
      trimmedEnd.length > 0 ? `${trimmedEnd}\n\n${citation}` : citation,
    sourceLink,
    citationInserted: true,
  };
}

async function createReflectNoteWithRecovery(params: {
  readonly client: ReturnType<typeof createApiClient>;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly links?: readonly NoteLinkInput[] | undefined;
  readonly sourceLink: NoteLinkInput;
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

  try {
    return await createWithSlugRetry(params.bodyMarkdown, params.links);
  } catch (err) {
    const hasLinks =
      (params.links?.length ?? 0) > 0 ||
      parseNoteReferences(params.bodyMarkdown).length > 0;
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

    await params.assertActiveSaveSession();
    const sourceKey = `${params.sourceLink.toType}:${params.sourceLink.toId}`;
    const sourceTargets = new Set([sourceKey]);
    const withoutSource = stripNoteReferences(params.bodyMarkdown, {
      targetKeys: sourceTargets,
      removeTrailingAutoSourceKey: sourceKey,
    });
    try {
      return await createWithSlugRetry(withoutSource);
    } catch (secondErr) {
      const stillHasRefs = parseNoteReferences(withoutSource).length > 0;
      if (
        !stillHasRefs ||
        !(secondErr instanceof ApiClientError) ||
        secondErr.status !== 404 ||
        !isMissingLinkTargetError(
          { reason: "not_found", message: secondErr.message },
          { hasLinks: true, isNewNote: true },
        )
      ) {
        throw secondErr;
      }
      await params.assertActiveSaveSession();
      const withoutAnyRefs = stripNoteReferences(withoutSource);
      return createWithSlugRetry(withoutAnyRefs);
    }
  }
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
  const bodyMarkdownWithCitation =
    cited.bodyMarkdown.length <= NOTE_BODY_MAX_LENGTH
      ? cited.bodyMarkdown
      : input.bodyMarkdown;
  const explicitLinks: readonly NoteLinkInput[] | undefined =
    cited.citationInserted ? [cited.sourceLink] : undefined;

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
  ): Promise<SavedReflectNote> => {
    const offlineDraft = await saveOfflineNoteDraft({
      spaceId: input.spaceId,
      noteId: null,
      title,
      slug,
      bodyMarkdown: bodyMarkdownWithCitation,
      ...(explicitLinks !== undefined ? { links: explicitLinks } : {}),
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
      offlineDraft,
    };
  };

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
      assertReviewEventAccepted(response, event.clientEventId);
      eventAccepted = true;
      input.onEventAccepted?.(event);
    }

    await assertActiveSaveSession();
    const noteDetail = await createReflectNoteWithRecovery({
      client,
      title,
      slug,
      bodyMarkdown: bodyMarkdownWithCitation,
      links: explicitLinks,
      sourceLink: cited.sourceLink,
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
  readonly onTryStartSave?: (() => boolean) | undefined;
  readonly onFinishSave?: (() => void) | undefined;
  readonly onErrorChange?: ((message: string | null) => void) | undefined;
  readonly onDraftChange?: ((draft: ReflectCardDraft) => void) | undefined;
  readonly onSaved: (saved: SavedReflectNote) => void;
  readonly onSkip: () => void;
}) {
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

  const mentionItems = useMemo<TriggerMenuDataItem<string>[]>(
    () =>
      linkTargets.map((target) => ({
        value: `${target.toType}:${target.toId}`,
        label: target.label,
      })),
    [linkTargets],
  );

  const triggers = useMemo(
    () => [
      {
        char: "@",
        items: mentionItems,
        insert: (menuItem: TriggerMenuDataItem<string>) => {
          const target = targetByKey.get(menuItem.value);
          if (target === undefined) {
            return `@${menuItem.label} `;
          }
          return `${serializeNoteReference({
            label: target.label,
            toType: target.toType,
            toId: target.toId,
            relation: mentionRelation,
          })} `;
        },
      },
    ],
    [mentionItems, mentionRelation, targetByKey],
  );

  const citedCount = useMemo(
    () => parseNoteReferences(bodyMarkdown).length,
    [bodyMarkdown],
  );
  const saveShortcut = useShortcutHint("mod+enter");

  async function submitReflection() {
    if (isSaving) {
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
          <span className="text-xs text-muted-foreground">
            {remaining} remaining in session
          </span>
        </div>
        <CardTitle className="mt-2 text-sm font-medium text-muted-foreground">
          {item.title ?? "Synthesis Prompt"}
          {item.author ? ` · ${item.author}` : ""}
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <blockquote className="rounded-material-base bg-background p-5 font-serif text-lg leading-relaxed text-foreground">
          {item.text}
        </blockquote>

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

          <TriggerMenu triggers={triggers}>
            <Field>
              <FieldLabel>Reflection answer</FieldLabel>
              <FieldControl
                render={
                  <TriggerMenuInput
                    rows={6}
                    defaultValue={initialBodyMarkdown}
                    onChange={(e) => {
                      const next = e.currentTarget.value;
                      setBodyMarkdown(next);
                      notifyDraft({ bodyMarkdown: next });
                    }}
                    placeholder="Connect this passage to what you know. Type @ to cite Highlights, Documents, or Notes..."
                    className="min-h-32 font-mono text-sm"
                  />
                }
              />
            </Field>
            <TriggerMenuStatus />
            <TriggerMenuContent>
              <TriggerMenuEmpty>
                No matching Highlights, Documents, or Notes
              </TriggerMenuEmpty>
              <TriggerMenuList>
                {(state) =>
                  (Array.isArray(state.items) ? state.items : [])
                    .filter(isTriggerMenuDataItem)
                    .map((menuItem) => {
                      const target = targetByKey.get(menuItem.value);
                      return (
                        <TriggerMenuItem
                          key={menuItem.value}
                          value={menuItem.value}
                          label={menuItem.label}
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="truncate font-medium">
                              {menuItem.label}
                            </span>
                            {target !== undefined ? (
                              <Badge variant="default">{target.toType}</Badge>
                            ) : null}
                          </div>
                        </TriggerMenuItem>
                      );
                    })
                }
              </TriggerMenuList>
            </TriggerMenuContent>
          </TriggerMenu>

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
