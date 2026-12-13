"use client";

import { ariaKeyshortcuts, Button } from "@almetia/ui";
import { Pin } from "lucide-react";

export function ReviewPinQuoteButton({
  pinned,
  busy,
  disabled,
  onToggle,
}: {
  readonly pinned: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const label = busy
    ? pinned
      ? "Unpinning..."
      : "Pinning..."
    : pinned
      ? "Pinned for Today"
      : "Quote of the Day";

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-pressed={pinned ? "" : undefined}
      aria-pressed={pinned}
      aria-keyshortcuts={ariaKeyshortcuts("p")}
      disabled={busy || disabled}
      focusableWhenDisabled={busy && !disabled}
      className="group data-disabled:opacity-50 data-pressed:bg-evergreen-surface data-pressed:text-evergreen data-pressed:hover:bg-evergreen-surface/90"
      onClick={onToggle}
    >
      <Pin
        className="size-3.5 group-data-pressed:fill-current"
        aria-hidden="true"
      />
      <span>{label}</span>
      <kbd
        aria-hidden="true"
        className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
      >
        p
      </kbd>
    </Button>
  );
}
