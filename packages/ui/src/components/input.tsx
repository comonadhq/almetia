"use client";

import { Input as SdkInput } from "@ui-sdk/react/input";
import { Textarea as SdkTextarea } from "@ui-sdk/react/textarea";
import type * as React from "react";
import { partClass } from "../lib/utils";

const FIELD_BASE =
  "w-full min-w-0 rounded-material-base border border-input bg-background px-3 py-2 text-sm text-foreground shadow-small transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 data-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50";

export function Input({
  className,
  ...props
}: React.ComponentProps<typeof SdkInput>) {
  return (
    <SdkInput
      className={partClass(`${FIELD_BASE} h-9`, className)}
      {...props}
    />
  );
}

export function Textarea({
  className,
  ...props
}: React.ComponentProps<typeof SdkTextarea>) {
  return (
    <SdkTextarea
      className={partClass(`${FIELD_BASE} min-h-24 resize-y`, className)}
      {...props}
    />
  );
}
