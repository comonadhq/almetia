"use client";

import {
  Drawer as SdkDrawer,
  DrawerBackdrop as SdkDrawerBackdrop,
  DrawerClose as SdkDrawerClose,
  DrawerContent as SdkDrawerContent,
  DrawerDescription as SdkDrawerDescription,
  DrawerTitle as SdkDrawerTitle,
  DrawerTrigger as SdkDrawerTrigger,
} from "@ui-sdk/react/drawer";
import type { VariantProps } from "class-variance-authority";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export const Drawer = SdkDrawer;

export function DrawerTrigger({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkDrawerTrigger> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkDrawerTrigger
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export function DrawerBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof SdkDrawerBackdrop>) {
  return (
    <SdkDrawerBackdrop
      className={partClass("fixed inset-0 z-40", className)}
      {...props}
    />
  );
}

export function DrawerContent({
  className,
  ...props
}: React.ComponentProps<typeof SdkDrawerContent>) {
  return (
    <SdkDrawerContent
      className={partClass(
        "z-50 flex flex-col gap-4 border-border bg-background p-5 text-foreground shadow-menu outline-none data-[side=bottom]:rounded-t-material-modal data-[side=bottom]:border-t data-[side=left]:h-full data-[side=left]:w-72 data-[side=left]:max-w-[85vw] data-[side=left]:border-r data-[side=right]:h-full data-[side=right]:w-72 data-[side=right]:max-w-[85vw] data-[side=right]:border-l data-[side=top]:rounded-b-material-modal data-[side=top]:border-b",
        className,
      )}
      {...props}
    />
  );
}

export function DrawerTitle({
  className,
  ...props
}: React.ComponentProps<typeof SdkDrawerTitle>) {
  return (
    <SdkDrawerTitle
      className={partClass(
        "text-base font-semibold tracking-tight text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function DrawerDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkDrawerDescription>) {
  return (
    <SdkDrawerDescription
      className={partClass("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export function DrawerClose({
  className,
  variant = "ghost",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkDrawerClose> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkDrawerClose
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
