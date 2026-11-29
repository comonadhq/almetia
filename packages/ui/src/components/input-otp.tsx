"use client";

import { OTPInput, OTPInputContext } from "input-otp";
import * as React from "react";
import { cn } from "../lib/utils";

const InvalidContext = React.createContext(false);

export function InputOTP({
  className,
  containerClassName,
  ...props
}: React.ComponentProps<typeof OTPInput> & {
  readonly containerClassName?: string;
}) {
  return (
    <OTPInput
      data-slot="input-otp"
      containerClassName={cn(
        "flex items-center justify-center gap-2 has-disabled:opacity-50",
        containerClassName,
      )}
      className={cn("disabled:cursor-not-allowed", className)}
      {...props}
    />
  );
}

export function InputOTPGroup({
  className,
  invalid = false,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { readonly invalid?: boolean }) {
  return (
    <InvalidContext.Provider value={invalid}>
      <div
        data-slot="input-otp-group"
        data-invalid={invalid ? "true" : undefined}
        className={cn("flex items-center gap-2", className)}
        {...props}
      >
        {children}
      </div>
    </InvalidContext.Provider>
  );
}

export function InputOTPSlot({
  index,
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { readonly index: number }) {
  const otpContext = React.useContext(OTPInputContext);
  const invalid = React.useContext(InvalidContext);
  const slot = otpContext.slots[index];
  const char = slot?.char ?? null;
  const hasFakeCaret = slot?.hasFakeCaret ?? false;
  const isActive = slot?.isActive ?? false;

  return (
    <div
      data-slot="input-otp-slot"
      data-active={isActive ? "true" : undefined}
      className={cn(
        "relative flex h-12 w-11 items-center justify-center rounded-lg border bg-card font-mono text-lg font-medium tabular-nums shadow-xs transition-all",
        invalid
          ? "border-destructive text-destructive ring-1 ring-destructive/30"
          : isActive
            ? "z-10 border-primary ring-2 ring-ring/40"
            : "border-border text-foreground",
        className,
      )}
      {...props}
    >
      {char}
      {hasFakeCaret ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-5 w-px animate-pulse bg-foreground" />
        </div>
      ) : null}
    </div>
  );
}
