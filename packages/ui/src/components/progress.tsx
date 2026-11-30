"use client";

import {
  Progress as SdkProgress,
  ProgressIndicator as SdkProgressIndicator,
  ProgressLabel as SdkProgressLabel,
  ProgressTrack as SdkProgressTrack,
  ProgressValue as SdkProgressValue,
} from "@ui-sdk/react/progress";
import type * as React from "react";
import { partClass } from "../lib/utils";

export function Progress({
  className,
  ...props
}: React.ComponentProps<typeof SdkProgress>) {
  return (
    <SdkProgress
      className={partClass("flex w-full min-w-0 flex-col gap-1.5", className)}
      {...props}
    />
  );
}

export function ProgressLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkProgressLabel>) {
  return (
    <SdkProgressLabel
      className={partClass("text-xs font-medium text-foreground", className)}
      {...props}
    />
  );
}

export function ProgressValue({
  className,
  ...props
}: React.ComponentProps<typeof SdkProgressValue>) {
  return (
    <SdkProgressValue
      className={partClass(
        "text-xs tabular-nums text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function ProgressTrack({
  className,
  ...props
}: React.ComponentProps<typeof SdkProgressTrack>) {
  return (
    <SdkProgressTrack
      className={partClass(
        "relative h-1.5 w-full overflow-hidden rounded-full bg-gray-alpha-200",
        className,
      )}
      {...props}
    />
  );
}

export function ProgressIndicator({
  className,
  ...props
}: React.ComponentProps<typeof SdkProgressIndicator>) {
  return (
    <SdkProgressIndicator
      className={partClass(
        "h-full rounded-full bg-foreground transition-[width] duration-150 data-complete:bg-evergreen",
        className,
      )}
      {...props}
    />
  );
}
