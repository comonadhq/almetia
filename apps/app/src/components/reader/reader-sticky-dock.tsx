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
  usePreference,
  useShortcutHint,
} from "@almetia/ui";
import {
  ChevronDown,
  ChevronUp,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Search,
  Sprout,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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
  onProgrammaticScroll,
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
  readonly onProgrammaticScroll?: (
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) => void;
}) {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const findButtonRef = useRef<HTMLButtonElement | null>(null);
  const controlsToggleRef = useRef<HTMLButtonElement | null>(null);
  const dockHeightRef = useRef<number | null>(null);
  const prevLayoutKeyRef = useRef<string | null>(null);
  const controlsPanelId = useId();
  const findShortcut = useShortcutHint("mod+f");
  const { value: toolbarState } = usePreference(preferences.toolbar);
  const controlsOpen = toolbarState !== "collapsed";
  const [isCompactViewport, setIsCompactViewport] = useState(false);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia("(max-width: 767px)");
    setIsCompactViewport(query.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsCompactViewport(event.matches);
    };
    query.addEventListener("change", handleChange);
    return () => {
      query.removeEventListener("change", handleChange);
    };
  }, []);

  useHotkeys(READER_TOOLBAR_HOTKEYS, {
    findInDocument: onFindRequest,
  });

  useIsomorphicLayoutEffect(() => {
    const layoutKey = `${String(controlsOpen)}:${String(findOpen)}`;
    const node = dockRef.current;
    const nextHeight =
      node !== null ? Math.ceil(node.getBoundingClientRect().height) : 0;
    if (prevLayoutKeyRef.current === null) {
      prevLayoutKeyRef.current = layoutKey;
      if (nextHeight > 0) {
        dockHeightRef.current = nextHeight;
      }
      return;
    }
    const layoutToggled = prevLayoutKeyRef.current !== layoutKey;
    prevLayoutKeyRef.current = layoutKey;
    const heightChanged =
      nextHeight > 0 &&
      dockHeightRef.current !== null &&
      nextHeight !== dockHeightRef.current;
    if (nextHeight > 0) {
      dockHeightRef.current = nextHeight;
    }
    if (layoutToggled || heightChanged) {
      onProgrammaticScroll?.(() => {});
    }
  }, [
    brainStatus,
    canMoveResumeHere,
    controlsOpen,
    findOpen,
    isDiverged,
    onProgrammaticScroll,
  ]);

  useEffect(() => {
    const node = dockRef.current;
    if (
      node === null ||
      (onDockHeightChange === undefined && onProgrammaticScroll === undefined)
    ) {
      return;
    }
    const measure = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (height > 0) {
        if (
          dockHeightRef.current !== null &&
          height !== dockHeightRef.current
        ) {
          dockHeightRef.current = height;
          onProgrammaticScroll?.(() => {});
        } else if (dockHeightRef.current === null) {
          dockHeightRef.current = height;
        }
        onDockHeightChange?.(height);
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
  }, [controlsOpen, onDockHeightChange, onProgrammaticScroll]);

  const handleReturnFocus = useCallback(() => {
    if (controlsOpen && findButtonRef.current !== null) {
      findButtonRef.current.focus({ preventScroll: true });
      return;
    }
    controlsToggleRef.current?.focus({ preventScroll: true });
  }, [controlsOpen]);

  const handleToggleControls = useCallback(() => {
    onProgrammaticScroll?.(() => {});
    preferences.toolbar.set(controlsOpen ? "collapsed" : "expanded");
  }, [controlsOpen, onProgrammaticScroll, preferences.toolbar]);

  const handleFindOpenChange = useCallback(
    (open: boolean) => {
      onProgrammaticScroll?.(() => {});
      onFindOpenChange(open);
    },
    [onFindOpenChange, onProgrammaticScroll],
  );

  const handleFindClose = useCallback(() => {
    onProgrammaticScroll?.(() => {});
    onFindClose();
  }, [onFindClose, onProgrammaticScroll]);

  return (
    <div
      ref={dockRef}
      data-slot="reader-sticky-dock"
      data-controls-open={controlsOpen ? "true" : "false"}
      className="sticky top-0 z-20 -mx-2 flex flex-col gap-1.5 rounded-material-base border-b border-gray-alpha-100 bg-background/95 px-2 py-2 backdrop-blur-sm sm:-mx-3 sm:px-3"
    >
      <div
        id={controlsPanelId}
        data-slot="reader-controls-panel"
        data-state={controlsOpen ? "open" : "closed"}
        hidden={!controlsOpen}
        className="flex flex-wrap items-center gap-1.5 pb-0.5 data-[state=closed]:hidden sm:gap-2"
      >
        <div className="mr-auto min-w-0 shrink-0">{backLink}</div>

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
            <span className="sr-only md:not-sr-only">Keep in Second Brain</span>
          </Button>
        ) : null}

        <Toolbar aria-label="Reader controls" className="bg-transparent p-0">
          <Toggle
            ref={findButtonRef}
            aria-keyshortcuts={findShortcut.ariaKeyshortcuts}
            pressed={findOpen}
            onPressedChange={handleFindOpenChange}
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
            isCompactViewport ? (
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
                  className="px-2"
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
            ) : (
              <>
                <ToolbarSeparator />
                <ToolbarButton disabled={busyRefresh} onClick={onRefreshCopy}>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{busyRefresh ? "Refreshing..." : "Refresh copy"}</span>
                </ToolbarButton>
              </>
            )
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
            <PanelRightClose className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <PanelRightOpen className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="sr-only lg:not-sr-only">
            {inspectorOpen ? "Hide inspector" : "Show inspector"}
          </span>
        </CollapsibleTrigger>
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
        trailingAction={
          <Button
            ref={controlsToggleRef}
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={controlsOpen}
            aria-controls={controlsPanelId}
            className="h-6 gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground hover:bg-gray-alpha-100 hover:text-foreground"
            onClick={handleToggleControls}
          >
            <span>Controls</span>
            {controlsOpen ? (
              <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            )}
          </Button>
        }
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
          onClose={handleFindClose}
        />
      ) : null}
    </div>
  );
}
