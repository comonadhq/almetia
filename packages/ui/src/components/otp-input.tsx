"use client";

import {
  OTPInput as SdkOTPInput,
  OTPInputGroup as SdkOTPInputGroup,
  OTPInputSeparator as SdkOTPInputSeparator,
  OTPInputSlot as SdkOTPInputSlot,
} from "@ui-sdk/react/otp-input";
import { Minus } from "lucide-react";
import type * as React from "react";
import { partClass } from "../lib/utils";

export function OTPInput({
  className,
  ...props
}: React.ComponentProps<typeof SdkOTPInput>) {
  return (
    <SdkOTPInput
      className={partClass(
        "inline-flex items-center justify-center gap-2 data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function OTPInputGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkOTPInputGroup>) {
  return (
    <SdkOTPInputGroup
      className={partClass("inline-flex items-center gap-2", className)}
      {...props}
    />
  );
}

export function OTPInputSlot({
  className,
  ...props
}: React.ComponentProps<typeof SdkOTPInputSlot>) {
  return (
    <SdkOTPInputSlot
      className={partClass(
        "relative flex h-12 w-11 items-center justify-center rounded-material-base border border-input bg-background font-mono text-lg font-medium text-foreground tabular-nums shadow-small transition-all data-active:z-10 data-active:border-ring data-active:ring-2 data-active:ring-ring/30 data-invalid:border-destructive data-invalid:text-destructive",
        className,
      )}
      {...props}
    />
  );
}

export function OTPInputSeparator({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SdkOTPInputSeparator>) {
  return (
    <SdkOTPInputSeparator
      className={partClass(
        "inline-flex items-center justify-center text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children ?? <Minus className="size-4" aria-hidden="true" />}
    </SdkOTPInputSeparator>
  );
}
