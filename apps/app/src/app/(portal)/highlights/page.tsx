"use client";

import type { HighlightProvenance } from "@almetia/schemas";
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
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  SwitchThumb,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  BookOpen,
  FolderPlus,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import {
  addProjectItems,
  ApiClientError,
  createApiClient,
  createStandaloneHighlight,
  deleteHighlight,
  type HighlightItem,
  isOfflineNetworkFailure,
  listHighlights,
  listLearningEnrolmentsForSubjects,
  listProjects,
  type ProjectSummary,
  setLearningEnrolment,
  updateHighlight,
  updateStandaloneHighlight,
  upgradeRecallCard,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  runWithViewRefresh,
} from "@/lib/latest-request";
import {
  formatProvenanceLabel,
  isHighlightProvenance,
  normalizeOptionalText,
  PROVENANCE_OPTIONS,
  parseTargetConflict,
  provenanceBadgeVariant,
  type TargetConflictInfo,
} from "@/lib/portal-m2";
import { HighlightAttributionMeta } from "./highlight-attribution";

type OriginFilter = "all" | "standalone" | "document";
type ProvenanceFilter = "all" | HighlightProvenance;
type LoadPhase = "idle" | "initial" | "more";

const HIGHLIGHTS_PAGE_SIZE = 25;
const ENROLMENT_BATCH_SIZE = 200;
const ALL_PROJECTS_VALUE = "all";
const EMPTY_HIGHLIGHTS: readonly HighlightItem[] = [];

interface HighlightViewFilter {
  readonly origin: OriginFilter;
  readonly provenance: ProvenanceFilter;
  readonly projectId: string;
  readonly query: string;
}

interface HighlightPageState {
  readonly view: string;
  readonly items: readonly HighlightItem[];
  readonly nextCursor: string | null;
  readonly pagesLoaded: number;
}

const DEFAULT_FILTER: HighlightViewFilter = {
  origin: "all",
  provenance: "all",
  projectId: ALL_PROJECTS_VALUE,
  query: "",
};

const PROVENANCE_FILTER_ITEMS = [
  { value: "all", label: "All provenance" },
  ...PROVENANCE_OPTIONS,
];

interface StandaloneDraft {
  readonly text: string;
  readonly note: string;
  readonly provenance: HighlightProvenance;
  readonly attributedTo: string;
  readonly attributedWork: string;
  readonly attributedUrl: string;
  readonly attributedLocator: string;
}

const EMPTY_DRAFT: StandaloneDraft = {
  text: "",
  note: "",
  provenance: "unverified",
  attributedTo: "",
  attributedWork: "",
  attributedUrl: "",
  attributedLocator: "",
};

function draftFromHighlight(item: HighlightItem): StandaloneDraft {
  return {
    text: item.text,
    note: item.note ?? "",
    provenance: item.provenance ?? "unverified",
    attributedTo: item.attributedTo ?? "",
    attributedWork: item.attributedWork ?? "",
    attributedUrl: item.attributedUrl ?? "",
    attributedLocator: item.attributedLocator ?? "",
  };
}

function buildFilterKey(filter: HighlightViewFilter): string {
  return JSON.stringify([
    filter.origin,
    filter.origin === "document" ? "all" : filter.provenance,
    filter.projectId,
    filter.query,
  ]);
}

const INITIAL_VIEW_KEY = buildFilterKey(DEFAULT_FILTER);

function switchHighlightPage(
  current: HighlightPageState,
  nextView: string,
): HighlightPageState {
  return current.view === nextView
    ? current
    : {
        view: nextView,
        items: EMPTY_HIGHLIGHTS,
        nextCursor: null,
        pagesLoaded: 0,
      };
}

function mergeUniqueHighlights(
  existing: readonly HighlightItem[],
  incoming: readonly HighlightItem[],
): readonly HighlightItem[] {
  const seen = new Set(existing.map((item) => item.id));
  const additions = incoming.filter((item) => !seen.has(item.id));
  return additions.length === 0 ? existing : [...existing, ...additions];
}

async function fetchHighlightPages(params: {
  readonly client: ReturnType<typeof createApiClient>;
  readonly filter: HighlightViewFilter;
  readonly pagesToFetch: number;
  readonly isCurrent: () => boolean;
  readonly pageIndex?: number;
  readonly cursor?: string | null;
  readonly accumulated?: readonly HighlightItem[];
}): Promise<{
  readonly items: readonly HighlightItem[];
  readonly nextCursor: string | null;
  readonly pagesLoaded: number;
} | null> {
  const pageIndex = params.pageIndex ?? 0;
  const cursor = params.cursor ?? null;
  const accumulated = params.accumulated ?? EMPTY_HIGHLIGHTS;
  const res = await listHighlights(params.client, {
    ...(params.filter.origin !== "all" ? { origin: params.filter.origin } : {}),
    ...(params.filter.origin !== "document" &&
    params.filter.provenance !== "all"
      ? { provenance: params.filter.provenance }
      : {}),
    ...(params.filter.projectId !== ALL_PROJECTS_VALUE
      ? { projectId: params.filter.projectId }
      : {}),
    ...(params.filter.query.length > 0 ? { query: params.filter.query } : {}),
    ...(cursor !== null ? { cursor } : {}),
    limit: HIGHLIGHTS_PAGE_SIZE,
  });
  if (!params.isCurrent()) {
    return null;
  }
  const merged = mergeUniqueHighlights(accumulated, res.highlights);
  const pagesLoaded = pageIndex + 1;
  if (res.nextCursor === null || pagesLoaded >= params.pagesToFetch) {
    return { items: merged, nextCursor: res.nextCursor, pagesLoaded };
  }
  return fetchHighlightPages({
    ...params,
    pageIndex: pagesLoaded,
    cursor: res.nextCursor,
    accumulated: merged,
  });
}

async function fetchActiveEnrolmentIds(
  client: ReturnType<typeof createApiClient>,
  highlightIds: readonly string[],
): Promise<Set<string>> {
  const batches: string[][] = [];
  for (
    let start = 0;
    start < highlightIds.length;
    start += ENROLMENT_BATCH_SIZE
  ) {
    batches.push(highlightIds.slice(start, start + ENROLMENT_BATCH_SIZE));
  }
  const responses = await Promise.all(
    batches.map((batch) =>
      listLearningEnrolmentsForSubjects(client, {
        status: "active",
        highlightIds: batch,
      }),
    ),
  );
  const enrolled = new Set<string>();
  for (const res of responses) {
    for (const enrolment of res.enrolments) {
      if (enrolment.highlightId !== null && enrolment.status === "active") {
        enrolled.add(enrolment.highlightId);
      }
    }
  }
  return enrolled;
}

function isSameStandaloneDraft(
  left: StandaloneDraft,
  right: StandaloneDraft,
): boolean {
  return (
    left.text === right.text &&
    left.note === right.note &&
    left.provenance === right.provenance &&
    left.attributedTo === right.attributedTo &&
    left.attributedWork === right.attributedWork &&
    left.attributedUrl === right.attributedUrl &&
    left.attributedLocator === right.attributedLocator
  );
}

function StandaloneHighlightFields({
  draft,
  onChange,
  disabled = false,
  passagePlaceholder,
  noteDocumentKey,
}: {
  readonly draft: StandaloneDraft;
  readonly onChange: React.Dispatch<React.SetStateAction<StandaloneDraft>>;
  readonly disabled?: boolean;
  readonly passagePlaceholder?: string;
  readonly noteDocumentKey: string;
}) {
  return (
    <>
      <Field>
        <FieldLabel>Passage text</FieldLabel>
        <Textarea
          required
          disabled={disabled}
          value={draft.text}
          onValueChange={(value) =>
            onChange((prev) => ({ ...prev, text: value }))
          }
          placeholder={passagePlaceholder}
        />
      </Field>

      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-foreground">
          Reflection note
        </span>
        <MarkdownEditor
          documentKey={noteDocumentKey}
          value={draft.note}
          onChange={(value) => onChange((prev) => ({ ...prev, note: value }))}
          aria-label="Reflection note"
          toolbar="compact"
          disabled={disabled}
          minHeightClassName="min-h-20"
          placeholder="Optional reflection note"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>Provenance</FieldLabel>
          <Select
            items={[...PROVENANCE_OPTIONS]}
            disabled={disabled}
            value={draft.provenance}
            onValueChange={(value) => {
              if (typeof value === "string" && isHighlightProvenance(value)) {
                onChange((prev) => ({ ...prev, provenance: value }));
              }
            }}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PROVENANCE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        <Field>
          <FieldLabel>Attributed to</FieldLabel>
          <Input
            disabled={disabled}
            value={draft.attributedTo}
            onValueChange={(value) =>
              onChange((prev) => ({ ...prev, attributedTo: value }))
            }
            placeholder="Author or speaker (optional)"
          />
        </Field>

        <Field>
          <FieldLabel>Work or source</FieldLabel>
          <Input
            disabled={disabled}
            value={draft.attributedWork}
            onValueChange={(value) =>
              onChange((prev) => ({ ...prev, attributedWork: value }))
            }
            placeholder="Book, essay, or talk (optional)"
          />
        </Field>

        <Field>
          <FieldLabel>Source URL</FieldLabel>
          <Input
            type="url"
            disabled={disabled}
            value={draft.attributedUrl}
            onValueChange={(value) =>
              onChange((prev) => ({ ...prev, attributedUrl: value }))
            }
            placeholder="https://example.com/source (optional)"
          />
        </Field>

        <Field>
          <FieldLabel>Locator</FieldLabel>
          <Input
            disabled={disabled}
            value={draft.attributedLocator}
            onValueChange={(value) =>
              onChange((prev) => ({ ...prev, attributedLocator: value }))
            }
            placeholder="Page, section, or timestamp (optional)"
          />
        </Field>
      </div>
    </>
  );
}

function HighlightCard({
  item,
  enrolled,
  enrolmentBusy,
  deleting,
  onToggleEnrolment,
  onEdit,
  onDelete,
  onAssign,
  onUpgrade,
}: {
  readonly item: HighlightItem;
  readonly enrolled: boolean;
  readonly enrolmentBusy: boolean;
  readonly deleting: boolean;
  readonly onToggleEnrolment: (highlightId: string, enrol: boolean) => void;
  readonly onEdit: (item: HighlightItem) => void;
  readonly onDelete: (highlightId: string) => void;
  readonly onAssign: (item: HighlightItem) => void;
  readonly onUpgrade: (highlightId: string, mode: "cloze" | "qa") => void;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia([item.note]);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {item.documentId !== null ? (
              <Badge variant="outline">Document</Badge>
            ) : (
              <Badge variant="primary">Standalone</Badge>
            )}
            {item.provenance !== null ? (
              <Badge variant={provenanceBadgeVariant(item.provenance)}>
                {formatProvenanceLabel(item.provenance)}
              </Badge>
            ) : null}
            {item.convertedFromDocumentId !== null ? (
              <Badge variant="outline">Kept from deleted Document</Badge>
            ) : null}
          </div>

          {item.documentId !== null ? (
            <Link
              href={buildDocumentReaderHref(item.documentId, "/highlights")}
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs font-medium text-accent hover:underline"
            >
              <BookOpen className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {item.documentTitle ?? "Untitled Document"}
              </span>
              {item.documentAuthor ? (
                <span className="truncate font-normal text-muted-foreground">
                  · {item.documentAuthor}
                </span>
              ) : null}
            </Link>
          ) : null}
        </div>

        <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed break-words text-highlight-foreground">
          <PassageContent text={item.text} />
        </blockquote>

        {item.note ? (
          <MarkdownContent
            content={item.note}
            variant="compact"
            resolveMediaUrl={resolveMediaUrl}
            className="text-sm text-muted-foreground"
          />
        ) : null}

        <HighlightAttributionMeta item={item} />

        <Field className="flex-row items-center justify-between gap-2 border-t border-gray-alpha-100 pt-2">
          <FieldLabel className="mb-0 text-xs font-medium text-muted-foreground">
            Enrol in learning
          </FieldLabel>
          <Switch
            checked={enrolled}
            disabled={enrolmentBusy}
            onCheckedChange={(checked) => onToggleEnrolment(item.id, checked)}
          >
            <SwitchThumb />
          </Switch>
        </Field>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={deleting}
            onClick={() => onEdit(item)}
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            <span>Edit</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={deleting}
            onClick={() => onAssign(item)}
          >
            <FolderPlus className="size-3.5" aria-hidden="true" />
            <span>Add to Project</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={deleting}
            onClick={() => onUpgrade(item.id, "cloze")}
          >
            <Sparkles className="size-3.5" aria-hidden="true" />
            <span>Make Cloze</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={deleting}
            onClick={() => onUpgrade(item.id, "qa")}
          >
            <span>Make Q&amp;A</span>
          </Button>

          <AlertDialog>
            <AlertDialogTrigger variant="ghost" size="sm" disabled={deleting}>
              <Trash2 className="size-3.5" aria-hidden="true" />
              <span>Delete</span>
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Delete Highlight?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the Highlight and its linked Recall Cards. Repeat
                imports will not bring this Highlight back.
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
                <AlertDialogClose
                  variant="destructive"
                  value="confirm"
                  data-agent-confirm="Soft-deletes the Highlight and cascades to its Recall Cards and Learning Enrolments"
                  disabled={deleting}
                  onClick={() => onDelete(item.id)}
                >
                  {deleting ? "Deleting..." : "Delete Highlight"}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardContent>
    </Card>
  );
}

function TargetConflictAlert({
  conflict,
  onOpenExisting,
}: {
  readonly conflict: TargetConflictInfo;
  readonly onOpenExisting: (highlightId: string) => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-material-base bg-destructive-surface px-3.5 py-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>{conflict.message}</span>
      </div>
      <Link
        href={`/highlights?edit=${encodeURIComponent(conflict.existingHighlightId)}`}
        onClick={(event) => {
          event.preventDefault();
          onOpenExisting(conflict.existingHighlightId);
        }}
        className="shrink-0 font-medium underline underline-offset-4 hover:opacity-80"
      >
        Edit existing Highlight
      </Link>
    </div>
  );
}

function EditStandaloneDialog({
  highlight,
  open,
  onOpenChange,
  onSaved,
  onOpenExisting,
}: {
  readonly highlight: HighlightItem | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: () => Promise<void>;
  readonly onOpenExisting: (highlightId: string) => void;
}) {
  const [draft, setDraft] = useState<StandaloneDraft>(() =>
    highlight !== null ? draftFromHighlight(highlight) : EMPTY_DRAFT,
  );
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<TargetConflictInfo | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isDocumentHighlight =
    highlight !== null && highlight.documentId !== null;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (highlight === null || draft.text.trim().length === 0) return;
    setSaving(true);
    setConflict(null);
    try {
      const client = createApiClient();
      if (highlight.documentId !== null) {
        await updateHighlight(client, {
          id: highlight.id,
          text: draft.text.trim(),
          note: normalizeOptionalText(draft.note),
        });
        toast.success("Highlight updated.");
      } else {
        await updateStandaloneHighlight(client, {
          id: highlight.id,
          text: draft.text.trim(),
          note: normalizeOptionalText(draft.note),
          provenance: draft.provenance,
          attributedTo: normalizeOptionalText(draft.attributedTo),
          attributedWork: normalizeOptionalText(draft.attributedWork),
          attributedUrl: normalizeOptionalText(draft.attributedUrl),
          attributedLocator: normalizeOptionalText(draft.attributedLocator),
        });
        toast.success("Standalone Highlight updated.");
      }
      if (mountedRef.current) {
        onOpenChange(false);
      }
      await onSaved();
    } catch (err) {
      const parsedConflict = parseTargetConflict(err);
      if (parsedConflict !== null) {
        if (mountedRef.current) {
          setConflict(parsedConflict);
        }
      } else {
        toast.error(
          err instanceof Error ? err.message : "Could not update Highlight.",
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
      <DialogContent className="max-w-xl">
        <DialogTitle>
          {isDocumentHighlight ? "Edit Highlight" : "Edit Standalone Highlight"}
        </DialogTitle>
        <DialogDescription>
          {isDocumentHighlight
            ? "Update passage text or reflection note. Repeat imports keep your edits intact."
            : "Update passage text, provenance, reflection note, or attribution."}
        </DialogDescription>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          {conflict !== null ? (
            <TargetConflictAlert
              conflict={conflict}
              onOpenExisting={onOpenExisting}
            />
          ) : null}

          {isDocumentHighlight ? (
            <>
              <Field>
                <FieldLabel>Passage text</FieldLabel>
                <Textarea
                  required
                  disabled={saving}
                  value={draft.text}
                  onValueChange={(value) =>
                    setDraft((prev) => ({ ...prev, text: value }))
                  }
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  Reflection note
                </span>
                <MarkdownEditor
                  documentKey={`edit-hl:${highlight?.id ?? "none"}`}
                  value={draft.note}
                  onChange={(value) =>
                    setDraft((prev) => ({ ...prev, note: value }))
                  }
                  aria-label="Reflection note"
                  toolbar="compact"
                  disabled={saving}
                  minHeightClassName="min-h-20"
                  placeholder="Optional reflection note"
                />
              </div>
            </>
          ) : (
            <StandaloneHighlightFields
              draft={draft}
              onChange={setDraft}
              disabled={saving}
              noteDocumentKey={`edit-standalone:${highlight?.id ?? "none"}`}
            />
          )}

          <div className="mt-2 flex justify-end gap-2">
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

function AssignHighlightProjectDialog({
  highlight,
  projects,
  open,
  onOpenChange,
}: {
  readonly highlight: HighlightItem | null;
  readonly projects: readonly ProjectSummary[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  const effectiveProjectId =
    selectedProjectId.length > 0 ? selectedProjectId : (projects[0]?.id ?? "");

  async function handleAssign(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (highlight === null || effectiveProjectId.length === 0) return;
    setSubmitting(true);
    try {
      const client = createApiClient();
      const res = await addProjectItems(client, {
        projectId: effectiveProjectId,
        items: [{ kind: "highlight", highlightId: highlight.id }],
      });
      toast.success(
        res.addedCount > 0
          ? "Highlight added to Project."
          : "Highlight is already in that Project.",
      );
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not add Highlight to Project.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const projectItems = projects.map((project) => ({
    value: project.id,
    label: project.name,
  }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent>
        <DialogTitle>Add Highlight to Project</DialogTitle>
        <DialogDescription>
          Link this passage directly to one of your Projects.
        </DialogDescription>
        {projects.length === 0 ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Create a Project first to group passages across Documents and
              Standalone Highlights.
            </p>
            <div className="flex justify-end gap-2">
              <DialogClose>Close</DialogClose>
              <Link
                href="/projects"
                className="inline-flex h-9 items-center rounded-material-base bg-primary px-3.5 text-sm font-medium text-primary-foreground"
              >
                Open Projects
              </Link>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(event) => void handleAssign(event)}
            className="flex flex-col gap-4"
          >
            <Field>
              <FieldLabel>Project</FieldLabel>
              <Select
                items={projectItems}
                value={effectiveProjectId}
                onValueChange={(value) => {
                  if (typeof value === "string") {
                    setSelectedProjectId(value);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <div className="flex justify-end gap-2">
              <DialogClose disabled={submitting}>Cancel</DialogClose>
              <Button
                type="submit"
                disabled={submitting || effectiveProjectId.length === 0}
              >
                {submitting ? "Adding..." : "Add to Project"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

type CaptureSave =
  | { readonly kind: "idle" | "saving" }
  | { readonly kind: "conflict"; readonly conflict: TargetConflictInfo }
  | {
      readonly kind: "error";
      readonly payload: string;
      readonly idempotencyKey: string;
      readonly message: string;
    };

function CaptureStandaloneDialog({
  open,
  onOpenChange,
  sessionId,
  draft,
  onDraftChange,
  save,
  onSubmit,
  onOpenExisting,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly sessionId: number;
  readonly draft: StandaloneDraft;
  readonly onDraftChange: React.Dispatch<React.SetStateAction<StandaloneDraft>>;
  readonly save: CaptureSave;
  readonly onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  readonly onOpenExisting: (highlightId: string) => void;
}) {
  const saving = save.kind === "saving";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogTitle>Capture Standalone Highlight</DialogTitle>
        <DialogDescription>
          Paste a passage. Add a source if you know it.
        </DialogDescription>
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          {save.kind === "conflict" ? (
            <TargetConflictAlert
              conflict={save.conflict}
              onOpenExisting={onOpenExisting}
            />
          ) : null}

          <StandaloneHighlightFields
            draft={draft}
            onChange={onDraftChange}
            disabled={saving}
            noteDocumentKey={`capture-standalone:${String(sessionId)}`}
            passagePlaceholder="Paste or type a passage"
          />

          {save.kind === "error" ? (
            <p role="alert" className="text-sm text-destructive">
              {save.message}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap justify-end gap-2">
            <DialogClose disabled={saving}>Cancel</DialogClose>
            <Button type="submit" disabled={saving}>
              <Plus className="size-4" aria-hidden="true" />
              <span>{saving ? "Saving..." : "Save Standalone Highlight"}</span>
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function HighlightsSkeletonList() {
  return (
    <div
      className="flex flex-col gap-3"
      aria-busy="true"
      aria-label="Loading Highlights"
    >
      <Card>
        <CardContent className="flex flex-col gap-3 pt-4">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-4 w-36" />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-col gap-3 pt-4">
          <Skeleton className="h-4 w-56" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-4 w-28" />
        </CardContent>
      </Card>
    </div>
  );
}

function HighlightsFilterBar({
  searchInput,
  submittedQuery,
  originFilter,
  provenanceFilter,
  projectFilter,
  projects,
  loading,
  onSearchInputChange,
  onSearchSubmit,
  onClearSearch,
  onOriginChange,
  onProvenanceChange,
  onProjectChange,
}: {
  readonly searchInput: string;
  readonly submittedQuery: string;
  readonly originFilter: OriginFilter;
  readonly provenanceFilter: ProvenanceFilter;
  readonly projectFilter: string;
  readonly projects: readonly ProjectSummary[];
  readonly loading: boolean;
  readonly onSearchInputChange: (value: string) => void;
  readonly onSearchSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  readonly onClearSearch: () => void;
  readonly onOriginChange: (next: OriginFilter) => void;
  readonly onProvenanceChange: (next: ProvenanceFilter) => void;
  readonly onProjectChange: (next: string) => void;
}) {
  const projectFilterItems = useMemo(
    () => [
      { value: ALL_PROJECTS_VALUE, label: "All Projects" },
      ...projects.map((project) => ({
        value: project.id,
        label: project.name,
      })),
    ],
    [projects],
  );

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 pt-4">
        <form
          onSubmit={onSearchSubmit}
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <Field className="min-w-0 flex-1">
            <FieldLabel>Search highlights</FieldLabel>
            <Input
              value={searchInput}
              onValueChange={onSearchInputChange}
              placeholder="Search passages, notes, Document titles, or authors..."
            />
          </Field>
          <div className="flex items-center gap-2">
            <Button type="submit" variant="outline" disabled={loading}>
              <Search className="size-4" aria-hidden="true" />
              <span>Search</span>
            </Button>
            {submittedQuery.length > 0 || searchInput.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                disabled={loading}
                onClick={onClearSearch}
              >
                <X className="size-4" aria-hidden="true" />
                <span>Clear</span>
              </Button>
            ) : null}
          </div>
        </form>

        <div className="flex flex-wrap items-end gap-3">
          <Field>
            <FieldLabel>Origin filter</FieldLabel>
            <SegmentedControl
              value={originFilter}
              onValueChange={(next) => {
                if (
                  next === "all" ||
                  next === "standalone" ||
                  next === "document"
                ) {
                  onOriginChange(next);
                }
              }}
            >
              <SegmentedControlIndicator />
              <SegmentedControlItem value="all">All</SegmentedControlItem>
              <SegmentedControlItem value="standalone">
                Standalone
              </SegmentedControlItem>
              <SegmentedControlItem value="document">
                From Documents
              </SegmentedControlItem>
            </SegmentedControl>
          </Field>

          <Field className="w-52">
            <FieldLabel>Project filter</FieldLabel>
            <Select
              items={projectFilterItems}
              value={projectFilter}
              onValueChange={(next) => {
                if (typeof next === "string") {
                  onProjectChange(next);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projectFilterItems.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field className="w-48">
            <FieldLabel>Provenance filter</FieldLabel>
            <Select
              items={PROVENANCE_FILTER_ITEMS}
              value={originFilter === "document" ? "all" : provenanceFilter}
              disabled={originFilter === "document"}
              onValueChange={(next) => {
                if (next === "all") {
                  onProvenanceChange("all");
                } else if (
                  typeof next === "string" &&
                  isHighlightProvenance(next)
                ) {
                  onProvenanceChange(next);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVENANCE_FILTER_ITEMS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
      </CardContent>
    </Card>
  );
}

function HighlightsPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchEditParam = searchParams.get("edit");
  const searchSaveParam = searchParams.get("save");
  const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
  const [provenanceFilter, setProvenanceFilter] =
    useState<ProvenanceFilter>("all");
  const [projectFilter, setProjectFilter] =
    useState<string>(ALL_PROJECTS_VALUE);
  const [searchInput, setSearchInput] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");

  const activeFilter: HighlightViewFilter = useMemo(
    () => ({
      origin: originFilter,
      provenance: originFilter === "document" ? "all" : provenanceFilter,
      projectId: projectFilter,
      query: submittedQuery,
    }),
    [originFilter, provenanceFilter, projectFilter, submittedQuery],
  );
  const activeViewKey = buildFilterKey(activeFilter);

  const [loadedPage, setLoadedPage] = useState<HighlightPageState>({
    view: INITIAL_VIEW_KEY,
    items: EMPTY_HIGHLIGHTS,
    nextCursor: null,
    pagesLoaded: 0,
  });
  const loadedPagesRef = useRef<{ view: string; pagesLoaded: number }>({
    view: INITIAL_VIEW_KEY,
    pagesLoaded: 0,
  });
  const [loadPhase, setLoadPhase] = useState<LoadPhase>("initial");
  const loading = loadPhase === "initial";
  const loadingMore = loadPhase === "more";
  const [captureDialogOpen, setCaptureDialogOpen] = useState(false);
  const captureDialogOpenRef = useRef(false);
  const [captureSessionId, setCaptureSessionId] = useState(0);
  const [draft, setDraft] = useState<StandaloneDraft>(EMPTY_DRAFT);
  const [captureSave, setCaptureSave] = useState<CaptureSave>({ kind: "idle" });
  const [editingHighlight, setEditingHighlight] =
    useState<HighlightItem | null>(null);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [editSessionId, setEditSessionId] = useState(0);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [enrolledHighlightIds, setEnrolledHighlightIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [busyEnrolmentId, setBusyEnrolmentId] = useState<string | null>(null);
  const [deletingHighlightId, setDeletingHighlightId] = useState<string | null>(
    null,
  );
  const [assignHighlight, setAssignHighlight] = useState<HighlightItem | null>(
    null,
  );
  const [assignDialogOpen, setAssignDialogOpen] = useState(false);

  const [requestGuard] = useState(() =>
    createLatestRequestGuard<string>(INITIAL_VIEW_KEY),
  );
  const [filtersByKey] = useState(
    () =>
      new Map<string, HighlightViewFilter>([
        [INITIAL_VIEW_KEY, DEFAULT_FILTER],
      ]),
  );
  const editLookupSeqRef = useRef(0);
  const activeEditSessionRef = useRef(0);
  const consumedEditParamRef = useRef<string | null>(null);

  const visibleHighlights =
    loadedPage.view === activeViewKey ? loadedPage.items : EMPTY_HIGHLIGHTS;
  const visibleNextCursor =
    loadedPage.view === activeViewKey ? loadedPage.nextCursor : null;
  const visibleHighlightsRef = useRef<readonly HighlightItem[]>([]);

  useEffect(() => {
    loadedPagesRef.current = {
      view: loadedPage.view,
      pagesLoaded: loadedPage.pagesLoaded,
    };
  }, [loadedPage.pagesLoaded, loadedPage.view]);

  useEffect(() => {
    visibleHighlightsRef.current = visibleHighlights;
  }, [visibleHighlights]);

  useEffect(() => {
    captureDialogOpenRef.current = captureDialogOpen;
  }, [captureDialogOpen]);

  useEffect(() => {
    filtersByKey.set(activeViewKey, activeFilter);
  }, [activeFilter, activeViewKey, filtersByKey]);

  useEffect(() => {
    return () => {
      editLookupSeqRef.current += 1;
    };
  }, []);

  const loadHighlightsWindow = useCallback(
    async (
      viewKey: string,
      options?: {
        readonly cursor?: string;
        readonly pagesToFetch?: number;
      },
    ) => {
      const cursor = options?.cursor;
      const isAppend = cursor !== undefined;
      const pagesToFetch = isAppend
        ? 1
        : Math.max(1, options?.pagesToFetch ?? 1);
      const token = requestGuard.begin(viewKey);
      if (!requestGuard.isCurrent(token, viewKey)) {
        return;
      }
      const filter = filtersByKey.get(viewKey) ?? DEFAULT_FILTER;
      setLoadPhase(isAppend ? "more" : "initial");
      try {
        const client = createApiClient();
        const fetched = await fetchHighlightPages({
          client,
          filter,
          pagesToFetch,
          cursor: cursor ?? null,
          isCurrent: () => requestGuard.isCurrent(token, viewKey),
        });
        if (fetched === null) {
          return;
        }
        const nextPagesLoaded = isAppend
          ? (loadedPagesRef.current.view === viewKey
              ? loadedPagesRef.current.pagesLoaded
              : 0) + fetched.pagesLoaded
          : fetched.pagesLoaded;
        loadedPagesRef.current = {
          view: viewKey,
          pagesLoaded: nextPagesLoaded,
        };
        setLoadedPage((prev) =>
          isAppend && prev.view === viewKey
            ? {
                view: viewKey,
                items: mergeUniqueHighlights(prev.items, fetched.items),
                nextCursor: fetched.nextCursor,
                pagesLoaded: prev.pagesLoaded + fetched.pagesLoaded,
              }
            : {
                view: viewKey,
                items: fetched.items,
                nextCursor: fetched.nextCursor,
                pagesLoaded: fetched.pagesLoaded,
              },
        );
        if (fetched.items.length === 0) {
          if (!isAppend && requestGuard.isCurrent(token, viewKey)) {
            setEnrolledHighlightIds(new Set());
          }
        } else {
          try {
            const activeIds = await fetchActiveEnrolmentIds(
              client,
              fetched.items.map((hl) => hl.id),
            );
            if (requestGuard.isCurrent(token, viewKey)) {
              setEnrolledHighlightIds((prev) => {
                const next = isAppend ? new Set(prev) : new Set<string>();
                for (const id of activeIds) {
                  next.add(id);
                }
                return next;
              });
            }
          } catch (enrolmentErr) {
            if (requestGuard.isCurrent(token, viewKey)) {
              toast.error(
                enrolmentErr instanceof Error
                  ? enrolmentErr.message
                  : "Could not load learning enrolment status.",
              );
            }
          }
        }
      } catch (err) {
        if (requestGuard.isCurrent(token, viewKey)) {
          toast.error(
            err instanceof Error ? err.message : "Could not load Highlights.",
          );
        }
      } finally {
        setLoadPhase((prev) =>
          requestGuard.isCurrent(token, viewKey) ? "idle" : prev,
        );
      }
    },
    [filtersByKey, requestGuard],
  );

  const loadHighlightsForView = useCallback(
    async (viewKey: string, cursor?: string) => {
      await loadHighlightsWindow(
        viewKey,
        cursor !== undefined ? { cursor } : undefined,
      );
    },
    [loadHighlightsWindow],
  );

  const refreshLoadedHighlightsForView = useCallback(
    async (viewKey: string) => {
      const pagesToFetch =
        loadedPagesRef.current.view === viewKey
          ? Math.max(1, loadedPagesRef.current.pagesLoaded)
          : 1;
      await loadHighlightsWindow(viewKey, { pagesToFetch });
    },
    [loadHighlightsWindow],
  );

  useEffect(() => {
    requestGuard.setActiveView(activeViewKey);
    void loadHighlightsForView(activeViewKey);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeViewKey, loadHighlightsForView, requestGuard]);

  useEffect(() => {
    let active = true;
    async function loadActiveProjects() {
      try {
        const client = createApiClient();
        const projectsRes = await listProjects(client, {
          status: "active",
          limit: 100,
        });
        if (active) {
          setProjects(projectsRes.projects);
        }
      } catch {
        if (active) {
          setProjects([]);
        }
      }
    }
    void loadActiveProjects();
    return () => {
      active = false;
    };
  }, []);

  const openEditSession = useCallback((target: HighlightItem) => {
    const nextSession = activeEditSessionRef.current + 1;
    activeEditSessionRef.current = nextSession;
    setEditSessionId(nextSession);
    setEditingHighlight(target);
    setEditDialogOpen(true);
  }, []);

  const openCaptureDialog = useCallback(() => {
    editLookupSeqRef.current += 1;
    captureDialogOpenRef.current = true;
    setCaptureDialogOpen(true);
  }, []);

  const openEditById = useCallback(
    async (highlightId: string) => {
      const seq = ++editLookupSeqRef.current;
      const inCurrent = visibleHighlightsRef.current.find(
        (item) => item.id === highlightId,
      );
      if (inCurrent !== undefined) {
        if (!captureDialogOpenRef.current) {
          openEditSession(inCurrent);
        }
        return;
      }
      try {
        const client = createApiClient();
        const res = await listHighlights(client, {
          highlightId,
          limit: 1,
        });
        if (seq !== editLookupSeqRef.current || captureDialogOpenRef.current) {
          return;
        }
        const match = res.highlights.find((item) => item.id === highlightId);
        if (match !== undefined) {
          openEditSession(match);
        } else {
          toast.error("Stored Highlight could not be found.");
        }
      } catch (err) {
        if (seq !== editLookupSeqRef.current) {
          return;
        }
        toast.error(
          err instanceof Error
            ? err.message
            : "Could not load stored Highlight.",
        );
      }
    },
    [openEditSession],
  );

  useEffect(() => {
    const url = new URL(window.location.href);
    const editParam = searchEditParam ?? url.searchParams.get("edit");
    const savePassage =
      (searchSaveParam ?? url.searchParams.get("save")) === "passage";
    if (savePassage) url.searchParams.delete("save");
    if (editParam === null || editParam.length === 0) {
      consumedEditParamRef.current = null;
      if (savePassage) {
        window.history.replaceState(null, "", url);
        openCaptureDialog();
      }
      return;
    }
    if (consumedEditParamRef.current !== editParam) {
      consumedEditParamRef.current = editParam;
      url.searchParams.delete("edit");
      window.history.replaceState(null, "", url);
      void openEditById(editParam);
    }
  }, [openCaptureDialog, openEditById, searchEditParam, searchSaveParam]);

  function transitionFilter(nextFilter: HighlightViewFilter) {
    const normalizedFilter: HighlightViewFilter = {
      ...nextFilter,
      provenance:
        nextFilter.origin === "document" ? "all" : nextFilter.provenance,
    };
    const nextKey = buildFilterKey(normalizedFilter);
    filtersByKey.set(nextKey, normalizedFilter);
    if (loadedPagesRef.current.view !== nextKey) {
      loadedPagesRef.current = { view: nextKey, pagesLoaded: 0 };
    }
    requestGuard.setActiveView(nextKey);
    setLoadedPage((prev) => switchHighlightPage(prev, nextKey));
    setLoadPhase("initial");
    setOriginFilter(normalizedFilter.origin);
    setProvenanceFilter(normalizedFilter.provenance);
    setProjectFilter(normalizedFilter.projectId);
    setSubmittedQuery(normalizedFilter.query);
  }

  function handleOriginChange(nextOrigin: OriginFilter) {
    transitionFilter({
      origin: nextOrigin,
      provenance: nextOrigin === "document" ? "all" : provenanceFilter,
      projectId: projectFilter,
      query: submittedQuery,
    });
  }

  function handleProvenanceChange(nextProvenance: ProvenanceFilter) {
    transitionFilter({
      origin: originFilter,
      provenance: nextProvenance,
      projectId: projectFilter,
      query: submittedQuery,
    });
  }

  function handleProjectChange(nextProjectId: string) {
    transitionFilter({
      origin: originFilter,
      provenance: provenanceFilter,
      projectId: nextProjectId,
      query: submittedQuery,
    });
  }

  function handleSearchSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = searchInput.trim();
    if (trimmed === submittedQuery) {
      void loadHighlightsForView(activeViewKey);
      return;
    }
    transitionFilter({
      origin: originFilter,
      provenance: provenanceFilter,
      projectId: projectFilter,
      query: trimmed,
    });
  }

  function handleClearSearch() {
    setSearchInput("");
    if (submittedQuery.length === 0) {
      return;
    }
    transitionFilter({
      origin: originFilter,
      provenance: provenanceFilter,
      projectId: projectFilter,
      query: "",
    });
  }

  function handleResetFilters() {
    setSearchInput("");
    transitionFilter(DEFAULT_FILTER);
  }

  async function handleCaptureSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submittedDraft = draft;
    const trimmedText = submittedDraft.text.trim();
    if (captureSave.kind === "saving" || trimmedText.length === 0) return;
    const input = {
      text: trimmedText,
      note: normalizeOptionalText(submittedDraft.note),
      provenance: submittedDraft.provenance,
      attributedTo: normalizeOptionalText(submittedDraft.attributedTo),
      attributedWork: normalizeOptionalText(submittedDraft.attributedWork),
      attributedUrl: normalizeOptionalText(submittedDraft.attributedUrl),
      attributedLocator: normalizeOptionalText(
        submittedDraft.attributedLocator,
      ),
    };
    const payload = JSON.stringify(input);
    const idempotencyKey =
      captureSave.kind === "error" && captureSave.payload === payload
        ? captureSave.idempotencyKey
        : globalThis.crypto.randomUUID();
    setCaptureSave({ kind: "saving" });
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          const res = await createStandaloneHighlight(client, {
            ...input,
            idempotencyKey,
          });
          setDraft((current) =>
            isSameStandaloneDraft(current, submittedDraft)
              ? EMPTY_DRAFT
              : current,
          );
          setCaptureSessionId((prev) => prev + 1);
          setCaptureSave({ kind: "idle" });
          setCaptureDialogOpen(false);
          toast.success(
            res.deduplicated
              ? "Matching Standalone Highlight already saved."
              : "Standalone Highlight saved.",
          );
          if (requestGuard.isActive() && captureDialogOpenRef.current) {
            router.push(
              `/highlights/${encodeURIComponent(res.highlight.id)}?from=%2Fhighlights`,
            );
          }
        },
        refreshLoadedHighlightsForView,
      );
    } catch (err) {
      const parsedConflict = parseTargetConflict(err);
      if (parsedConflict !== null) {
        setCaptureSave({ kind: "conflict", conflict: parsedConflict });
      } else {
        setCaptureSave({
          kind: "error",
          payload,
          idempotencyKey,
          message:
            err instanceof ApiClientError && !isOfflineNetworkFailure(err)
              ? err.message
              : "Could not confirm the save. Try again.",
        });
      }
    }
  }

  async function handleToggleEnrolment(highlightId: string, enrol: boolean) {
    setBusyEnrolmentId(highlightId);
    try {
      const client = createApiClient();
      const res = await setLearningEnrolment(client, {
        subject: { kind: "highlight", highlightId },
        status: enrol ? "active" : "paused",
      });
      setEnrolledHighlightIds((prev) => {
        const next = new Set(prev);
        if (res.enrolment.status === "active") {
          next.add(highlightId);
        } else {
          next.delete(highlightId);
        }
        return next;
      });
      toast.success(
        res.enrolment.status === "active"
          ? "Highlight enrolled in learning."
          : "Highlight paused from learning.",
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not update learning enrolment.",
      );
    } finally {
      setBusyEnrolmentId((prev) => (prev === highlightId ? null : prev));
    }
  }

  async function handleUpgrade(highlightId: string, mode: "cloze" | "qa") {
    try {
      const client = createApiClient();
      const res = await upgradeRecallCard(client, { highlightId, mode });
      setEnrolledHighlightIds((prev) => {
        const next = new Set(prev);
        next.add(highlightId);
        return next;
      });
      toast.success(
        `Created active ${res.card.mode} Recall Card: ${res.card.front.slice(0, 64)}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not upgrade card.",
      );
    }
  }

  async function handleDeleteHighlight(highlightId: string) {
    setDeletingHighlightId(highlightId);
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          await deleteHighlight(client, highlightId);
          toast.success("Highlight deleted.");
        },
        refreshLoadedHighlightsForView,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not delete Highlight.",
      );
    } finally {
      setDeletingHighlightId((prev) => (prev === highlightId ? null : prev));
    }
  }

  const hasActiveFilters =
    originFilter !== "all" ||
    provenanceFilter !== "all" ||
    projectFilter !== ALL_PROJECTS_VALUE ||
    submittedQuery.length > 0;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Highlights
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Search and filter passages from Documents and capture Standalone
            Highlights with provenance and attribution.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={openCaptureDialog}>
            <Plus className="size-3.5" aria-hidden="true" />
            <span>New highlight</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refreshLoadedHighlightsForView(activeViewKey)}
            disabled={loading || loadingMore}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>
      </header>

      <HighlightsFilterBar
        searchInput={searchInput}
        submittedQuery={submittedQuery}
        originFilter={originFilter}
        provenanceFilter={provenanceFilter}
        projectFilter={projectFilter}
        projects={projects}
        loading={loading}
        onSearchInputChange={setSearchInput}
        onSearchSubmit={handleSearchSubmit}
        onClearSearch={handleClearSearch}
        onOriginChange={handleOriginChange}
        onProvenanceChange={handleProvenanceChange}
        onProjectChange={handleProjectChange}
      />

      <section
        aria-labelledby="highlights-library-heading"
        className="flex flex-col gap-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            id="highlights-library-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Saved passages ({visibleHighlights.length}
            {visibleNextCursor !== null ? "+" : ""})
          </h2>
          {hasActiveFilters ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={handleResetFilters}
            >
              Reset filters
            </Button>
          ) : null}
        </div>

        {loading && visibleHighlights.length === 0 ? (
          <HighlightsSkeletonList />
        ) : visibleHighlights.length === 0 ? (
          <EmptyState
            title={
              hasActiveFilters
                ? "No Highlights match this filter"
                : "No Highlights yet"
            }
            description={
              hasActiveFilters
                ? "Adjust your search or filters, or capture a new Standalone Highlight."
                : "Capture a Standalone Highlight or highlight passages while reading Documents."
            }
            action={
              hasActiveFilters ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleResetFilters}
                >
                  Clear filters
                </Button>
              ) : (
                <Button type="button" onClick={openCaptureDialog}>
                  <Plus className="size-4" aria-hidden="true" />
                  <span>New highlight</span>
                </Button>
              )
            }
          />
        ) : (
          <>
            <ul className="flex flex-col gap-3">
              {visibleHighlights.map((item) => (
                <li key={item.id} id={`highlight-${item.id}`}>
                  <HighlightCard
                    item={item}
                    enrolled={enrolledHighlightIds.has(item.id)}
                    enrolmentBusy={busyEnrolmentId === item.id}
                    deleting={deletingHighlightId === item.id}
                    onToggleEnrolment={(id, enrol) =>
                      void handleToggleEnrolment(id, enrol)
                    }
                    onEdit={(target) => {
                      editLookupSeqRef.current += 1;
                      openEditSession(target);
                    }}
                    onDelete={(id) => void handleDeleteHighlight(id)}
                    onAssign={(target) => {
                      setAssignHighlight(target);
                      setAssignDialogOpen(true);
                    }}
                    onUpgrade={(id, mode) => void handleUpgrade(id, mode)}
                  />
                </li>
              ))}
            </ul>

            {visibleNextCursor !== null ? (
              <div className="flex justify-center pt-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={loading || loadingMore}
                  onClick={() =>
                    void loadHighlightsForView(activeViewKey, visibleNextCursor)
                  }
                >
                  {loadingMore ? "Loading more..." : "Load more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>

      <CaptureStandaloneDialog
        open={captureDialogOpen}
        onOpenChange={(nextOpen) => {
          captureDialogOpenRef.current = nextOpen;
          setCaptureDialogOpen(nextOpen);
          if (!nextOpen && captureSave.kind === "conflict") {
            setCaptureSave({ kind: "idle" });
          }
        }}
        sessionId={captureSessionId}
        draft={draft}
        onDraftChange={setDraft}
        save={captureSave}
        onSubmit={(event) => void handleCaptureSubmit(event)}
        onOpenExisting={(id) => {
          captureDialogOpenRef.current = false;
          setCaptureDialogOpen(false);
          setCaptureSave({ kind: "idle" });
          void openEditById(id);
        }}
      />

      <EditStandaloneDialog
        key={`${editingHighlight?.id ?? "none"}:${String(editSessionId)}`}
        highlight={editingHighlight}
        open={editDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            if (activeEditSessionRef.current !== editSessionId) {
              return;
            }
            editLookupSeqRef.current += 1;
            activeEditSessionRef.current += 1;
          }
          setEditDialogOpen(nextOpen);
        }}
        onSaved={() => refreshLoadedHighlightsForView(activeViewKey)}
        onOpenExisting={(id) => void openEditById(id)}
      />

      <AssignHighlightProjectDialog
        highlight={assignHighlight}
        projects={projects}
        open={assignDialogOpen}
        onOpenChange={setAssignDialogOpen}
      />
    </div>
  );
}

export default function HighlightsPage() {
  return (
    <Suspense fallback={null}>
      <HighlightsPageContent />
    </Suspense>
  );
}
