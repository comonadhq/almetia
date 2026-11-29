"use client";

import { Button as SdkButton } from "@ui-sdk/react/button";
import type { VariantProps } from "class-variance-authority";
import type * as React from "react";
import { partClass } from "../lib/utils";
import { buttonVariants } from "./button-variants";

export { buttonVariants };

export function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<typeof SdkButton> &
  VariantProps<typeof buttonVariants>) {
  return (
    <SdkButton
      data-variant={variant}
      data-size={size}
      className={partClass(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
