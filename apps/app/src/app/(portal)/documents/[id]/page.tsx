"use client";

import {
  findReaderMatches,
  type HighlightAnchor,
  projectMarkdownToReaderText,
  type ResolvedHighlightAnchor,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from "@almetia/ui";
import { ArrowLeft, FolderKanban, Plus, Sprout, X } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReaderMarginIntelligence } from "@/components/ghostreader/reader-margin-intelligence";
import { DocumentHighlightsSidebar } from "@/components/reader/document-highlights-sidebar";
import { resolveHighlightsAgainstProjection } from "@/components/reader/reader-anchors";
import { ReaderFindBar } from "@/components/reader/reader-find-bar";
import { READER_PREFERENCES } from "@/components/reader/reader-preferences";
import { useReadingProgressSync } from "@/components/reader/reader-progress";
import { ReaderSurface } from "@/components/reader/reader-surface";
import { ReaderToolbar } from "@/components/reader/reader-toolbar";
import { YouTubeTranscriptCard } from "@/components/reader/youtube-transcript-card";
import { ProjectSuggestionsStrip } from "@/components/routing/project-suggestions-strip";
import {
  addProjectItems,
  createApiClient,
  createHighlight,
  dismissProjectSuggestion,
  type DocumentAssignedProject,
  type DocumentDetailResponse,
  getDocumentDetail,
  listLearningEnrolmentsForSubjects,
  listProjects,
  type ProjectRoutingSuggestion,
  type ProjectSummary,
  removeProjectItems,
  setLearningEnrolment,
  suggestProjectsForItem,
  triageDocument,
} from "@/lib/api";
import { createLatestRequestGuard } from "@/lib/latest-request";

function DocumentProjectsCard({
  documentId,
  assignedProjectIds,
  assignedProjectSummaries,
  onMembershipChanged,
}: {
  readonly documentId: string;
  readonly assignedProjectIds: readonly string[];
  readonly assignedProjectSummaries: readonly DocumentAssignedProject[];
  readonly onMembershipChanged: () => Promise<void>;
}) {
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [suggestions, setSuggestions] = useState<
    readonly ProjectRoutingSuggestion[]
  >([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [busySuggestionProjectId, setBusySuggestionProjectId] = useState<
    string | null
  >(null);
  const [guard] = useState(() => createLatestRequestGuard<string>(documentId));

  const loadProjects = useCallback(
    async (targetDocumentId: string) => {
      const token = guard.begin(targetDocumentId);
      if (!guard.isCurrent(token, targetDocumentId)) {
        return;
      }
      setLoading(true);
      try {
        const client = createApiClient();
        const [projectsRes, suggestionsRes] = await Promise.allSettled([
          listProjects(client, {
            status: "active",
            limit: 100,
          }),
          suggestProjectsForItem(client, {
            documentId: targetDocumentId,
            limit: 3,
          }),
        ]);
        if (!guard.isCurrent(token, targetDocumentId)) {
          return;
        }
        setProjects(
          projectsRes.status === "fulfilled" ? projectsRes.value.projects : [],
        );
        setSuggestions(
          suggestionsRes.status === "fulfilled"
            ? suggestionsRes.value.suggestions
            : [],
        );
      } catch {
        if (guard.isCurrent(token, targetDocumentId)) {
          setProjects([]);
          setSuggestions([]);
        }
      } finally {
        setLoading((prev) =>
          guard.isCurrent(token, targetDocumentId) ? false : prev,
        );
      }
    },
    [guard],
  );

  useEffect(() => {
    guard.setActiveView(documentId);
    void loadProjects(documentId);
    return () => {
      guard.invalidate();
    };
  }, [documentId, guard, loadProjects]);

  const assignedById = new Map<string, DocumentAssignedProject>();
  for (const project of assignedProjectSummaries) {
    assignedById.set(project.id, project);
  }
  const assignedIds = new Set<string>([
    ...assignedProjectIds,
    ...assignedById.keys(),
  ]);
  for (const project of projects) {
    if (assignedIds.has(project.id) && !assignedById.has(project.id)) {
      assignedById.set(project.id, {
        id: project.id,
        name: project.name,
        status: project.status,
      });
    }
  }
  const assignedProjects = Array.from(assignedById.values());
  const availableProjects = projects.filter(
    (project) => !assignedIds.has(project.id),
  );
  const effectiveProjectId = availableProjects.some(
    (project) => project.id === selectedProjectId,
  )
    ? selectedProjectId
    : (availableProjects[0]?.id ?? "");

  async function handleAssign() {
    if (effectiveProjectId.length === 0) return;
    setBusy(true);
    try {
      const client = createApiClient();
      await addProjectItems(client, {
        projectId: effectiveProjectId,
        items: [{ kind: "document", documentId }],
      });
      toast.success("Document added to Project.");
      await onMembershipChanged();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not add Document to Project.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(projectId: string) {
    setBusy(true);
    try {
      const client = createApiClient();
      await removeProjectItems(client, {
        projectId,
        items: [{ kind: "document", documentId }],
      });
      toast.success("Document removed from Project.");
      await onMembershipChanged();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not remove Document from Project.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmSuggestion(projectId: string) {
    setBusySuggestionProjectId(projectId);
    try {
      const client = createApiClient();
      await addProjectItems(client, {
        projectId,
        items: [{ kind: "document", documentId }],
      });
      setSuggestions((prev) => prev.filter((s) => s.projectId !== projectId));
      toast.success("Document added to Project.");
      await onMembershipChanged();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not add Document to Project.",
      );
    } finally {
      setBusySuggestionProjectId((prev) => (prev === projectId ? null : prev));
    }
  }

  async function handleDismissSuggestion(projectId: string) {
    setBusySuggestionProjectId(projectId);
    try {
      const client = createApiClient();
      await dismissProjectSuggestion(client, { projectId, documentId });
      setSuggestions((prev) => prev.filter((s) => s.projectId !== projectId));
      toast.success("Suggestion dismissed.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not dismiss suggestion.",
      );
    } finally {
      setBusySuggestionProjectId((prev) => (prev === projectId ? null : prev));
    }
  }

  const visibleSuggestions = suggestions.filter(
    (s) => !assignedIds.has(s.projectId),
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <FolderKanban className="size-4 text-foreground" aria-hidden="true" />
          <span>Projects</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {loading && assignedProjects.length === 0 ? (
          <p className="text-xs text-muted-foreground">Loading Projects...</p>
        ) : projects.length === 0 && assignedProjects.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No active Projects yet.{" "}
            <Link
              href="/projects"
              className="font-medium text-accent hover:underline"
            >
              Create one
            </Link>
            .
          </p>
        ) : (
          <>
            {assignedProjects.length > 0 ? (
              <ul className="flex flex-col gap-1.5">
                {assignedProjects.map((project) => (
                  <li
                    key={project.id}
                    className="flex items-center justify-between gap-2 rounded-material-small bg-background px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Link
                        href={`/projects/${project.id}`}
                        className="truncate text-xs font-medium text-foreground hover:underline"
                      >
                        {project.name}
                      </Link>
                      {project.status === "archived" ? (
                        <Badge variant="outline">archived</Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove from ${project.name}`}
                      disabled={busy}
                      onClick={() => void handleRemove(project.id)}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                Not assigned to any Project yet.
              </p>
            )}

            {availableProjects.length > 0 ? (
              <div className="flex items-end gap-2">
                <Field className="min-w-0 flex-1">
                  <FieldLabel className="sr-only">Assign Project</FieldLabel>
                  <Select
                    items={availableProjects.map((project) => ({
                      value: project.id,
                      label: project.name,
                    }))}
                    value={effectiveProjectId}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        setSelectedProjectId(value);
                      }
                    }}
                  >
                    <SelectTrigger aria-label="Assign Project">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {availableProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || effectiveProjectId.length === 0}
                  onClick={() => void handleAssign()}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>Add</span>
                </Button>
              </div>
            ) : null}

            <ProjectSuggestionsStrip
              suggestions={visibleSuggestions}
              busyProjectId={busySuggestionProjectId}
              onConfirm={(projectId) => void handleConfirmSuggestion(projectId)}
              onDismiss={(projectId) => void handleDismissSuggestion(projectId)}
              compact
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function DocumentReaderView({ documentId }: { readonly documentId: string }) {
  const [detail, setDetail] = useState<DocumentDetailResponse | null>(null);
  const [enrolledHighlightIds, setEnrolledHighlightIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [busyEnrolmentId, setBusyEnrolmentId] = useState<string | null>(null);
  const [savingSelection, setSavingSelection] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [locateRequest, setLocateRequest] = useState<{
    readonly highlightId: string;
    readonly seq: number;
  } | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<string>(documentId),
  );

  const loadDocument = useCallback(async () => {
    const token = requestGuard.begin(documentId);
    if (!requestGuard.isCurrent(token, documentId)) {
      return;
    }
    try {
      const client = createApiClient();
      const data = await getDocumentDetail(client, documentId);
      if (!requestGuard.isCurrent(token, documentId)) {
        return;
      }
      setDetail(data);
      const enrolmentsRes = await listLearningEnrolmentsForSubjects(client, {
        status: "active",
        highlightIds: data.highlights.map((hl) => hl.id),
      }).catch(() => ({
        enrolments: [],
      }));
      if (requestGuard.isCurrent(token, documentId)) {
        const activeIds = new Set<string>();
        for (const enrolment of enrolmentsRes.enrolments) {
          if (enrolment.highlightId !== null && enrolment.status === "active") {
            activeIds.add(enrolment.highlightId);
          }
        }
        setEnrolledHighlightIds(activeIds);
      }
    } catch (err) {
      if (requestGuard.isCurrent(token, documentId)) {
        toast.error(
          err instanceof Error ? err.message : "Failed to load Document.",
        );
      }
    }
  }, [documentId, requestGuard]);

  useEffect(() => {
    requestGuard.setActiveView(documentId);
    void loadDocument();
    return () => {
      requestGuard.invalidate();
    };
  }, [documentId, loadDocument, requestGuard]);

  const projection = useMemo(() => {
    if (detail?.snapshot === null || detail?.snapshot === undefined) {
      return null;
    }
    return projectMarkdownToReaderText(detail.snapshot.markdownContent);
  }, [detail?.snapshot]);

  const { byHighlightId, spans: highlightSpans } = useMemo(() => {
    if (projection === null || detail === null) {
      return {
        byHighlightId: new Map<string, ResolvedHighlightAnchor>(),
        spans: [],
      };
    }
    return resolveHighlightsAgainstProjection(
      projection.plainText,
      detail.highlights,
      detail.snapshot?.id ?? null,
    );
  }, [detail, projection]);

  const findMatches = useMemo(() => {
    if (!findOpen || projection === null) {
      return [];
    }
    return findReaderMatches(projection.plainText, findQuery);
  }, [findOpen, findQuery, projection]);

  const safeActiveMatchIndex =
    findMatches.length === 0 ? 0 : activeMatchIndex % findMatches.length;

  const readerProseRef = useRef<HTMLDivElement | null>(null);
  const { progress: readingProgress } = useReadingProgressSync({
    documentId: detail?.document.id ?? null,
    initialProgress: detail?.document.readingProgress,
    ready: detail !== null && detail.snapshot !== null,
    contentRef: readerProseRef,
  });

  async function handlePromoteEvergreen() {
    if (!detail) return;
    try {
      const client = createApiClient();
      const res = await triageDocument(client, {
        documentId: detail.document.id,
        brainStatus: "evergreen",
      });
      toast.success(
        `Promoted to Evergreen (${res.recallCardsEnrolled} Recall Cards enrolled).`,
      );
      await loadDocument();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Promotion failed.");
    }
  }

  async function handleSaveSelectionHighlight(input: {
    readonly anchor: HighlightAnchor;
    readonly note?: string;
  }): Promise<boolean> {
    if (!detail) return false;
    setSavingSelection(true);
    try {
      const client = createApiClient();
      const res = await createHighlight(client, {
        documentId: detail.document.id,
        text: input.anchor.exact,
        anchor: input.anchor,
        ...(input.note !== undefined ? { note: input.note } : {}),
        color: "amber",
      });
      toast.success(
        res.recallCardCreated
          ? "Highlight anchored and enrolled in Review."
          : "Highlight anchored.",
      );
      await loadDocument();
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save Highlight.",
      );
      return false;
    } finally {
      setSavingSelection(false);
    }
  }

  async function handleToggleHighlightEnrolment(
    highlightId: string,
    nextEnrolled: boolean,
  ) {
    setBusyEnrolmentId(highlightId);
    try {
      const client = createApiClient();
      await setLearningEnrolment(client, {
        subject: { kind: "highlight", highlightId },
        status: nextEnrolled ? "active" : "paused",
      });
      setEnrolledHighlightIds((prev) => {
        const next = new Set(prev);
        if (nextEnrolled) {
          next.add(highlightId);
        } else {
          next.delete(highlightId);
        }
        return next;
      });
      toast.success(
        nextEnrolled
          ? "Highlight enrolled in daily learning."
          : "Highlight paused from daily learning.",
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

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/inbox"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>Back to Inbox</span>
        </Link>
        {detail && detail.document.brainStatus !== "evergreen" ? (
          <Button
            type="button"
            size="sm"
            variant="evergreen"
            onClick={() => void handlePromoteEvergreen()}
          >
            <Sprout className="size-4" aria-hidden="true" />
            <span>Keep in Second Brain</span>
          </Button>
        ) : null}
      </div>

      {detail ? (
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
          <article className="flex min-w-0 flex-col gap-5">
            <header className="border-b border-gray-alpha-100 pb-5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    detail.document.brainStatus === "evergreen"
                      ? "evergreen"
                      : "default"
                  }
                >
                  {detail.document.brainStatus}
                </Badge>
                <Badge variant="outline">{detail.document.readingStatus}</Badge>
                <Badge variant="outline">{detail.document.kind}</Badge>
              </div>
              <h1 className="mt-3 font-serif text-3xl leading-tight font-semibold tracking-tight text-foreground">
                {detail.document.title}
              </h1>
              {detail.document.author ? (
                <p className="mt-1 text-sm text-muted-foreground">
                  By {detail.document.author}
                </p>
              ) : null}
            </header>

            <ReaderToolbar
              preferences={READER_PREFERENCES}
              readingProgress={readingProgress}
              findOpen={findOpen}
              onFindOpenChange={(open) => {
                setFindOpen(open);
                if (!open) {
                  setFindQuery("");
                  setActiveMatchIndex(0);
                }
              }}
            />

            {findOpen ? (
              <ReaderFindBar
                query={findQuery}
                matchCount={findMatches.length}
                activeMatchIndex={safeActiveMatchIndex}
                onQueryChange={(next) => {
                  setFindQuery(next);
                  setActiveMatchIndex(0);
                }}
                onPrevious={() => {
                  if (findMatches.length === 0) return;
                  setActiveMatchIndex(
                    (prev) =>
                      (prev - 1 + findMatches.length) % findMatches.length,
                  );
                }}
                onNext={() => {
                  if (findMatches.length === 0) return;
                  setActiveMatchIndex(
                    (prev) => (prev + 1) % findMatches.length,
                  );
                }}
                onClose={() => {
                  setFindOpen(false);
                  setFindQuery("");
                  setActiveMatchIndex(0);
                }}
              />
            ) : null}

            {detail.snapshot !== null && projection !== null ? (
              <ReaderSurface
                key={detail.snapshot.id}
                snapshotId={detail.snapshot.id}
                projection={projection}
                preferences={READER_PREFERENCES}
                highlightSpans={highlightSpans}
                findMatches={findMatches}
                activeMatchIndex={safeActiveMatchIndex}
                focusedHighlightId={locateRequest?.highlightId ?? null}
                locateRequestSeq={locateRequest?.seq ?? 0}
                proseContainerRef={readerProseRef}
                savingSelection={savingSelection}
                onSaveSelectionHighlight={handleSaveSelectionHighlight}
              />
            ) : (
              <EmptyState
                title="Snapshot pending"
                description="Background caching archives a clean Markdown copy of this Document here. You can still capture Highlights on the right."
              />
            )}

            {detail.document.kind === "video" ||
            detail.document.metadata.provider === "youtube" ? (
              <YouTubeTranscriptCard
                documentId={detail.document.id}
                title={detail.document.title}
                canonicalUrl={detail.document.canonicalUrl}
                metadata={detail.document.metadata}
                onTranscriptAttached={loadDocument}
              />
            ) : null}
          </article>

          <aside className="flex flex-col gap-4">
            <DocumentProjectsCard
              documentId={detail.document.id}
              assignedProjectIds={detail.projectIds}
              assignedProjectSummaries={detail.projects}
              onMembershipChanged={loadDocument}
            />

            <DocumentHighlightsSidebar
              documentId={detail.document.id}
              highlights={detail.highlights}
              resolvedByHighlightId={byHighlightId}
              enrolledHighlightIds={enrolledHighlightIds}
              busyEnrolmentId={busyEnrolmentId}
              onToggleEnrolment={(highlightId, nextEnrolled) =>
                void handleToggleHighlightEnrolment(highlightId, nextEnrolled)
              }
              onHighlightEnrolled={(highlightId) =>
                setEnrolledHighlightIds((prev) => {
                  const next = new Set(prev);
                  next.add(highlightId);
                  return next;
                })
              }
              onLocateHighlight={(highlightId) =>
                setLocateRequest((prev) => ({
                  highlightId,
                  seq: (prev?.seq ?? 0) + 1,
                }))
              }
              onHighlightsChanged={loadDocument}
            />

            <ReaderMarginIntelligence documentId={detail.document.id} />
          </aside>
        </div>
      ) : null}
    </div>
  );
}

export default function DocumentReaderPage() {
  const params = useParams<{ id: string }>();
  return <DocumentReaderView key={params.id} documentId={params.id} />;
}
