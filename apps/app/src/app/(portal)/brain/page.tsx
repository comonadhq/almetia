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
  Textarea,
  toast,
} from "@almetia/ui";
import { BookText, Search, Sprout } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  createApiClient,
  listNotes,
  type NoteItem,
  searchBrain,
  type SearchHitItem,
  upsertNote,
} from "@/lib/api";

export default function SecondBrainPage() {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"evergreen" | "all">("evergreen");
  const [hits, setHits] = useState<readonly SearchHitItem[]>([]);
  const [searched, setSearched] = useState(false);
  const [notes, setNotes] = useState<readonly NoteItem[]>([]);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");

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

  async function handleSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (query.trim().length === 0) return;
    try {
      const client = createApiClient();
      const res = await searchBrain(client, { query: query.trim(), scope });
      setHits(res.hits);
      setSearched(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Search failed.");
    }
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

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Search
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Hybrid Postgres full-text and pgvector Reciprocal Rank Fusion over
          curated Evergreen knowledge and Notes.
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
                <Button type="submit">
                  <Search className="size-4" aria-hidden="true" />
                  <span>Search</span>
                </Button>
              </form>

              <Field>
                <FieldLabel>Search scope</FieldLabel>
                <SegmentedControl
                  value={scope}
                  onValueChange={(next) => {
                    if (next === "evergreen" || next === "all") {
                      setScope(next);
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
            </CardContent>
          </Card>

          {searched && hits.length === 0 ? (
            <EmptyState
              title="No matching passages"
              description="Try another query or widen scope to include unread Inbox and Later links."
            />
          ) : (
            <ul className="flex flex-col gap-3">
              {hits.map((hit) => (
                <li key={hit.chunkId}>
                  <Card>
                    <CardContent className="flex flex-col gap-2 pt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-foreground">
                          {hit.title ?? "Untitled passage"}
                        </p>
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
            <h2 className="text-sm font-semibold text-muted-foreground">
              Evergreen Notes ({notes.length})
            </h2>
            {notes.map((note) => (
              <Card key={note.id}>
                <CardContent className="pt-4">
                  <p className="text-sm font-medium text-foreground">
                    {note.title}
                  </p>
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
