"use client";

import {
  type AsyncOptionsContext,
  type AsyncOptionsStatus,
  useAsyncOptions,
} from "@ui-sdk/react/async-options";
import {
  Command as SdkCommand,
  CommandEmpty as SdkCommandEmpty,
  CommandGroup as SdkCommandGroup,
  CommandGroupLabel as SdkCommandGroupLabel,
  CommandInput as SdkCommandInput,
  CommandItem as SdkCommandItem,
  CommandItemIcon as SdkCommandItemIcon,
  CommandList as SdkCommandList,
  CommandSeparator as SdkCommandSeparator,
  CommandShortcut as SdkCommandShortcut,
  CommandStatus as SdkCommandStatus,
} from "@ui-sdk/react/command";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { useAsyncOptions };
export type { AsyncOptionsContext, AsyncOptionsStatus };

export function Command({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommand>) {
  return (
    <SdkCommand
      className={partClass(
        "flex w-full flex-col overflow-hidden rounded-material-modal border-0 bg-background text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandInput>) {
  return (
    <SdkCommandInput
      className={partClass(
        "h-10 w-full border-0 border-b border-border bg-transparent px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandList>) {
  return (
    <SdkCommandList
      className={partClass(
        "max-h-72 overflow-y-auto p-1.5 outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function CommandEmpty({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandEmpty>) {
  return (
    <SdkCommandEmpty
      className={partClass(
        "px-3 py-6 text-center text-sm text-muted-foreground empty:p-0",
        className,
      )}
      {...props}
    />
  );
}

export function CommandStatus({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandStatus>) {
  return (
    <SdkCommandStatus
      className={partClass(
        "px-3 py-1.5 text-xs text-muted-foreground empty:p-0",
        className,
      )}
      {...props}
    />
  );
}

export function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandGroup>) {
  return (
    <SdkCommandGroup
      className={partClass("flex flex-col gap-0.5 py-1", className)}
      {...props}
    />
  );
}

export function CommandGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandGroupLabel>) {
  return (
    <SdkCommandGroupLabel
      className={partClass(
        "px-2.5 py-1 text-xs font-medium text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CommandItem({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandItem>) {
  return (
    <SdkCommandItem
      className={partClass(
        "flex cursor-pointer items-center gap-2.5 rounded-material-base px-2.5 py-2 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted",
        className,
      )}
      {...props}
    />
  );
}

export function CommandItemIcon({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandItemIcon>) {
  return (
    <SdkCommandItemIcon
      className={partClass("size-4 shrink-0 text-muted-foreground", className)}
      {...props}
    />
  );
}

export function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandSeparator>) {
  return (
    <SdkCommandSeparator
      className={partClass("my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

export function CommandShortcut({
  className,
  ...props
}: React.ComponentProps<typeof SdkCommandShortcut>) {
  return (
    <SdkCommandShortcut
      className={partClass(
        "ml-auto font-mono text-xs text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
