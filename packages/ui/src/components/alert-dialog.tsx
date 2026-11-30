"use client";

import {
  AlertDialog as SdkAlertDialog,
  AlertDialogBackdrop as SdkAlertDialogBackdrop,
  AlertDialogClose as SdkAlertDialogClose,
  AlertDialogContent as SdkAlertDialogContent,
  AlertDialogDescription as SdkAlertDialogDescription,
  AlertDialogTitle as SdkAlertDialogTitle,
  AlertDialogTrigger as SdkAlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";
import type { VariantProps } from "class-variance-authority";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export const AlertDialog = SdkAlertDialog;

export function AlertDialogTrigger({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkAlertDialogTrigger> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkAlertDialogTrigger
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export function AlertDialogBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof SdkAlertDialogBackdrop>) {
  return (
    <SdkAlertDialogBackdrop
      className={partClass(
        "fixed inset-0 z-40 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogContent({
  className,
  ...props
}: React.ComponentProps<typeof SdkAlertDialogContent>) {
  return (
    <SdkAlertDialogContent
      className={partClass(
        "fixed top-1/2 left-1/2 z-50 flex w-full max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-material-modal border border-border bg-background p-6 text-foreground shadow-menu outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-96 data-ending-style:opacity-0 data-starting-style:scale-96 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof SdkAlertDialogTitle>) {
  return (
    <SdkAlertDialogTitle
      className={partClass(
        "text-lg font-semibold tracking-tight text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkAlertDialogDescription>) {
  return (
    <SdkAlertDialogDescription
      className={partClass("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export function AlertDialogClose({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkAlertDialogClose> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkAlertDialogClose
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
