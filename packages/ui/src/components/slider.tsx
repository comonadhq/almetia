"use client";

import {
  createSliderController,
  Slider as SdkSlider,
  SliderControl as SdkSliderControl,
  SliderIndicator as SdkSliderIndicator,
  SliderThumb as SdkSliderThumb,
  SliderTrack as SdkSliderTrack,
  SliderValue as SdkSliderValue,
} from "@ui-sdk/react/slider";
import type * as React from "react";
import { partClass } from "../lib/utils";

export { createSliderController };

export function Slider<Value extends number | number[] = number>({
  className,
  ...props
}: React.ComponentProps<typeof SdkSlider<Value>>) {
  return (
    <SdkSlider
      className={partClass(
        "flex w-full min-w-0 flex-col gap-2 select-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function SliderValue({
  className,
  ...props
}: React.ComponentProps<typeof SdkSliderValue>) {
  return (
    <SdkSliderValue
      className={partClass(
        "text-xs font-medium tabular-nums text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function SliderControl({
  className,
  ...props
}: React.ComponentProps<typeof SdkSliderControl>) {
  return (
    <SdkSliderControl
      className={partClass(
        "flex h-6 w-full cursor-pointer touch-none items-center data-disabled:cursor-not-allowed",
        className,
      )}
      {...props}
    />
  );
}

export function SliderTrack({
  className,
  ...props
}: React.ComponentProps<typeof SdkSliderTrack>) {
  return (
    <SdkSliderTrack
      className={partClass(
        "relative h-1.5 w-full rounded-full bg-gray-alpha-200",
        className,
      )}
      {...props}
    />
  );
}

export function SliderIndicator({
  className,
  ...props
}: React.ComponentProps<typeof SdkSliderIndicator>) {
  return (
    <SdkSliderIndicator
      className={partClass(
        "absolute h-full rounded-full bg-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function SliderThumb({
  className,
  ...props
}: React.ComponentProps<typeof SdkSliderThumb>) {
  return (
    <SdkSliderThumb
      className={partClass(
        "block size-4 rounded-full bg-background shadow-small ring-1 ring-gray-alpha-400 transition-transform outline-none hover:scale-105 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background data-dragging:scale-110",
        className,
      )}
      {...props}
    />
  );
}
