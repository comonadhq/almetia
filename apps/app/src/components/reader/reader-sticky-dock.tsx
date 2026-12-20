"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Button,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Toolbar,
  ToolbarButton,
  useHotkeys,
  useShortcutHint,
} from "@almetia/ui";
import {
  Check,
  Clock,
  Folder,
  Highlighter,
  Inbox,
  MoreHorizontal,
  RefreshCw,
  Search,
  Sprout,
  Trash2,
  Type,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReaderFindBar } from "./reader-find-bar";
import type { ReaderPreferenceSet } from "./reader-preferences";
import type { ProgrammaticScrollOptions } from "./reader-progress";
import { ReaderDualProgress } from "./reader-progress-rail";
import {
  READER_TOOLBAR_HOTKEYS,
  ReaderAppearancePopover,
} from "./reader-toolbar";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function ReaderStickyDock({
  backLink,
  readingStatus,
  brainStatus,
  busyTriage,
  busyRefresh,
  canRefreshCopy,
  onOpenDetails,
  onDelete,
  preferences,
  currentProgress,
  savedProgress,
  scrollable,
  isDiverged,
  canMoveResumeHere,
  findOpen,
  findQuery,
  findMatchCount,
  activeMatchIndex,
  findFocusSeq,
  onTriageChange,
  onToggleKeep,
  onRefreshCopy,
  onJumpToSaved,
  onSetSavedHere,
  onBeforeTypographyChange,
  onFindRequest,
  onFindOpenChange,
  onFindQueryChange,
  onFindPrevious,
  onFindNext,
  onFindClose,
  onDockHeightChange,
  onProgrammaticScroll,
}: {
  readonly backLink: React.ReactNode;
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
  readonly busyTriage: boolean;
  readonly busyRefresh: boolean;
  readonly canRefreshCopy: boolean;
  readonly onOpenDetails: (section: "highlights" | "projects") => void;
  readonly onDelete: () => void;
  readonly preferences: ReaderPreferenceSet;
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly scrollable: boolean;
  readonly isDiverged: boolean;
  readonly canMoveResumeHere: boolean;
  readonly findOpen: boolean;
  readonly findQuery: string;
  readonly findMatchCount: number;
  readonly activeMatchIndex: number;
  readonly findFocusSeq: number;
  readonly onTriageChange: (nextStatus: TriageState) => void;
  readonly onToggleKeep: () => void;
  readonly onRefreshCopy: () => void;
  readonly onJumpToSaved: () => void;
  readonly onSetSavedHere: () => void;
  readonly onBeforeTypographyChange?: () => void;
  readonly onFindRequest: () => void;
  readonly onFindOpenChange: (open: boolean) => void;
  readonly onFindQueryChange: (value: string) => void;
  readonly onFindPrevious: () => void;
  readonly onFindNext: () => void;
  readonly onFindClose: () => void;
  readonly onDockHeightChange?: (height: number) => void;
  readonly onProgrammaticScroll?: (
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) => void;
}) {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const findButtonRef = useRef<HTMLButtonElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const dockHeightRef = useRef<number | null>(null);
  const findShortcut = useShortcutHint("mod+f");
  const [compact, setCompact] = useState(false);
  const [appearance, setAppearance] = useState(false);
  const archived = readingStatus === "archived";

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 22rem)");
    const update = () => {
      setCompact(query.matches);
      if (!query.matches) setAppearance(false);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useHotkeys(READER_TOOLBAR_HOTKEYS, { findInDocument: onFindRequest });

  useIsomorphicLayoutEffect(() => {
    const node = dockRef.current;
    if (!node) return;
    const measure = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (height <= 0 || dockHeightRef.current === height) return;
      if (dockHeightRef.current !== null) onProgrammaticScroll?.(() => {});
      dockHeightRef.current = height;
      onDockHeightChange?.(height);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [compact, findOpen, isDiverged, onDockHeightChange, onProgrammaticScroll]);

  const wasFinding = useRef(findOpen);
  useIsomorphicLayoutEffect(() => {
    if (wasFinding.current && !findOpen) {
      (findButtonRef.current ?? more.current)?.focus({ preventScroll: true });
    }
    wasFinding.current = findOpen;
  }, [findOpen]);

  return (
    <div
      ref={dockRef}
      data-slot="reader-sticky-dock"
      className="sticky top-0 z-20 -mx-4 flex h-[54px] sm:-mx-6 items-center gap-1 bg-background/95 px-2 pb-0.5 backdrop-blur-sm sm:gap-2 sm:px-5"
    >
      <div inert={findOpen} className="contents">
        {backLink}
        <ReaderDualProgress
          currentProgress={currentProgress}
          savedProgress={savedProgress}
          scrollable={scrollable}
          isDiverged={isDiverged}
          canMoveResumeHere={canMoveResumeHere}
          onJumpToSaved={onJumpToSaved}
          onSetSavedHere={onSetSavedHere}
        />
        <Toolbar
          aria-label="Reader controls"
          className="ml-auto flex-nowrap gap-0 bg-transparent p-0"
        >
          {!compact ? (
            <ToolbarButton
              ref={findButtonRef}
              className="size-11 px-0"
              aria-keyshortcuts={findShortcut.ariaKeyshortcuts}
              aria-pressed={findOpen}
              onClick={() => onFindOpenChange(!findOpen)}
            >
              <Search className="size-[18px]" aria-hidden="true" />
              <span className="sr-only">Find in Document</span>
            </ToolbarButton>
          ) : null}
          {!compact || appearance ? (
            <ReaderAppearancePopover
              preferences={preferences}
              onBeforePreferenceChange={onBeforeTypographyChange}
              compact={compact}
              onClose={() => setAppearance(false)}
            />
          ) : null}
          <Menu>
            <ToolbarButton
              ref={more}
              render={<MenuTrigger variant="ghost" size="sm" />}
              aria-label="More document actions"
              className="size-11 px-0"
            >
              <MoreHorizontal className="size-5" aria-hidden="true" />
            </ToolbarButton>
            <MenuContent
              align="end"
              className="max-h-[80dvh] w-60 max-w-[calc(100vw-1rem)] [&_[role=menuitem]]:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0"
            >
              {compact ? (
                <>
                  <MenuItem value="find" onSelect={onFindRequest}>
                    <Search aria-hidden="true" />
                    Find in Document
                  </MenuItem>
                  <MenuItem
                    value="appearance"
                    onSelect={() => setAppearance(true)}
                  >
                    <Type aria-hidden="true" />
                    Reading appearance
                  </MenuItem>
                  <MenuSeparator />
                </>
              ) : null}
              <MenuItem
                value="highlights"
                onSelect={() => onOpenDetails("highlights")}
              >
                <Highlighter aria-hidden="true" />
                Highlights and details
              </MenuItem>
              <MenuItem
                value="projects"
                onSelect={() => onOpenDetails("projects")}
              >
                <Folder aria-hidden="true" />
                Projects
              </MenuItem>
              {canRefreshCopy ? (
                <MenuItem
                  value="refresh"
                  disabled={busyRefresh}
                  onSelect={onRefreshCopy}
                >
                  <RefreshCw aria-hidden="true" />
                  {busyRefresh ? "Refreshing..." : "Refresh copy"}
                </MenuItem>
              ) : null}
              <MenuSeparator />
              {readingStatus !== "inbox" ? (
                <MenuItem
                  value="inbox"
                  disabled={busyTriage}
                  onSelect={() => onTriageChange("inbox")}
                >
                  <Inbox aria-hidden="true" />
                  Move to Inbox
                </MenuItem>
              ) : null}
              {readingStatus !== "later" ? (
                <MenuItem
                  value="later"
                  disabled={busyTriage}
                  onSelect={() => onTriageChange("later")}
                >
                  <Clock aria-hidden="true" />
                  Move to Later
                </MenuItem>
              ) : null}
              <MenuItem
                value="keep"
                disabled={busyTriage}
                onSelect={onToggleKeep}
              >
                <Sprout aria-hidden="true" />
                {brainStatus === "none"
                  ? "Keep in Second Brain"
                  : "Remove from Second Brain"}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                value="delete"
                className="text-destructive"
                disabled={busyTriage}
                onSelect={onDelete}
              >
                <Trash2 aria-hidden="true" />
                Delete document
              </MenuItem>
            </MenuContent>
          </Menu>
        </Toolbar>
        <Button
          type="button"
          variant="ghost"
          disabled={busyTriage || archived}
          className="h-11 gap-1 rounded-full px-2 text-sm text-evergreen transition-colors duration-[120ms] hover:bg-evergreen-surface disabled:opacity-100 motion-reduce:transition-none sm:px-3"
          onClick={() => onTriageChange("archived")}
        >
          <Check aria-hidden="true" />
          {archived ? "Read" : "Mark as read"}
        </Button>
      </div>
      {findOpen ? (
        <div className="absolute inset-0 z-10 flex items-center bg-background px-2">
          <ReaderFindBar
            query={findQuery}
            matchCount={findMatchCount}
            activeMatchIndex={activeMatchIndex}
            focusRequestSeq={findFocusSeq}
            onQueryChange={onFindQueryChange}
            onPrevious={onFindPrevious}
            onNext={onFindNext}
            onClose={onFindClose}
          />
        </div>
      ) : null}
    </div>
  );
}
