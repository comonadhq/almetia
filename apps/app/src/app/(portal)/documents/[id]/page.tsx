"use client";

import {
  findReaderMatches,
  type HighlightAnchor,
  MAX_MEDIA_RESOLVE_IDS,
  projectMarkdownToReaderText,
  readReadingProgressUnitFromMetadata,
  type ResolvedHighlightAnchor,
  type TriageState,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsiblePanel,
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
} from "@almetia/ui";
import { ArrowLeft, FolderKanban, Plus, X } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { ReaderMarginIntelligence } from "@/components/ghostreader/reader-margin-intelligence";
import { PortalErrorCard } from "@/components/portal-error-card";
import { DocumentHighlightsSidebar } from "@/components/reader/document-highlights-sidebar";
import {
  captureTopVisibleBlockAnchor,
  resolveHighlightsAgainstProjection,
  type VisibleBlockAnchor,
} from "@/components/reader/reader-anchors";
import type { ResolvedReaderMediaItem } from "@/components/reader/reader-media-figure";
import { READER_PREFERENCES } from "@/components/reader/reader-preferences";
import { useReadingProgressSync } from "@/components/reader/reader-progress";
import { ReaderStickyDock } from "@/components/reader/reader-sticky-dock";
import { ReaderSurface } from "@/components/reader/reader-surface";
import { YouTubeTranscriptCard } from "@/components/reader/youtube-transcript-card";
import { ProjectSuggestionsStrip } from "@/components/routing/project-suggestions-strip";
import {
  ApiClientError,
  addProjectItems,
  createApiClient,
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
import { internalPath } from "@/lib/auth/internal-path";
import { createLatestRequestGuard } from "@/lib/latest-request";
import {
  formatBrainStatusLabel,
  formatReadingStatusLabel,
  formatSourceLabel,
} from "@/lib/portal-m2";

type DocumentReaderLoadState =
  | { readonly kind: "loading"; readonly documentId: string }
  | { readonly kind: "not_found"; readonly documentId: string }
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
  href: "/inbox",
  label: "Back to Inbox",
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
      label: "Back to Search",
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

function ReaderBackLink({
  origin,
  className,
  children,
}: {
  readonly origin: ReaderBackOrigin;
  readonly className: string;
  readonly children: React.ReactNode;
}) {
  switch (origin.kind) {
    case "static":
      return (
        <Link href={origin.href} className={className}>
          {children}
        </Link>
      );
    case "project": {
      const href =
        origin.search.length > 1
          ? (`/projects/${origin.id}?${origin.search.slice(1)}` as const)
          : (`/projects/${origin.id}` as const);
      return (
        <Link href={href} className={className}>
          {children}
        </Link>
      );
    }
    case "note": {
      const href =
        origin.search.length > 1
          ? (`/notes/${origin.id}?${origin.search.slice(1)}` as const)
          : (`/notes/${origin.id}` as const);
      return (
        <Link href={href} className={className}>
          {children}
        </Link>
      );
    }
    default: {
      const unhandled: never = origin;
      return unhandled;
    }
  }
}

function ReaderLoadingSkeleton() {
  return (
    <div
      className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]"
      aria-busy="true"
      aria-label="Loading Document"
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-3 border-b border-gray-alpha-100 pb-5">
          <div className="flex gap-2">
            <Skeleton className="h-5 w-16" />
            <Skeleton className="h-5 w-14" />
          </div>
          <Skeleton className="h-9 w-3/4 max-w-lg" />
          <Skeleton className="h-4 w-40" />
        </div>
        <Skeleton className="h-12 w-full" />
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      </div>
      <div className="flex flex-col gap-4">
        <Card>
          <CardContent className="flex flex-col gap-3 pt-5">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-10 w-full" />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-3 pt-5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-16 w-full" />
          </CardContent>
        </Card>
      </div>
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

function DocumentReaderView({ documentId }: { readonly documentId: string }) {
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
  const [busyTriage, setBusyTriage] = useState(false);
  const [busyRefresh, setBusyRefresh] = useState(false);
  const [mediaById, setMediaById] = useState<
    ReadonlyMap<string, ResolvedReaderMediaItem>
  >(() => new Map<string, ResolvedReaderMediaItem>());
  const [mediaLoading, setMediaLoading] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [locateRequest, setLocateRequest] = useState<{
    readonly highlightId: string;
    readonly seq: number;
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
        const data = await getDocumentDetail(client, documentId);
        if (!requestGuard.isCurrent(token, documentId)) {
          return;
        }
        setLoadState({ kind: "ready", documentId, detail: data });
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
    [documentId, requestGuard, validDocumentId],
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
    void loadDocument();
    void loadProjects();
    return () => {
      requestGuard.invalidate();
      projectsGuard.invalidate();
    };
  }, [documentId, loadDocument, loadProjects, projectsGuard, requestGuard]);

  const projection = useMemo(() => {
    if (detail?.snapshot === null || detail?.snapshot === undefined) {
      return null;
    }
    return projectMarkdownToReaderText(detail.snapshot.markdownContent);
  }, [detail?.snapshot]);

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

  const readerRootRef = useRef<HTMLDivElement | null>(null);
  const readerProseRef = useRef<HTMLDivElement | null>(null);
  const dockHeightRef = useRef<number>(128);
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
    ready: detail !== null && detail.snapshot !== null,
    contentRef: readerProseRef,
    projection,
    getAnchorTopY: getReaderAnchorTopY,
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

  async function handleTriageChange(nextStatus: TriageState) {
    if (
      detail === null ||
      busyTriage ||
      detail.document.readingStatus === nextStatus
    ) {
      return;
    }
    setBusyTriage(true);
    try {
      const client = createApiClient();
      await triageDocument(client, {
        documentId: detail.document.id,
        readingStatus: nextStatus,
      });
      setLoadState((prev) =>
        prev.kind === "ready" && prev.documentId === documentId
          ? {
              ...prev,
              detail: {
                ...prev.detail,
                document: {
                  ...prev.detail.document,
                  readingStatus: nextStatus,
                },
              },
            }
          : prev,
      );
      toast.success(
        nextStatus === "inbox"
          ? "Moved back to Inbox."
          : nextStatus === "later"
            ? "Moved to Later."
            : "Document archived.",
      );
      await reloadInBackground();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update Triage State.",
      );
    } finally {
      setBusyTriage(false);
    }
  }

  async function handlePromoteEvergreen() {
    if (!detail || busyTriage) return;
    setBusyTriage(true);
    try {
      const client = createApiClient();
      const res = await triageDocument(client, {
        documentId: detail.document.id,
        brainStatus: "evergreen",
      });
      toast.success(
        `Promoted to Evergreen (${res.recallCardsEnrolled} Recall Cards enrolled).`,
      );
      await reloadInBackground();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Promotion failed.");
    } finally {
      setBusyTriage(false);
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
      await reloadInBackground();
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

  const handleFindRequest = useCallback(() => {
    runProgrammaticScroll(() => {});
    setFindOpen(true);
    setFindFocusSeq((prev) => prev + 1);
  }, [runProgrammaticScroll]);

  const backLink = (
    <ReaderBackLink
      origin={backOrigin}
      className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline"
    >
      <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only sm:not-sr-only">{backOrigin.label}</span>
    </ReaderBackLink>
  );

  return (
    <div ref={readerRootRef} data-slot="reader-root">
      <Collapsible
        open={inspectorOpen}
        onOpenChange={setInspectorOpen}
        className="flex flex-col gap-6"
      >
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
            inspectorOpen={inspectorOpen}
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
            onTriageChange={(target) => void handleTriageChange(target)}
            onPromoteEvergreen={() => void handlePromoteEvergreen()}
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
          <div
            data-inspector-open={inspectorOpen ? "true" : "false"}
            className="grid gap-8 data-[inspector-open=true]:lg:grid-cols-[minmax(0,1fr)_320px]"
          >
            <article className="flex min-w-0 flex-col gap-5">
              <header className="border-b border-gray-alpha-100 pb-5">
                <div className="flex flex-wrap items-center gap-2">
                  {formatBrainStatusLabel(
                    loadState.detail.document.brainStatus,
                  ) !== null ? (
                    <Badge
                      variant={
                        loadState.detail.document.brainStatus === "evergreen"
                          ? "evergreen"
                          : "primary"
                      }
                    >
                      {formatBrainStatusLabel(
                        loadState.detail.document.brainStatus,
                      )}
                    </Badge>
                  ) : null}
                  <Badge variant="outline">
                    {formatReadingStatusLabel(
                      loadState.detail.document.readingStatus,
                    )}
                  </Badge>
                  <Badge variant="outline">
                    {formatSourceLabel(loadState.detail.document.kind)}
                  </Badge>
                </div>
                <h1 className="mt-3 font-serif text-3xl leading-tight font-semibold tracking-tight text-foreground">
                  {loadState.detail.document.title}
                </h1>
                {loadState.detail.document.author ? (
                  <p className="mt-1 text-sm text-muted-foreground">
                    By {loadState.detail.document.author}
                  </p>
                ) : null}
              </header>

              {loadState.detail.snapshot !== null && projection !== null ? (
                <ReaderSurface
                  key={loadState.detail.snapshot.id}
                  snapshotId={loadState.detail.snapshot.id}
                  projection={projection}
                  preferences={READER_PREFERENCES}
                  highlightSpans={highlightSpans}
                  findMatches={findMatches}
                  activeMatchIndex={safeActiveMatchIndex}
                  focusedHighlightId={locateRequest?.highlightId ?? null}
                  locateRequestSeq={locateRequest?.seq ?? 0}
                  proseContainerRef={readerProseRef}
                  dockHeightRef={dockHeightRef}
                  pendingTypographyAnchorRef={pendingTypographyAnchorRef}
                  onProgrammaticScroll={runProgrammaticScroll}
                  onTypographyReflow={remeasureGeometry}
                  mediaById={mediaById}
                  mediaLoading={mediaLoading}
                  onRefreshMediaUrl={handleRefreshMediaUrl}
                  savingSelection={savingSelection}
                  onSaveSelectionHighlight={handleSaveSelectionHighlight}
                />
              ) : (
                <EmptyState
                  title="Snapshot pending"
                  description="Background caching archives a clean Markdown copy of this Document here. You can still capture Highlights on the right."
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

            <CollapsiblePanel keepMounted>
              <aside
                aria-label="Document inspector"
                className="flex flex-col gap-4"
              >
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
                  onLocateHighlight={(highlightId) =>
                    setLocateRequest((prev) => ({
                      highlightId,
                      seq: (prev?.seq ?? 0) + 1,
                    }))
                  }
                  onHighlightsChanged={reloadInBackground}
                />

                <ReaderMarginIntelligence
                  documentId={loadState.detail.document.id}
                />
              </aside>
            </CollapsiblePanel>
          </div>
        )}
      </Collapsible>
    </div>
  );
}

export default function DocumentReaderPage() {
  const params = useParams<{ id: string }>();
  return (
    <Suspense fallback={<ReaderLoadingSkeleton />}>
      <DocumentReaderView key={params.id} documentId={params.id} />
    </Suspense>
  );
}
