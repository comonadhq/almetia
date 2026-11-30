"use client";

import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldLabel,
  Input,
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  BookMarked,
  BookOpen,
  Check,
  Copy,
  Mail,
  RefreshCw,
  Tablet,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  createApiClient,
  fetchSpaceMe,
  formatSpaceInboxAddress,
  type ImportSummaryResponse,
  importAppleBooks,
  importKindleClippings,
  importKobo,
  importNewsletter,
  importReadwise,
  rotateSpaceInboxSlug,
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
  fieldLabel,
  submitLabel,
  onSubmitPayload,
  callbacks,
}: {
  readonly title: string;
  readonly description: string;
  readonly placeholder: string;
  readonly fieldLabel: string;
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
        err instanceof Error ? err.message : "Source import failed.",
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
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>{fieldLabel}</FieldLabel>
            <Textarea
              required
              value={text}
              onValueChange={setText}
              placeholder={placeholder}
              className="min-h-48 font-mono text-xs"
            />
          </Field>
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

function SpaceInboxAddressBox({
  inboxAddress,
  loading,
  rotating,
  onRotate,
}: {
  readonly inboxAddress: string | null;
  readonly loading: boolean;
  readonly rotating: boolean;
  readonly onRotate: () => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    if (!inboxAddress) return;
    try {
      await navigator.clipboard.writeText(inboxAddress);
      setCopied(true);
      toast.success("Inbox address copied.");
    } catch {
      setCopied(false);
      toast.error("Could not copy inbox address.");
    }
  }

  return (
    <div className="mb-5 flex flex-col gap-3 rounded-material-base border border-border bg-background-subtle px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Your personal newsletter inbox
          </p>
          <p className="mt-1 truncate font-mono text-sm text-foreground">
            {inboxAddress ??
              (loading
                ? "Loading your Space address..."
                : "Sign in to load your inbox.almetia.com address")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!inboxAddress || rotating}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <>
                <Check className="size-3.5" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="size-3.5" aria-hidden="true" />
                <span>Copy address</span>
              </>
            )}
          </Button>
          <AlertDialog>
            <AlertDialogTrigger
              variant="ghost"
              size="sm"
              disabled={!inboxAddress || rotating}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Rotate address</span>
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Rotate inbox address?</AlertDialogTitle>
              <AlertDialogDescription>
                Rotating replaces your current newsletter address immediately so
                senders using the old address stop reaching your Inbox.
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
                <AlertDialogClose
                  variant="destructive"
                  value="confirm"
                  data-agent-confirm="Rotates the personal newsletter inbox address immediately"
                  disabled={rotating}
                  onClick={() => {
                    void onRotate();
                    setCopied(false);
                  }}
                >
                  {rotating ? "Rotating..." : "Replace address"}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </div>
  );
}

function NewsletterImportForm({
  callbacks,
}: {
  readonly callbacks: ImportCallbacks;
}) {
  const [inboxAddress, setInboxAddress] = useState<string | null>(null);
  const [loadingAddress, setLoadingAddress] = useState(true);
  const [rotatingAddress, setRotatingAddress] = useState(false);
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  useEffect(() => {
    let active = true;
    const client = createApiClient();
    fetchSpaceMe(client)
      .then((space) => {
        if (active) {
          setInboxAddress(formatSpaceInboxAddress(space.inboxSlug));
        }
      })
      .catch(() => {
        if (active) {
          setInboxAddress(null);
        }
      })
      .finally(() => {
        if (active) {
          setLoadingAddress(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleRotateAddress() {
    setRotatingAddress(true);
    try {
      const rotated = await rotateSpaceInboxSlug(createApiClient());
      setInboxAddress(formatSpaceInboxAddress(rotated.inboxSlug));
      toast.success("Newsletter inbox address rotated.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not rotate inbox address.",
      );
    } finally {
      setRotatingAddress(false);
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      const result = await importNewsletter(client, {
        from: from.trim(),
        to: inboxAddress ?? "inbox@inbox.almetia.com",
        subject: subject.trim(),
        html: body,
      });
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Newsletter import failed.",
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
          Subscribe with or forward newsletters to your personal{" "}
          <code>inbox.almetia.com</code> address, or paste an HTML issue below.
          Issues arrive in your Inbox without auto-enrolling recall.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <SpaceInboxAddressBox
          inboxAddress={inboxAddress}
          loading={loadingAddress}
          rotating={rotatingAddress}
          onRotate={handleRotateAddress}
        />
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>Newsletter sender</FieldLabel>
            <Input
              required
              value={from}
              onValueChange={setFrom}
              placeholder="Stratechery <ben@stratechery.com>"
            />
          </Field>
          <Field>
            <FieldLabel>Newsletter subject</FieldLabel>
            <Input
              required
              value={subject}
              onValueChange={setSubject}
              placeholder="Issue subject"
            />
          </Field>
          <Field>
            <FieldLabel>Newsletter content</FieldLabel>
            <Textarea
              required
              value={body}
              onValueChange={setBody}
              placeholder="Paste newsletter HTML or plain text..."
              className="min-h-40 font-mono text-xs"
            />
          </Field>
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
  const [summary, setSummary] = useState<ImportSummaryResponse | null>(null);

  const callbacks: ImportCallbacks = {
    busy,
    onStart: () => {
      setBusy(true);
      setSummary(null);
    },
    onDone: (result) => {
      setSummary(result);
      toast.success(
        `Imported ${result.documentsCreated} Documents and ${result.highlightsCreated} Highlights.`,
      );
    },
    onError: (message) => toast.error(message),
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
        err instanceof Error ? err.message : "Readwise import failed.",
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
        err instanceof Error ? err.message : "Kindle import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Import
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bring Readwise, Kindle, Apple Books, Kobo, and newsletters into
          Almetia. Re-importing is idempotent with zero duplicate Highlights.
        </p>
      </header>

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
        <TabsList aria-label="Import source tabs">
          <TabsTab value="readwise">
            <Upload className="size-3.5" aria-hidden="true" />
            <span>Readwise</span>
          </TabsTab>
          <TabsTab value="kindle">
            <BookOpen className="size-3.5" aria-hidden="true" />
            <span>Kindle</span>
          </TabsTab>
          <TabsTab value="apple-books">
            <BookMarked className="size-3.5" aria-hidden="true" />
            <span>Apple Books</span>
          </TabsTab>
          <TabsTab value="kobo">
            <Tablet className="size-3.5" aria-hidden="true" />
            <span>Kobo</span>
          </TabsTab>
          <TabsTab value="newsletter">
            <Mail className="size-3.5" aria-hidden="true" />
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
                onSubmit={(event) => void handleReadwiseSubmit(event)}
                className="flex flex-col gap-3"
              >
                <Field>
                  <FieldLabel>Export format</FieldLabel>
                  <SegmentedControl
                    value={readwiseFormat}
                    onValueChange={(next) => {
                      if (
                        next === "v2_json" ||
                        next === "csv" ||
                        next === "reader_v3"
                      ) {
                        setReadwiseFormat(next);
                      }
                    }}
                  >
                    <SegmentedControlIndicator />
                    <SegmentedControlItem value="v2_json">
                      v2 JSON
                    </SegmentedControlItem>
                    <SegmentedControlItem value="csv">CSV</SegmentedControlItem>
                    <SegmentedControlItem value="reader_v3">
                      Reader v3
                    </SegmentedControlItem>
                  </SegmentedControl>
                </Field>
                <Field>
                  <FieldLabel>Readwise export payload</FieldLabel>
                  <Textarea
                    required
                    value={readwiseText}
                    onValueChange={setReadwiseText}
                    placeholder="Paste Readwise JSON or CSV..."
                    className="min-h-48 font-mono text-xs"
                  />
                </Field>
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
                onSubmit={(event) => void handleKindleSubmit(event)}
                className="flex flex-col gap-3"
              >
                <Field>
                  <FieldLabel>Kindle My Clippings text</FieldLabel>
                  <Textarea
                    required
                    value={clippingsText}
                    onValueChange={setClippingsText}
                    placeholder="Paste My Clippings.txt contents..."
                    className="min-h-48 font-mono text-xs"
                  />
                </Field>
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
            fieldLabel="Apple Books annotations JSON"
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
            fieldLabel="Kobo bookmarks JSON"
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
