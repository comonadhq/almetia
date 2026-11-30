"use client";

import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlIndicator as SdkSegmentedControlIndicator,
  SegmentedControlItem as SdkSegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import type * as React from "react";
import { partClass } from "../lib/utils";

export function SegmentedControl({
  className,
  ...props
}: React.ComponentProps<typeof SdkSegmentedControl>) {
  return (
    <SdkSegmentedControl
      className={partClass(
        "relative isolate inline-flex h-9 items-center rounded-material-base border-0 bg-gray-alpha-100 p-0.5 text-muted-foreground data-[orientation=vertical]:h-auto data-[orientation=vertical]:flex-col",
        className,
      )}
      {...props}
    />
  );
}

export function SegmentedControlIndicator({
  className,
  ...props
}: React.ComponentProps<typeof SdkSegmentedControlIndicator>) {
  return (
    <SdkSegmentedControlIndicator
      className={partClass(
        "pointer-events-none absolute top-(--segmented-control-indicator-top) left-(--segmented-control-indicator-left) -z-10 h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width) rounded-sm border-0 bg-background shadow-small transition-[top,left,width,height] duration-150 data-[activation-direction=none]:transition-none dark:bg-gray-alpha-200",
        className,
      )}
      {...props}
    />
  );
}

export function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof SdkSegmentedControlItem>) {
  return (
    <SdkSegmentedControlItem
      className={partClass(
        "inline-flex h-7.5 cursor-pointer items-center justify-center gap-1.5 rounded-sm border-0 bg-transparent px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-checked:text-foreground data-disabled:pointer-events-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
