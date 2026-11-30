"use client";

import {
  Menu as SdkMenu,
  MenuContent as SdkMenuContent,
  MenuGroup as SdkMenuGroup,
  MenuGroupLabel as SdkMenuGroupLabel,
  MenuItem as SdkMenuItem,
  MenuItemIcon as SdkMenuItemIcon,
  MenuSeparator as SdkMenuSeparator,
  MenuSub as SdkMenuSub,
  MenuSubContent as SdkMenuSubContent,
  MenuSubTrigger as SdkMenuSubTrigger,
  MenuTrigger as SdkMenuTrigger,
} from "@ui-sdk/react/menu";
import type { VariantProps } from "class-variance-authority";
import { ChevronRight } from "lucide-react";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export const Menu = SdkMenu;
export const MenuSub = SdkMenuSub;

export function MenuTrigger({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkMenuTrigger> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkMenuTrigger
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export function MenuContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SdkMenuContent>) {
  return (
    <SdkMenuContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 min-w-44 overflow-x-hidden overflow-y-auto rounded-material-menu border border-border bg-background p-1 text-foreground shadow-menu outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function MenuItem({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuItem>) {
  return (
    <SdkMenuItem
      className={partClass(
        "relative flex cursor-pointer items-center gap-2 rounded-material-base px-2.5 py-1.5 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted",
        className,
      )}
      {...props}
    />
  );
}

export function MenuItemIcon({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuItemIcon>) {
  return (
    <SdkMenuItemIcon
      className={partClass("size-4 shrink-0 text-muted-foreground", className)}
      {...props}
    />
  );
}

export function MenuGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuGroup>) {
  return (
    <SdkMenuGroup
      className={partClass("flex flex-col gap-0.5", className)}
      {...props}
    />
  );
}

export function MenuGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuGroupLabel>) {
  return (
    <SdkMenuGroupLabel
      className={partClass(
        "px-2.5 py-1 text-xs font-medium text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function MenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuSeparator>) {
  return (
    <SdkMenuSeparator
      className={partClass("my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

export function MenuSubTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SdkMenuSubTrigger>) {
  return (
    <SdkMenuSubTrigger
      className={partClass(
        "flex cursor-pointer items-center justify-between gap-2 rounded-material-base px-2.5 py-1.5 text-sm text-foreground outline-none select-none data-highlighted:bg-muted",
        className,
      )}
      {...props}
    >
      {(state) => (
        <>
          <span className="truncate">
            {typeof children === "function" ? children(state) : children}
          </span>
          <ChevronRight
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        </>
      )}
    </SdkMenuSubTrigger>
  );
}

export function MenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof SdkMenuSubContent>) {
  return (
    <SdkMenuSubContent
      className={partClass(
        "z-50 min-w-44 overflow-x-hidden overflow-y-auto rounded-material-menu border border-border bg-background p-1 text-foreground shadow-menu outline-none",
        className,
      )}
      {...props}
    />
  );
}
