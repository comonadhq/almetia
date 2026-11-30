"use client";

import {
  createToaster,
  Toast as SdkToast,
  ToastAction as SdkToastAction,
  ToastClose as SdkToastClose,
  ToastDescription as SdkToastDescription,
  ToastRegion as SdkToastRegion,
  ToastTitle as SdkToastTitle,
  toast,
} from "@ui-sdk/react/toast";
import { X } from "lucide-react";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export { createToaster, toast };

export function ToastRegion({
  className,
  ...props
}: React.ComponentProps<typeof SdkToastRegion>) {
  return (
    <SdkToastRegion
      data-agent-hidden=""
      className={partClass(
        "fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2 outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function Toast({
  className,
  ...props
}: React.ComponentProps<typeof SdkToast>) {
  return (
    <SdkToast
      className={partClass(
        "flex items-start justify-between gap-3 rounded-material-medium border border-border bg-background px-4 py-3 text-foreground shadow-menu data-[type=error]:border-destructive data-[type=error]:bg-destructive-surface data-[type=success]:border-evergreen",
        className,
      )}
      {...props}
    />
  );
}

export function ToastTitle({
  className,
  ...props
}: React.ComponentProps<typeof SdkToastTitle>) {
  return (
    <SdkToastTitle
      className={partClass("text-sm font-medium text-foreground", className)}
      {...props}
    />
  );
}

export function ToastDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkToastDescription>) {
  return (
    <SdkToastDescription
      className={partClass("text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export function ToastAction({
  className,
  ...props
}: React.ComponentProps<typeof SdkToastAction>) {
  return (
    <SdkToastAction
      className={partClass(
        buttonVariants({ variant: "default", size: "sm" }),
        className,
      )}
      {...props}
    />
  );
}

export function ToastClose({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SdkToastClose>) {
  return (
    <SdkToastClose
      aria-label="Dismiss notification"
      className={partClass(
        buttonVariants({ variant: "ghost", size: "icon" }),
        className,
      )}
      {...props}
    >
      {(state) =>
        children !== undefined ? (
          typeof children === "function" ? (
            children(state)
          ) : (
            children
          )
        ) : (
          <X className="size-4" aria-hidden="true" />
        )
      }
    </SdkToastClose>
  );
}

export function Toaster({
  toaster,
  side = "bottom",
  align = "end",
}: {
  readonly toaster?: React.ComponentProps<typeof SdkToastRegion>["toaster"];
  readonly side?: React.ComponentProps<typeof SdkToastRegion>["side"];
  readonly align?: React.ComponentProps<typeof SdkToastRegion>["align"];
}) {
  return (
    <ToastRegion toaster={toaster} side={side} align={align}>
      {() => (
        <Toast>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <ToastTitle />
            <ToastDescription />
          </div>
          <ToastAction />
          <ToastClose className="size-7 shrink-0" />
        </Toast>
      )}
    </ToastRegion>
  );
}
