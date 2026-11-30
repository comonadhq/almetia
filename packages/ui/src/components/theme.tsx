"use client";

import {
  type ColorScheme,
  type ColorSchemeValue,
  createColorScheme,
  createLocalStorage,
} from "@ui-sdk/core";
import { Preferences, usePreference } from "@ui-sdk/react/preferences";
import { Monitor, Moon, Sun } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/utils";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "./segmented-control";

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
    <SegmentedControl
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
      className={cn("h-8", className)}
    >
      <SegmentedControlIndicator />
      {THEME_OPTIONS.map((option) => {
        const Icon = option.icon;
        return (
          <SegmentedControlItem
            key={option.value}
            value={option.value}
            className="h-7 flex-1 gap-1 px-2"
          >
            <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{option.label}</span>
          </SegmentedControlItem>
        );
      })}
    </SegmentedControl>
  );
}
