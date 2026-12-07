"use client";

import type { BillingInterval, BillingStatus } from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createApiClient,
  createBillingCheckoutSession,
  createBillingPortalSession,
  fetchBillingStatus,
} from "@/lib/api";

function formatPlanLabel(plan: BillingStatus["plan"]): string {
  switch (plan) {
    case "trial":
      return "14-day Trial";
    case "pro":
      return "Pro";
    case "core":
      return "Core";
    case "beta":
      return "Pilot Beta";
    case "comp":
      return "Complimentary";
    case "lapsed":
      return "Lapsed";
    default: {
      const exhaustive: never = plan;
      return exhaustive;
    }
  }
}

const SHORT_UTC_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function formatShortDate(iso: string | null): string | null {
  if (iso === null) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return SHORT_UTC_DATE_FORMATTER.format(date);
}

function describePlanWindow(status: BillingStatus): string {
  if (status.plan === "trial" && status.entitlement === "active") {
    const countdown =
      status.trialDaysRemaining === 1
        ? "1 day remaining in your free trial"
        : `${status.trialDaysRemaining} days remaining in your free trial`;
    const endDate = formatShortDate(status.trialEndsAt);
    return endDate !== null
      ? `${countdown} (ends ${endDate} UTC).`
      : `${countdown}.`;
  }
  if (status.plan === "pro" || status.plan === "core") {
    const renewDate = formatShortDate(status.currentPeriodEnd);
    return renewDate !== null
      ? `Active paid plan, renews ${renewDate} UTC.`
      : "Active paid plan.";
  }
  if (status.plan === "beta" || status.plan === "comp") {
    return `Active ${formatPlanLabel(status.plan)} access with no billing required.`;
  }
  return "Trial or subscription ended. Upgrade below to resume writes and sync pushes.";
}

export function LapsedSpaceBanner({
  showSettingsLink = true,
}: {
  readonly showSettingsLink?: boolean;
}) {
  return (
    <Card role="alert" aria-label="Space subscription lapsed">
      <CardContent className="flex flex-col gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2.5 text-sm">
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <div>
            <p className="font-semibold text-foreground">
              Your Almetia plan has lapsed
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              New saves, edits, sync pushes, and Reader AI are paused. You can
              still read your library, download a portable Space export, upgrade
              billing, or delete your Space at any time.
            </p>
          </div>
        </div>
        {showSettingsLink ? (
          <Link
            href="/settings#billing"
            className={buttonVariants({ variant: "default", size: "sm" })}
          >
            <CreditCard className="size-3.5" aria-hidden="true" />
            <span>Upgrade plan</span>
          </Link>
        ) : null}
      </CardContent>
    </Card>
  );
}

type BillingLoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: BillingStatus }
  | { readonly kind: "error"; readonly message: string };

type BillingBusyAction = "monthly" | "annual" | "portal" | null;

function BillingReadyContent({
  status,
  busyAction,
  actionError,
  onCheckout,
  onPortal,
}: {
  readonly status: BillingStatus;
  readonly busyAction: BillingBusyAction;
  readonly actionError: string | null;
  readonly onCheckout: (interval: BillingInterval) => void;
  readonly onPortal: () => void;
}) {
  return (
    <>
      {status.entitlement === "lapsed" ? (
        <LapsedSpaceBanner showSettingsLink={false} />
      ) : null}

      {status.stripeSubscriptionStatus === "past_due" ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-material-small bg-highlight px-3 py-2.5 text-xs text-highlight-foreground"
        >
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <span>
            Payment retry in progress. Your Space remains active while Stripe
            retries your card. Update your payment method in the billing portal
            to avoid interruption.
          </span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
        <CheckCircle2
          className="size-4 shrink-0 text-evergreen"
          aria-hidden="true"
        />
        <span>{describePlanWindow(status)}</span>
      </div>

      {actionError !== null ? (
        <div role="alert" className="flex items-start gap-2 text-xs">
          <AlertCircle
            className="mt-0.5 size-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <span className="text-destructive">{actionError}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2.5">
        {status.canUpgrade ? (
          <>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => onCheckout("monthly")}
            >
              <CreditCard className="size-3.5" aria-hidden="true" />
              <span>
                {busyAction === "monthly"
                  ? "Starting checkout..."
                  : `Upgrade Monthly ($${status.pricing.monthlyUsd}/mo)`}
              </span>
            </Button>
            <Button
              type="button"
              variant="evergreen"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => onCheckout("annual")}
            >
              <CreditCard className="size-3.5" aria-hidden="true" />
              <span>
                {busyAction === "annual"
                  ? "Starting checkout..."
                  : `Upgrade Annual ($${status.pricing.annualUsd}/yr)`}
              </span>
            </Button>
          </>
        ) : null}

        {status.canManageBilling ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyAction !== null}
            onClick={onPortal}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            <span>
              {busyAction === "portal" ? "Opening portal..." : "Manage Billing"}
            </span>
          </Button>
        ) : null}
      </div>
    </>
  );
}

export function BillingCard({
  onNavigate,
}: {
  readonly onNavigate?: (url: string) => void;
} = {}) {
  const [state, setState] = useState<BillingLoadState>({ kind: "loading" });
  const [busyAction, setBusyAction] = useState<BillingBusyAction>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  const loadBilling = useCallback(async () => {
    const seq = ++seqRef.current;
    setState({ kind: "loading" });
    try {
      const client = createApiClient();
      const status = await fetchBillingStatus(client);
      if (mountedRef.current && seq === seqRef.current) {
        setState({ kind: "ready", data: status });
      }
    } catch (err) {
      if (mountedRef.current && seq === seqRef.current) {
        setState({
          kind: "error",
          message:
            err instanceof Error
              ? err.message
              : "Could not load billing status.",
        });
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadBilling();
    return () => {
      mountedRef.current = false;
    };
  }, [loadBilling]);

  const navigateTo = (url: string) => {
    if (onNavigate !== undefined) {
      onNavigate(url);
      return;
    }
    window.location.assign(url);
  };

  const handleCheckout = async (interval: BillingInterval) => {
    setBusyAction(interval);
    setActionError(null);
    try {
      const client = createApiClient();
      const session = await createBillingCheckoutSession(client, { interval });
      navigateTo(session.url);
    } catch (err) {
      if (mountedRef.current) {
        setActionError(
          err instanceof Error
            ? err.message
            : "Could not start Stripe Checkout.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handlePortal = async () => {
    setBusyAction("portal");
    setActionError(null);
    try {
      const client = createApiClient();
      const session = await createBillingPortalSession(client);
      navigateTo(session.url);
    } catch (err) {
      if (mountedRef.current) {
        setActionError(
          err instanceof Error
            ? err.message
            : "Could not open Stripe Billing Portal.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  return (
    <Card id="billing" className="scroll-mt-20">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle level={2}>Billing &amp; Plan</CardTitle>
            {state.kind === "ready" ? (
              <Badge
                variant={
                  state.data.entitlement === "active"
                    ? "evergreen"
                    : "destructive"
                }
              >
                {formatPlanLabel(state.data.plan)}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={state.kind === "loading" || busyAction !== null}
            onClick={() => void loadBilling()}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh billing</span>
          </Button>
        </div>
        <CardDescription>
          14-day cardless trial, then $10/month or $96/year billed via Stripe.
          Cancel anytime and keep read and export access to your library.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {state.kind === "loading" ? (
          <p className="text-sm text-muted-foreground">
            Loading plan and trial status...
          </p>
        ) : state.kind === "error" ? (
          <div role="alert" className="flex items-start gap-2 text-sm">
            <AlertCircle
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden="true"
            />
            <span className="text-foreground">{state.message}</span>
          </div>
        ) : (
          <BillingReadyContent
            status={state.data}
            busyAction={busyAction}
            actionError={actionError}
            onCheckout={(interval) => void handleCheckout(interval)}
            onPortal={() => void handlePortal()}
          />
        )}
      </CardContent>
    </Card>
  );
}
