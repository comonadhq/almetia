"use client";

import {
  Button,
  Progress,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@almetia/ui";
import { BookmarkCheck, Pin } from "lucide-react";
import { toProgressPercent } from "./reader-dual-progress";

export function ReaderDualProgress({
  currentProgress,
  savedProgress,
  scrollable,
  isDiverged,
  canMoveResumeHere,
  onJumpToSaved,
  onSetSavedHere,
  onReturnFocus,
}: {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly scrollable: boolean;
  readonly isDiverged: boolean;
  readonly canMoveResumeHere: boolean;
  readonly onJumpToSaved: () => void;
  readonly onSetSavedHere: () => void;
  readonly onReturnFocus?: () => void;
}) {
  const currentPercent = toProgressPercent(currentProgress);
  const savedPercent = toProgressPercent(savedProgress);
  const showSavedMarker = scrollable && savedPercent > 0;

  return (
    <div
      data-slot="reader-dual-progress"
      className="flex w-full min-w-0 flex-col gap-1"
    >
      <Progress
        value={currentPercent}
        max={100}
        getValueLabel={(_value, details) =>
          isDiverged
            ? `${details.formatted} current, ${savedPercent}% saved`
            : details.formatted
        }
        className="gap-1"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <ProgressLabel className="text-xs font-medium text-muted-foreground">
              Reading progress
            </ProgressLabel>
            <ProgressValue className="font-mono text-xs font-medium text-foreground" />
            {isDiverged ? (
              <span
                data-slot="reader-saved-readout"
                className="font-mono text-xs font-medium tabular-nums text-evergreen"
              >
                · Saved {savedPercent}%
              </span>
            ) : null}
          </div>

          {isDiverged ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-slot="reader-return-saved"
                className="h-6 gap-1 rounded-full bg-evergreen-surface px-2 text-xs font-medium text-evergreen hover:bg-evergreen/15"
                aria-label={`Return to saved reading position (${savedPercent}%)`}
                onClick={() => {
                  onJumpToSaved();
                  onReturnFocus?.();
                }}
              >
                <BookmarkCheck className="size-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">Return to {savedPercent}%</span>
              </Button>

              {canMoveResumeHere ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-slot="reader-set-saved-here"
                  className="h-6 gap-1 rounded-full bg-gray-alpha-100 px-2 text-xs font-medium text-foreground hover:bg-gray-alpha-200"
                  aria-label={`Move saved reading position here (${currentPercent}%)`}
                  onClick={() => {
                    onSetSavedHere();
                    onReturnFocus?.();
                  }}
                >
                  <Pin className="size-3 shrink-0" aria-hidden="true" />
                  <span>Set here</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="relative flex items-center py-1">
          <ProgressTrack className="h-1.5 w-full">
            {showSavedMarker ? (
              <span
                aria-hidden="true"
                data-slot="reader-saved-span"
                style={{ width: `${savedPercent}%` }}
                className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-evergreen/30 transition-[width] duration-150"
              />
            ) : null}
            <ProgressIndicator className="relative z-10" />
          </ProgressTrack>

          {scrollable ? (
            <span
              aria-hidden="true"
              data-slot="reader-current-marker"
              className="pointer-events-none absolute top-1/2 left-[clamp(4px,var(--progress-value,0%),calc(100%-4px))] z-10 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground ring-2 ring-background transition-[left] duration-150"
            />
          ) : null}

          {showSavedMarker ? (
            isDiverged ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-slot="reader-saved-marker"
                      aria-label={`Jump to saved reading position (${savedPercent}%)`}
                      style={{
                        left: `clamp(6px, ${savedPercent}%, calc(100% - 6px))`,
                      }}
                      className="absolute top-1/2 z-20 flex h-3.5 w-2.5 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-evergreen ring-2 ring-background transition-transform outline-none hover:scale-125 focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => {
                        onJumpToSaved();
                        onReturnFocus?.();
                      }}
                    />
                  }
                />
                <TooltipContent side="bottom">
                  Saved reading position ({savedPercent}%)
                </TooltipContent>
              </Tooltip>
            ) : (
              <span
                aria-hidden="true"
                data-slot="reader-saved-marker"
                style={{
                  left: `clamp(6px, ${savedPercent}%, calc(100% - 6px))`,
                }}
                className="pointer-events-none absolute top-1/2 z-10 h-3 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-evergreen ring-2 ring-background transition-[left] duration-150"
              />
            )
          ) : null}
        </div>
      </Progress>
    </div>
  );
}
