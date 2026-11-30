"use client";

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
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  ArrowLeft,
  FolderKanban,
  Highlighter,
  Plus,
  Sparkles,
  Sprout,
  X,
} from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ReaderMarginIntelligence } from "@/components/ghostreader/reader-margin-intelligence";
import {
  addProjectItems,
  createApiClient,
  createHighlight,
  type DocumentDetailResponse,
  getDocumentDetail,
  listProjects,
  loadProjectDetail,
  type ProjectSummary,
  removeProjectItems,
  triageDocument,
  upgradeRecallCard,
} from "@/lib/api";
import { createLatestRequestGuard } from "@/lib/latest-request";

function DocumentProjectsCard({ documentId }: { readonly documentId: string }) {
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [assignedIds, setAssignedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [guard] = useState(() => createLatestRequestGuard<string>(documentId));

  const loadAssignments = useCallback(
    async (targetDocumentId: string) => {
      const token = guard.begin(targetDocumentId);
      if (!guard.isCurrent(token, targetDocumentId)) {
        return;
      }
      setLoading(true);
      try {
        const client = createApiClient();
        const res = await listProjects(client, { status: "active", limit: 50 });
        const inspected = res.projects.slice(0, 25);
        const details = await Promise.allSettled(
          inspected.map((project) => loadProjectDetail(client, project.id)),
        );
        if (!guard.isCurrent(token, targetDocumentId)) {
          return;
        }
        const nextAssigned = new Set<string>();
        for (const outcome of details) {
          if (outcome.status !== "fulfilled") continue;
          if (
            outcome.value.documents.some((doc) => doc.id === targetDocumentId)
          ) {
            nextAssigned.add(outcome.value.project.id);
          }
        }
        setProjects(res.projects);
        setAssignedIds(nextAssigned);
      } catch {
        if (guard.isCurrent(token, targetDocumentId)) {
          setProjects([]);
          setAssignedIds(new Set());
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
    void loadAssignments(documentId);
    return () => {
      guard.invalidate();
    };
  }, [documentId, guard, loadAssignments]);

  const assignedProjects = projects.filter((project) =>
    assignedIds.has(project.id),
  );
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
      await loadAssignments(documentId);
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
      await loadAssignments(documentId);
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

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <FolderKanban className="size-4 text-foreground" aria-hidden="true" />
          <span>Projects</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading Projects...</p>
        ) : projects.length === 0 ? (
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
                    <Link
                      href={`/projects/${project.id}`}
                      className="truncate text-xs font-medium text-foreground hover:underline"
                    >
                      {project.name}
                    </Link>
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
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default function DocumentReaderPage() {
  const params = useParams<{ id: string }>();
  const documentId = params.id;

  const [detail, setDetail] = useState<DocumentDetailResponse | null>(null);
  const [highlightText, setHighlightText] = useState("");
  const [highlightNote, setHighlightNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadDocument = useCallback(async () => {
    try {
      const client = createApiClient();
      const data = await getDocumentDetail(client, documentId);
      setDetail(data);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to load Document.",
      );
    }
  }, [documentId]);

  useEffect(() => {
    void loadDocument();
  }, [loadDocument]);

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

  async function handleAddHighlight(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail || highlightText.trim().length === 0) return;
    setSubmitting(true);
    try {
      const client = createApiClient();
      const res = await createHighlight(client, {
        documentId: detail.document.id,
        text: highlightText.trim(),
        ...(highlightNote.trim().length > 0
          ? { note: highlightNote.trim() }
          : {}),
        color: "amber",
      });
      setHighlightText("");
      setHighlightNote("");
      toast.success(
        res.recallCardCreated
          ? "Highlight saved and enrolled in Review."
          : "Highlight saved.",
      );
      await loadDocument();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save Highlight.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpgrade(highlightId: string, mode: "cloze" | "qa") {
    try {
      const client = createApiClient();
      const res = await upgradeRecallCard(client, { highlightId, mode });
      toast.success(
        `Created active ${res.card.mode} Recall Card: ${res.card.front.slice(0, 72)}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to upgrade card.",
      );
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
          <article className="min-w-0">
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

            <div className="mt-6 max-w-prose space-y-4 font-serif text-lg leading-relaxed text-foreground">
              {detail.snapshot ? (
                detail.snapshot.markdownContent
                  .split(/\n{2,}/)
                  .filter((block) => block.trim().length > 0)
                  .map((block) => (
                    <p key={block.slice(0, 48)} className="whitespace-pre-wrap">
                      {block}
                    </p>
                  ))
              ) : (
                <EmptyState
                  title="Snapshot pending"
                  description="Background caching archives a clean Markdown copy of this Document here. You can still capture Highlights on the right."
                />
              )}
            </div>
          </article>

          <aside className="flex flex-col gap-4">
            <DocumentProjectsCard documentId={detail.document.id} />

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Highlighter
                    className="size-4 text-foreground"
                    aria-hidden="true"
                  />
                  <span>Capture Highlight</span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={(event) => void handleAddHighlight(event)}
                  className="flex flex-col gap-3"
                >
                  <Field>
                    <FieldLabel>Highlight passage</FieldLabel>
                    <Textarea
                      required
                      value={highlightText}
                      onValueChange={setHighlightText}
                      placeholder="Paste or type a passage worth keeping..."
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Reflection note</FieldLabel>
                    <Input
                      value={highlightNote}
                      onValueChange={setHighlightNote}
                      placeholder="Optional reflection note"
                    />
                  </Field>
                  <Button type="submit" size="sm" disabled={submitting}>
                    {submitting ? "Saving..." : "Save Highlight"}
                  </Button>
                </form>
              </CardContent>
            </Card>

            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-muted-foreground">
                Highlights ({detail.highlights.length})
              </h2>
              {detail.highlights.map((hl) => (
                <Card key={hl.id}>
                  <CardContent className="flex flex-col gap-2.5 pt-4">
                    <blockquote className="rounded-material-small border-l-2 border-accent bg-highlight px-3 py-2 text-sm text-highlight-foreground">
                      {hl.text}
                    </blockquote>
                    {hl.note ? (
                      <p className="text-xs text-muted-foreground">{hl.note}</p>
                    ) : null}
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handleUpgrade(hl.id, "cloze")}
                      >
                        <Sparkles className="size-3" aria-hidden="true" />
                        <span>Make Cloze</span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleUpgrade(hl.id, "qa")}
                      >
                        <span>Make Q&amp;A</span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>

            <ReaderMarginIntelligence documentId={detail.document.id} />
          </aside>
        </div>
      ) : null}
    </div>
  );
}
