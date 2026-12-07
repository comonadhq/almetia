"use client";

import type { WeeklyLoopMetrics } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Circle,
  Highlighter,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createApiClient, fetchWeeklyLoopMetrics } from "@/lib/api";

type MetricsLoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: WeeklyLoopMetrics }
  | { readonly kind: "error"; readonly message: string };

interface LoopPillar {
  readonly id: string;
  readonly label: string;
  readonly done: boolean;
  readonly summary: string;
  readonly icon: "read" | "highlight" | "review";
}

function PillarIcon({ icon }: { readonly icon: LoopPillar["icon"] }) {
  switch (icon) {
    case "read":
      return (
        <BookOpen
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
    case "highlight":
      return (
        <Highlighter
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
    case "review":
      return (
        <Sparkles
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
    default: {
      const exhaustive: never = icon;
      return exhaustive;
    }
  }
}

export function WeeklyLoopCard() {
  const [state, setState] = useState<MetricsLoadState>({ kind: "loading" });
  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  const loadMetrics = useCallback(async () => {
    const seq = ++seqRef.current;
    setState({ kind: "loading" });
    try {
      const client = createApiClient();
      const metrics = await fetchWeeklyLoopMetrics(client, { windowDays: 7 });
      if (mountedRef.current && seq === seqRef.current) {
        setState({ kind: "ready", data: metrics });
      }
    } catch (err) {
      if (mountedRef.current && seq === seqRef.current) {
        setState({
          kind: "error",
          message:
            err instanceof Error
              ? err.message
              : "Could not load weekly loop progress.",
        });
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadMetrics();
    return () => {
      mountedRef.current = false;
    };
  }, [loadMetrics]);

  const pillars: readonly LoopPillar[] =
    state.kind === "ready"
      ? [
          {
            id: "capture-read",
            label: "Capture or Read",
            done: state.data.hasCaptureOrRead,
            summary: `${state.data.captureEventCount} captured, ${state.data.documentsReadCount} read`,
            icon: "read",
          },
          {
            id: "highlight",
            label: "Highlight",
            done: state.data.hasHighlight,
            summary:
              state.data.highlightCount === 1
                ? "1 Highlight saved"
                : `${state.data.highlightCount} Highlights saved`,
            icon: "highlight",
          },
          {
            id: "recall-reflect",
            label: "Recall or Reflect",
            done: state.data.hasRecallOrReflect,
            summary:
              state.data.recallOrReflectCount === 1
                ? "1 review completed"
                : `${state.data.recallOrReflectCount} reviews completed`,
            icon: "review",
          },
        ]
      : [];

  return (
    <Card id="weekly-loop" className="scroll-mt-20">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle level={2}>Weekly Reading Loop</CardTitle>
            {state.kind === "ready" ? (
              <Badge
                variant={state.data.loopCompleted ? "evergreen" : "default"}
              >
                {state.data.loopCompleted ? "Loop complete" : "In progress"}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={state.kind === "loading"}
            onClick={() => void loadMetrics()}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh loop</span>
          </Button>
        </div>
        <CardDescription>
          Complete one Capture or Read, one Highlight, and one Recall or Reflect
          session in 7 days. Derived directly from your Space with zero
          third-party analytics.
        </CardDescription>
      </CardHeader>

      <CardContent>
        {state.kind === "loading" ? (
          <p className="text-sm text-muted-foreground">
            Calculating your 7-day reading loop...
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
          <ul className="grid gap-3 sm:grid-cols-3">
            {pillars.map((pillar) => (
              <li
                key={pillar.id}
                className="flex flex-col gap-1.5 rounded-material-small bg-background p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <PillarIcon icon={pillar.icon} />
                    <span>{pillar.label}</span>
                  </span>
                  {pillar.done ? (
                    <CheckCircle2
                      className="size-4 shrink-0 text-evergreen"
                      aria-hidden="true"
                    />
                  ) : (
                    <Circle
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {pillar.summary}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
