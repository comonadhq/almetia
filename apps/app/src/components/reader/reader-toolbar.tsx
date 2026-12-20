"use client";

import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
  type HotkeyCatalog,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
  Toggle,
  ToggleGroup,
  ToolbarButton,
  usePreference,
} from "@almetia/ui";
import {
  fontSizePresetToNumber,
  isReaderFontFamily,
  isReaderMeasure,
  lineHeightPresetToNumber,
  numericFontSizeToPreset,
  numericLineHeightToPreset,
  type ReaderPreferenceSet,
} from "./reader-preferences";

export const READER_TOOLBAR_HOTKEYS = {
  findInDocument: {
    keys: "mod+f",
    description: "Find in Document",
    group: "Reader",
    allowInInput: true,
  },
} as const satisfies HotkeyCatalog;

export function ReaderAppearancePopover({
  preferences,
  compact,
  onClose,
  onBeforePreferenceChange,
}: {
  readonly preferences: ReaderPreferenceSet;
  readonly compact: boolean;
  readonly onClose: () => void;
  readonly onBeforePreferenceChange?: () => void;
}) {
  const { value: fontFamily } = usePreference(preferences.fontFamily);
  const { value: fontSize } = usePreference(preferences.fontSize);
  const { value: lineHeight } = usePreference(preferences.lineHeight);
  const { value: measure } = usePreference(preferences.measure);

  const controls = (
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
            if (selected !== undefined && isReaderFontFamily(selected)) {
              onBeforePreferenceChange?.();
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
            onBeforePreferenceChange?.();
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
            onBeforePreferenceChange?.();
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
              onBeforePreferenceChange?.();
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
  );
  if (compact) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        <DialogBackdrop />
        <DialogContent
          finalFocus="[aria-label='More document actions']"
          className="max-h-[90dvh] max-w-xs overflow-y-auto p-3 motion-reduce:transition-none"
        >
          <DialogTitle>Reading appearance</DialogTitle>
          {controls}
          <DialogClose>Done</DialogClose>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Popover>
      <ToolbarButton
        render={<PopoverTrigger variant="ghost" size="sm" />}
        className="size-11 px-0 font-serif text-lg"
        aria-label="Reading appearance"
      >
        Aa
      </ToolbarButton>
      <PopoverContent
        align="end"
        className="max-h-[85dvh] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto motion-reduce:transition-none"
      >
        <PopoverTitle>Reading appearance</PopoverTitle>
        {controls}
      </PopoverContent>
    </Popover>
  );
}
