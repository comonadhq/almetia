"use client";

import {
  Toolbar,
  ToolbarButton,
  ToolbarInput,
  ToolbarSeparator,
} from "@almetia/ui";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

export function ReaderFindBar({
  query,
  matchCount,
  activeMatchIndex,
  focusRequestSeq = 0,
  onQueryChange,
  onPrevious,
  onNext,
  onClose,
}: {
  readonly query: string;
  readonly matchCount: number;
  readonly activeMatchIndex: number;
  readonly focusRequestSeq?: number | undefined;
  readonly onQueryChange: (value: string) => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) {
      return;
    }
    input.focus({ preventScroll: true });
    input.select();
  }, [focusRequestSeq]);

  const counterLabel =
    matchCount === 0
      ? "0 / 0"
      : `${Math.min(activeMatchIndex + 1, matchCount)} / ${matchCount}`;

  return (
    <Toolbar
      aria-label="Find in Document bar"
      className="w-full justify-between"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ToolbarInput
          ref={inputRef}
          aria-label="Search passage text"
          placeholder="Find in Document..."
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (event.shiftKey) {
                onPrevious();
              } else {
                onNext();
              }
            } else if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
          className="min-w-0 flex-1"
        />
        <span
          aria-live="polite"
          className="shrink-0 px-1 text-xs font-medium tabular-nums text-muted-foreground"
        >
          {counterLabel}
        </span>
      </div>

      <div className="flex items-center gap-1">
        <ToolbarSeparator />
        <ToolbarButton
          aria-label="Previous match"
          disabled={matchCount === 0}
          onClick={onPrevious}
        >
          <ChevronUp className="size-3.5" aria-hidden="true" />
        </ToolbarButton>
        <ToolbarButton
          aria-label="Next match"
          disabled={matchCount === 0}
          onClick={onNext}
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </ToolbarButton>
        <ToolbarButton aria-label="Close find" onClick={onClose}>
          <X className="size-3.5" aria-hidden="true" />
        </ToolbarButton>
      </div>
    </Toolbar>
  );
}
