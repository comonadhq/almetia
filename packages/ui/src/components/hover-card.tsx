"use client";

import {
  createHoverCardController,
  HoverCard as SdkHoverCard,
  HoverCardArrow as SdkHoverCardArrow,
  HoverCardContent as SdkHoverCardContent,
  type HoverCardController,
  HoverCardTrigger as SdkHoverCardTrigger,
} from "@ui-sdk/react/hover-card";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createHoverCardController };
export type { HoverCardController };

export const HoverCard = SdkHoverCard;

export function HoverCardTrigger({
  className,
  ...props
}: React.ComponentProps<typeof SdkHoverCardTrigger>) {
  return (
    <SdkHoverCardTrigger
      className={partClass(
        "inline-flex items-center gap-1 rounded-sm font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-open:decoration-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function HoverCardContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SdkHoverCardContent>) {
  return (
    <SdkHoverCardContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 flex w-72 flex-col gap-2 rounded-material-menu border-0 bg-background p-3.5 text-sm text-foreground shadow-menu outline-none origin-(--transform-origin) transition-[opacity,scale] duration-150 data-ending-style:scale-96 data-ending-style:opacity-0 data-starting-style:scale-96 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function HoverCardArrow({
  className,
  ...props
}: React.ComponentProps<typeof SdkHoverCardArrow>) {
  return (
    <SdkHoverCardArrow
      className={partClass("fill-background", className)}
      {...props}
    />
  );
}
