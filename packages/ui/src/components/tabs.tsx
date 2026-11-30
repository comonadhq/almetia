"use client";

import {
  Tabs as SdkTabs,
  TabsList as SdkTabsList,
  TabsPanel as SdkTabsPanel,
  TabsTab as SdkTabsTab,
} from "@ui-sdk/react/tabs";
import type * as React from "react";
import { partClass } from "../lib/utils";

export function Tabs({
  className,
  ...props
}: React.ComponentProps<typeof SdkTabs>) {
  return (
    <SdkTabs
      className={partClass("flex flex-col gap-3", className)}
      {...props}
    />
  );
}

export function TabsList({
  className,
  ...props
}: React.ComponentProps<typeof SdkTabsList>) {
  return (
    <SdkTabsList
      className={partClass(
        "inline-flex h-9 w-fit max-w-full items-center gap-1 overflow-x-auto rounded-material-base border-0 bg-gray-alpha-100 p-1 text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TabsTab({
  className,
  ...props
}: React.ComponentProps<typeof SdkTabsTab>) {
  return (
    <SdkTabsTab
      className={partClass(
        "m-0 inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-material-small border-0 bg-transparent px-3 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-selected:border-0 data-selected:bg-background data-selected:text-foreground data-selected:shadow-small dark:data-selected:bg-gray-alpha-200",
        className,
      )}
      {...props}
    />
  );
}

export function TabsPanel({
  className,
  ...props
}: React.ComponentProps<typeof SdkTabsPanel>) {
  return (
    <SdkTabsPanel className={partClass("outline-none", className)} {...props} />
  );
}
