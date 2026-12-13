"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Button,
  buttonVariants,
  CollapsibleTrigger,
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuTrigger,
  Toggle,
  ToggleGroup,
  Toolbar,
  ToolbarButton,
  ToolbarSeparator,
  useHotkeys,
  useShortcutHint,
} from "@almetia/ui";
import {
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Search,
  Sprout,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { ReaderDualProgress } from "./reader-progress-rail";
import { ReaderFindBar } from "./reader-find-bar";
import type { ReaderPreferenceSet } from "./reader-preferences";
import {
  READER_TOOLBAR_HOTKEYS,
  ReaderAppearancePopover,
} from "./reader-toolbar";

const READER_TRIAGE_STATES: readonly {
  readonly value: TriageState;
  readonly label: string;
}[] = [
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
  { value: "archived", label: "Archive" },
];

function isTriageState(value: string): value is TriageState {
  return value === "inbox" || value === "later" || value === "archived";
}

export function ReaderStickyDock({
  backLink,
  readingStatus,
  brainStatus,
  busyTriage,
  busyRefresh,
  canRefreshCopy,
  inspectorOpen,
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
  onPromoteEvergreen,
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
}: {
  readonly backLink: React.ReactNode;
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
  readonly busyTriage: boolean;
  readonly busyRefresh: boolean;
  readonly canRefreshCopy: boolean;
  readonly inspectorOpen: boolean;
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
  readonly onPromoteEvergreen: () => void;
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
}) {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const findButtonRef = useRef<HTMLButtonElement | null>(null);
  const findShortcut = useShortcutHint("mod+f");

  useHotkeys(READER_TOOLBAR_HOTKEYS, {
    findInDocument: onFindRequest,
  });

  useEffect(() => {
    const node = dockRef.current;
    if (node === null || onDockHeightChange === undefined) {
      return;
    }
    const measure = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (height > 0) {
        onDockHeightChange(height);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [onDockHeightChange]);

  const handleReturnFocus = useCallback(() => {
    findButtonRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div
      ref={dockRef}
      data-slot="reader-sticky-dock"
      className="sticky top-0 z-20 -mx-2 flex flex-col gap-2 rounded-material-base border-b border-gray-alpha-100 bg-background/95 px-2 py-2 backdrop-blur-sm sm:-mx-3 sm:px-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 shrink-0">{backLink}</div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ToggleGroup
            aria-label="Document triage actions"
            value={[readingStatus]}
            deselectable={false}
            disabled={busyTriage}
            onValueChange={(next) => {
              const target = next[0];
              if (target !== undefined && isTriageState(target)) {
                onTriageChange(target);
              }
            }}
          >
            {READER_TRIAGE_STATES.map((item) => (
              <Toggle
                key={item.value}
                value={item.value}
                className="px-2 text-xs sm:px-2.5 sm:text-sm"
              >
                {item.label}
              </Toggle>
            ))}
          </ToggleGroup>

          {brainStatus !== "evergreen" ? (
            <Button
              type="button"
              size="sm"
              variant="evergreen"
              disabled={busyTriage}
              onClick={onPromoteEvergreen}
              className="px-2 sm:px-2.5"
            >
              <Sprout className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="sr-only md:not-sr-only">
                Keep in Second Brain
              </span>
            </Button>
          ) : null}

          <Toolbar aria-label="Reader controls" className="bg-transparent p-0">
            <Toggle
              ref={findButtonRef}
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
                className="ml-1 hidden rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px] sm:inline"
              >
                {findShortcut.text}
              </kbd>
            </Toggle>
            <ToolbarSeparator />
            <ReaderAppearancePopover
              preferences={preferences}
              onBeforePreferenceChange={onBeforeTypographyChange}
            />
            {canRefreshCopy ? (
              <>
                <ToolbarSeparator className="hidden md:block" />
                <ToolbarButton
                  disabled={busyRefresh}
                  onClick={onRefreshCopy}
                  className="hidden md:inline-flex"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{busyRefresh ? "Refreshing..." : "Refresh copy"}</span>
                </ToolbarButton>
                <Menu
                  onAction={(value) => {
                    if (value === "refresh-copy") {
                      onRefreshCopy();
                    }
                  }}
                >
                  <ToolbarButton
                    render={<MenuTrigger variant="ghost" size="sm" />}
                    aria-label="More document actions"
                    className="px-2 md:hidden"
                  >
                    <MoreHorizontal className="size-3.5" aria-hidden="true" />
                  </ToolbarButton>
                  <MenuContent align="end">
                    <MenuItem value="refresh-copy" disabled={busyRefresh}>
                      <MenuItemIcon>
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                      </MenuItemIcon>
                      <span>
                        {busyRefresh ? "Refreshing..." : "Refresh copy"}
                      </span>
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </>
            ) : null}
          </Toolbar>

          <CollapsibleTrigger
            className={buttonVariants({
              variant: "outline",
              size: "sm",
              className: "px-2 lg:px-2.5",
            })}
          >
            {inspectorOpen ? (
              <PanelRightClose
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
            ) : (
              <PanelRightOpen
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
            )}
            <span className="sr-only lg:not-sr-only">
              {inspectorOpen ? "Hide inspector" : "Show inspector"}
            </span>
          </CollapsibleTrigger>
        </div>
      </div>

      <ReaderDualProgress
        currentProgress={currentProgress}
        savedProgress={savedProgress}
        scrollable={scrollable}
        isDiverged={isDiverged}
        canMoveResumeHere={canMoveResumeHere}
        onJumpToSaved={onJumpToSaved}
        onSetSavedHere={onSetSavedHere}
        onReturnFocus={handleReturnFocus}
      />

      {findOpen ? (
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
      ) : null}
    </div>
  );
}
