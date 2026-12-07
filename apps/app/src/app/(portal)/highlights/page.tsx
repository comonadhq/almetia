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
  CardHeader,
  CardTitle,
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
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  SwitchThumb,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  BookOpen,
  ExternalLink,
  FolderPlus,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import {
  addProjectItems,
  createApiClient,
  createStandaloneHighlight,
  deleteHighlight,
  type HighlightItem,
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
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";
import {
  formatProvenanceLabel,
  isHighlightProvenance,
  isSafeHttpUrl,
  normalizeOptionalText,
  PROVENANCE_OPTIONS,
  parseTargetConflict,
  provenanceBadgeVariant,
  type TargetConflictInfo,
} from "@/lib/portal-m2";

type OriginFilter = "all" | "standalone" | "document";
type ProvenanceFilter = "all" | HighlightProvenance;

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

function buildFilterKey(
  origin: OriginFilter,
  provenance: ProvenanceFilter,
): string {
  return `${origin}:${origin === "document" ? "all" : provenance}`;
}

function parseFilterKey(key: string): {
  readonly origin: OriginFilter;
  readonly provenance: ProvenanceFilter;
} {
  const [rawOrigin, rawProvenance] = key.split(":");
  const origin: OriginFilter =
    rawOrigin === "standalone" || rawOrigin === "document" ? rawOrigin : "all";
  const provenance: ProvenanceFilter =
    rawProvenance !== undefined && isHighlightProvenance(rawProvenance)
      ? rawProvenance
      : "all";
  return { origin, provenance };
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

function HighlightAttributionMeta({ item }: { readonly item: HighlightItem }) {
  const parts: string[] = [];
  if (item.attributedTo) parts.push(item.attributedTo);
  if (item.attributedWork) parts.push(item.attributedWork);
  if (item.attributedLocator) parts.push(item.attributedLocator);

  if (parts.length === 0 && !isSafeHttpUrl(item.attributedUrl)) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      {parts.length > 0 ? <span>{parts.join(" · ")}</span> : null}
      {isSafeHttpUrl(item.attributedUrl) ? (
        <a
          href={item.attributedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-accent hover:underline"
        >
          <span>Source</span>
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      ) : null}
    </div>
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
              className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              <BookOpen className="size-3.5" aria-hidden="true" />
              <span>Open Document</span>
            </Link>
          ) : null}
        </div>

        <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed break-words text-highlight-foreground">
          {item.text}
        </blockquote>

        {item.note ? (
          <MarkdownContent
            content={item.note}
            variant="compact"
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

function StandaloneCaptureCard({
  draft,
  onDraftChange,
  saving,
  conflict,
  onSubmit,
  onOpenExisting,
}: {
  readonly draft: StandaloneDraft;
  readonly onDraftChange: React.Dispatch<React.SetStateAction<StandaloneDraft>>;
  readonly saving: boolean;
  readonly conflict: TargetConflictInfo | null;
  readonly onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  readonly onOpenExisting: (highlightId: string) => void;
}) {
  return (
    <section aria-labelledby="capture-standalone-heading">
      <h2 id="capture-standalone-heading" className="sr-only">
        Capture Standalone Highlight
      </h2>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm font-medium">
            Capture Standalone Highlight
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={onSubmit} className="flex flex-col gap-4">
            {conflict !== null ? (
              <TargetConflictAlert
                conflict={conflict}
                onOpenExisting={onOpenExisting}
              />
            ) : null}

            <StandaloneHighlightFields
              draft={draft}
              onChange={onDraftChange}
              disabled={saving}
              noteDocumentKey="capture-standalone"
              passagePlaceholder="Save a quote, excerpt, or passage without needing a full Document..."
            />

            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>
                <Plus className="size-4" aria-hidden="true" />
                <span>
                  {saving ? "Saving..." : "Save Standalone Highlight"}
                </span>
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}

export default function HighlightsPage() {
  const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
  const [provenanceFilter, setProvenanceFilter] =
    useState<ProvenanceFilter>("all");
  const activeViewKey = buildFilterKey(originFilter, provenanceFilter);

  const [loadedHighlights, setLoadedHighlights] = useState<
    ViewItems<string, HighlightItem>
  >({ view: "all:all", items: [] });
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<StandaloneDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<TargetConflictInfo | null>(null);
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
    createLatestRequestGuard<string>("all:all"),
  );
  const editLookupSeqRef = useRef(0);
  const activeEditSessionRef = useRef(0);
  const consumedEditParamRef = useRef<string | null>(null);
  const visibleHighlights = selectViewItems(loadedHighlights, activeViewKey);
  const visibleHighlightsRef = useRef<readonly HighlightItem[]>([]);

  useEffect(() => {
    visibleHighlightsRef.current = visibleHighlights;
  }, [visibleHighlights]);

  useEffect(() => {
    return () => {
      editLookupSeqRef.current += 1;
    };
  }, []);

  const loadHighlightsForView = useCallback(
    async (viewKey: string) => {
      const token = requestGuard.begin(viewKey);
      if (!requestGuard.isCurrent(token, viewKey)) {
        return;
      }
      const { origin, provenance } = parseFilterKey(viewKey);
      setLoading(true);
      try {
        const client = createApiClient();
        const res = await listHighlights(client, {
          ...(origin !== "all" ? { origin } : {}),
          ...(origin !== "document" && provenance !== "all"
            ? { provenance }
            : {}),
          limit: 100,
        });
        if (!requestGuard.isCurrent(token, viewKey)) {
          return;
        }
        setLoadedHighlights({ view: viewKey, items: res.highlights });
        const enrolmentsRes = await listLearningEnrolmentsForSubjects(client, {
          status: "active",
          highlightIds: res.highlights.map((hl) => hl.id),
        }).catch(() => ({
          enrolments: [],
        }));
        if (requestGuard.isCurrent(token, viewKey)) {
          const activeIds = new Set<string>();
          for (const enrolment of enrolmentsRes.enrolments) {
            if (
              enrolment.highlightId !== null &&
              enrolment.status === "active"
            ) {
              activeIds.add(enrolment.highlightId);
            }
          }
          setEnrolledHighlightIds(activeIds);
        }
      } catch (err) {
        if (requestGuard.isCurrent(token, viewKey)) {
          toast.error(
            err instanceof Error ? err.message : "Could not load Highlights.",
          );
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, viewKey) ? false : prev,
        );
      }
    },
    [requestGuard],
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

  const openEditById = useCallback(
    async (highlightId: string) => {
      const seq = ++editLookupSeqRef.current;
      const inCurrent = visibleHighlightsRef.current.find(
        (item) => item.id === highlightId,
      );
      if (inCurrent !== undefined) {
        openEditSession(inCurrent);
        return;
      }
      try {
        const client = createApiClient();
        const res = await listHighlights(client, {
          highlightId,
          limit: 1,
        });
        if (seq !== editLookupSeqRef.current) {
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
    const params = new URLSearchParams(window.location.search);
    const editParam = params.get("edit");
    if (
      editParam !== null &&
      editParam.length > 0 &&
      consumedEditParamRef.current !== editParam
    ) {
      consumedEditParamRef.current = editParam;
      params.delete("edit");
      const nextSearch = params.toString();
      const nextUrl =
        nextSearch.length > 0
          ? `${window.location.pathname}?${nextSearch}`
          : window.location.pathname;
      window.history.replaceState(null, "", nextUrl);
      void openEditById(editParam);
    }
  }, [openEditById]);

  function handleOriginChange(nextOrigin: OriginFilter) {
    const nextProvenance: ProvenanceFilter =
      nextOrigin === "document" ? "all" : provenanceFilter;
    const nextKey = buildFilterKey(nextOrigin, nextProvenance);
    requestGuard.setActiveView(nextKey);
    setLoadedHighlights((prev) => switchViewItems(prev, nextKey));
    setOriginFilter(nextOrigin);
    if (nextOrigin === "document") {
      setProvenanceFilter("all");
    }
  }

  function handleProvenanceChange(nextProvenance: ProvenanceFilter) {
    const nextKey = buildFilterKey(originFilter, nextProvenance);
    requestGuard.setActiveView(nextKey);
    setLoadedHighlights((prev) => switchViewItems(prev, nextKey));
    setProvenanceFilter(nextProvenance);
  }

  async function handleCaptureSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submittedDraft = draft;
    const trimmedText = submittedDraft.text.trim();
    if (trimmedText.length === 0) return;
    setSaving(true);
    setConflict(null);
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          const res = await createStandaloneHighlight(client, {
            text: trimmedText,
            note: normalizeOptionalText(submittedDraft.note),
            provenance: submittedDraft.provenance,
            attributedTo: normalizeOptionalText(submittedDraft.attributedTo),
            attributedWork: normalizeOptionalText(
              submittedDraft.attributedWork,
            ),
            attributedUrl: normalizeOptionalText(submittedDraft.attributedUrl),
            attributedLocator: normalizeOptionalText(
              submittedDraft.attributedLocator,
            ),
          });
          setDraft((current) =>
            isSameStandaloneDraft(current, submittedDraft)
              ? EMPTY_DRAFT
              : current,
          );
          setConflict(null);
          toast.success(
            res.deduplicated
              ? "Matching Standalone Highlight already saved."
              : "Standalone Highlight saved.",
          );
        },
        loadHighlightsForView,
      );
    } catch (err) {
      const parsedConflict = parseTargetConflict(err);
      if (parsedConflict !== null) {
        setConflict(parsedConflict);
      } else {
        toast.error(
          err instanceof Error
            ? err.message
            : "Could not save Standalone Highlight.",
        );
      }
    } finally {
      setSaving(false);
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
        loadHighlightsForView,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not delete Highlight.",
      );
    } finally {
      setDeletingHighlightId((prev) => (prev === highlightId ? null : prev));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Highlights
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Browse passages from Documents and capture Standalone Highlights
            with provenance and attribution.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadHighlightsForView(activeViewKey)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <StandaloneCaptureCard
        draft={draft}
        onDraftChange={setDraft}
        saving={saving}
        conflict={conflict}
        onSubmit={(event) => void handleCaptureSubmit(event)}
        onOpenExisting={(id) => void openEditById(id)}
      />

      <section
        aria-labelledby="highlights-library-heading"
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <h2
            id="highlights-library-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Saved passages ({visibleHighlights.length})
          </h2>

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
                    handleOriginChange(next);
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

            <Field className="w-48">
              <FieldLabel>Provenance filter</FieldLabel>
              <Select
                items={PROVENANCE_FILTER_ITEMS}
                value={originFilter === "document" ? "all" : provenanceFilter}
                disabled={originFilter === "document"}
                onValueChange={(next) => {
                  if (next === "all") {
                    handleProvenanceChange("all");
                  } else if (
                    typeof next === "string" &&
                    isHighlightProvenance(next)
                  ) {
                    handleProvenanceChange(next);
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
        </div>

        {visibleHighlights.length === 0 ? (
          <EmptyState
            title="No Highlights match this filter"
            description="Capture a Standalone Highlight above or highlight passages while reading Documents."
          />
        ) : (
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
        )}
      </section>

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
        onSaved={() => loadHighlightsForView(activeViewKey)}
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
