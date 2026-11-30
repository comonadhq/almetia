"use client";

import {
  Tooltip as SdkTooltip,
  TooltipArrow as SdkTooltipArrow,
  TooltipContent as SdkTooltipContent,
  TooltipShortcut as SdkTooltipShortcut,
  TooltipTrigger as SdkTooltipTrigger,
} from "@ui-sdk/react/tooltip";
import type * as React from "react";
import { partClass } from "../lib/utils";

export const Tooltip = SdkTooltip;
export const TooltipTrigger = SdkTooltipTrigger;

export function TooltipContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SdkTooltipContent>) {
  return (
    <SdkTooltipContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 inline-flex items-center gap-2 rounded-material-tooltip bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-menu outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function TooltipArrow({
  className,
  ...props
}: React.ComponentProps<typeof SdkTooltipArrow>) {
  return (
    <SdkTooltipArrow
      className={partClass("fill-primary", className)}
      {...props}
    />
  );
}

export function TooltipShortcut({
  className,
  ...props
}: React.ComponentProps<typeof SdkTooltipShortcut>) {
  return (
    <SdkTooltipShortcut
      className={partClass("font-mono text-[11px] opacity-80", className)}
      {...props}
    />
  );
}
