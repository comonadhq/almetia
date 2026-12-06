"use client";

import {
  Collapsible as SdkCollapsible,
  type CollapsibleController,
  CollapsiblePanel as SdkCollapsiblePanel,
  CollapsibleTrigger as SdkCollapsibleTrigger,
  createCollapsibleController,
} from "@ui-sdk/react/collapsible";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createCollapsibleController, type CollapsibleController };

export function Collapsible({
  className,
  ...props
}: React.ComponentProps<typeof SdkCollapsible>) {
  return (
    <SdkCollapsible
      className={partClass("flex flex-col", className)}
      {...props}
    />
  );
}

export function CollapsibleTrigger({
  className,
  ...props
}: React.ComponentProps<typeof SdkCollapsibleTrigger>) {
  return (
    <SdkCollapsibleTrigger
      className={partClass(
        "inline-flex items-center justify-between gap-2 rounded-material-base text-left text-sm font-medium text-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-disabled:pointer-events-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function CollapsiblePanel({
  className,
  ...props
}: React.ComponentProps<typeof SdkCollapsiblePanel>) {
  return (
    <SdkCollapsiblePanel
      className={partClass("overflow-hidden", className)}
      {...props}
    />
  );
}
