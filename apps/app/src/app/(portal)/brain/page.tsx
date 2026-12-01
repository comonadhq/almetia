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
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  toast,
} from "@almetia/ui";
import { BookText, Search, Sprout } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  createApiClient,
  listNotes,
  listProjects,
  type NoteItem,
  type ProjectSummary,
  searchBrain,
  type SearchHitItem,
  upsertNote,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";

function buildSearchViewKey(
  trimmedQuery: string,
  scope: "evergreen" | "all",
  projectId: string,
): string {
  return `${trimmedQuery}::${scope}::${projectId}`;
}

export default function SecondBrainPage() {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"evergreen" | "all">("evergreen");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [activeSearchKey, setActiveSearchKey] = useState<string>("");
  const [loadedHits, setLoadedHits] = useState<
    ViewItems<string, SearchHitItem>
  >({ view: "", items: [] });
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [notes, setNotes] = useState<readonly NoteItem[]>([]);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");

  const [searchGuard] = useState(() => createLatestRequestGuard<string>(""));

  const loadNotes = useCallback(async () => {
    try {
      const client = createApiClient();
      const res = await listNotes(client);
      setNotes(res.notes);
    } catch {
      setNotes([]);
    }
  }, []);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  useEffect(() => {
    let active = true;
    async function loadFilterProjects() {
      try {
        const client = createApiClient();
        const res = await listProjects(client, { limit: 100 });
        if (active) {
          setProjects(res.projects);
        }
      } catch {
        if (active) {
          setProjects([]);
        }
      }
    }
    void loadFilterProjects();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      searchGuard.invalidate();
    };
  }, [searchGuard]);

  const executeSearch = useCallback(
    async (
      rawQuery: string,
      nextScope: "evergreen" | "all",
      nextProjectFilter: string,
    ) => {
      const trimmed = rawQuery.trim();
      const viewKey = buildSearchViewKey(trimmed, nextScope, nextProjectFilter);
      searchGuard.setActiveView(viewKey);
      setActiveSearchKey(viewKey);
      setLoadedHits((prev) => switchViewItems(prev, viewKey));

      if (trimmed.length === 0) {
        setSearching(false);
        setSearched(false);
        return;
      }

      const token = searchGuard.begin(viewKey);
      if (!searchGuard.isCurrent(token, viewKey)) {
        return;
      }

      setSearching(true);
      try {
        const client = createApiClient();
        const res = await searchBrain(client, {
          query: trimmed,
          scope: nextScope,
          ...(nextProjectFilter !== "all"
            ? { projectId: nextProjectFilter }
            : {}),
        });
        if (searchGuard.isCurrent(token, viewKey)) {
          setLoadedHits({ view: viewKey, items: res.hits });
          setSearched(true);
        }
      } catch (err) {
        if (searchGuard.isCurrent(token, viewKey)) {
          toast.error(err instanceof Error ? err.message : "Search failed.");
        }
      } finally {
        setSearching((prev) =>
          searchGuard.isCurrent(token, viewKey) ? false : prev,
        );
      }
    },
    [searchGuard],
  );

  async function handleSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await executeSearch(query, scope, projectFilter);
  }

  async function handleSaveNote(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = noteTitle.trim();
    if (title.length === 0) return;
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    try {
      const client = createApiClient();
      await upsertNote(client, {
        title,
        slug: slug.length > 0 ? slug : "note",
        bodyMarkdown: noteBody,
      });
      setNoteTitle("");
      setNoteBody("");
      toast.success("Evergreen Note saved.");
      await loadNotes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save note.");
    }
  }

  const hits = selectViewItems(loadedHits, activeSearchKey);
  const projectFilterItems = [
    { value: "all", label: "All Projects" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
    })),
  ];

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Search
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Hybrid Postgres full-text and pgvector Reciprocal Rank Fusion over
          curated Evergreen knowledge, Projects, and Notes.
        </p>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="flex flex-col gap-4">
          <Card>
            <CardContent className="flex flex-col gap-4 pt-5">
              <form
                onSubmit={(event) => void handleSearch(event)}
                className="flex flex-col gap-2 sm:flex-row sm:items-end"
              >
                <Field className="min-w-0 flex-1">
                  <FieldLabel>Search query</FieldLabel>
                  <Input
                    value={query}
                    onValueChange={setQuery}
                    placeholder="Search highlights, books, and evergreen notes..."
                  />
                </Field>
                <Button type="submit" disabled={searching}>
                  <Search className="size-4" aria-hidden="true" />
                  <span>{searching ? "Searching..." : "Search"}</span>
                </Button>
              </form>

              <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <Field>
                  <FieldLabel>Search scope</FieldLabel>
                  <SegmentedControl
                    value={scope}
                    onValueChange={(next) => {
                      if (next === "evergreen" || next === "all") {
                        setScope(next);
                        void executeSearch(query, next, projectFilter);
                      }
                    }}
                  >
                    <SegmentedControlIndicator />
                    <SegmentedControlItem value="evergreen">
                      <Sprout className="size-3.5" aria-hidden="true" />
                      <span>Evergreen Only</span>
                    </SegmentedControlItem>
                    <SegmentedControlItem value="all">
                      <span>Include Inbox &amp; Later</span>
                    </SegmentedControlItem>
                  </SegmentedControl>
                </Field>

                <Field className="sm:w-56">
                  <FieldLabel>Project filter</FieldLabel>
                  <Select
                    items={projectFilterItems}
                    value={projectFilter}
                    onValueChange={(next) => {
                      if (typeof next === "string") {
                        setProjectFilter(next);
                        void executeSearch(query, scope, next);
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
              </div>
            </CardContent>
          </Card>

          {searched && !searching && hits.length === 0 ? (
            <EmptyState
              title="No matching passages"
              description="Try another query, clear the Project filter, or widen scope to include unread Inbox and Later links."
            />
          ) : (
            <ul className="flex flex-col gap-3">
              {hits.map((hit) => (
                <li key={hit.chunkId}>
                  <Card>
                    <CardContent className="flex flex-col gap-2 pt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {hit.documentId !== null ? (
                          <Link
                            href={`/documents/${hit.documentId}`}
                            className="text-sm font-semibold text-foreground hover:underline"
                          >
                            {hit.title ?? "Untitled Document"}
                          </Link>
                        ) : hit.highlightId !== null ? (
                          <Link
                            href={`/highlights?edit=${encodeURIComponent(hit.highlightId)}`}
                            className="text-sm font-semibold text-foreground hover:underline"
                          >
                            {hit.title ?? "Standalone Highlight"}
                          </Link>
                        ) : hit.noteId !== null ? (
                          <Link
                            href={`/notes/${hit.noteId}`}
                            className="text-sm font-semibold text-foreground hover:underline"
                          >
                            {hit.title ?? "Evergreen Note"}
                          </Link>
                        ) : (
                          <p className="text-sm font-semibold text-foreground">
                            {hit.title ?? "Untitled passage"}
                          </p>
                        )}
                        <div className="flex gap-1">
                          {hit.sources.map((src) => (
                            <Badge key={src} variant="primary">
                              {src}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {hit.content}
                      </p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </section>

        <aside className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <BookText
                  className="size-4 text-evergreen"
                  aria-hidden="true"
                />
                <span>New Evergreen Note</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={(event) => void handleSaveNote(event)}
                className="flex flex-col gap-3"
              >
                <Field>
                  <FieldLabel>Note title</FieldLabel>
                  <Input
                    required
                    value={noteTitle}
                    onValueChange={setNoteTitle}
                    placeholder="Metis and Craft"
                  />
                </Field>
                <Field>
                  <FieldLabel>Note body</FieldLabel>
                  <Textarea
                    value={noteBody}
                    onValueChange={setNoteBody}
                    placeholder="Synthesize ideas in Markdown..."
                  />
                </Field>
                <Button type="submit" size="sm" variant="evergreen">
                  Save Evergreen Note
                </Button>
              </form>
            </CardContent>
          </Card>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-muted-foreground">
                Evergreen Notes ({notes.length})
              </h2>
              <Link
                href="/notes"
                className="text-xs font-medium text-foreground hover:underline"
              >
                Open Notes
              </Link>
            </div>
            {notes.map((note) => (
              <Card key={note.id}>
                <CardContent className="pt-4">
                  <Link
                    href={`/notes/${note.id}`}
                    className="text-sm font-medium text-foreground hover:underline"
                  >
                    {note.title}
                  </Link>
                  <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                    {note.bodyMarkdown}
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
