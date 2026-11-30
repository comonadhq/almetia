"use client";

import {
  createToolbarController,
  Toolbar as SdkToolbar,
  ToolbarButton as SdkToolbarButton,
  ToolbarGroup as SdkToolbarGroup,
  ToolbarInput as SdkToolbarInput,
  ToolbarLink as SdkToolbarLink,
  ToolbarSeparator as SdkToolbarSeparator,
} from "@ui-sdk/react/toolbar";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createToolbarController };

export function Toolbar({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbar>) {
  return (
    <SdkToolbar
      className={partClass(
        "inline-flex max-w-full flex-wrap items-center gap-1 rounded-material-base border-0 bg-gray-alpha-100 p-1 text-foreground data-[orientation=vertical]:flex-col",
        className,
      )}
      {...props}
    />
  );
}

export function ToolbarGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbarGroup>) {
  return (
    <SdkToolbarGroup
      className={partClass(
        "inline-flex items-center gap-1 data-disabled:opacity-50 data-[orientation=vertical]:flex-col",
        className,
      )}
      {...props}
    />
  );
}

export function ToolbarButton({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbarButton>) {
  return (
    <SdkToolbarButton
      className={partClass(
        "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-material-small border-0 bg-transparent px-2.5 text-sm font-medium whitespace-nowrap text-foreground transition-colors outline-none hover:bg-gray-alpha-200 focus-visible:ring-2 focus-visible:ring-ring data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function ToolbarInput({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbarInput>) {
  return (
    <SdkToolbarInput
      className={partClass(
        "h-8 w-44 rounded-material-small border-0 bg-background px-2.5 text-sm text-foreground shadow-input transition-shadow outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function ToolbarLink({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbarLink>) {
  return (
    <SdkToolbarLink
      className={partClass(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-material-small px-2.5 text-sm font-medium text-foreground no-underline transition-colors outline-none hover:bg-gray-alpha-200 focus-visible:ring-2 focus-visible:ring-ring data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function ToolbarSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SdkToolbarSeparator>) {
  return (
    <SdkToolbarSeparator
      className={partClass(
        "mx-1 h-5 w-px shrink-0 bg-gray-alpha-200 data-[orientation=horizontal]:my-1 data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full",
        className,
      )}
      {...props}
    />
  );
}
