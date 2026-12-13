"use client";

import {
  Button,
  Progress,
  ProgressIndicator,
  ProgressTrack,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@almetia/ui";
import { BookmarkCheck, Pin } from "lucide-react";
import type * as React from "react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { toProgressPercent } from "./reader-dual-progress";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function ReaderDualProgress({
  currentProgress,
  savedProgress,
  scrollable,
  isDiverged,
  canMoveResumeHere,
  onJumpToSaved,
  onSetSavedHere,
  onReturnFocus,
  trailingAction,
}: {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly scrollable: boolean;
  readonly isDiverged: boolean;
  readonly canMoveResumeHere: boolean;
  readonly onJumpToSaved: () => void;
  readonly onSetSavedHere: () => void;
  readonly onReturnFocus?: () => void;
  readonly trailingAction?: React.ReactNode;
}) {
  const currentPercent = toProgressPercent(currentProgress);
  const savedPercent = toProgressPercent(savedProgress);
  const showSavedMarker = scrollable && savedPercent > 0;
  const focusedDivergenceNodeRef = useRef<HTMLElement | null>(null);

  const handleDivergenceFocus = (event: React.FocusEvent<HTMLElement>) => {
    focusedDivergenceNodeRef.current = event.currentTarget;
  };

  const handleDivergenceBlur = (event: React.FocusEvent<HTMLElement>) => {
    if (
      focusedDivergenceNodeRef.current === event.currentTarget &&
      event.currentTarget.isConnected
    ) {
      focusedDivergenceNodeRef.current = null;
    }
  };

  useIsomorphicLayoutEffect(() => {
    const focused = focusedDivergenceNodeRef.current;
    if (focused !== null && !focused.isConnected) {
      focusedDivergenceNodeRef.current = null;
      if (
        document.activeElement === document.body ||
        document.activeElement === null
      ) {
        onReturnFocus?.();
      }
    }
  }, [canMoveResumeHere, isDiverged, onReturnFocus, showSavedMarker]);

  return (
    <div
      data-slot="reader-dual-progress"
      className="flex w-full min-w-0 flex-col gap-1"
    >
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            Reading progress
          </span>
          <span className="font-mono text-xs font-medium tabular-nums text-foreground">
            {currentPercent}%
          </span>
          {isDiverged ? (
            <span
              data-slot="reader-saved-readout"
              className="font-mono text-xs font-medium tabular-nums text-evergreen"
            >
              · Saved {savedPercent}%
            </span>
          ) : null}
        </div>

        {isDiverged || trailingAction !== undefined ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {isDiverged ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 rounded-full bg-evergreen-surface px-2 text-xs font-medium text-evergreen hover:bg-evergreen/15"
                  onFocus={handleDivergenceFocus}
                  onBlur={handleDivergenceBlur}
                  onClick={() => {
                    onJumpToSaved();
                    onReturnFocus?.();
                  }}
                >
                  <BookmarkCheck
                    className="size-3 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="tabular-nums">
                    Return to {savedPercent}%{" "}
                    <span className="sr-only">saved reading position</span>
                  </span>
                </Button>

                {canMoveResumeHere ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 gap-1 rounded-full bg-gray-alpha-100 px-2 text-xs font-medium text-foreground hover:bg-gray-alpha-200"
                    onFocus={handleDivergenceFocus}
                    onBlur={handleDivergenceBlur}
                    onClick={() => {
                      onSetSavedHere();
                      onReturnFocus?.();
                    }}
                  >
                    <Pin className="size-3 shrink-0" aria-hidden="true" />
                    <span>
                      Set here{" "}
                      <span className="sr-only">
                        ({currentPercent}% saved reading position)
                      </span>
                    </span>
                  </Button>
                ) : null}
              </>
            ) : null}
            {trailingAction}
          </div>
        ) : null}
      </div>

      <div className="relative flex items-center py-1">
        <Progress
          aria-label="Reading progress"
          value={currentPercent}
          max={100}
          getValueLabel={(_value, details) =>
            isDiverged
              ? `${details.formatted} current, ${savedPercent}% saved`
              : details.formatted
          }
          className="relative w-full gap-0"
        >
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
              data-reader-marker="current"
              className="pointer-events-none absolute top-1/2 left-[clamp(5px,var(--progress-value,0%),calc(100%-5px))] z-10 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground ring-2 ring-background transition-[left] duration-150"
            />
          ) : null}
        </Progress>

        {showSavedMarker ? (
          isDiverged ? (
            <Tooltip>
              <TooltipTrigger
                type="button"
                data-reader-marker="saved"
                aria-label={`Jump to saved reading position (${savedPercent}%)`}
                style={{
                  left: `clamp(10px, ${savedPercent}%, calc(100% - 10px))`,
                }}
                className="group absolute top-1/2 z-20 flex size-5 min-w-0 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onFocus={handleDivergenceFocus}
                onBlur={handleDivergenceBlur}
                onClick={() => {
                  onJumpToSaved();
                  onReturnFocus?.();
                }}
              >
                <span
                  aria-hidden="true"
                  className="h-3.5 w-1.5 rounded-full bg-evergreen ring-2 ring-background transition-transform group-hover:scale-125"
                />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                Saved reading position ({savedPercent}%)
              </TooltipContent>
            </Tooltip>
          ) : (
            <span
              aria-hidden="true"
              data-reader-marker="saved"
              style={{
                left: `clamp(6px, ${savedPercent}%, calc(100% - 6px))`,
              }}
              className="pointer-events-none absolute top-1/2 z-10 h-3 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-evergreen ring-2 ring-background transition-[left] duration-150"
            />
          )
        ) : null}
      </div>
    </div>
  );
}
