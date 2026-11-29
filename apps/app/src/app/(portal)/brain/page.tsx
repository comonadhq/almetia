"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  Textarea,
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
  const [error, setError] = useState<string | null>(null);

  const loadNotes = useCallback(async () => {
    try {
      const client = createApiClient();
      const res = await listNotes(client);
      setNotes(res.notes);
    } catch {
      // Notes list waits for API token on fresh local setup.
    }
  }, []);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  async function handleSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (query.trim().length === 0) return;
    setError(null);
    try {
      const client = createApiClient();
      const res = await searchBrain(client, { query: query.trim(), scope });
      setHits(res.hits);
      setSearched(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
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
    setError(null);
    try {
      const client = createApiClient();
      await upsertNote(client, {
        title,
        slug: slug.length > 0 ? slug : "note",
        bodyMarkdown: noteBody,
      });
      setNoteTitle("");
      setNoteBody("");
      await loadNotes();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save note");
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Second Brain</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Hybrid Postgres full-text and pgvector Reciprocal Rank Fusion over
          curated Evergreen knowledge and Notes.
        </p>
      </header>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="flex flex-col gap-4">
          <Card>
            <CardContent className="flex flex-col gap-3 pt-5">
              <form onSubmit={handleSearch} className="flex gap-2">
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search highlights, books, and evergreen notes..."
                  aria-label="Search second brain"
                  className="flex-1"
                />
                <Button type="submit">
                  <Search className="size-4" />
                  <span>Search</span>
                </Button>
              </form>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">Scope:</span>
                <Button
                  size="sm"
                  variant={scope === "evergreen" ? "evergreen" : "outline"}
                  onClick={() => setScope("evergreen")}
                >
                  <Sprout className="size-3" />
                  <span>Evergreen Only</span>
                </Button>
                <Button
                  size="sm"
                  variant={scope === "all" ? "secondary" : "outline"}
                  onClick={() => setScope("all")}
                >
                  <span>Include Inbox & Later</span>
                </Button>
              </div>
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
                        <p className="text-sm font-semibold">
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
                <BookText className="size-4 text-evergreen" />
                <span>New Evergreen Note</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSaveNote} className="flex flex-col gap-2.5">
                <Input
                  required
                  value={noteTitle}
                  onChange={(event) => setNoteTitle(event.target.value)}
                  placeholder="Note title (e.g. Metis & Craft)"
                  aria-label="Evergreen Note title"
                />
                <Textarea
                  value={noteBody}
                  onChange={(event) => setNoteBody(event.target.value)}
                  placeholder="Synthesize ideas in Markdown..."
                  aria-label="Evergreen Note Markdown"
                />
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
                  <p className="text-sm font-medium">{note.title}</p>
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
