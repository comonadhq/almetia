"use client";

import {
  Popover as SdkPopover,
  PopoverArrow as SdkPopoverArrow,
  PopoverClose as SdkPopoverClose,
  PopoverContent as SdkPopoverContent,
  PopoverDescription as SdkPopoverDescription,
  PopoverTitle as SdkPopoverTitle,
  PopoverTrigger as SdkPopoverTrigger,
} from "@ui-sdk/react/popover";
import type { VariantProps } from "class-variance-authority";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export const Popover = SdkPopover;

export function PopoverTrigger({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkPopoverTrigger> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkPopoverTrigger
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export function PopoverContent({
  className,
  sideOffset = 8,
  ...props
}: React.ComponentProps<typeof SdkPopoverContent>) {
  return (
    <SdkPopoverContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 flex w-72 flex-col gap-3 rounded-material-menu border border-border bg-background p-4 text-foreground shadow-menu outline-none origin-(--transform-origin) transition-[opacity,scale] duration-150 data-ending-style:scale-96 data-ending-style:opacity-0 data-starting-style:scale-96 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function PopoverArrow({
  className,
  ...props
}: React.ComponentProps<typeof SdkPopoverArrow>) {
  return (
    <SdkPopoverArrow
      className={partClass("fill-background stroke-border", className)}
      {...props}
    />
  );
}

export function PopoverTitle({
  className,
  ...props
}: React.ComponentProps<typeof SdkPopoverTitle>) {
  return (
    <SdkPopoverTitle
      className={partClass("text-sm font-semibold text-foreground", className)}
      {...props}
    />
  );
}

export function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkPopoverDescription>) {
  return (
    <SdkPopoverDescription
      className={partClass("text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export function PopoverClose({
  className,
  variant = "outline",
  size = "sm",
  ...props
}: React.ComponentProps<typeof SdkPopoverClose> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkPopoverClose
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
