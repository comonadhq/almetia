"use client";

import type { ProjectStatus } from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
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
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  FolderKanban,
  Plus,
  RefreshCw,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  createApiClient,
  createProject,
  listProjects,
  type ProjectSummary,
  updateProject,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  runWithViewRefresh,
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";
import { formatCount } from "@/lib/portal-m2";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";

const PROJECT_TABS: readonly {
  readonly value: ProjectStatus;
  readonly label: string;
}[] = [
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
];

function ProjectSummaryCard({
  project,
  updating,
  resolveMediaUrl,
  onToggleArchive,
}: {
  readonly project: ProjectSummary;
  readonly updating: boolean;
  readonly resolveMediaUrl: (mediaId: string) => string | null;
  readonly onToggleArchive: (project: ProjectSummary) => void;
}) {
  return (
    <Card className="flex h-full flex-col justify-between">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <CardTitle level={2} className="min-w-0">
            <Link
              href={`/projects/${project.id}`}
              className="inline-flex items-center gap-2 hover:underline"
            >
              <FolderKanban
                className="size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="truncate">{project.name}</span>
            </Link>
          </CardTitle>
          <Badge
            variant={project.status === "active" ? "evergreen" : "default"}
          >
            {project.status}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {project.descriptionMarkdown.trim().length > 0 ? (
          <MarkdownContent
            content={project.descriptionMarkdown}
            variant="compact"
            resolveMediaUrl={resolveMediaUrl}
            className="line-clamp-2 text-sm text-muted-foreground"
          />
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          <Badge variant="outline">
            {formatCount(project.documentCount, "Document", "Documents")}
          </Badge>
          <Badge variant="outline">
            {formatCount(project.highlightCount, "Highlight", "Highlights")}
          </Badge>
          <Badge variant="outline">
            {formatCount(project.noteCount, "Note", "Notes")}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            href={`/projects/${project.id}`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            Open Project
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={updating}
            onClick={() => onToggleArchive(project)}
          >
            {project.status === "active" ? (
              <>
                <Archive className="size-3.5" aria-hidden="true" />
                <span>Archive</span>
              </>
            ) : (
              <>
                <ArchiveRestore className="size-3.5" aria-hidden="true" />
                <span>Restore</span>
              </>
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function CreateProjectDialog({
  open,
  onOpenChange,
  onCreate,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreate: (input: {
    readonly name: string;
    readonly descriptionMarkdown: string;
  }) => Promise<void>;
}) {
  const [nameInput, setNameInput] = useState("");
  const [descriptionInput, setDescriptionInput] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submittedName = nameInput;
    const submittedDescription = descriptionInput;
    const trimmedName = submittedName.trim();
    if (trimmedName.length === 0) return;
    setCreating(true);
    setCreateError(null);
    try {
      await onCreate({
        name: trimmedName,
        descriptionMarkdown: submittedDescription.trim(),
      });
      if (mountedRef.current) {
        setNameInput((current) => (current === submittedName ? "" : current));
        setDescriptionInput((current) =>
          current === submittedDescription ? "" : current,
        );
        onOpenChange(false);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (mountedRef.current) {
          setCreateError(err.message);
        }
      } else {
        toast.error(
          err instanceof Error ? err.message : "Could not create Project.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent>
        <DialogTitle>New Project</DialogTitle>
        <DialogDescription>
          Create a focused workspace for related Documents, Highlights, and
          Evergreen Notes.
        </DialogDescription>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-4"
        >
          {createError !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{createError}</span>
            </div>
          ) : null}

          <Field>
            <FieldLabel>Project name</FieldLabel>
            <Input
              required
              disabled={creating}
              value={nameInput}
              onValueChange={setNameInput}
              placeholder="Commonplace Essay Draft"
            />
          </Field>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">
              Description
            </span>
            <MarkdownEditor
              documentKey="create-project"
              value={descriptionInput}
              onChange={setDescriptionInput}
              aria-label="Description"
              toolbar="compact"
              disabled={creating}
              minHeightClassName="min-h-24"
              placeholder="Optional research questions or framing notes..."
            />
          </div>

          <div className="flex justify-end gap-2">
            <DialogClose disabled={creating}>Cancel</DialogClose>
            <Button type="submit" disabled={creating}>
              {creating ? "Creating..." : "Create Project"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function ProjectsPage() {
  const [activeTab, setActiveTab] = useState<ProjectStatus>("active");
  const [loadedProjects, setLoadedProjects] = useState<
    ViewItems<ProjectStatus, ProjectSummary>
  >({ view: "active", items: [] });
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createSessionId, setCreateSessionId] = useState(0);
  const activeCreateSessionRef = useRef(0);
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  function openCreateDialog() {
    const nextSession = activeCreateSessionRef.current + 1;
    activeCreateSessionRef.current = nextSession;
    setCreateSessionId(nextSession);
    setCreateOpen(true);
  }

  const [requestGuard] = useState(() =>
    createLatestRequestGuard<ProjectStatus>("active"),
  );
  const resolveMediaUrl = useResolvedMarkdownMedia(
    loadedProjects.items.map((project) => project.descriptionMarkdown),
  );

  const loadProjectsForTab = useCallback(
    async (status: ProjectStatus) => {
      const token = requestGuard.begin(status);
      if (!requestGuard.isCurrent(token, status)) {
        return;
      }
      setLoading(true);
      try {
        const client = createApiClient();
        const res = await listProjects(client, { status, limit: 100 });
        if (requestGuard.isCurrent(token, status)) {
          setLoadedProjects({ view: status, items: res.projects });
        }
      } catch (err) {
        if (requestGuard.isCurrent(token, status)) {
          toast.error(
            err instanceof Error ? err.message : "Could not load Projects.",
          );
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, status) ? false : prev,
        );
      }
    },
    [requestGuard],
  );

  useEffect(() => {
    requestGuard.setActiveView(activeTab);
    void loadProjectsForTab(activeTab);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeTab, loadProjectsForTab, requestGuard]);

  async function handleCreate(input: {
    readonly name: string;
    readonly descriptionMarkdown: string;
  }) {
    await runWithViewRefresh(
      requestGuard,
      async () => {
        const client = createApiClient();
        await createProject(client, input);
        toast.success("Project created.");
      },
      loadProjectsForTab,
    );
  }

  async function handleToggleArchive(project: ProjectSummary) {
    const nextStatus: ProjectStatus =
      project.status === "active" ? "archived" : "active";
    setUpdatingId(project.id);
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          await updateProject(client, { id: project.id, status: nextStatus });
          toast.success(
            nextStatus === "archived"
              ? "Project archived."
              : "Project restored to Active.",
          );
        },
        loadProjectsForTab,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update Project.",
      );
    } finally {
      setUpdatingId((prev) => (prev === project.id ? null : prev));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Projects
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Group Documents, Highlights, and Evergreen Notes into focused
            research workspaces without moving them out of your Library.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadProjectsForTab(activeTab)}
            disabled={loading}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
          <Button type="button" size="sm" onClick={openCreateDialog}>
            <Plus className="size-4" aria-hidden="true" />
            <span>New Project</span>
          </Button>
        </div>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value === "active" || value === "archived") {
            requestGuard.setActiveView(value);
            setLoadedProjects((prev) => switchViewItems(prev, value));
            setActiveTab(value);
          }
        }}
      >
        <TabsList aria-label="Project status views">
          {PROJECT_TABS.map((tab) => (
            <TabsTab key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTab>
          ))}
        </TabsList>

        {PROJECT_TABS.map((tab) => {
          const tabProjects = selectViewItems(loadedProjects, tab.value);
          return (
            <TabsPanel key={tab.value} value={tab.value}>
              {tabProjects.length === 0 ? (
                <EmptyState
                  title={`No ${tab.label.toLowerCase()} Projects`}
                  description={
                    tab.value === "active"
                      ? "Create a Project to collect Documents, Highlights, and Evergreen Notes for an essay or study topic."
                      : "Archived Projects appear here while keeping all member items intact."
                  }
                  action={
                    tab.value === "active" ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={openCreateDialog}
                      >
                        <Plus className="size-4" aria-hidden="true" />
                        <span>New Project</span>
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <ul className="grid gap-4 sm:grid-cols-2">
                  {tabProjects.map((project) => (
                    <li key={project.id}>
                      <ProjectSummaryCard
                        project={project}
                        updating={updatingId === project.id}
                        resolveMediaUrl={resolveMediaUrl}
                        onToggleArchive={(target) =>
                          void handleToggleArchive(target)
                        }
                      />
                    </li>
                  ))}
                </ul>
              )}
            </TabsPanel>
          );
        })}
      </Tabs>

      <CreateProjectDialog
        key={String(createSessionId)}
        open={createOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            if (activeCreateSessionRef.current !== createSessionId) {
              return;
            }
            activeCreateSessionRef.current += 1;
          }
          setCreateOpen(nextOpen);
        }}
        onCreate={handleCreate}
      />
    </div>
  );
}
