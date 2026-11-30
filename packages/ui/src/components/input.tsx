"use client";

import { Input as SdkInput } from "@ui-sdk/react/input";
import { Textarea as SdkTextarea } from "@ui-sdk/react/textarea";
import type * as React from "react";
import { partClass } from "../lib/utils";

const FIELD_BASE =
  "w-full min-w-0 rounded-material-base border-0 bg-gray-alpha-100 px-3 py-2 text-sm text-foreground transition-colors outline-none placeholder:text-muted-foreground hover:bg-gray-alpha-200 focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring data-invalid:ring-2 data-invalid:ring-destructive disabled:cursor-not-allowed disabled:opacity-50";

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
