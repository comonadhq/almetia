"use client";

import { Button, Card, CardContent } from "@almetia/ui";
import { AlertCircle, RefreshCw } from "lucide-react";

export function PortalErrorCard({
  title,
  message,
  retryLabel = "Retry",
  onRetry,
}: {
  readonly title: string;
  readonly message: string;
  readonly retryLabel?: string;
  readonly onRetry: () => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div role="alert" className="flex items-start gap-2.5 text-sm">
          <AlertCircle
            className="mt-0.5 size-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium text-foreground">{title}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{message}</p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>{retryLabel}</span>
        </Button>
      </CardContent>
    </Card>
  );
}
