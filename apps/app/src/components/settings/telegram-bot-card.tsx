"use client";

import type {
  TelegramCreateLinkTokenResult,
  TelegramStatus,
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
  toast,
} from "@almetia/ui";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  RefreshCw,
  Send,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createApiClient,
  createTelegramLinkToken,
  fetchTelegramStatus,
  unlinkTelegramBot,
} from "@/lib/api";
import { notifyTelegramLinkChange } from "./telegram-link-sync";

type TelegramLoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: TelegramStatus }
  | { readonly kind: "error"; readonly message: string };

type TelegramBusyAction = "generate" | "unlink" | "refresh" | null;

const LINK_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function formatUtcDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${LINK_DATE_FORMATTER.format(date)} UTC`;
}

function formatTelegramHandle(status: TelegramStatus): string {
  if (status.link === null) return "Connected chat";
  if (status.link.telegramUsername !== null) {
    return `@${status.link.telegramUsername}`;
  }
  if (status.link.telegramFirstName !== null) {
    return status.link.telegramFirstName;
  }
  return "Private Telegram chat";
}

function TelegramStatusBadge({ status }: { readonly status: TelegramStatus }) {
  if (status.linked) {
    return <Badge variant="evergreen">Connected</Badge>;
  }
  if (status.botConfigured) {
    return <Badge variant="outline">Not linked</Badge>;
  }
  return <Badge variant="outline">Not configured</Badge>;
}

function TelegramLinkedSection({
  status,
  busyAction,
  onRefresh,
  onUnlink,
}: {
  readonly status: TelegramStatus;
  readonly busyAction: TelegramBusyAction;
  readonly onRefresh: () => void;
  readonly onUnlink: () => void;
}) {
  if (status.link === null) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-material-small border border-border bg-muted/30 p-3 text-sm">
        <p className="font-medium text-foreground">
          Linked to {formatTelegramHandle(status)}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Connected {formatUtcDate(status.link.linkedAt)}. Forward any private
          message or URL to{" "}
          {status.botUsername !== null ? (
            <code>@{status.botUsername}</code>
          ) : (
            "the Almetia bot"
          )}
          .
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busyAction !== null}
          onClick={onRefresh}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh status</span>
        </Button>

        <AlertDialog>
          <AlertDialogTrigger
            render={
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busyAction !== null}
              />
            }
          >
            <Unlink className="size-3.5" aria-hidden="true" />
            <span>Unlink Telegram</span>
          </AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Unlink Telegram bot?</AlertDialogTitle>
            <AlertDialogDescription>
              Forwarded messages from this Telegram chat will stop capturing
              into your Space until you generate a new link.
            </AlertDialogDescription>
            <div className="mt-4 flex justify-end gap-2">
              <AlertDialogClose
                render={<Button type="button" variant="outline" />}
              >
                Cancel
              </AlertDialogClose>
              <AlertDialogClose
                render={
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={busyAction !== null}
                    onClick={onUnlink}
                  />
                }
              >
                Confirm unlink
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}

function TelegramUnlinkedSection({
  botConfigured,
  busyAction,
  pendingLink,
  copied,
  onGenerate,
  onRefresh,
  onCopy,
}: {
  readonly botConfigured: boolean;
  readonly busyAction: TelegramBusyAction;
  readonly pendingLink: TelegramCreateLinkTokenResult | null;
  readonly copied: boolean;
  readonly onGenerate: () => void;
  readonly onRefresh: () => void;
  readonly onCopy: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {!botConfigured ? (
        <p className="text-sm text-muted-foreground">
          The shared Telegram bot is not configured on this server yet.
          Configure <code>TELEGRAM_BOT_USERNAME</code> and{" "}
          <code>TELEGRAM_WEBHOOK_SECRET</code> to enable linking.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busyAction !== null || !botConfigured}
          onClick={onGenerate}
        >
          <Send className="size-3.5" aria-hidden="true" />
          <span>
            {busyAction === "generate"
              ? "Generating link..."
              : "Generate Telegram link"}
          </span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busyAction !== null}
          onClick={onRefresh}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh status</span>
        </Button>
      </div>

      {pendingLink !== null ? (
        <div className="flex flex-col gap-2 rounded-material-small border border-border bg-muted/30 p-3 text-sm">
          <p className="font-medium text-foreground">
            Open this one-time link in Telegram within 10 minutes
          </p>
          <code className="break-all rounded bg-background px-2 py-1 text-xs text-foreground">
            {pendingLink.deepLinkUrl}
          </code>
          <p className="text-xs text-muted-foreground">
            Expires {pendingLink.expiresAt}. Click Start in{" "}
            <code>@{pendingLink.botUsername}</code>, then refresh status.
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              render={
                <a
                  href={pendingLink.deepLinkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Open in Telegram"
                />
              }
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              <span>Open in Telegram</span>
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={onCopy}>
              {copied ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              <span>{copied ? "Copied" : "Copy link"}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function TelegramBotCard() {
  const [loadState, setLoadState] = useState<TelegramLoadState>({
    kind: "loading",
  });
  const [pendingLink, setPendingLink] =
    useState<TelegramCreateLinkTokenResult | null>(null);
  const [busyAction, setBusyAction] = useState<TelegramBusyAction>(null);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);

  const loadStatus = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setBusyAction("refresh");
    } else {
      setLoadState({ kind: "loading" });
    }
    try {
      const data = await fetchTelegramStatus(createApiClient());
      if (!mountedRef.current) return;
      setLoadState({ kind: "ready", data });
      notifyTelegramLinkChange(data.linked);
      if (data.linked) {
        setPendingLink(null);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        err instanceof Error ? err.message : "Unable to load Telegram status.";
      if (isRefresh) {
        toast.error(message);
      } else {
        setLoadState({ kind: "error", message });
      }
    } finally {
      if (mountedRef.current && isRefresh) {
        setBusyAction(null);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus(false);
    return () => {
      mountedRef.current = false;
    };
  }, [loadStatus]);

  async function handleGenerateLink() {
    setBusyAction("generate");
    setCopied(false);
    try {
      const created = await createTelegramLinkToken(createApiClient());
      if (!mountedRef.current) return;
      setPendingLink(created);
      toast.success("Generated a 10-minute Telegram deep link.");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Unable to create Telegram link token.",
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handleCopyDeepLink() {
    if (pendingLink === null) return;
    try {
      await navigator.clipboard.writeText(pendingLink.deepLinkUrl);
      setCopied(true);
      toast.success("Copied Telegram link.");
    } catch {
      toast.error("Copy failed. Open or select the Telegram link manually.");
    }
  }

  async function handleUnlink() {
    setBusyAction("unlink");
    try {
      await unlinkTelegramBot(createApiClient());
      if (!mountedRef.current) return;
      setPendingLink(null);
      notifyTelegramLinkChange(false);
      toast.success("Telegram bot unlinked from this Space.");
      await loadStatus(true);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Unable to unlink Telegram bot.",
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  return (
    <Card id="telegram-bot" className="scroll-mt-20">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Send className="size-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle level={2}>Telegram Bot</CardTitle>
          </div>
          {loadState.kind === "ready" ? (
            <TelegramStatusBadge status={loadState.data} />
          ) : null}
        </div>
        <CardDescription>
          Link your Space to the shared Almetia Telegram bot once, then forward
          links into Inbox or passages as Standalone Highlights. Add{" "}
          <code>#project-alias</code> to route directly into a Project.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {loadState.kind === "loading" ? (
          <p className="text-sm text-muted-foreground">
            Loading Telegram bot status...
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
              onClick={() => void loadStatus(false)}
            >
              Retry
            </Button>
          </div>
        ) : loadState.data.linked ? (
          <TelegramLinkedSection
            status={loadState.data}
            busyAction={busyAction}
            onRefresh={() => void loadStatus(true)}
            onUnlink={() => void handleUnlink()}
          />
        ) : (
          <TelegramUnlinkedSection
            botConfigured={loadState.data.botConfigured}
            busyAction={busyAction}
            pendingLink={pendingLink}
            copied={copied}
            onGenerate={() => void handleGenerateLink()}
            onRefresh={() => void loadStatus(true)}
            onCopy={() => void handleCopyDeepLink()}
          />
        )}
      </CardContent>
    </Card>
  );
}
