"use client";

import {
  type ListData,
  Select as SdkSelect,
  SelectContent as SdkSelectContent,
  SelectGroup as SdkSelectGroup,
  SelectGroupLabel as SdkSelectGroupLabel,
  SelectItem as SdkSelectItem,
  SelectItemIndicator as SdkSelectItemIndicator,
  SelectLabel as SdkSelectLabel,
  SelectSeparator as SdkSelectSeparator,
  SelectTrigger as SdkSelectTrigger,
  SelectValue as SdkSelectValue,
} from "@ui-sdk/react/select";
import { Check, ChevronDown } from "lucide-react";
import type * as React from "react";
import { partClass } from "../lib/utils";

export type { ListData as SelectListData };

export const Select = SdkSelect;

export function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkSelectLabel>) {
  return (
    <SdkSelectLabel
      className={partClass("text-sm font-medium text-foreground", className)}
      {...props}
    />
  );
}

export function SelectTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SdkSelectTrigger>) {
  return (
    <SdkSelectTrigger
      className={partClass(
        "inline-flex h-9 w-full items-center justify-between gap-2 rounded-material-base border-0 bg-gray-alpha-100 px-3 text-sm text-foreground transition-colors outline-none hover:bg-gray-alpha-200 focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring data-invalid:ring-2 data-invalid:ring-destructive disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {(state) => (
        <>
          {typeof children === "function" ? children(state) : children}
          <ChevronDown
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        </>
      )}
    </SdkSelectTrigger>
  );
}

export function SelectValue({
  className,
  ...props
}: React.ComponentProps<typeof SdkSelectValue>) {
  return (
    <SdkSelectValue
      className={partClass(
        "truncate data-placeholder:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function SelectContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SdkSelectContent>) {
  return (
    <SdkSelectContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 min-w-(--anchor-width) overflow-x-hidden overflow-y-auto rounded-material-menu border-0 bg-background p-1 text-foreground shadow-menu outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SdkSelectItem>) {
  return (
    <SdkSelectItem
      className={partClass(
        "relative flex cursor-pointer items-center justify-between gap-2 rounded-material-base px-2.5 py-1.5 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted data-selected:font-medium",
        className,
      )}
      {...props}
    >
      {(state) => (
        <>
          <span className="truncate">
            {typeof children === "function" ? children(state) : children}
          </span>
          <SdkSelectItemIndicator className="inline-flex size-4 shrink-0 items-center justify-center text-foreground">
            <Check className="size-3.5" aria-hidden="true" />
          </SdkSelectItemIndicator>
        </>
      )}
    </SdkSelectItem>
  );
}

export function SelectGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkSelectGroup>) {
  return (
    <SdkSelectGroup
      className={partClass("flex flex-col gap-0.5", className)}
      {...props}
    />
  );
}

export function SelectGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkSelectGroupLabel>) {
  return (
    <SdkSelectGroupLabel
      className={partClass(
        "px-2.5 py-1 text-xs font-medium text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SdkSelectSeparator>) {
  return (
    <SdkSelectSeparator
      className={partClass("my-1 h-px bg-border", className)}
      {...props}
    />
  );
}
