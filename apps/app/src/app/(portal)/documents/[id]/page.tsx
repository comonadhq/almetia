"use client";

import {
  findReaderMatches,
  type HighlightAnchor,
  HttpUrlSchema,
  MAX_MEDIA_RESOLVE_IDS,
  projectMarkdownToReaderText,
  readReadingProgressUnitFromMetadata,
  type ResolvedHighlightAnchor,
} from "@almetia/schemas";
import {
  Badge,
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Field,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  toast,
  usePreference,
} from "@almetia/ui";
import { ArrowLeft, ExternalLink, FolderKanban, Plus, X } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import { ReaderMarginIntelligence } from "@/components/ghostreader/reader-margin-intelligence";
import { PortalErrorCard } from "@/components/portal-error-card";
import { DocumentHighlightsSidebar } from "@/components/reader/document-highlights-sidebar";
import {
  HighlightUnavailable,
  readLinkedHighlight,
  SavedPassage,
} from "@/components/reader/linked-highlight";
import {
  captureTopVisibleBlockAnchor,
  resolveHighlightsAgainstProjection,
  type VisibleBlockAnchor,
} from "@/components/reader/reader-anchors";
import type { ResolvedReaderMediaItem } from "@/components/reader/reader-media-figure";
import {
  READER_PREFERENCES,
  readerFontClass,
  readerFontSizeClass,
  readerMeasureClass,
} from "@/components/reader/reader-preferences";
import { useReadingProgressSync } from "@/components/reader/reader-progress";
import {
  applyReader,
  resolveReader,
  type ArchiveUndo,
  type ReaderDecision,
  type ReaderIntent,
} from "@/components/reader/reader-triage";
import { ReaderStickyDock } from "@/components/reader/reader-sticky-dock";
import {
  ReaderSurface,
  READER_TITLE_CLASS,
} from "@/components/reader/reader-surface";
import { YouTubeTranscriptCard } from "@/components/reader/youtube-transcript-card";
import { ProjectSuggestionsStrip } from "@/components/routing/project-suggestions-strip";
import {
  ApiClientError,
  addProjectItems,
  createApiClient,
  deleteDocument,
  createHighlight,
  type DocumentAssignedProject,
  type DocumentDetailResponse,
  dismissProjectSuggestion,
  getDocumentDetail,
  listLearningEnrolmentsForSubjects,
  listProjects,
  type ProjectRoutingSuggestion,
  type ProjectSummary,
  refreshDocument,
  removeProjectItems,
  resolveMediaUrls,
  setLearningEnrolment,
  suggestProjectsForItem,
  triageDocument,
} from "@/lib/api";
import { formatReadingStatusLabel } from "@/lib/portal-m2";
import { internalPath } from "@/lib/auth/internal-path";
import { createLatestRequestGuard } from "@/lib/latest-request";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";

type DocumentReaderLoadState =
  | { readonly kind: "loading"; readonly documentId: string }
  | { readonly kind: "not_found"; readonly documentId: string }
  | { readonly kind: "unavailable"; readonly documentId: string }
  | {
      readonly kind: "error";
      readonly documentId: string;
      readonly message: string;
    }
  | {
      readonly kind: "ready";
      readonly documentId: string;
      readonly detail: DocumentDetailResponse;
    };

type StaticPortalRoute =
  | "/"
  | "/inbox"
  | "/library"
  | "/feeds"
  | "/review"
  | "/highlights"
  | "/notes"
  | "/projects"
  | "/search";

type StaticPortalHref = StaticPortalRoute | `${StaticPortalRoute}?${string}`;

type ReaderBackOrigin =
  | {
      readonly kind: "static";
      readonly href: StaticPortalHref;
      readonly label: string;
    }
  | {
      readonly kind: "project";
      readonly id: string;
      readonly search: string;
      readonly label: "Back to Project";
    }
  | {
      readonly kind: "note";
      readonly id: string;
      readonly search: string;
      readonly label: "Back to Note";
    };

const DEFAULT_BACK_ORIGIN: ReaderBackOrigin = {
  kind: "static",
  href: "/library",
  label: "Back to Library",
};

function withOptionalQuery(
  base: StaticPortalRoute,
  search: string,
): StaticPortalHref {
  return search.length > 1 ? `${base}?${search.slice(1)}` : base;
}

function resolveReaderBackOrigin(rawFrom: string | null): ReaderBackOrigin {
  if (rawFrom === null) {
    return DEFAULT_BACK_ORIGIN;
  }
  const trimmed = rawFrom.trim();
  if (trimmed.length === 0 || internalPath(trimmed) !== trimmed) {
    return DEFAULT_BACK_ORIGIN;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "http://almetia.local");
  } catch {
    return DEFAULT_BACK_ORIGIN;
  }
  if (parsed.origin !== "http://almetia.local") {
    return DEFAULT_BACK_ORIGIN;
  }
  const { pathname, search } = parsed;
  if (
    pathname === "/login" ||
    pathname.startsWith("/login/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/documents" ||
    pathname.startsWith("/documents/")
  ) {
    return DEFAULT_BACK_ORIGIN;
  }
  if (pathname === "/") {
    return {
      kind: "static",
      href: withOptionalQuery("/", search),
      label: "Back to Today",
    };
  }
  if (pathname === "/inbox") {
    return {
      kind: "static",
      href: withOptionalQuery("/inbox", search),
      label: "Back to Inbox",
    };
  }
  if (pathname === "/library") {
    return {
      kind: "static",
      href: withOptionalQuery("/library", search),
      label: "Back to Library",
    };
  }
  if (pathname === "/feeds") {
    return {
      kind: "static",
      href: withOptionalQuery("/feeds", search),
      label: "Back to Feeds",
    };
  }
  if (pathname === "/review") {
    return {
      kind: "static",
      href: withOptionalQuery("/review", search),
      label: "Back to Review",
    };
  }
  if (pathname === "/highlights") {
    return {
      kind: "static",
      href: withOptionalQuery("/highlights", search),
      label: "Back to Highlights",
    };
  }
  if (pathname === "/search") {
    return {
      kind: "static",
      href: withOptionalQuery("/search", search),
      label: "Back to results",
    };
  }
  if (pathname === "/projects") {
    return {
      kind: "static",
      href: withOptionalQuery("/projects", search),
      label: "Back to Projects",
    };
  }
  if (pathname.startsWith("/projects/")) {
    const projectSegment = pathname.slice("/projects/".length);
    if (projectSegment.length > 0 && !projectSegment.includes("/")) {
      return {
        kind: "project",
        id: projectSegment,
        search,
        label: "Back to Project",
      };
    }
  }
  if (pathname === "/notes") {
    return {
      kind: "static",
      href: withOptionalQuery("/notes", search),
      label: "Back to Notes",
    };
  }
  if (pathname.startsWith("/notes/")) {
    const noteSegment = pathname.slice("/notes/".length);
    if (noteSegment.length > 0 && !noteSegment.includes("/")) {
      return {
        kind: "note",
        id: noteSegment,
        search,
        label: "Back to Note",
      };
    }
  }
  return DEFAULT_BACK_ORIGIN;
}

function backHref(origin: ReaderBackOrigin) {
  switch (origin.kind) {
    case "static":
      return origin.href;
    case "project":
      return `/projects/${origin.id}${origin.search}` as const;
    case "note":
      return `/notes/${origin.id}${origin.search}` as const;
    default: {
      const unhandled: never = origin;
      return unhandled;
    }
  }
}

function ReaderBackLink({
  origin,
  className,
  children,
}: {
  readonly origin: ReaderBackOrigin;
  readonly className: string;
  readonly children: React.ReactNode;
}) {
  return (
    <Link href={backHref(origin)} className={className}>
      {children}
    </Link>
  );
}

function useReaderColumnClassName() {
  const { value: fontFamily } = usePreference(READER_PREFERENCES.fontFamily);
  const { value: fontSize } = usePreference(READER_PREFERENCES.fontSize);
  const { value: measure } = usePreference(READER_PREFERENCES.measure);
  return cn(
    "mx-auto flex w-full min-w-0 flex-col pt-3 [overflow-wrap:anywhere]",
    readerFontClass(fontFamily),
    readerFontSizeClass(fontSize),
    readerMeasureClass(measure),
  );
}

function ReaderLoadingSkeleton() {
  const columnClassName = useReaderColumnClassName();
  return (
    <div
      className={cn(columnClassName, "gap-3")}
      aria-busy="true"
      aria-label="Loading Document"
    >
      <Skeleton className="h-9 w-3/4" />
      <Skeleton className="mb-4 h-4 w-40" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-4/5" />
    </div>
  );
}

function DocumentProjectsCard({
  documentId,
  assignedProjectIds,
  assignedProjectSummaries,
  projects,
  suggestions,
  loading,
  onRemoveSuggestion,
  onMembershipChanged,
}: {
  readonly documentId: string;
  readonly assignedProjectIds: readonly string[];
  readonly assignedProjectSummaries: readonly DocumentAssignedProject[];
  readonly projects: readonly ProjectSummary[];
  readonly suggestions: readonly ProjectRoutingSuggestion[];
  readonly loading: boolean;
  readonly onRemoveSuggestion: (projectId: string) => void;
  readonly onMembershipChanged: () => Promise<void>;
}) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [busySuggestionProjectId, setBusySuggestionProjectId] = useState<
    string | null
  >(null);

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
      onRemoveSuggestion(projectId);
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
      onRemoveSuggestion(projectId);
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
        <CardTitle level={2} className="flex items-center gap-2 text-sm">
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

function DocumentReaderView({
  documentId,
  highlightId,
}: {
  readonly documentId: string;
  readonly highlightId: string | null;
}) {
  const validDocumentId = z.uuid().safeParse(documentId).success;
  const searchParams = useSearchParams();
  const backOrigin = useMemo(
    () => resolveReaderBackOrigin(searchParams.get("from")),
    [searchParams],
  );
  const [loadState, setLoadState] = useState<DocumentReaderLoadState>(
    validDocumentId
      ? { kind: "loading", documentId }
      : { kind: "not_found", documentId },
  );
  const [enrolledHighlightIds, setEnrolledHighlightIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [busyEnrolmentId, setBusyEnrolmentId] = useState<string | null>(null);
  const router = useRouter();
  const pendingProgress = useRef<Array<{
    previous: number;
    next: number;
  }> | null>(null);
  const [latestNotice, setNotice] = useState<{
    message: string;
    revision?: number | undefined;
    action?: ArchiveUndo | { kind: "retry"; decision: ReaderDecision };
  } | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busyTriage, setBusyTriage] = useState(false);
  const [busyRefresh, setBusyRefresh] = useState(false);
  const [mediaById, setMediaById] = useState<
    ReadonlyMap<string, ResolvedReaderMediaItem>
  >(() => new Map<string, ResolvedReaderMediaItem>());
  const [mediaLoading, setMediaLoading] = useState(false);
  const [draftSnapshot, setDraftSnapshot] =
    useState<DocumentDetailResponse["snapshot"]>(null);
  const [savingSelection, setSavingSelection] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const columnClassName = useReaderColumnClassName();
  const [section, setSection] = useState<"projects" | "highlights">(
    "highlights",
  );
  const detailsRef = useRef<HTMLDivElement>(null);
  const projectsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = detailsRef.current;
    if (!inspectorOpen || !panel) return;
    panel.scrollTop =
      section === "projects" ? (projectsRef.current?.offsetTop ?? 0) : 0;
  }, [inspectorOpen, section]);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [locateRequest, setLocateRequest] = useState<{
    readonly highlightId: string;
    readonly seq: number;
    readonly source: "citation" | "inspector";
  } | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<string>(documentId),
  );
  const [projectsGuard] = useState(() =>
    createLatestRequestGuard<string>(documentId),
  );
  const [activeProjects, setActiveProjects] = useState<
    readonly ProjectSummary[]
  >([]);
  const [projectSuggestions, setProjectSuggestions] = useState<
    readonly ProjectRoutingSuggestion[]
  >([]);
  const [projectsLoading, setProjectsLoading] = useState(validDocumentId);

  const detail =
    loadState.kind === "ready" && loadState.documentId === documentId
      ? loadState.detail
      : null;
  const notice =
    latestNotice?.revision !== undefined &&
    latestNotice.revision < (detail?.document.syncSeq ?? 0)
      ? null
      : latestNotice;
  const originalUrl = detail?.document.canonicalUrl
    ? HttpUrlSchema.safeParse(detail.document.canonicalUrl).data
    : undefined;
  const canRetryFailedCopy =
    detail?.document.kind === "web" &&
    originalUrl !== undefined &&
    detail.document.fetchStatus === "failed" &&
    detail.document.fetchError !== "blocked_target";

  const loadDocument = useCallback(
    async (options?: { readonly background?: boolean }) => {
      if (!validDocumentId) {
        setLoadState({ kind: "not_found", documentId });
        return;
      }
      const token = requestGuard.begin(documentId);
      if (!requestGuard.isCurrent(token, documentId)) {
        return;
      }
      if (options?.background !== true) {
        setLoadState({ kind: "loading", documentId });
      }
      try {
        const client = createApiClient();
        const passage =
          highlightId === null
            ? null
            : await readLinkedHighlight(client, highlightId);
        if (!requestGuard.isCurrent(token, documentId)) return;
        if (highlightId !== null && passage?.documentId !== documentId) {
          setLoadState({ kind: "unavailable", documentId });
          return;
        }
        const response = await getDocumentDetail(client, documentId);
        if (!requestGuard.isCurrent(token, documentId)) {
          return;
        }
        if (response.document.id !== documentId) {
          setLoadState({ kind: "unavailable", documentId });
          return;
        }
        const data =
          passage === null
            ? response
            : {
                ...response,
                highlights: [
                  passage,
                  ...response.highlights.filter(
                    (item) => item.id !== passage.id,
                  ),
                ],
              };
        setLoadState((prev) => {
          if (
            prev.kind === "ready" &&
            prev.documentId === documentId &&
            (prev.detail.document.syncSeq ?? 0) > (data.document.syncSeq ?? 0)
          ) {
            return {
              kind: "ready",
              documentId,
              detail: { ...data, document: prev.detail.document },
            };
          }
          return { kind: "ready", documentId, detail: data };
        });
        const enrolmentsRes = await listLearningEnrolmentsForSubjects(client, {
          status: "active",
          highlightIds: data.highlights.map((hl) => hl.id),
        }).catch(() => ({
          enrolments: [],
        }));
        if (requestGuard.isCurrent(token, documentId)) {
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
        if (!requestGuard.isCurrent(token, documentId)) {
          return;
        }
        if (highlightId !== null) {
          setLoadState({ kind: "unavailable", documentId });
          return;
        }
        if (
          err instanceof ApiClientError &&
          (err.status === 404 ||
            (err.status === 400 && err.message.toLowerCase().includes("uuid")))
        ) {
          setLoadState({ kind: "not_found", documentId });
          return;
        }
        const message =
          err instanceof Error ? err.message : "Failed to load Document.";
        if (options?.background === true) {
          toast.error(message);
          return;
        }
        setLoadState({ kind: "error", documentId, message });
      }
    },
    [documentId, highlightId, requestGuard, validDocumentId],
  );

  const reloadInBackground = useCallback(
    () => loadDocument({ background: true }),
    [loadDocument],
  );

  const loadProjects = useCallback(async () => {
    if (!validDocumentId) {
      setActiveProjects([]);
      setProjectSuggestions([]);
      setProjectsLoading(false);
      return;
    }
    const token = projectsGuard.begin(documentId);
    if (!projectsGuard.isCurrent(token, documentId)) {
      return;
    }
    setActiveProjects([]);
    setProjectSuggestions([]);
    setProjectsLoading(true);
    try {
      const client = createApiClient();
      const [projectsRes, suggestionsRes] = await Promise.allSettled([
        listProjects(client, {
          status: "active",
          limit: 100,
        }),
        suggestProjectsForItem(client, {
          documentId,
          limit: 3,
        }),
      ]);
      if (!projectsGuard.isCurrent(token, documentId)) {
        return;
      }
      setActiveProjects(
        projectsRes.status === "fulfilled" ? projectsRes.value.projects : [],
      );
      setProjectSuggestions(
        suggestionsRes.status === "fulfilled"
          ? suggestionsRes.value.suggestions
          : [],
      );
    } catch {
      if (projectsGuard.isCurrent(token, documentId)) {
        setActiveProjects([]);
        setProjectSuggestions([]);
      }
    } finally {
      setProjectsLoading((prev) =>
        projectsGuard.isCurrent(token, documentId) ? false : prev,
      );
    }
  }, [documentId, projectsGuard, validDocumentId]);

  const removeProjectSuggestion = useCallback((projectId: string) => {
    setProjectSuggestions((prev) =>
      prev.filter((suggestion) => suggestion.projectId !== projectId),
    );
  }, []);

  useEffect(() => {
    requestGuard.setActiveView(documentId);
    projectsGuard.setActiveView(documentId);
    const unsubscribe =
      highlightId === null
        ? undefined
        : subscribeOfflineAuthInvalidation(() => {
            requestGuard.invalidate();
            projectsGuard.invalidate();
            setDraftSnapshot(null);
            setLoadState({ kind: "unavailable", documentId });
          });
    void loadDocument();
    return () => {
      unsubscribe?.();
      requestGuard.invalidate();
      projectsGuard.invalidate();
    };
  }, [documentId, highlightId, loadDocument, projectsGuard, requestGuard]);

  const canLoadProjects = highlightId === null || detail !== null;
  useEffect(() => {
    if (canLoadProjects) void loadProjects();
  }, [canLoadProjects, loadProjects]);

  const snapshot = draftSnapshot ?? detail?.snapshot ?? null;
  const handleDraftChange = useCallback(
    (active: boolean) => {
      setDraftSnapshot(active ? snapshot : null);
    },
    [snapshot],
  );
  const projection = useMemo(
    () =>
      snapshot ? projectMarkdownToReaderText(snapshot.markdownContent) : null,
    [snapshot],
  );

  const mediaIdsKey = useMemo(() => {
    if (projection === null || projection.media.length === 0) {
      return "";
    }
    return Array.from(
      new Set(projection.media.map((slot) => slot.mediaId)),
    ).join(",");
  }, [projection]);

  useEffect(() => {
    if (mediaIdsKey.length === 0) {
      setMediaById(new Map());
      setMediaLoading(false);
      return;
    }
    let cancelled = false;
    const ids = mediaIdsKey.split(",");
    setMediaLoading(true);
    const run = async () => {
      try {
        const client = createApiClient();
        const batches: string[][] = [];
        for (let i = 0; i < ids.length; i += MAX_MEDIA_RESOLVE_IDS) {
          batches.push(ids.slice(i, i + MAX_MEDIA_RESOLVE_IDS));
        }
        const results = await Promise.all(
          batches.map((batch) => resolveMediaUrls(client, batch)),
        );
        if (cancelled) return;
        const resolved = new Map<string, ResolvedReaderMediaItem>();
        for (const result of results) {
          for (const item of result.items) {
            resolved.set(item.mediaId, {
              mediaId: item.mediaId,
              signedUrl: item.url,
              mimeType: item.mimeType,
              width: item.width,
              height: item.height,
            });
          }
        }
        setMediaById(resolved);
      } catch {
        if (!cancelled) {
          setMediaById(new Map());
        }
      } finally {
        if (!cancelled) {
          setMediaLoading(false);
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [mediaIdsKey]);

  const handleRefreshMediaUrl = useCallback(
    async (mediaId: string): Promise<string | null> => {
      try {
        const client = createApiClient();
        const result = await resolveMediaUrls(client, [mediaId]);
        const refreshed = result.items.find((item) => item.mediaId === mediaId);
        if (refreshed === undefined) return null;
        setMediaById((prev) => {
          const next = new Map(prev);
          next.set(refreshed.mediaId, {
            mediaId: refreshed.mediaId,
            signedUrl: refreshed.url,
            mimeType: refreshed.mimeType,
            width: refreshed.width,
            height: refreshed.height,
          });
          return next;
        });
        return refreshed.url;
      } catch {
        return null;
      }
    },
    [],
  );

  async function handleRefreshCopy() {
    if (detail === null || busyRefresh) return;
    setBusyRefresh(true);
    try {
      const client = createApiClient();
      const res = await refreshDocument(client, detail.document.id);
      if (res.queued) {
        toast.success(
          "Refreshing article copy and caching diagrams. Reload in a few seconds.",
        );
      } else if (res.reason === "already_fetching") {
        toast.info("Article refresh is already running.");
      } else {
        toast.error("Could not refresh this Document.");
      }
      await reloadInBackground();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not refresh Document.",
      );
    } finally {
      setBusyRefresh(false);
    }
  }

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
      snapshot?.id ?? null,
    );
  }, [detail, projection, snapshot]);

  const passage =
    highlightId === null
      ? undefined
      : detail?.highlights.find((item) => item.id === highlightId);
  const location = passage && byHighlightId.get(passage.id);
  const showSavedText =
    passage !== undefined &&
    (location === undefined ||
      location.status === "unanchored" ||
      location.exact !== passage.text);

  const findMatches = useMemo(() => {
    if (!findOpen || projection === null) {
      return [];
    }
    return findReaderMatches(projection.plainText, findQuery);
  }, [findOpen, findQuery, projection]);

  const safeActiveMatchIndex =
    findMatches.length === 0 ? 0 : activeMatchIndex % findMatches.length;

  const acknowledgeProgress = useCallback(
    (previous: number, next: number) => {
      pendingProgress.current?.push({ previous, next });
      setLoadState((prev) => {
        if (
          prev.kind !== "ready" ||
          prev.documentId !== documentId ||
          prev.detail.document.syncSeq !== previous
        )
          return prev;
        return {
          ...prev,
          detail: {
            ...prev.detail,
            document: { ...prev.detail.document, syncSeq: next },
          },
        };
      });
      setNotice((prev) => {
        if (prev?.revision !== previous) return prev;
        return prev.action?.kind === "undo"
          ? {
              ...prev,
              revision: next,
              action: { ...prev.action, revision: next },
            }
          : { ...prev, revision: next };
      });
    },
    [documentId],
  );

  const readerRootRef = useRef<HTMLDivElement | null>(null);
  const readerProseRef = useRef<HTMLDivElement | null>(null);
  const dockHeightRef = useRef<number>(54);
  const pendingTypographyAnchorRef = useRef<VisibleBlockAnchor | null>(null);
  const getReaderAnchorTopY = useCallback(() => dockHeightRef.current + 12, []);
  const {
    currentProgress,
    savedProgress,
    scrollable,
    isDiverged,
    canMoveResumeHere,
    jumpToSaved,
    setSavedHere,
    runProgrammaticScroll,
    remeasureGeometry,
  } = useReadingProgressSync({
    documentId: detail?.document.id ?? null,
    initialProgress: detail?.document.readingProgress,
    initialProgressUnit:
      detail?.document.readingProgressUnit ??
      readReadingProgressUnitFromMetadata(detail?.document.metadata),
    ready: detail !== null && snapshot !== null && !showSavedText,
    contentRef: readerProseRef,
    projection,
    getAnchorTopY: getReaderAnchorTopY,
    onRestored: () => {
      if (passage) {
        setLocateRequest({
          highlightId: passage.id,
          seq: 1,
          source: "citation",
        });
      }
    },
    onProgressSaved: acknowledgeProgress,
  });

  useEffect(() => {
    pendingTypographyAnchorRef.current = null;
  }, [documentId]);

  const handleDockHeightChange = useCallback((height: number) => {
    dockHeightRef.current = height;
    readerRootRef.current?.style.setProperty(
      "--reader-dock-clearance",
      `${height + 16}px`,
    );
  }, []);

  const handleBeforeTypographyChange = useCallback(() => {
    const dockEl = readerRootRef.current?.querySelector(
      '[data-slot="reader-sticky-dock"]',
    );
    const dockBottom =
      dockEl instanceof HTMLElement
        ? Math.ceil(dockEl.getBoundingClientRect().bottom)
        : dockHeightRef.current;
    dockHeightRef.current = dockBottom;
    pendingTypographyAnchorRef.current = captureTopVisibleBlockAnchor(
      readerProseRef.current,
      dockBottom,
      window.scrollY,
    );
  }, []);

  async function changeReader(
    intent: ReaderIntent | { kind: "retry"; decision: ReaderDecision },
  ) {
    if (detail === null || busyTriage) return;
    const client = createApiClient();
    const decision =
      intent.kind === "retry"
        ? intent.decision
        : resolveReader(detail.document, intent);
    const progress: Array<{ previous: number; next: number }> = [];
    pendingProgress.current = progress;
    setBusyTriage(true);
    const result = await applyReader(decision, {
      write: (change) => triageDocument(client, change),
      read: async () => (await getDocumentDetail(client, documentId)).document,
    });
    pendingProgress.current = null;
    if (!requestGuard.isActive()) return;
    setBusyTriage(false);
    if (result.kind === "failed") {
      const message =
        result.error instanceof Error &&
        (decision === null ||
          (result.error instanceof ApiClientError && result.error.status === 0))
          ? result.error.message
          : "Could not update this document.";
      setNotice(
        decision
          ? { message, action: { kind: "retry", decision } }
          : { message },
      );
      return;
    }
    if (result.document.id !== documentId) return;
    let revision = result.document.syncSeq;
    for (const { previous, next } of progress) {
      if (previous === revision) revision = next;
    }
    const updated = { ...result.document, syncSeq: revision };
    setLoadState((prev) => {
      if (
        prev.kind !== "ready" ||
        prev.documentId !== documentId ||
        (prev.detail.document.syncSeq ?? 0) > (updated.syncSeq ?? 0)
      )
        return prev;
      return {
        ...prev,
        detail: {
          ...prev.detail,
          document: { ...prev.detail.document, ...updated },
        },
      };
    });
    const queue =
      updated.readingStatus === "archived"
        ? "Archive"
        : formatReadingStatusLabel(updated.readingStatus);
    const curation = decision && "brainStatus" in decision;
    const kept = updated.brainStatus !== "none";
    if (result.kind === "reconciled") {
      const current = curation
        ? kept
          ? "Kept in Second Brain"
          : "Outside Second Brain"
        : `In ${queue}`;
      const prefix =
        result.error instanceof ApiClientError && result.error.status === 409
          ? "Document changed."
          : "Checked the saved copy.";
      setNotice({ revision, message: `${prefix} ${current}.` });
      return;
    }
    if (curation) {
      setNotice({
        revision,
        message: kept ? "Kept in Second Brain" : "Removed from Second Brain",
      });
    } else {
      setNotice({
        message: `Moved to ${queue}`,
        revision,
        ...(result.undo && revision !== undefined
          ? { action: { ...result.undo, revision } }
          : {}),
      });
    }
  }

  async function confirmDelete() {
    if (busyTriage || !detail) return;
    setBusyTriage(true);
    try {
      await deleteDocument(createApiClient(), documentId);
      if (!requestGuard.isActive()) return;
      setConfirmingDelete(false);
      toast.success(
        "Document deleted. Your highlights and notes are still available.",
      );
      router.replace(backHref(backOrigin));
    } catch {
      if (requestGuard.isActive()) {
        setDeleteError("Could not delete the document.");
        setBusyTriage(false);
      }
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
      if (!requestGuard.isActive()) return false;
      setLoadState((prev) => {
        if (prev.kind !== "ready" || prev.documentId !== documentId)
          return prev;
        const others = prev.detail.highlights.filter(
          (highlight) => highlight.id !== res.highlight.id,
        );
        return {
          ...prev,
          detail: { ...prev.detail, highlights: [res.highlight, ...others] },
        };
      });
      toast.success(
        res.recallCardCreated
          ? "Highlight anchored and enrolled in Review."
          : "Highlight anchored.",
      );
      await reloadInBackground();
      return requestGuard.isActive();
    } catch {
      if (requestGuard.isActive())
        toast.error("Could not save this highlight. Your note is still here.");
      return false;
    } finally {
      if (requestGuard.isActive()) setSavingSelection(false);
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

  const handleFindRequest = useCallback(() => {
    runProgrammaticScroll(() => {});
    setFindOpen(true);
    setFindFocusSeq((prev) => prev + 1);
  }, [runProgrammaticScroll]);

  const firstBlock = projection?.blocks[0];
  const usesSourceTitle =
    firstBlock?.kind === "heading" &&
    firstBlock.text.trim() === detail?.document.title.trim();
  const byline =
    detail?.document.author || originalUrl ? (
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-sm text-muted-foreground">
        {detail?.document.author ? (
          <span>By {detail?.document.author}</span>
        ) : null}
        {originalUrl ? (
          <a
            href={originalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="-my-2 inline-flex min-h-11 items-center gap-1 text-muted-foreground underline underline-offset-4 hover:text-foreground"
          >
            Open original
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        ) : null}
      </p>
    ) : null;
  const backLink = (
    <ReaderBackLink
      origin={backOrigin}
      className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-material-base text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 sm:px-2"
    >
      <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only sm:not-sr-only">{backOrigin.label}</span>
    </ReaderBackLink>
  );

  if (showSavedText) {
    return (
      <div data-slot="reader-root">
        {backLink}
        <article className={cn(columnClassName, "gap-6")}>
          <h1 className={READER_TITLE_CLASS}>{detail?.document.title}</h1>
          <p role="status" className="font-sans text-sm text-muted-foreground">
            We could not locate this passage in the current copy.
          </p>
          <SavedPassage text={passage.text} />
          <Link
            href={buildDocumentReaderHref(
              documentId,
              searchParams.has("from") ? backHref(backOrigin) : undefined,
            )}
            className="inline-flex min-h-11 items-center self-start font-sans text-sm underline underline-offset-4"
          >
            Open Document
          </Link>
        </article>
      </div>
    );
  }

  return (
    <div ref={readerRootRef} data-slot="reader-root" className="group/reader">
      <div className="flex flex-col gap-6">
        {detail !== null ? (
          <ReaderStickyDock
            backLink={backLink}
            readingStatus={detail.document.readingStatus}
            brainStatus={detail.document.brainStatus}
            busyTriage={busyTriage}
            busyRefresh={busyRefresh}
            canRefreshCopy={
              detail.document.kind === "web" &&
              detail.document.canonicalUrl !== null
            }
            onOpenDetails={(section) => {
              setInspectorOpen(true);
              setSection(section);
            }}
            onDelete={() => {
              setDeleteError(null);
              setConfirmingDelete(true);
            }}
            preferences={READER_PREFERENCES}
            currentProgress={currentProgress}
            savedProgress={savedProgress}
            scrollable={scrollable}
            isDiverged={isDiverged}
            canMoveResumeHere={canMoveResumeHere}
            findOpen={findOpen}
            findQuery={findQuery}
            findMatchCount={findMatches.length}
            activeMatchIndex={safeActiveMatchIndex}
            findFocusSeq={findFocusSeq}
            onTriageChange={(queue) =>
              void changeReader({ kind: "move", queue })
            }
            onToggleKeep={() => void changeReader({ kind: "toggleKeep" })}
            onRefreshCopy={() => void handleRefreshCopy()}
            onJumpToSaved={jumpToSaved}
            onSetSavedHere={setSavedHere}
            onBeforeTypographyChange={handleBeforeTypographyChange}
            onFindRequest={handleFindRequest}
            onFindOpenChange={(open) => {
              setFindOpen(open);
              if (open) {
                setFindFocusSeq((prev) => prev + 1);
              } else {
                setFindQuery("");
                setActiveMatchIndex(0);
              }
            }}
            onFindQueryChange={(next) => {
              setFindQuery(next);
              setActiveMatchIndex(0);
            }}
            onFindPrevious={() => {
              if (findMatches.length === 0) return;
              setActiveMatchIndex(
                (prev) => (prev - 1 + findMatches.length) % findMatches.length,
              );
            }}
            onFindNext={() => {
              if (findMatches.length === 0) return;
              setActiveMatchIndex((prev) => (prev + 1) % findMatches.length);
            }}
            onFindClose={() => {
              setFindOpen(false);
              setFindQuery("");
              setActiveMatchIndex(0);
            }}
            onDockHeightChange={handleDockHeightChange}
            onProgrammaticScroll={runProgrammaticScroll}
          />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {backLink}
          </div>
        )}

        {loadState.kind === "loading" || loadState.documentId !== documentId ? (
          <ReaderLoadingSkeleton />
        ) : loadState.kind === "unavailable" ? (
          <HighlightUnavailable />
        ) : loadState.kind === "not_found" ? (
          <EmptyState
            title="Document not found"
            description="This Document may have been deleted or belongs to another Space."
            action={
              <ReaderBackLink
                origin={backOrigin}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                {backOrigin.label}
              </ReaderBackLink>
            }
          />
        ) : loadState.kind === "error" ? (
          <PortalErrorCard
            title="Could not load Document"
            message={loadState.message}
            retryLabel="Retry Document"
            onRetry={() => {
              void loadDocument();
              void loadProjects();
            }}
          />
        ) : (
          <>
            <article className={cn(columnClassName, "gap-6")}>
              {!usesSourceTitle ? (
                <header className="flex flex-col gap-3">
                  <h1 className={READER_TITLE_CLASS}>
                    {loadState.detail.document.title}
                  </h1>
                  {byline}
                </header>
              ) : null}

              {snapshot !== null && projection !== null ? (
                <ReaderSurface
                  key={snapshot.id}
                  sourceTitle={usesSourceTitle ? { byline } : null}
                  snapshotId={snapshot.id}
                  projection={projection}
                  preferences={READER_PREFERENCES}
                  highlightSpans={highlightSpans}
                  findMatches={findMatches}
                  activeMatchIndex={safeActiveMatchIndex}
                  focusedHighlightId={locateRequest?.highlightId ?? null}
                  locateRequestSeq={locateRequest?.seq ?? 0}
                  focusLocatedBlock={locateRequest?.source === "citation"}
                  proseContainerRef={readerProseRef}
                  dockHeightRef={dockHeightRef}
                  pendingTypographyAnchorRef={pendingTypographyAnchorRef}
                  onProgrammaticScroll={runProgrammaticScroll}
                  onTypographyReflow={remeasureGeometry}
                  mediaById={mediaById}
                  mediaLoading={mediaLoading}
                  onRefreshMediaUrl={handleRefreshMediaUrl}
                  onDraftChange={handleDraftChange}
                  newerCopy={
                    draftSnapshot !== null &&
                    detail?.snapshot != null &&
                    draftSnapshot.id !== detail.snapshot.id
                  }
                  savingSelection={savingSelection}
                  onSaveSelectionHighlight={handleSaveSelectionHighlight}
                />
              ) : (
                <EmptyState
                  title="Snapshot pending"
                  description={
                    originalUrl
                      ? "The saved text is not available yet. Open the original or try again."
                      : "The saved text is not available yet. Try again."
                  }
                  className="font-sans"
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={busyRefresh}
                      onClick={
                        canRetryFailedCopy
                          ? handleRefreshCopy
                          : reloadInBackground
                      }
                    >
                      Retry
                    </Button>
                  }
                />
              )}

              {loadState.detail.document.kind === "video" ||
              loadState.detail.document.metadata.provider === "youtube" ? (
                <YouTubeTranscriptCard
                  documentId={loadState.detail.document.id}
                  title={loadState.detail.document.title}
                  canonicalUrl={loadState.detail.document.canonicalUrl}
                  metadata={loadState.detail.document.metadata}
                  onTranscriptAttached={reloadInBackground}
                />
              ) : null}
            </article>

            <Dialog open={inspectorOpen} onOpenChange={setInspectorOpen}>
              <DialogBackdrop className="transition-opacity duration-[120ms] motion-reduce:transition-none" />
              <DialogContent
                keepMounted
                finalFocus='[aria-label="More document actions"]'
                className="top-[var(--visual-viewport-top,0px)] right-0 bottom-auto left-auto m-0 h-dvh max-h-[var(--visual-viewport-height,100dvh)] w-full max-w-md gap-0 overflow-hidden rounded-none p-0 transition-[translate] duration-[180ms] data-starting-style:opacity-100 data-ending-style:opacity-100 ease-out data-starting-style:translate-x-full data-starting-style:scale-100 data-ending-style:translate-x-full data-ending-style:scale-100 motion-reduce:transition-none"
              >
                <div className="flex shrink-0 items-center justify-between gap-3 px-4 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2">
                  <DialogTitle>Document inspector</DialogTitle>
                  <DialogClose
                    aria-label="Close inspector"
                    className={buttonVariants({
                      variant: "ghost",
                      size: "icon",
                      className: "size-11 shrink-0",
                    })}
                  >
                    <X aria-hidden="true" />
                  </DialogClose>
                </div>
                <DialogDescription className="sr-only">
                  Manage Highlights and Projects and use reader tools.
                </DialogDescription>
                <div
                  ref={detailsRef}
                  className="relative min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
                >
                  <DocumentHighlightsSidebar
                    documentId={loadState.detail.document.id}
                    highlights={loadState.detail.highlights}
                    resolvedByHighlightId={byHighlightId}
                    enrolledHighlightIds={enrolledHighlightIds}
                    busyEnrolmentId={busyEnrolmentId}
                    onToggleEnrolment={(highlightId, nextEnrolled) =>
                      void handleToggleHighlightEnrolment(
                        highlightId,
                        nextEnrolled,
                      )
                    }
                    onHighlightEnrolled={(highlightId) =>
                      setEnrolledHighlightIds((prev) => {
                        const next = new Set(prev);
                        next.add(highlightId);
                        return next;
                      })
                    }
                    onLocateHighlight={(highlightId) => {
                      setInspectorOpen(false);
                      setLocateRequest((prev) => ({
                        highlightId,
                        seq: (prev?.seq ?? 0) + 1,
                        source: "inspector",
                      }));
                    }}
                    onHighlightsChanged={reloadInBackground}
                  />

                  <div ref={projectsRef}>
                    <DocumentProjectsCard
                      documentId={loadState.detail.document.id}
                      assignedProjectIds={loadState.detail.projectIds}
                      assignedProjectSummaries={loadState.detail.projects}
                      projects={activeProjects}
                      suggestions={projectSuggestions}
                      loading={projectsLoading}
                      onRemoveSuggestion={removeProjectSuggestion}
                      onMembershipChanged={reloadInBackground}
                    />
                  </div>
                  <ReaderMarginIntelligence
                    documentId={loadState.detail.document.id}
                  />
                </div>
              </DialogContent>
            </Dialog>
          </>
        )}
      </div>
      {notice ? (
        <div className="fixed inset-x-3 bottom-6 z-30 mx-auto group-has-[[data-selection-edge=bottom]]/reader:bottom-auto group-has-[[data-selection-edge=bottom]]/reader:top-[var(--reader-dock-clearance,4.5rem)] flex w-fit max-w-[calc(100vw-1.5rem)] items-center gap-2 rounded-material-menu bg-background py-1 pr-1 pl-4 text-sm shadow-menu transition-opacity duration-[120ms] starting:opacity-0 motion-reduce:transition-none">
          <span role="status">{notice.message}</span>
          {notice.action && (
            <Button
              type="button"
              variant="ghost"
              className="h-11 text-evergreen"
              disabled={busyTriage}
              onClick={() => {
                if (notice.action) void changeReader(notice.action);
              }}
            >
              {notice.action.kind === "undo" ? "Undo" : "Retry"}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Dismiss message"
            className="size-11"
            onClick={() => setNotice(null)}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ) : null}
      <AlertDialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <AlertDialogBackdrop />
        <AlertDialogContent
          finalFocus="[aria-label='More document actions']"
          className="motion-reduce:transition-none"
        >
          <AlertDialogTitle>
            Delete “{detail?.document.title}”?
          </AlertDialogTitle>
          <AlertDialogDescription>
            This removes the document from your library. Your highlights become
            standalone highlights. Your notes and review cards stay available.
          </AlertDialogDescription>
          {deleteError && (
            <p role="alert" className="text-sm text-destructive">
              {deleteError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <AlertDialogClose disabled={busyTriage}>Cancel</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busyTriage}
              onClick={() => void confirmDelete()}
            >
              Delete document
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function DocumentReaderRoute() {
  const params = useParams<{ id: string }>();
  const requested = useSearchParams().getAll("highlight");
  const highlightId = requested.length > 1 ? "" : (requested[0] ?? null);
  return (
    <DocumentReaderView
      key={JSON.stringify([params.id, highlightId])}
      documentId={params.id}
      highlightId={highlightId}
    />
  );
}

export default function DocumentReaderPage() {
  return (
    <Suspense fallback={<ReaderLoadingSkeleton />}>
      <DocumentReaderRoute />
    </Suspense>
  );
}
