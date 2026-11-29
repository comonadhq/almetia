"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  Textarea,
} from "@almetia/ui";
import { BookOpen, Upload } from "lucide-react";
import { useState } from "react";
import {
  createApiClient,
  importKindleClippings,
  importReadwise,
  type ImportSummaryResponse,
} from "@/lib/api";

export default function ImportSourcesPage() {
  const [readwiseFormat, setReadwiseFormat] = useState<
    "v2_json" | "csv" | "reader_v3"
  >("v2_json");
  const [readwiseText, setReadwiseText] = useState("");
  const [clippingsText, setClippingsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummaryResponse | null>(null);

  async function handleReadwiseSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const client = createApiClient();
      const payload: unknown =
        readwiseFormat === "csv" ? readwiseText : JSON.parse(readwiseText);
      const result = await importReadwise(client, {
        format: readwiseFormat,
        payload,
      });
      setSummary(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Readwise import failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleKindleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const client = createApiClient();
      const result = await importKindleClippings(client, clippingsText);
      setSummary(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kindle import failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">
          Import Sources
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bring your existing Readwise archive and Kindle{" "}
          <code>My Clippings.txt</code> into Almetia. Re-importing is idempotent
          with zero duplicate Highlights.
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

      {summary ? (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-3 pt-5 text-sm">
            <Badge variant="evergreen">Import Complete</Badge>
            <span>Documents created: {summary.documentsCreated}</span>
            <span>Documents matched: {summary.documentsMatched}</span>
            <span>Highlights created: {summary.highlightsCreated}</span>
            <span>Duplicates skipped: {summary.highlightsSkipped}</span>
            <span>Recall Cards enrolled: {summary.recallCardsCreated}</span>
          </CardContent>
        </Card>
      ) : null}

      <Tabs defaultValue="readwise">
        <TabsList>
          <TabsTab value="readwise">
            <Upload className="size-3.5" />
            <span>Readwise Export</span>
          </TabsTab>
          <TabsTab value="kindle">
            <BookOpen className="size-3.5" />
            <span>Kindle My Clippings.txt</span>
          </TabsTab>
        </TabsList>

        <TabsPanel value="readwise">
          <Card>
            <CardHeader>
              <CardTitle>Readwise v2 JSON, CSV, or Reader v3 JSON</CardTitle>
              <CardDescription>
                Paste your exported Readwise payload below.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={handleReadwiseSubmit}
                className="flex flex-col gap-3"
              >
                <div className="flex flex-wrap gap-2">
                  {(["v2_json", "csv", "reader_v3"] as const).map((fmt) => (
                    <Button
                      key={fmt}
                      type="button"
                      size="sm"
                      variant={readwiseFormat === fmt ? "default" : "outline"}
                      onClick={() => setReadwiseFormat(fmt)}
                    >
                      {fmt}
                    </Button>
                  ))}
                </div>
                <Textarea
                  required
                  value={readwiseText}
                  onChange={(event) => setReadwiseText(event.target.value)}
                  placeholder="Paste Readwise JSON or CSV..."
                  aria-label="Readwise export payload"
                  className="min-h-48 font-mono text-xs"
                />
                <Button type="submit" disabled={busy} className="self-start">
                  {busy ? "Importing..." : "Import Readwise Archive"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>

        <TabsPanel value="kindle">
          <Card>
            <CardHeader>
              <CardTitle>Kindle USB My Clippings.txt</CardTitle>
              <CardDescription>
                Paste contents of{" "}
                <code>/Volumes/Kindle/documents/My Clippings.txt</code>.
                Overlapping highlights are automatically collapsed and notes
                stay attached.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={handleKindleSubmit}
                className="flex flex-col gap-3"
              >
                <Textarea
                  required
                  value={clippingsText}
                  onChange={(event) => setClippingsText(event.target.value)}
                  placeholder="Paste My Clippings.txt contents..."
                  aria-label="Kindle My Clippings text"
                  className="min-h-48 font-mono text-xs"
                />
                <Button type="submit" disabled={busy} className="self-start">
                  {busy ? "Importing..." : "Import Kindle Clippings"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>
      </Tabs>
    </div>
  );
}
