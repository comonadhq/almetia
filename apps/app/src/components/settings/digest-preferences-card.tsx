"use client";

import {
  DEFAULT_DIGEST_SETTINGS,
  type DigestCadence,
  type DigestChannel,
  type DigestPreviewResult,
  type DigestSettings,
  isValidIanaTimeZone,
  MAX_DIGEST_ITEMS,
  MIN_DIGEST_ITEMS,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  MarkdownContent,
  PassageContent,
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Switch,
  SwitchThumb,
  toast,
} from "@almetia/ui";
import { AlertCircle, Eye, Mail, Save, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createApiClient,
  fetchSpaceMe,
  fetchTelegramStatus,
  listProjects,
  previewDigest,
  type ProjectSummary,
  sendTestDigest,
  updateSpaceSettings,
} from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { subscribeTelegramLinkChange } from "./telegram-link-sync";

const ALL_PROJECTS_SENTINEL = "__all__";

const WEEKDAY_OPTIONS: readonly {
  readonly value: string;
  readonly label: string;
}[] = [
  { value: "0", label: "Sunday" },
  { value: "1", label: "Monday" },
  { value: "2", label: "Tuesday" },
  { value: "3", label: "Wednesday" },
  { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" },
  { value: "6", label: "Saturday" },
];

const HOUR_OPTIONS: readonly {
  readonly value: string;
  readonly label: string;
}[] = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  label: `${String(hour).padStart(2, "0")}:00`,
}));

type DigestLoadState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly projects: readonly ProjectSummary[];
      readonly telegramLinked: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

type BusyAction = "save" | "preview" | "test_email" | "test_telegram" | null;

function DigestScheduleSection({
  draft,
  projects,
  disabled,
  onChange,
}: {
  readonly draft: DigestSettings;
  readonly projects: readonly ProjectSummary[];
  readonly disabled: boolean;
  readonly onChange: (next: DigestSettings) => void;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Select
        value={draft.cadence}
        disabled={disabled}
        onValueChange={(value) => {
          const nextCadence: DigestCadence =
            value === "weekly" ? "weekly" : "daily";
          onChange({ ...draft, cadence: nextCadence });
        }}
      >
        <SelectLabel>Cadence</SelectLabel>
        <SelectTrigger>
          <SelectValue placeholder="Choose cadence" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="daily">Daily</SelectItem>
          <SelectItem value="weekly">Weekly</SelectItem>
        </SelectContent>
      </Select>

      <Select
        value={String(draft.localSendHour)}
        disabled={disabled}
        onValueChange={(value) => {
          if (value === null) return;
          const parsed = Number.parseInt(value, 10);
          if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 23) {
            onChange({ ...draft, localSendHour: parsed });
          }
        }}
      >
        <SelectLabel>Local delivery hour</SelectLabel>
        <SelectTrigger>
          <SelectValue placeholder="Select hour" />
        </SelectTrigger>
        <SelectContent>
          {HOUR_OPTIONS.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {draft.cadence === "weekly" ? (
        <Select
          value={String(draft.weeklyDay)}
          disabled={disabled}
          onValueChange={(value) => {
            if (value === null) return;
            const parsed = Number.parseInt(value, 10);
            if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 6) {
              onChange({ ...draft, weeklyDay: parsed });
            }
          }}
        >
          <SelectLabel>Weekly delivery day</SelectLabel>
          <SelectTrigger>
            <SelectValue placeholder="Select day" />
          </SelectTrigger>
          <SelectContent>
            {WEEKDAY_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      <Field>
        <FieldLabel htmlFor="digest-timezone">IANA Timezone</FieldLabel>
        <Input
          id="digest-timezone"
          type="text"
          value={draft.timezone}
          disabled={disabled}
          placeholder="America/New_York"
          onChange={(event) =>
            onChange({ ...draft, timezone: event.target.value })
          }
        />
        <FieldDescription>
          Examples: <code>UTC</code>, <code>America/New_York</code>,{" "}
          <code>Europe/Berlin</code>.
        </FieldDescription>
      </Field>

      <Field>
        <FieldLabel htmlFor="digest-max-items">
          Items per digest ({String(MIN_DIGEST_ITEMS)}–
          {String(MAX_DIGEST_ITEMS)})
        </FieldLabel>
        <Input
          id="digest-max-items"
          type="number"
          min={MIN_DIGEST_ITEMS}
          max={MAX_DIGEST_ITEMS}
          value={String(draft.maxItems)}
          disabled={disabled}
          onChange={(event) => {
            const parsed = Number.parseInt(event.target.value, 10);
            if (Number.isInteger(parsed)) {
              const clamped = Math.min(
                MAX_DIGEST_ITEMS,
                Math.max(MIN_DIGEST_ITEMS, parsed),
              );
              onChange({ ...draft, maxItems: clamped });
            }
          }}
        />
      </Field>

      <Select
        value={draft.projectId ?? ALL_PROJECTS_SENTINEL}
        disabled={disabled}
        onValueChange={(value) =>
          onChange({
            ...draft,
            projectId:
              value === null || value === ALL_PROJECTS_SENTINEL ? null : value,
          })
        }
      >
        <SelectLabel>Project filter</SelectLabel>
        <SelectTrigger>
          <SelectValue placeholder="All active learning items" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_PROJECTS_SENTINEL}>
            All active learning items
          </SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function DigestChannelsSection({
  draft,
  telegramLinked,
  disabled,
  onChange,
}: {
  readonly draft: DigestSettings;
  readonly telegramLinked: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: DigestSettings) => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-material-small border border-border bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-foreground">Email digest</p>
          <p className="text-xs text-muted-foreground">
            Delivered to your account email address via Resend.
          </p>
        </div>
        <Switch
          aria-label="Enable email digest delivery"
          checked={draft.channels.email}
          disabled={disabled}
          onCheckedChange={(checked) =>
            onChange({
              ...draft,
              channels: { ...draft.channels, email: checked },
            })
          }
        >
          <SwitchThumb />
        </Switch>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
        <div>
          <p className="text-sm font-medium text-foreground">Telegram digest</p>
          <p className="text-xs text-muted-foreground">
            {telegramLinked
              ? "Delivered to your linked private Telegram chat."
              : "Link your Telegram bot below to receive Telegram digests."}
          </p>
        </div>
        <Switch
          aria-label="Enable Telegram digest delivery"
          checked={draft.channels.telegram}
          disabled={disabled || !telegramLinked}
          onCheckedChange={(checked) =>
            onChange({
              ...draft,
              channels: { ...draft.channels, telegram: checked },
            })
          }
        >
          <SwitchThumb />
        </Switch>
      </div>
    </div>
  );
}

function DigestPreviewPanel({
  preview,
}: {
  readonly preview: DigestPreviewResult;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia(
    preview.items.flatMap((item) => [item.text, item.note]),
  );
  return (
    <div className="flex flex-col gap-3 rounded-material-small border border-border bg-muted/30 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">{preview.subject}</p>
        <Badge variant="outline">
          {String(preview.items.length)}{" "}
          {preview.items.length === 1 ? "item" : "items"}
        </Badge>
      </div>
      {preview.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No eligible enrolled Highlights or Evergreen Notes match these
          settings yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {preview.items.map((item) => (
            <li
              key={item.subjectKey}
              className="rounded-material-small border border-border bg-background p-2.5"
            >
              <p className="text-xs font-medium text-muted-foreground">
                {item.title ??
                  (item.kind === "note" ? "Evergreen Note" : "Highlight")}
                {item.author !== null ? ` — ${item.author}` : ""}
              </p>
              {item.kind === "note" ? (
                <MarkdownContent
                  content={item.text}
                  variant="compact"
                  resolveMediaUrl={resolveMediaUrl}
                  className="mt-1 text-sm text-foreground"
                />
              ) : (
                <>
                  <p className="mt-1 text-sm text-foreground">
                    <PassageContent text={item.text} />
                  </p>
                  {item.note !== null && item.note.trim().length > 0 ? (
                    <MarkdownContent
                      content={item.note}
                      variant="compact"
                      resolveMediaUrl={resolveMediaUrl}
                      className="mt-1 text-xs text-muted-foreground"
                    />
                  ) : null}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DigestActionsBar({
  busyAction,
  telegramLinked,
  onSave,
  onPreview,
  onSendTest,
}: {
  readonly busyAction: BusyAction;
  readonly telegramLinked: boolean;
  readonly onSave: () => void;
  readonly onPreview: () => void;
  readonly onSendTest: (channel: DigestChannel) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        disabled={busyAction !== null}
        onClick={onSave}
      >
        <Save className="size-3.5" aria-hidden="true" />
        <span>
          {busyAction === "save" ? "Saving..." : "Save digest preferences"}
        </span>
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busyAction !== null}
        onClick={onPreview}
      >
        <Eye className="size-3.5" aria-hidden="true" />
        <span>
          {busyAction === "preview" ? "Loading preview..." : "Preview digest"}
        </span>
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busyAction !== null}
        onClick={() => onSendTest("email")}
      >
        <Mail className="size-3.5" aria-hidden="true" />
        <span>
          {busyAction === "test_email" ? "Sending email..." : "Send test email"}
        </span>
      </Button>
      {telegramLinked ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busyAction !== null}
          onClick={() => onSendTest("telegram")}
        >
          <Send className="size-3.5" aria-hidden="true" />
          <span>
            {busyAction === "test_telegram"
              ? "Sending Telegram..."
              : "Send test Telegram"}
          </span>
        </Button>
      ) : null}
    </div>
  );
}

function DigestReadyBody({
  draft,
  projects,
  telegramLinked,
  busyAction,
  preview,
  onChange,
  onSave,
  onPreview,
  onSendTest,
}: {
  readonly draft: DigestSettings;
  readonly projects: readonly ProjectSummary[];
  readonly telegramLinked: boolean;
  readonly busyAction: BusyAction;
  readonly preview: DigestPreviewResult | null;
  readonly onChange: (next: DigestSettings) => void;
  readonly onSave: () => void;
  readonly onPreview: () => void;
  readonly onSendTest: (channel: DigestChannel) => void;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-material-small border border-border bg-muted/20 p-3">
        <div>
          <p className="text-sm font-medium text-foreground">
            Enable scheduled study digests
          </p>
          <p className="text-xs text-muted-foreground">
            Turn digests on or off without losing your cadence or filters.
          </p>
        </div>
        <Switch
          aria-label="Enable scheduled study digests"
          checked={draft.enabled}
          disabled={busyAction !== null}
          onCheckedChange={(checked) =>
            onChange({ ...draft, enabled: checked })
          }
        >
          <SwitchThumb />
        </Switch>
      </div>

      <DigestScheduleSection
        draft={draft}
        projects={projects}
        disabled={busyAction !== null}
        onChange={onChange}
      />

      <DigestChannelsSection
        draft={draft}
        telegramLinked={telegramLinked}
        disabled={busyAction !== null}
        onChange={onChange}
      />

      <DigestActionsBar
        busyAction={busyAction}
        telegramLinked={telegramLinked}
        onSave={onSave}
        onPreview={onPreview}
        onSendTest={onSendTest}
      />

      {preview !== null ? <DigestPreviewPanel preview={preview} /> : null}
    </>
  );
}

export function DigestPreferencesCard() {
  const [loadState, setLoadState] = useState<DigestLoadState>({
    kind: "loading",
  });
  const [draft, setDraft] = useState<DigestSettings>(DEFAULT_DIGEST_SETTINGS);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [preview, setPreview] = useState<DigestPreviewResult | null>(null);
  const mountedRef = useRef(true);
  const latestTelegramLinkedRef = useRef<boolean | null>(null);

  const loadData = useCallback(async () => {
    latestTelegramLinkedRef.current = null;
    setLoadState({ kind: "loading" });
    try {
      const client = createApiClient();
      const [spaceMe, projectList, telegramStatus] = await Promise.all([
        fetchSpaceMe(client),
        listProjects(client, { status: "active", limit: 100 }),
        fetchTelegramStatus(client).catch(() => ({
          linked: false,
          botConfigured: false,
          botUsername: null,
          link: null,
        })),
      ]);
      if (!mountedRef.current) return;
      setDraft(spaceMe.settings?.digest ?? DEFAULT_DIGEST_SETTINGS);
      setLoadState({
        kind: "ready",
        projects: projectList.projects,
        telegramLinked:
          latestTelegramLinkedRef.current ?? telegramStatus.linked,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadState({
        kind: "error",
        message:
          err instanceof Error
            ? err.message
            : "Unable to load study digest preferences.",
      });
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeTelegramLinkChange((linked) => {
      if (!mountedRef.current) return;
      latestTelegramLinkedRef.current = linked;
      setLoadState((prev) =>
        prev.kind === "ready" ? { ...prev, telegramLinked: linked } : prev,
      );
    });
    void loadData();
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [loadData]);

  async function handleSave() {
    const trimmedTz = draft.timezone.trim();
    if (!isValidIanaTimeZone(trimmedTz)) {
      toast.error(
        "Enter a valid IANA timezone such as UTC or America/New_York.",
      );
      return;
    }
    setBusyAction("save");
    try {
      const updated = await updateSpaceSettings(createApiClient(), {
        digest: {
          enabled: draft.enabled,
          cadence: draft.cadence,
          localSendHour: draft.localSendHour,
          weeklyDay: draft.weeklyDay,
          timezone: trimmedTz,
          maxItems: draft.maxItems,
          projectId: draft.projectId,
          channels: {
            email: draft.channels.email,
            telegram: draft.channels.telegram,
          },
        },
      });
      if (!mountedRef.current) return;
      setDraft(updated.settings.digest);
      toast.success("Study digest preferences saved.");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Unable to save study digest preferences.",
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handlePreview() {
    setBusyAction("preview");
    try {
      const nextPreview = await previewDigest(createApiClient(), {
        maxItems: draft.maxItems,
        projectId: draft.projectId,
      });
      if (!mountedRef.current) return;
      setPreview(nextPreview);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Unable to preview digest.",
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handleSendTest(channel: DigestChannel) {
    setBusyAction(channel === "email" ? "test_email" : "test_telegram");
    try {
      const res = await sendTestDigest(createApiClient(), {
        channel,
        maxItems: draft.maxItems,
        projectId: draft.projectId,
      });
      if (!mountedRef.current) return;
      if (res.status === "sent") {
        toast.success(
          `Sent test ${channel} digest (${String(res.itemCount)} items).`,
        );
      } else {
        toast.info(
          `Test ${channel} digest skipped: ${res.reason ?? "no items"}.`,
        );
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : `Unable to send test ${channel} digest.`,
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  return (
    <Card id="study-digests" className="scroll-mt-20">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Mail className="size-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle level={2}>Study Digests</CardTitle>
          </div>
          <Badge variant={draft.enabled ? "evergreen" : "outline"}>
            {draft.enabled ? "Enabled" : "Paused"}
          </Badge>
        </div>
        <CardDescription>
          Receive a passive daily or weekly revisit of active enrolled
          Highlights and Evergreen Notes. Digests record exposure only and never
          alter your FSRS schedule or daily Rediscover queue.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {loadState.kind === "loading" ? (
          <p className="text-sm text-muted-foreground">
            Loading study digest preferences...
          </p>
        ) : loadState.kind === "error" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-material-small border border-destructive/30 bg-destructive/5 p-3 text-sm">
            <div className="flex items-center gap-2 text-destructive">
              <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
              <span>{loadState.message}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadData()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <DigestReadyBody
            draft={draft}
            projects={loadState.projects}
            telegramLinked={loadState.telegramLinked}
            busyAction={busyAction}
            preview={preview}
            onChange={setDraft}
            onSave={() => void handleSave()}
            onPreview={() => void handlePreview()}
            onSendTest={(channel) => void handleSendTest(channel)}
          />
        )}
      </CardContent>
    </Card>
  );
}
