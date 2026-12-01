"use client";

import {
  createSwitchController,
  Switch as SdkSwitch,
  type SwitchController,
  SwitchThumb as SdkSwitchThumb,
} from "@ui-sdk/react/switch";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createSwitchController };
export type { SwitchController };

export function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SdkSwitch>) {
  return (
    <SdkSwitch
      className={partClass(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-gray-alpha-300 p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-checked:bg-primary data-invalid:ring-2 data-invalid:ring-destructive data-disabled:cursor-not-allowed data-disabled:opacity-50 data-readonly:cursor-default",
        className,
      )}
      {...props}
    />
  );
}

export function SwitchThumb({
  className,
  ...props
}: React.ComponentProps<typeof SdkSwitchThumb>) {
  return (
    <SdkSwitchThumb
      className={partClass(
        "pointer-events-none block size-4 translate-x-0 rounded-full bg-background shadow-sm transition-transform duration-150 data-checked:translate-x-4 rtl:data-checked:-translate-x-4",
        className,
      )}
      {...props}
    />
  );
}
