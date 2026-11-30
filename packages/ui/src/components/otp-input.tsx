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
        "relative ml-0 flex h-12 w-11 items-center justify-center rounded-material-base border-0 bg-gray-alpha-100 font-mono text-lg font-medium text-foreground tabular-nums transition-all data-active:z-10 data-active:bg-background data-active:ring-2 data-active:ring-ring data-invalid:ring-2 data-invalid:ring-destructive data-invalid:text-destructive",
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
