"use client";

import {
  createToggleController,
  createToggleGroupController,
  Toggle as SdkToggle,
  ToggleGroup as SdkToggleGroup,
  ToggleIcon as SdkToggleIcon,
} from "@ui-sdk/react/toggle";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createToggleController, createToggleGroupController };

export function Toggle({
  className,
  ...props
}: React.ComponentProps<typeof SdkToggle>) {
  return (
    <SdkToggle
      className={partClass(
        "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-material-small border-0 bg-transparent px-2.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:bg-gray-alpha-200 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-disabled:cursor-not-allowed data-disabled:opacity-50 data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-small dark:data-pressed:bg-gray-alpha-200",
        className,
      )}
      {...props}
    />
  );
}

export function ToggleGroup<T extends string = string>({
  className,
  ...props
}: React.ComponentProps<typeof SdkToggleGroup<T>>) {
  return (
    <SdkToggleGroup
      className={partClass(
        "inline-flex items-center gap-1 rounded-material-base bg-gray-alpha-100 p-1 data-disabled:opacity-50 data-[orientation=vertical]:flex-col",
        className,
      )}
      {...props}
    />
  );
}

export function ToggleIcon({
  className,
  ...props
}: React.ComponentProps<typeof SdkToggleIcon>) {
  return (
    <SdkToggleIcon
      className={partClass(
        "inline-flex size-4 shrink-0 items-center justify-center",
        className,
      )}
      {...props}
    />
  );
}
