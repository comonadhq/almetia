"use client";

import type { AgentRequest, ResolveAgentRequestInput } from "@almetia/schemas";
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
} from "@almetia/ui";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  createApiClient,
  listAgentRequests,
  resolveAgentRequest,
} from "@/lib/api";
import type { PassageHref } from "@/lib/passage";
import { PortalOwnerContext } from "@/components/portal-session";
import {
  getOfflineStore,
  getOfflineStoreGeneration,
  subscribeOfflineStoreClear,
} from "@/lib/offline-store";
import { removalImpact, removalTarget } from "@/lib/removal-impact";
import { GrantTime } from "./agent-grant-form";

const outcomes = {
  pending: {
    label: "Pending",
    detail: "Review the request again before deciding.",
  },
  approved: { label: "Approved", detail: "Almetia applied the change." },
  declined: { label: "Declined", detail: "No content changed." },
  expired: { label: "Expired", detail: "The time to decide has passed." },
  revoked: {
    label: "Access revoked",
    detail: "The app no longer has permission.",
  },
  stale: { label: "Impact changed", detail: "Ask the app for a new request." },
} satisfies Record<AgentRequest["status"], { label: string; detail: string }>;

function outcome(request: AgentRequest, status: AgentRequest["status"]) {
  const { label, detail } = outcomes[status];
  return `${label} · ${request.title} · ${request.clientName}. ${detail}`;
}

function proposal(request: AgentRequest): {
  href: PassageHref | `/notes/${string}`;
  label: string;
  impact: string;
} {
  const { action } = request;
  const impact = removalImpact(request);
  switch (action.kind) {
    case "delete_document":
      return {
        href: `/documents/${action.documentId}`,
        label: action.includeHighlights
          ? "Delete Document and Highlights"
          : "Delete Document",
        impact,
      };
    case "delete_highlight":
      return {
        href: `/highlights/${action.highlightId}`,
        label: "Delete Highlight",
        impact,
      };
    case "delete_note":
      return {
        href: `/notes/${action.noteId}`,
        label: "Delete Evergreen Note",
        impact,
      };
    case "end_learning":
      return {
        href:
          action.subject.kind === "note"
            ? `/notes/${action.subject.noteId}`
            : `/highlights/${action.subject.highlightId}`,
        label:
          action.subject.kind === "note"
            ? "Remove Evergreen Note from memory"
            : "Remove Highlight from memory",
        impact,
      };
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

type Decide = (
  request: AgentRequest,
  decision: ResolveAgentRequestInput["decision"],
) => Promise<void>;

interface RequestActions {
  readonly onDecide: Decide;
  readonly saving: boolean;
}

function DecisionButtons({
  request,
  label,
  impact,
  onDecide,
  saving,
}: RequestActions & {
  readonly request: AgentRequest;
  readonly label: string;
  readonly impact: string;
}) {
  const description = `${label} for ${request.title} from ${request.clientName}`;
  return (
    <div className="flex flex-wrap gap-2">
      <AlertDialog
        onOpenChange={(open, details) => {
          if (
            !open &&
            details.returnValue === "confirm" &&
            details.source !== "agent"
          ) {
            void onDecide(request, "approve");
          }
        }}
      >
        <AlertDialogTrigger
          size="sm"
          disabled={saving}
          aria-label={`Review ${description}`}
        >
          Review
        </AlertDialogTrigger>
        <AlertDialogBackdrop className="motion-reduce:transition-none" />
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto [overflow-wrap:anywhere] motion-reduce:transition-none">
          <AlertDialogTitle>{label}?</AlertDialogTitle>
          <AlertDialogDescription>
            <bdi>{request.clientName}</bdi> requested this change.
          </AlertDialogDescription>
          <p className="border-l-2 border-evergreen pl-3 font-serif text-base leading-relaxed">
            <bdi>{request.title}</bdi>
          </p>
          <p className="text-sm">{impact}</p>
          <p className="text-xs text-muted-foreground">
            Expires <GrantTime value={request.expiresAt} />
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialogClose className="min-h-11">Cancel</AlertDialogClose>
            <AlertDialogClose
              className="min-h-11"
              value="confirm"
              variant="destructive"
              data-agent-confirm={impact}
            >
              Approve request
            </AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Decline ${description}`}
        disabled={saving}
        onClick={(_, { source }) => {
          if (source !== "agent") void onDecide(request, "decline");
        }}
      >
        Decline
      </Button>
    </div>
  );
}

function RequestGroup({
  actions,
  requests,
}: {
  readonly actions?: RequestActions;
  readonly requests: readonly AgentRequest[];
}) {
  const pending = actions !== undefined;
  const rows = requests.filter((request) =>
    pending ? request.status === "pending" : request.status !== "pending",
  );
  const heading = pending ? "pending-requests" : "recent-decisions";
  return (
    <section aria-labelledby={heading} className="space-y-2">
      <h3 id={heading} className="font-medium">
        {pending ? "Pending requests" : "Recent decisions"}
      </h3>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">
          {pending ? "No pending requests." : "No recent decisions."}
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((request) => {
            const { label, impact, href } = proposal(request);
            return (
              <li
                key={request.id}
                data-request-id={request.id}
                className="space-y-2 rounded-material-base bg-background p-3 [overflow-wrap:anywhere]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <bdi className="font-medium">{request.clientName}</bdi>
                  <Badge>{outcomes[request.status].label}</Badge>
                </div>
                <h4 className="font-medium">
                  {label} ·{" "}
                  {pending ? (
                    <Link
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-4 focus-visible:ring-2"
                      aria-label={`Open ${request.title} (opens in a new tab)`}
                    >
                      <bdi>{request.title}</bdi>
                      <ExternalLink
                        className="ml-1 inline size-3.5"
                        aria-hidden="true"
                      />
                    </Link>
                  ) : (
                    <bdi>{request.title}</bdi>
                  )}
                </h4>
                <p>
                  {pending ? null : "Proposed change · "}
                  {impact}
                </p>
                <p className="text-xs text-muted-foreground">
                  {pending ? "Expires " : "Request expiry "}
                  <GrantTime value={request.expiresAt} />
                </p>
                {actions && (
                  <DecisionButtons
                    request={request}
                    label={label}
                    impact={impact}
                    {...actions}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

type RequestView =
  | { readonly kind: "loading"; readonly message: string }
  | { readonly kind: "loadError" | "decisionError"; readonly message: string }
  | {
      readonly kind: "ready" | "saving";
      readonly requests: readonly AgentRequest[];
      readonly message: string;
    };

const loadingRequests = {
  kind: "loading",
  message: "Loading Agent Requests…",
} as const;

function decisionError(cause?: unknown): string {
  if (cause instanceof ApiClientError) {
    if (cause.status === 401) return "Sign in again to check the outcome.";
    if (cause.status === 403)
      return "You no longer have permission to decide this request.";
    if (cause.status === 404 || cause.status === 409) {
      return "The request changed. Reload requests before you decide.";
    }
  }
  return "Could not confirm your decision. Reload requests to check the outcome.";
}

function ready(
  requests: readonly AgentRequest[],
  now: number,
  message = "",
): RequestView {
  return {
    kind: "ready",
    message,
    requests: requests.map((request) =>
      request.status === "pending" && Date.parse(request.expiresAt) <= now
        ? { ...request, status: "expired" }
        : request,
    ),
  };
}

export function AgentRequests() {
  const expectedOwnerId = useContext(PortalOwnerContext);
  const [view, setView] = useState<RequestView>(loadingRequests);
  const feedback = useRef<HTMLParagraphElement>(null);
  const loading = view.kind === "loading";
  useEffect(
    () =>
      subscribeOfflineStoreClear(() =>
        setView({
          kind: "loadError",
          message: "Sign in again to review requests.",
        }),
      ),
    [],
  );
  useEffect(() => {
    if (!loading) return;
    let cancelled = false;
    void listAgentRequests(createApiClient({ expectedOwnerId })).then(
      (result) => {
        if (!cancelled) setView(ready(result.requests, Date.now()));
      },
      (cause: unknown) => {
        if (cancelled) return;
        const unauthorized =
          cause instanceof ApiClientError &&
          (cause.status === 401 || cause.status === 403);
        setView({
          kind: "loadError",
          message: unauthorized
            ? "Sign in as the Space owner to review Agent Requests."
            : "Could not load Agent Requests.",
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loading, expectedOwnerId]);

  useEffect(() => {
    if (
      view.kind === "decisionError" ||
      (view.kind === "ready" && view.message)
    ) {
      feedback.current?.focus();
    }
    if (view.kind !== "ready") return;
    const pending = view.requests.filter((row) => row.status === "pending");
    if (pending.length === 0) return;
    const next = Math.min(...pending.map((row) => Date.parse(row.expiresAt)));
    const timer = window.setTimeout(
      () => {
        const now = Date.now();
        const focused = document.activeElement
          ?.closest("[data-request-id]")
          ?.getAttribute("data-request-id");
        const expired = pending.find(
          (row) => row.id === focused && Date.parse(row.expiresAt) <= now,
        );
        setView(
          ready(view.requests, now, expired ? outcome(expired, "expired") : ""),
        );
      },
      Math.min(2_147_483_647, Math.max(0, next - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [view]);

  const decide: Decide = async (request, decision) => {
    if (view.kind !== "ready") return;
    const now = Date.now();
    if (Date.parse(request.expiresAt) <= now) {
      setView(ready(view.requests, now, outcome(request, "expired")));
      return;
    }
    const generation = getOfflineStoreGeneration();
    setView({ ...view, kind: "saving", message: "Saving decision…" });
    try {
      const result = await resolveAgentRequest(
        createApiClient({ expectedOwnerId }),
        {
          id: request.id,
          decision,
        },
      );
      if (generation !== getOfflineStoreGeneration()) return;
      if (result.id !== request.id) {
        setView({ kind: "decisionError", message: decisionError() });
        return;
      }
      let message = outcome(request, result.status);
      if (result.status === "approved") {
        try {
          await getOfflineStore().invalidateReviewPlans(
            removalTarget(request.action),
          );
        } catch {
          message +=
            " Could not clear offline questions. Refresh Review while online.";
        }
        if (generation !== getOfflineStoreGeneration()) return;
      }
      const updated = view.requests.map((row) =>
        row.id === result.id ? { ...row, ...result } : row,
      );
      setView(ready(updated, Date.now(), message));
    } catch (cause) {
      if (generation !== getOfflineStoreGeneration()) return;
      setView({ kind: "decisionError", message: decisionError(cause) });
    }
  };

  const failed = view.kind === "loadError" || view.kind === "decisionError";
  return (
    <Card
      id="agent-requests"
      role="region"
      aria-labelledby="agent-requests-title"
      data-agent-hidden=""
      className="scroll-mt-20"
    >
      <CardHeader>
        <CardTitle level={2} id="agent-requests-title">
          Agent Requests
        </CardTitle>
        <CardDescription>
          Connected apps can ask to delete content or end practice. Only you can
          approve each change.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p
          role={failed ? "alert" : "status"}
          tabIndex={-1}
          ref={feedback}
          className="empty:hidden [overflow-wrap:anywhere]"
        >
          {view.message}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading || view.kind === "saving"}
          focusableWhenDisabled
          onClick={() => setView(loadingRequests)}
        >
          {failed ? "Retry loading requests" : "Refresh requests"}
        </Button>
        {view.kind === "ready" || view.kind === "saving" ? (
          <>
            <RequestGroup
              actions={{ onDecide: decide, saving: view.kind === "saving" }}
              requests={view.requests}
            />
            <RequestGroup requests={view.requests} />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
