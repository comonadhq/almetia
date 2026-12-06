"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import {
  type HotkeyCatalog,
  listShortcutHelp,
  type ShortcutHelpSection,
  useHotkeys,
} from "../lib/hotkeys";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog";
import { Separator } from "./separator";

const HELP_DIALOG_HOTKEYS = {
  openHelp: {
    keys: "shift+?",
    description: "Show keyboard shortcuts",
    group: "General",
    allowInInput: false,
  },
} as const satisfies HotkeyCatalog;

export interface ShortcutHelpDialogProps {
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly sections?: readonly ShortcutHelpSection[];
  readonly enableHotkey?: boolean;
  readonly title?: string;
  readonly description?: string;
}

export function ShortcutHelpDialog({
  open: controlledOpen,
  onOpenChange,
  sections: controlledSections,
  enableHotkey = true,
  title = "Keyboard shortcuts",
  description = "Shortcuts active on this view.",
}: ShortcutHelpDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [snapshotSections, setSnapshotSections] = useState<
    readonly ShortcutHelpSection[]
  >([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const open = controlledOpen ?? uncontrolledOpen;
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (
      open &&
      controlledSections === undefined &&
      snapshotSections.length === 0
    ) {
      setSnapshotSections(listShortcutHelp());
    } else if (!open && snapshotSections.length > 0) {
      setSnapshotSections([]);
    }
  }
  const sections = controlledSections ?? snapshotSections;

  function setDialogOpen(next: boolean) {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
  }

  useHotkeys(HELP_DIALOG_HOTKEYS, {
    openHelp:
      enableHotkey && !open
        ? () => {
            previousFocusRef.current =
              typeof document !== "undefined" &&
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
            setSnapshotSections(listShortcutHelp());
            setDialogOpen(true);
          }
        : false,
  });

  useEffect(() => {
    if (wasOpenRef.current && !open) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target !== null && target.isConnected) {
        queueMicrotask(() => {
          if (target.isConnected) {
            target.focus();
          }
        });
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <DialogBackdrop />
      <DialogContent className="max-w-md gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </div>
          <DialogClose className="h-8 px-2.5 text-xs">Close</DialogClose>
        </div>

        {sections.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No keyboard shortcuts are active right now.
          </p>
        ) : (
          <div className="flex max-h-80 flex-col gap-4 overflow-y-auto pr-1">
            {sections.map((section, index) => (
              <Fragment key={section.group}>
                {index > 0 ? <Separator decorative /> : null}
                <section
                  aria-label={section.group}
                  className="flex flex-col gap-2"
                >
                  <h3 className="text-xs font-medium text-muted-foreground">
                    {section.group}
                  </h3>
                  <dl className="flex flex-col gap-1.5">
                    {section.rows.map((row) => (
                      <div
                        key={`${row.keys}-${row.description}`}
                        className="flex items-center justify-between gap-4 text-sm"
                      >
                        <dt className="text-foreground">{row.description}</dt>
                        <dd>
                          <kbd
                            data-slot="kbd"
                            className="inline-flex items-center rounded-sm bg-gray-alpha-100 px-1.5 py-0.5 font-mono text-xs text-foreground"
                          >
                            {row.hint}
                          </kbd>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              </Fragment>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
