"use client";

import {
  Dialog as SdkDialog,
  DialogBackdrop as SdkDialogBackdrop,
  DialogClose as SdkDialogClose,
  DialogContent as SdkDialogContent,
  DialogDescription as SdkDialogDescription,
  DialogTitle as SdkDialogTitle,
  DialogTrigger as SdkDialogTrigger,
} from "@ui-sdk/react/dialog";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export const Dialog = SdkDialog;

export function DialogTrigger({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogTrigger>) {
  return (
    <SdkDialogTrigger
      className={partClass(buttonVariants({ variant: "outline" }), className)}
      {...props}
    />
  );
}

export function DialogBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogBackdrop>) {
  return (
    <SdkDialogBackdrop
      className={partClass(
        "fixed inset-0 z-40 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function DialogContent({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogContent>) {
  return (
    <SdkDialogContent
      className={partClass(
        "fixed top-1/2 left-1/2 z-50 flex w-full max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-material-modal border border-border bg-background p-6 text-foreground shadow-menu outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-96 data-ending-style:opacity-0 data-starting-style:scale-96 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogTitle>) {
  return (
    <SdkDialogTitle
      className={partClass(
        "text-lg font-semibold tracking-tight text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogDescription>) {
  return (
    <SdkDialogDescription
      className={partClass("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export function DialogClose({
  className,
  ...props
}: React.ComponentProps<typeof SdkDialogClose>) {
  return (
    <SdkDialogClose
      className={partClass(buttonVariants({ variant: "outline" }), className)}
      {...props}
    />
  );
}
