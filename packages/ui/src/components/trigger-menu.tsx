"use client";

import {
  createTriggerMenuController,
  type TextEditorAdapter,
  type TriggerDefinition,
  TriggerMenu as SdkTriggerMenu,
  TriggerMenuContent as SdkTriggerMenuContent,
  type TriggerMenuController,
  type TriggerMenuData,
  type TriggerMenuDataItem,
  TriggerMenuEmpty as SdkTriggerMenuEmpty,
  TriggerMenuGroup as SdkTriggerMenuGroup,
  TriggerMenuGroupLabel as SdkTriggerMenuGroupLabel,
  TriggerMenuHint as SdkTriggerMenuHint,
  TriggerMenuInput as SdkTriggerMenuInput,
  TriggerMenuItem as SdkTriggerMenuItem,
  TriggerMenuItemIcon as SdkTriggerMenuItemIcon,
  TriggerMenuList as SdkTriggerMenuList,
  type TriggerMenuSelectDetails,
  TriggerMenuSeparator as SdkTriggerMenuSeparator,
  TriggerMenuStatus as SdkTriggerMenuStatus,
  textFieldAdapter,
} from "@ui-sdk/react/trigger-menu";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createTriggerMenuController, textFieldAdapter };
export type {
  TextEditorAdapter,
  TriggerDefinition,
  TriggerMenuController,
  TriggerMenuData,
  TriggerMenuDataItem,
  TriggerMenuSelectDetails,
};

export const TriggerMenu = SdkTriggerMenu;

const INPUT_BASE =
  "w-full min-w-0 min-h-48 resize-y rounded-material-base border-0 bg-gray-alpha-100 px-3 py-2 text-sm text-foreground transition-colors outline-none placeholder:text-muted-foreground hover:bg-gray-alpha-200 focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring data-invalid:ring-2 data-invalid:ring-destructive disabled:cursor-not-allowed disabled:opacity-50";

export function TriggerMenuInput({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuInput>) {
  return (
    <SdkTriggerMenuInput
      className={partClass(INPUT_BASE, className)}
      {...props}
    />
  );
}

export function TriggerMenuContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuContent>) {
  return (
    <SdkTriggerMenuContent
      sideOffset={sideOffset}
      className={partClass(
        "z-50 min-w-64 max-w-sm overflow-x-hidden overflow-y-auto rounded-material-menu border-0 bg-background p-1 text-foreground shadow-menu outline-none origin-(--transform-origin) transition-[opacity,scale] duration-150 data-ending-style:scale-96 data-ending-style:opacity-0 data-starting-style:scale-96 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuList({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuList>) {
  return (
    <SdkTriggerMenuList
      className={partClass(
        "flex max-h-64 flex-col gap-0.5 overflow-y-auto outline-none aria-busy:opacity-60",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuItem({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuItem>) {
  return (
    <SdkTriggerMenuItem
      className={partClass(
        "relative flex cursor-pointer items-center justify-between gap-2 rounded-material-base px-2.5 py-1.5 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuItemIcon({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuItemIcon>) {
  return (
    <SdkTriggerMenuItemIcon
      className={partClass(
        "size-4 shrink-0 text-muted-foreground data-mirror:rtl:-scale-x-100",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuGroup({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuGroup>) {
  return (
    <SdkTriggerMenuGroup
      className={partClass("flex flex-col gap-0.5", className)}
      {...props}
    />
  );
}

export function TriggerMenuGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuGroupLabel>) {
  return (
    <SdkTriggerMenuGroupLabel
      className={partClass(
        "px-2.5 py-1 text-xs font-medium text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuSeparator>) {
  return (
    <SdkTriggerMenuSeparator
      className={partClass("my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

export function TriggerMenuEmpty({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuEmpty>) {
  return (
    <SdkTriggerMenuEmpty
      className={partClass(
        "px-2.5 py-2 text-xs text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuStatus({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuStatus>) {
  return (
    <SdkTriggerMenuStatus
      className={partClass(
        "px-2.5 py-1 text-xs text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TriggerMenuHint({
  className,
  ...props
}: React.ComponentProps<typeof SdkTriggerMenuHint>) {
  return (
    <SdkTriggerMenuHint
      className={partClass(
        "pointer-events-none text-xs text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
