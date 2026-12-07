"use client";

import {
  type FeedImportOpmlResult,
  type FeedSubscriptionSummary,
  MAX_FEEDS_PER_SPACE,
  MAX_OPML_XML_BYTES,
} from "@almetia/schemas";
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
  EmptyState,
  Field,
  FieldDescription,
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
import { RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  createApiClient,
  fetchFeeds,
  importOpmlFeeds,
  listProjects,
  type ProjectSummary,
  pollFeedSubscription,
  subscribeFeed,
  unsubscribeFeedSubscription,
  uploadCaptureFile,
} from "@/lib/api";

const INBOX_ONLY_VALUE = "__inbox_only__";

interface SelectedOpmlFile {
  readonly filename: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly contentText: string;
}

function ProjectDestinationSelect({
  label,
  projects,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly projects: readonly ProjectSummary[];
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (next: string) => void;
}) {
  const items = [
    { value: INBOX_ONLY_VALUE, label: "Inbox only (no default Project)" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
    })),
  ];

  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Select
        items={items}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (typeof next === "string") {
            onChange(next);
          }
        }}
      >
        <SelectTrigger>
          <SelectValue placeholder="Inbox only" />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function SubscribeFeedCard({
  projects,
  atCap,
  onSubscribed,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly atCap: boolean;
  readonly onSubscribed: (feed: FeedSubscriptionSummary) => void;
}) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [projectChoice, setProjectChoice] = useState(INBOX_ONLY_VALUE);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = url.trim();
    if (trimmedUrl.length === 0) return;

    setSubmitting(true);
    try {
      const client = createApiClient();
      const result = await subscribeFeed(client, {
        url: trimmedUrl,
        ...(name.trim().length > 0 ? { name: name.trim() } : {}),
        defaultProjectId:
          projectChoice === INBOX_ONLY_VALUE ? null : projectChoice,
      });
      onSubscribed(result.feed);
      setUrl("");
      setName("");
      toast.success(
        `Subscribed to ${result.feed.name} (${String(result.poll.entriesIngested)} posts added to Inbox).`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not subscribe to feed.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>Subscribe to an RSS or Atom Feed</CardTitle>
        <CardDescription>
          Enter a feed URL or blog homepage. New posts arrive in Inbox once,
          with up to 10 recent entries backfilled on subscribe.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>Feed or website URL</FieldLabel>
            <Input
              required
              type="url"
              value={url}
              disabled={submitting || atCap}
              onValueChange={setUrl}
              placeholder="https://example.com/rss.xml"
            />
          </Field>
          <Field>
            <FieldLabel>Feed name (optional)</FieldLabel>
            <Input
              value={name}
              disabled={submitting || atCap}
              onValueChange={setName}
              placeholder="Leave blank to use the feed title"
            />
          </Field>
          <ProjectDestinationSelect
            label="Default Project (optional)"
            projects={projects}
            value={projectChoice}
            disabled={submitting || atCap}
            onChange={setProjectChoice}
          />
          <Button
            type="submit"
            disabled={submitting || atCap || url.trim().length === 0}
            className="self-start"
          >
            {submitting ? "Subscribing..." : "Subscribe to Feed"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function OpmlImportCard({
  projects,
  onImported,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly onImported: (result: FeedImportOpmlResult) => Promise<void>;
}) {
  const [opmlText, setOpmlText] = useState("");
  const [selectedFile, setSelectedFile] = useState<SelectedOpmlFile | null>(
    null,
  );
  const [projectChoice, setProjectChoice] = useState(INBOX_ONLY_VALUE);
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<FeedImportOpmlResult | null>(null);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    const contentText = await file.text();
    const byteSize = new TextEncoder().encode(contentText).byteLength;
    if (byteSize < 1) {
      toast.error("Selected OPML file is empty.");
      return;
    }
    if (byteSize > MAX_OPML_XML_BYTES) {
      toast.error("OPML file exceeds the 5 MB cap.");
      return;
    }
    setSelectedFile({
      filename: file.name || "feeds.opml",
      contentType: file.type || "text/xml",
      byteSize,
      contentText,
    });
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setImporting(true);
    setSummary(null);
    try {
      const client = createApiClient();
      const defaultProjectId =
        projectChoice === INBOX_ONLY_VALUE ? null : projectChoice;
      let result: FeedImportOpmlResult;
      if (selectedFile !== null) {
        const uploaded = await uploadCaptureFile(client, {
          provider: "opml",
          filename: selectedFile.filename,
          contentType: selectedFile.contentType,
          contentText: selectedFile.contentText,
        });
        result = await importOpmlFeeds(client, {
          uploadId: uploaded.upload.id,
          defaultProjectId,
        });
      } else {
        result = await importOpmlFeeds(client, {
          opmlXml: opmlText,
          defaultProjectId,
        });
      }
      setSummary(result);
      setOpmlText("");
      setSelectedFile(null);
      await onImported(result);
      toast.success(
        `Subscribed ${String(result.feedsSubscribed)} feeds (${String(result.pollJobsDispatched)} background polls queued).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OPML import failed.");
    } finally {
      setImporting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>Import OPML 2.0 Subscriptions</CardTitle>
        <CardDescription>
          Upload an OPML file or paste OPML XML to subscribe up to{" "}
          {String(MAX_FEEDS_PER_SPACE)} feeds. Each newly imported feed polls in
          the background with a 5-entry initial backfill cap.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>Upload OPML file</FieldLabel>
            <Input
              type="file"
              accept=".opml,.xml,application/xml,text/xml"
              disabled={importing}
              onChange={(event) => void handleFileChange(event)}
              className="h-auto py-1.5 file:mr-3 file:rounded-material-small file:border-0 file:bg-background file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground"
            />
            <FieldDescription>
              Up to 5 MB. Duplicate URLs and feeds past the 100-feed Space limit
              are skipped safely.
            </FieldDescription>
            {selectedFile !== null ? (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="outline">{selectedFile.filename}</Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={importing}
                  onClick={() => setSelectedFile(null)}
                >
                  Clear file
                </Button>
              </div>
            ) : null}
          </Field>
          <Field>
            <FieldLabel>OPML XML</FieldLabel>
            <Textarea
              required={selectedFile === null}
              value={opmlText}
              disabled={importing}
              onValueChange={setOpmlText}
              placeholder='<opml version="2.0"><body><outline type="rss" text="Blog" xmlUrl="https://example.com/rss.xml" /></body></opml>'
              className="min-h-32 font-mono text-xs"
            />
          </Field>
          <ProjectDestinationSelect
            label="Default Project for imported feeds (optional)"
            projects={projects}
            value={projectChoice}
            disabled={importing}
            onChange={setProjectChoice}
          />
          <Button
            type="submit"
            disabled={
              importing ||
              (selectedFile === null && opmlText.trim().length === 0)
            }
            className="self-start"
          >
            {importing ? "Importing OPML..." : "Import OPML"}
          </Button>
        </form>
        {summary !== null ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="evergreen">OPML Imported</Badge>
            <span>Subscribed: {summary.feedsSubscribed}</span>
            <span>Existing: {summary.feedsExisting}</span>
            <span>Cap skipped: {summary.feedsSkippedCap}</span>
            <span>Polls queued: {summary.pollJobsDispatched}</span>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function FeedSubscriptionsListCard({
  feeds,
  projectsById,
  loading,
  pollingId,
  unsubscribingId,
  onPoll,
  onUnsubscribe,
}: {
  readonly feeds: readonly FeedSubscriptionSummary[];
  readonly projectsById: ReadonlyMap<string, string>;
  readonly loading: boolean;
  readonly pollingId: string | null;
  readonly unsubscribingId: string | null;
  readonly onPoll: (feed: FeedSubscriptionSummary) => Promise<void>;
  readonly onUnsubscribe: (feed: FeedSubscriptionSummary) => Promise<void>;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle level={2}>Subscribed Feeds</CardTitle>
            <CardDescription>
              Feeds poll hourly with conditional HTTP headers so unchanged feeds
              skip cleanly.
            </CardDescription>
          </div>
          <Badge variant="outline">
            {String(feeds.length)} / {String(MAX_FEEDS_PER_SPACE)} feeds
          </Badge>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <p className="text-sm text-muted-foreground">
            Loading feed subscriptions...
          </p>
        ) : feeds.length === 0 ? (
          <EmptyState
            title="No feeds subscribed yet"
            description="Add an RSS or Atom URL above or import an OPML file to start receiving new posts in Inbox."
          />
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {feeds.map((feed) => {
              const projectName =
                feed.defaultProjectId !== null
                  ? projectsById.get(feed.defaultProjectId)
                  : undefined;
              const isBusy =
                pollingId === feed.id || unsubscribingId === feed.id;
              return (
                <li
                  key={feed.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">
                        {feed.name}
                      </span>
                      {projectName !== undefined ? (
                        <Badge variant="outline">{projectName}</Badge>
                      ) : null}
                      {feed.lastError !== null ? (
                        <Badge variant="destructive">Poll error</Badge>
                      ) : null}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      {feed.feedUrl}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void onPoll(feed)}
                    >
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      <span>
                        {pollingId === feed.id ? "Polling..." : "Poll now"}
                      </span>
                    </Button>
                    <AlertDialog>
                      <AlertDialogTrigger
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        <span>Unsubscribe</span>
                      </AlertDialogTrigger>
                      <AlertDialogBackdrop />
                      <AlertDialogContent>
                        <AlertDialogTitle>
                          Unsubscribe from {feed.name}?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          Almetia will stop polling this feed. Previously
                          imported Documents and Highlights stay in your Space.
                        </AlertDialogDescription>
                        <div className="flex justify-end gap-2">
                          <AlertDialogClose variant="outline">
                            Cancel
                          </AlertDialogClose>
                          <AlertDialogClose
                            variant="destructive"
                            value="confirm"
                            data-agent-confirm="Unsubscribes from this feed without deleting existing Documents"
                            onClick={() => void onUnsubscribe(feed)}
                          >
                            Confirm unsubscribe
                          </AlertDialogClose>
                        </div>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function FeedsPanel() {
  const [feeds, setFeeds] = useState<readonly FeedSubscriptionSummary[]>([]);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [pollingId, setPollingId] = useState<string | null>(null);
  const [unsubscribingId, setUnsubscribingId] = useState<string | null>(null);

  async function reloadFeeds() {
    const client = createApiClient();
    const res = await fetchFeeds(client);
    setFeeds(res.feeds);
  }

  useEffect(() => {
    let active = true;
    const client = createApiClient();
    Promise.all([
      fetchFeeds(client).catch(() => ({ feeds: [] })),
      listProjects(client).catch(() => ({ projects: [] })),
    ])
      .then(([feedsRes, projectsRes]) => {
        if (!active) return;
        setFeeds(feedsRes.feeds);
        setProjects(projectsRes.projects);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const projectsById = new Map(
    projects.map((project) => [project.id, project.name]),
  );

  async function handlePoll(feed: FeedSubscriptionSummary) {
    setPollingId(feed.id);
    try {
      const client = createApiClient();
      const res = await pollFeedSubscription(client, feed.id);
      if (res.poll.status === "not_modified") {
        toast.success(`${feed.name} is up to date (HTTP 304).`);
      } else if (res.poll.status === "error") {
        toast.error(res.poll.error ?? `Polling ${feed.name} failed.`);
      } else {
        toast.success(
          `Polled ${feed.name}: ${String(res.poll.entriesIngested)} new posts.`,
        );
      }
      await reloadFeeds();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Feed poll failed.");
    } finally {
      setPollingId(null);
    }
  }

  async function handleUnsubscribe(feed: FeedSubscriptionSummary) {
    setUnsubscribingId(feed.id);
    try {
      const client = createApiClient();
      await unsubscribeFeedSubscription(client, feed.id);
      setFeeds((prev) => prev.filter((item) => item.id !== feed.id));
      toast.success(`Unsubscribed from ${feed.name}.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not unsubscribe.",
      );
    } finally {
      setUnsubscribingId(null);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <SubscribeFeedCard
        projects={projects}
        atCap={feeds.length >= MAX_FEEDS_PER_SPACE}
        onSubscribed={(feed) => {
          setFeeds((prev) => [
            feed,
            ...prev.filter((item) => item.id !== feed.id),
          ]);
        }}
      />
      <OpmlImportCard
        projects={projects}
        onImported={async () => {
          await reloadFeeds();
        }}
      />
      <FeedSubscriptionsListCard
        feeds={feeds}
        projectsById={projectsById}
        loading={loading}
        pollingId={pollingId}
        unsubscribingId={unsubscribingId}
        onPoll={handlePoll}
        onUnsubscribe={handleUnsubscribe}
      />
    </div>
  );
}
