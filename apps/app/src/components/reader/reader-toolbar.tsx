"use client";

import {
  type HotkeyCatalog,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Progress,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
  Toggle,
  ToggleGroup,
  Toolbar,
  ToolbarSeparator,
  useHotkeys,
  usePreference,
  useShortcutHint,
} from "@almetia/ui";
import { Search, Type } from "lucide-react";
import {
  fontSizePresetToNumber,
  isReaderFontFamily,
  isReaderMeasure,
  lineHeightPresetToNumber,
  numericFontSizeToPreset,
  numericLineHeightToPreset,
  type ReaderPreferenceSet,
} from "./reader-preferences";

const READER_TOOLBAR_HOTKEYS = {
  findInDocument: {
    keys: "mod+f",
    description: "Find in Document",
    group: "Reader",
    allowInInput: true,
  },
} as const satisfies HotkeyCatalog;

export function ReaderToolbar({
  preferences,
  readingProgress,
  findOpen,
  onFindOpenChange,
  onFindRequest,
}: {
  readonly preferences: ReaderPreferenceSet;
  readonly readingProgress: number;
  readonly findOpen: boolean;
  readonly onFindOpenChange: (open: boolean) => void;
  readonly onFindRequest?: (() => void) | undefined;
}) {
  const { value: fontFamily } = usePreference(preferences.fontFamily);
  const { value: fontSize } = usePreference(preferences.fontSize);
  const { value: lineHeight } = usePreference(preferences.lineHeight);
  const { value: measure } = usePreference(preferences.measure);
  const findShortcut = useShortcutHint("mod+f");

  useHotkeys(READER_TOOLBAR_HOTKEYS, {
    findInDocument: () => {
      if (onFindRequest !== undefined) {
        onFindRequest();
      } else {
        onFindOpenChange(true);
      }
    },
  });

  const percent = Math.round(Math.min(1, Math.max(0, readingProgress)) * 100);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-material-base bg-gray-alpha-100 px-3 py-2">
      <div className="min-w-36 flex-1">
        <Progress value={percent} max={100}>
          <div className="flex items-center justify-between gap-2">
            <ProgressLabel>Reading progress</ProgressLabel>
            <ProgressValue />
          </div>
          <ProgressTrack>
            <ProgressIndicator />
          </ProgressTrack>
        </Progress>
      </div>

      <Toolbar aria-label="Reader controls" className="bg-transparent p-0">
        <Toggle
          aria-keyshortcuts={findShortcut.ariaKeyshortcuts}
          pressed={findOpen}
          onPressedChange={onFindOpenChange}
        >
          <Search className="size-3.5" aria-hidden="true" />
          <span>
            Find <span className="sr-only">in Document</span>
          </span>
          <kbd
            aria-hidden="true"
            className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
          >
            {findShortcut.text}
          </kbd>
        </Toggle>
        <ToolbarSeparator />
        <Popover>
          <PopoverTrigger
            variant="ghost"
            size="sm"
            aria-label="Reading appearance"
          >
            <Type className="size-3.5" aria-hidden="true" />
            <span>Aa</span>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72">
            <PopoverTitle>Reading appearance</PopoverTitle>

            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  Typeface
                </span>
                <ToggleGroup
                  aria-label="Typeface"
                  value={[fontFamily]}
                  deselectable={false}
                  onValueChange={(next) => {
                    const selected = next[0];
                    if (
                      selected !== undefined &&
                      isReaderFontFamily(selected)
                    ) {
                      preferences.fontFamily.set(selected);
                    }
                  }}
                >
                  <Toggle value="serif" className="flex-1">
                    Serif
                  </Toggle>
                  <Toggle value="sans" className="flex-1">
                    Sans
                  </Toggle>
                  <Toggle value="mono" className="flex-1">
                    Mono
                  </Toggle>
                </ToggleGroup>
              </div>

              <Slider
                min={16}
                max={24}
                step={2}
                value={fontSizePresetToNumber(fontSize)}
                format={(v) => `${v} px`}
                onValueChange={(next) => {
                  if (typeof next === "number") {
                    preferences.fontSize.set(numericFontSizeToPreset(next));
                  }
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Font size
                  </span>
                  <SliderValue />
                </div>
                <SliderControl>
                  <SliderTrack>
                    <SliderIndicator />
                    <SliderThumb aria-label="Font size" />
                  </SliderTrack>
                </SliderControl>
              </Slider>

              <Slider
                min={1.5}
                max={1.9}
                step={0.2}
                value={lineHeightPresetToNumber(lineHeight)}
                format={(v) => v.toFixed(1)}
                onValueChange={(next) => {
                  if (typeof next === "number") {
                    preferences.lineHeight.set(numericLineHeightToPreset(next));
                  }
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Line height
                  </span>
                  <SliderValue />
                </div>
                <SliderControl>
                  <SliderTrack>
                    <SliderIndicator />
                    <SliderThumb aria-label="Line height" />
                  </SliderTrack>
                </SliderControl>
              </Slider>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  Line width
                </span>
                <ToggleGroup
                  aria-label="Line width"
                  value={[measure]}
                  deselectable={false}
                  onValueChange={(next) => {
                    const selected = next[0];
                    if (selected !== undefined && isReaderMeasure(selected)) {
                      preferences.measure.set(selected);
                    }
                  }}
                >
                  <Toggle value="narrow" className="flex-1">
                    Narrow
                  </Toggle>
                  <Toggle value="comfortable" className="flex-1">
                    Medium
                  </Toggle>
                  <Toggle value="wide" className="flex-1">
                    Wide
                  </Toggle>
                </ToggleGroup>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </Toolbar>
    </div>
  );
}
