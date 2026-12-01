"use client";

import {
  Field as SdkField,
  FieldControl as SdkFieldControl,
  FieldDescription as SdkFieldDescription,
  FieldError as SdkFieldError,
  FieldGroup as SdkFieldGroup,
  FieldLabel as SdkFieldLabel,
  FieldLegend as SdkFieldLegend,
  FieldSet as SdkFieldSet,
} from "@ui-sdk/react/field";
import type * as React from "react";
import { partClass } from "../lib/utils";

export const FieldControl = SdkFieldControl;

export function Field({
  className,
  ...props
}: React.ComponentProps<typeof SdkField>) {
  return (
    <SdkField
      className={partClass("flex flex-col gap-1.5", className)}
      {...props}
    />
  );
}

export function FieldLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldLabel>) {
  return (
    <SdkFieldLabel
      className={partClass(
        "text-sm font-medium text-foreground data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function FieldDescription({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldDescription>) {
  return (
    <SdkFieldDescription
      className={partClass("text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export function FieldError({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldError>) {
  return (
    <SdkFieldError
      className={partClass("text-xs font-medium text-destructive", className)}
      {...props}
    />
  );
}

export function FieldGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldGroup>) {
  return (
    <SdkFieldGroup
      className={partClass("flex flex-col gap-4", className)}
      {...props}
    />
  );
}

export function FieldSet({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldSet>) {
  return (
    <SdkFieldSet
      className={partClass("flex flex-col gap-3 border-0 p-0", className)}
      {...props}
    />
  );
}

export function FieldLegend({
  className,
  ...props
}: React.ComponentProps<typeof SdkFieldLegend>) {
  return (
    <SdkFieldLegend
      className={partClass("text-sm font-semibold text-foreground", className)}
      {...props}
    />
  );
}
