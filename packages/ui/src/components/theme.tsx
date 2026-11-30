"use client";

import {
  type ColorScheme,
  type ColorSchemeValue,
  createColorScheme,
  createLocalStorage,
} from "@ui-sdk/core";
import { Preferences, usePreference } from "@ui-sdk/react/preferences";
import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlIndicator as SdkSegmentedControlIndicator,
  SegmentedControlItem as SdkSegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { Monitor, Moon, Sun } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/utils";

export const THEME_STORAGE_KEY = "almetia-color-scheme";

export type ThemeChoice = ColorSchemeValue;

export function createThemePreference(
  storageKey: string = THEME_STORAGE_KEY,
): ColorScheme {
  return createColorScheme({
    global: true,
    storage: createLocalStorage(storageKey),
  });
}

export const colorScheme: ColorScheme = createThemePreference();

function isThemeChoice(value: string | null): value is ThemeChoice {
  return value === "light" || value === "dark" || value === "system";
}

export function ThemePreferences({
  children,
  nonce,
  preference = colorScheme,
}: {
  readonly children: React.ReactNode;
  readonly nonce?: string;
  readonly preference?: ColorScheme;
}) {
  return (
    <Preferences preferences={[preference]} nonce={nonce}>
      {children}
    </Preferences>
  );
}

const THEME_OPTIONS: readonly {
  readonly value: ThemeChoice;
  readonly label: string;
  readonly icon: React.ComponentType<{ readonly className?: string }>;
}[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "system", label: "System", icon: Monitor },
  { value: "dark", label: "Dark", icon: Moon },
];

export function ThemeSwitch({
  className,
  label = "Theme",
  preference = colorScheme,
}: {
  readonly className?: string;
  readonly label?: string;
  readonly preference?: ColorScheme;
}) {
  const { value } = usePreference(preference);

  return (
    <SdkSegmentedControl
      aria-label={label}
      value={value}
      onValueChange={(next, details) => {
        if (isThemeChoice(next)) {
          preference.set(next, {
            reason: "press",
            event: details.event,
          });
        }
      }}
      className={cn(
        "relative isolate inline-flex h-8 items-center rounded-material-base border border-input bg-muted p-0.5 text-muted-foreground",
        className,
      )}
    >
      <SdkSegmentedControlIndicator className="pointer-events-none absolute top-(--segmented-control-indicator-top) left-(--segmented-control-indicator-left) -z-10 h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width) rounded-sm bg-background shadow-small transition-[top,left,width,height] duration-150 data-[activation-direction=none]:transition-none" />
      {THEME_OPTIONS.map((option) => {
        const Icon = option.icon;
        return (
          <SdkSegmentedControlItem
            key={option.value}
            value={option.value}
            className="inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-sm px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-checked:text-foreground"
          >
            <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{option.label}</span>
          </SdkSegmentedControlItem>
        );
      })}
    </SdkSegmentedControl>
  );
}
