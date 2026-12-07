"use client";

import type { BillingStatus, WeeklyLoopMetrics } from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Progress,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
} from "@almetia/ui";
import { AlertCircle, ArrowRight, CheckCircle2, Circle, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

interface OnboardingStepItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly href: "/import" | "/highlights" | "/review" | "/settings";
  readonly ctaLabel: string;
  readonly completed: boolean;
}

export function OnboardingChecklist({
  billing,
  metrics,
  onDismiss,
}: {
  readonly billing: BillingStatus;
  readonly metrics: WeeklyLoopMetrics;
  readonly onDismiss: () => Promise<void>;
}) {
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  if (metrics.onboarding.dismissed) {
    return null;
  }

  const steps: readonly OnboardingStepItem[] = [
    {
      id: "first-capture",
      label: "Save or import your first source",
      description:
        "Bring in Readwise, Kindle, Apple Books, Kobo, or save a web article.",
      href: "/import",
      ctaLabel: "Import or save",
      completed: metrics.onboarding.completedSteps.firstCapture,
    },
    {
      id: "first-highlight",
      label: "Capture your first Highlight",
      description:
        "Mark a passage while reading or capture a Standalone Highlight.",
      href: "/highlights",
      ctaLabel: "Open Highlights",
      completed: metrics.onboarding.completedSteps.firstHighlight,
    },
    {
      id: "first-review",
      label: "Complete your first daily review",
      description:
        "Enrol a passage and finish one Rediscover, Recall, or Reflect prompt.",
      href: "/review",
      ctaLabel: "Start Review",
      completed: metrics.onboarding.completedSteps.firstReview,
    },
    {
      id: "first-export",
      label: "Download a portable Space export",
      description:
        "Verify you own a lossless ZIP and Markdown backup of your library.",
      href: "/settings",
      ctaLabel: "Open Settings",
      completed: metrics.onboarding.completedSteps.firstExport,
    },
  ];

  const completedCount = steps.filter((step) => step.completed).length;

  const handleDismiss = async () => {
    setDismissing(true);
    setDismissError(null);
    try {
      await onDismiss();
    } catch (err) {
      setDismissError(
        err instanceof Error
          ? err.message
          : "Could not dismiss onboarding checklist.",
      );
    } finally {
      setDismissing(false);
    }
  };

  return (
    <Card aria-label="Getting started checklist">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle level={2}>Get started with Almetia</CardTitle>
              {billing.plan === "trial" && billing.entitlement === "active" ? (
                <Badge variant="primary">
                  {billing.trialDaysRemaining === 1
                    ? "1 day left in trial"
                    : `${billing.trialDaysRemaining} days left in trial`}
                </Badge>
              ) : null}
              <Badge
                variant={
                  completedCount === steps.length ? "evergreen" : "outline"
                }
              >
                {completedCount} of {steps.length} complete
              </Badge>
            </div>
            <CardDescription>
              Try the full reading, highlight, review, and export loop at your
              own pace. Dismiss this checklist whenever you like.
            </CardDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Dismiss onboarding checklist"
            disabled={dismissing}
            onClick={() => void handleDismiss()}
          >
            <X className="size-3.5" aria-hidden="true" />
            <span>{dismissing ? "Dismissing..." : "Dismiss"}</span>
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <Progress
          value={completedCount}
          max={steps.length}
          getValueLabel={(value, details) =>
            `${value ?? 0} of ${details.max} onboarding steps complete`
          }
        >
          <div className="flex items-center justify-between gap-2">
            <ProgressLabel>Pilot loop progress</ProgressLabel>
            <ProgressValue>
              {completedCount} / {steps.length}
            </ProgressValue>
          </div>
          <ProgressTrack>
            <ProgressIndicator />
          </ProgressTrack>
        </Progress>

        {dismissError !== null ? (
          <div role="alert" className="flex items-start gap-2 text-xs">
            <AlertCircle
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden="true"
            />
            <span className="text-destructive">{dismissError}</span>
          </div>
        ) : null}

        <ul className="grid gap-2.5 sm:grid-cols-2">
          {steps.map((step) => (
            <li
              key={step.id}
              className="flex items-start justify-between gap-3 rounded-material-small bg-background p-3.5"
            >
              <div className="flex items-start gap-2.5">
                {step.completed ? (
                  <CheckCircle2
                    className="mt-0.5 size-4 shrink-0 text-evergreen"
                    aria-hidden="true"
                  />
                ) : (
                  <Circle
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {step.label}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {step.description}
                  </p>
                </div>
              </div>
              {!step.completed ? (
                <Link
                  href={step.href}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  <span>{step.ctaLabel}</span>
                  <ArrowRight className="size-3" aria-hidden="true" />
                </Link>
              ) : (
                <Badge variant="evergreen">Done</Badge>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
