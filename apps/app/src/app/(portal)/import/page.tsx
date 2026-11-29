"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  Textarea,
} from "@almetia/ui";
import { BookMarked, BookOpen, Mail, Tablet, Upload } from "lucide-react";
import { useState } from "react";
import {
  createApiClient,
  importAppleBooks,
  importKindleClippings,
  importKobo,
  importNewsletter,
  importReadwise,
  type ImportSummaryResponse,
} from "@/lib/api";

interface ImportCallbacks {
  readonly onStart: () => void;
  readonly onDone: (summary: ImportSummaryResponse) => void;
  readonly onError: (message: string) => void;
  readonly onFinish: () => void;
  readonly busy: boolean;
}

function JsonSourceForm({
  title,
  description,
  placeholder,
  ariaLabel,
  submitLabel,
  onSubmitPayload,
  callbacks,
}: {
  readonly title: string;
  readonly description: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly submitLabel: string;
  readonly onSubmitPayload: (
    payload: unknown,
  ) => Promise<ImportSummaryResponse>;
  readonly callbacks: ImportCallbacks;
}) {
  const [text, setText] = useState("");

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const payload: unknown = JSON.parse(text);
      const result = await onSubmitPayload(payload);
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Source import failed",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <Textarea
            required
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={placeholder}
            aria-label={ariaLabel}
            className="min-h-48 font-mono text-xs"
          />
          <Button
            type="submit"
            disabled={callbacks.busy}
            className="self-start"
          >
            {callbacks.busy ? "Importing..." : submitLabel}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function NewsletterImportForm({
  callbacks,
}: {
  readonly callbacks: ImportCallbacks;
}) {
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      const result = await importNewsletter(client, {
        from: from.trim(),
        to: "inbox@inbox.almetia.com",
        subject: subject.trim(),
        html: body,
      });
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Newsletter import failed",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Newsletter Issue Import</CardTitle>
        <CardDescription>
          Forward newsletters to your Space address on{" "}
          <code>inbox.almetia.com</code> or paste an HTML issue below. Issues
          arrive in your Triage Inbox without auto-enrolling recall.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <Input
            required
            value={from}
            onChange={(event) => setFrom(event.target.value)}
            placeholder='Sender (for example: "Stratechery <ben@stratechery.com>")'
            aria-label="Newsletter sender"
          />
          <Input
            required
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            placeholder="Issue subject"
            aria-label="Newsletter subject"
          />
          <Textarea
            required
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder="Paste newsletter HTML or plain text..."
            aria-label="Newsletter content"
            className="min-h-40 font-mono text-xs"
          />
          <Button
            type="submit"
            disabled={callbacks.busy}
            className="self-start"
          >
            {callbacks.busy ? "Importing..." : "Import Newsletter"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export default function ImportSourcesPage() {
  const [readwiseFormat, setReadwiseFormat] = useState<
    "v2_json" | "csv" | "reader_v3"
  >("v2_json");
  const [readwiseText, setReadwiseText] = useState("");
  const [clippingsText, setClippingsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummaryResponse | null>(null);

  const callbacks: ImportCallbacks = {
    busy,
    onStart: () => {
      setBusy(true);
      setError(null);
      setSummary(null);
    },
    onDone: (result) => setSummary(result),
    onError: (message) => setError(message),
    onFinish: () => setBusy(false),
  };

  async function handleReadwiseSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      const payload: unknown =
        readwiseFormat === "csv" ? readwiseText : JSON.parse(readwiseText);
      const result = await importReadwise(client, {
        format: readwiseFormat,
        payload,
      });
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Readwise import failed",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  async function handleKindleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      const result = await importKindleClippings(client, clippingsText);
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Kindle import failed",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">
          Import Sources
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bring Readwise, Kindle, Apple Books, Kobo, and newsletters into
          Almetia. Re-importing is idempotent with zero duplicate Highlights.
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
            <span>Readwise</span>
          </TabsTab>
          <TabsTab value="kindle">
            <BookOpen className="size-3.5" />
            <span>Kindle</span>
          </TabsTab>
          <TabsTab value="apple-books">
            <BookMarked className="size-3.5" />
            <span>Apple Books</span>
          </TabsTab>
          <TabsTab value="kobo">
            <Tablet className="size-3.5" />
            <span>Kobo</span>
          </TabsTab>
          <TabsTab value="newsletter">
            <Mail className="size-3.5" />
            <span>Newsletter</span>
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

        <TabsPanel value="apple-books">
          <JsonSourceForm
            title="Apple Books Annotations JSON"
            description="Paste extracted Apple Books annotations JSON ({ annotations: [...] }) from macOS Books SQLite."
            placeholder='{"annotations":[{"assetId":"...","title":"...","selectedText":"..."}]}'
            ariaLabel="Apple Books annotations JSON"
            submitLabel="Import Apple Books"
            onSubmitPayload={(payload) =>
              importAppleBooks(createApiClient(), payload)
            }
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="kobo">
          <JsonSourceForm
            title="Kobo Reader Bookmarks JSON"
            description="Paste extracted Kobo bookmarks JSON ({ bookmarks: [...] }) from KoboReader.sqlite."
            placeholder='{"bookmarks":[{"volumeId":"...","title":"...","text":"..."}]}'
            ariaLabel="Kobo bookmarks JSON"
            submitLabel="Import Kobo"
            onSubmitPayload={(payload) =>
              importKobo(createApiClient(), payload)
            }
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="newsletter">
          <NewsletterImportForm callbacks={callbacks} />
        </TabsPanel>
      </Tabs>
    </div>
  );
}
