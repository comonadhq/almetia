"use client";

import { Separator as SdkSeparator } from "@ui-sdk/react/separator";
import type * as React from "react";
import { partClass } from "../lib/utils";

export function Separator({
  className,
  ...props
}: React.ComponentProps<typeof SdkSeparator>) {
  return (
    <SdkSeparator
      className={partClass(
        "shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-auto data-[orientation=vertical]:w-px data-[orientation=vertical]:self-stretch",
        className,
      )}
      {...props}
    />
  );
}
