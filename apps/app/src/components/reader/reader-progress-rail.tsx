"use client";

import { toProgressPercent } from "@almetia/schemas";
import {
  Button,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Progress,
  ProgressIndicator,
  ProgressTrack,
} from "@almetia/ui";
import { BookmarkCheck, Pin } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

function ReturnHint({
  percent,
  onReturn,
  trigger,
}: {
  readonly percent: number;
  readonly onReturn: () => void;
  readonly trigger: RefObject<HTMLButtonElement | null>;
}) {
  const [visible, setVisible] = useState(true);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const hint = button.current;
    const position = trigger.current;
    return () => {
      if (hint && document.activeElement === hint)
        position?.focus({ preventScroll: true });
    };
  }, [trigger]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!button.current?.matches(":focus, :hover")) setVisible(false);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <Button
      ref={button}
      type="button"
      variant="ghost"
      className="absolute top-full left-1/2 mt-3 h-11 -translate-x-1/2 rounded-full bg-background px-4 text-sm text-evergreen shadow-menu transition-opacity duration-[120ms] hover:bg-evergreen-surface motion-reduce:transition-none"
      onClick={onReturn}
      onBlur={() => setVisible(false)}
    >
      <BookmarkCheck aria-hidden="true" />
      <span>
        Return to {percent}%{" "}
        <span className="sr-only">saved reading position</span>
      </span>
    </Button>
  );
}

export function ReaderDualProgress({
  currentProgress,
  savedProgress,
  scrollable,
  isDiverged,
  canMoveResumeHere,
  onJumpToSaved,
  onSetSavedHere,
}: {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly scrollable: boolean;
  readonly isDiverged: boolean;
  readonly canMoveResumeHere: boolean;
  readonly onJumpToSaved: () => void;
  readonly onSetSavedHere: () => void;
}) {
  const current = toProgressPercent(currentProgress);
  const saved = toProgressPercent(savedProgress);
  const showSaved = scrollable && isDiverged;
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const wasDiverged = useRef(showSaved);
  useEffect(() => {
    if (wasDiverged.current && !showSaved && open) {
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    }
    wasDiverged.current = showSaved;
  }, [showSaved, open]);
  const label = `${current}% current, ${saved}% saved`;

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          ref={trigger}
          variant="ghost"
          className="h-11 min-w-11 px-1 text-xs font-normal text-muted-foreground tabular-nums"
          aria-label={`Reading position, ${label}`}
        >
          {current}%
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-fit max-w-[calc(100vw-1rem)] gap-2 p-3 motion-reduce:transition-none"
        >
          <PopoverTitle>Reading position</PopoverTitle>
          <span className="text-sm text-muted-foreground tabular-nums">
            {label}
          </span>
          {showSaved ? (
            <div className="flex flex-wrap gap-1">
              <PopoverClose
                className="min-h-11"
                variant="secondary"
                onClick={onJumpToSaved}
              >
                <BookmarkCheck aria-hidden="true" />
                Return to {saved}%
              </PopoverClose>
              {canMoveResumeHere ? (
                <PopoverClose
                  className="min-h-11"
                  variant="ghost"
                  onClick={onSetSavedHere}
                >
                  <Pin aria-hidden="true" />
                  <span>
                    Set here{" "}
                    <span className="sr-only">
                      ({current}% saved reading position)
                    </span>
                  </span>
                </PopoverClose>
              ) : null}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      <Progress
        aria-label="Reading progress"
        value={current}
        max={100}
        getValueLabel={() => label}
        className="absolute inset-x-0 bottom-0 gap-0"
      >
        <ProgressTrack className="h-0.5 rounded-none bg-gray-alpha-100">
          <ProgressIndicator
            data-reader-marker="current"
            className="rounded-none bg-evergreen duration-[120ms] motion-reduce:transition-none"
          />
        </ProgressTrack>
        {showSaved ? (
          <span
            aria-hidden="true"
            data-reader-marker="saved"
            style={{ left: `clamp(3px, ${saved}%, calc(100% - 3px))` }}
            className="pointer-events-none absolute top-1/2 h-2.5 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-evergreen ring-2 ring-background"
          />
        ) : null}
      </Progress>
      {showSaved && !open ? (
        <ReturnHint
          trigger={trigger}
          percent={saved}
          onReturn={() => {
            onJumpToSaved();
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </>
  );
}
