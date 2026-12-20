import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
} from "../../test/setup";

const { Collapsible } = await import("@almetia/ui");
const { ReaderFindBar } = await import("./reader-find-bar");
const { READER_PREFERENCES } = await import("./reader-preferences");
const { ReaderStickyDock } = await import("./reader-sticky-dock");

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("ReaderStickyDock and ReaderDualProgress [criterion:UI-MOBILE-1] [criterion:UI-A11Y-1] [control:reader-sticky-dock-parts]", () => {
  test("renders dual progress markers, return and set-here controls, transfers focus on activation, and preserves ARIA contracts", async () => {
    const user = userEvent.setup();
    let jumped = 0;
    let setHere = 0;
    let findRequested = 0;
    let beforeTypoCalls = 0;
    let refreshCalls = 0;

    function DockHarness({
      currentProgress,
      savedProgress,
      scrollable,
      isDiverged,
      canMoveResumeHere,
      canRefreshCopy,
    }: {
      readonly currentProgress: number;
      readonly savedProgress: number;
      readonly scrollable: boolean;
      readonly isDiverged: boolean;
      readonly canMoveResumeHere: boolean;
      readonly canRefreshCopy: boolean;
    }) {
      return (
        <Collapsible open={true} onOpenChange={() => {}}>
          <ReaderStickyDock
            backLink={<a href="/inbox">Back to Inbox</a>}
            readingStatus="inbox"
            brainStatus="none"
            busyTriage={false}
            busyRefresh={false}
            canRefreshCopy={canRefreshCopy}
            onOpenDetails={() => {}}
            onDelete={() => {}}
            preferences={READER_PREFERENCES}
            currentProgress={currentProgress}
            savedProgress={savedProgress}
            scrollable={scrollable}
            isDiverged={isDiverged}
            canMoveResumeHere={canMoveResumeHere}
            findOpen={false}
            findQuery=""
            findMatchCount={0}
            activeMatchIndex={0}
            findFocusSeq={0}
            onTriageChange={() => {}}
            onToggleKeep={() => {}}
            onRefreshCopy={() => {
              refreshCalls += 1;
            }}
            onJumpToSaved={() => {
              jumped += 1;
            }}
            onSetSavedHere={() => {
              setHere += 1;
            }}
            onBeforeTypographyChange={() => {
              beforeTypoCalls += 1;
            }}
            onFindRequest={() => {
              findRequested += 1;
            }}
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onFindPrevious={() => {}}
            onFindNext={() => {}}
            onFindClose={() => {}}
          />
        </Collapsible>
      );
    }

    const view = render(
      <DockHarness
        currentProgress={0.15}
        savedProgress={0.62}
        scrollable={true}
        isDiverged={true}
        canMoveResumeHere={true}
        canRefreshCopy={true}
      />,
    );

    const dock = view.container.querySelector(
      '[data-slot="reader-sticky-dock"]',
    );
    expect(dock).not.toBeNull();
    expect(dock?.className).toContain("sticky");
    expect(dock?.className).toContain("z-20");

    const findButton = screen.getByRole("button", { name: "Find in Document" });
    expect(findButton.getAttribute("aria-label")).toBeNull();
    expect(findButton.getAttribute("aria-keyshortcuts")).toBeTruthy();

    expect(
      screen
        .getByRole("button", { name: "Mark as read" })
        .hasAttribute("disabled"),
    ).toBe(false);
    expect(screen.queryByRole("button", { name: "Controls" })).toBeNull();
    expect(
      screen
        .getByRole("toolbar", { name: "Reader controls" })
        .contains(findButton),
    ).toBe(true);
    const more = screen.getByRole("button", { name: "More document actions" });
    await user.click(more);
    for (const name of [
      "Highlights and details",
      "Projects",
      "Keep in Second Brain",
      "Move to Later",
      "Delete document",
    ]) {
      expect(
        screen.getByRole("menuitem", { name }).getAttribute("aria-disabled"),
      ).not.toBe("true");
    }
    await user.click(screen.getByRole("menuitem", { name: "Refresh copy" }));
    expect(refreshCalls).toBe(1);

    const progress = screen.getByRole("progressbar", {
      name: "Reading progress",
    });
    expect(progress.getAttribute("aria-valuetext")).toContain("15%");
    expect(progress.getAttribute("aria-valuetext")).toContain("62%");
    expect(progress.querySelectorAll("button").length).toBe(0);

    const savedMarker = view.container.querySelector(
      '[data-reader-marker="saved"]',
    );
    expect(savedMarker).not.toBeNull();

    const returnButton = screen.getByRole("button", {
      name: "Return to 62% saved reading position",
    });
    await user.click(returnButton);
    expect(jumped).toBe(1);
    const position = screen.getByRole("button", { name: /Reading position/ });
    expect(document.activeElement).toBe(position);
    await user.click(position);
    const setHereButton = screen.getByRole("button", {
      name: "Set here (15% saved reading position)",
    });
    await user.click(setHereButton);
    expect(setHere).toBe(1);
    await waitFor(() => expect(document.activeElement).toBe(position));

    await user.click(
      screen.getByRole("button", { name: "Reading appearance" }),
    );
    await user.click(screen.getByRole("button", { name: "Sans" }));
    expect(beforeTypoCalls).toBe(1);
    await user.keyboard("{Escape}");

    fireEvent.keyDown(document.body, { key: "f", code: "KeyF", ctrlKey: true });
    expect(findRequested).toBe(1);
    view.rerender(
      <DockHarness
        currentProgress={0.15}
        savedProgress={0.62}
        scrollable={false}
        isDiverged={false}
        canMoveResumeHere={false}
        canRefreshCopy={false}
      />,
    );
    expect(
      screen.queryByRole("button", {
        name: "Return to 62% saved reading position",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Set here (15% saved reading position)",
      }),
    ).toBeNull();
    expect(
      view.container.querySelector('[data-reader-marker="saved"]'),
    ).toBeNull();
    await user.click(more);
    expect(screen.queryByRole("menuitem", { name: "Refresh copy" })).toBeNull();
  });

  test("ReaderFindBar focuses input with preventScroll true", async () => {
    const focusOptions: (FocusOptions | undefined)[] = [];
    const originalFocus = HTMLInputElement.prototype.focus;
    HTMLInputElement.prototype.focus = function (options?: FocusOptions) {
      focusOptions.push(options);
      return originalFocus.call(this, options);
    };

    try {
      render(
        <ReaderFindBar
          query="memory"
          matchCount={2}
          activeMatchIndex={0}
          focusRequestSeq={1}
          onQueryChange={() => {}}
          onPrevious={() => {}}
          onNext={() => {}}
          onClose={() => {}}
        />,
      );
      await waitFor(() => {
        expect(focusOptions.length).toBeGreaterThan(0);
      });
      expect(focusOptions.at(-1)).toEqual({ preventScroll: true });
    } finally {
      HTMLInputElement.prototype.focus = originalFocus;
    }
  });

  test("keeps Reader controls toolbar roving tabindex reachable across desktop and mobile viewports", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;

    const mockViewport = (compact: boolean) => {
      Reflect.set(window, "matchMedia", (query: string) => ({
        matches: query === "(max-width: 767px)" ? compact : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }));
    };

    try {
      mockViewport(false);
      const desktopView = render(
        <Collapsible open onOpenChange={() => {}}>
          <ReaderStickyDock
            backLink={<a href="/inbox">Back to Inbox</a>}
            readingStatus="inbox"
            brainStatus="none"
            busyTriage={false}
            busyRefresh={false}
            canRefreshCopy
            onOpenDetails={() => {}}
            onDelete={() => {}}
            preferences={READER_PREFERENCES}
            currentProgress={0.15}
            savedProgress={0.62}
            scrollable
            isDiverged
            canMoveResumeHere
            findOpen={false}
            findQuery=""
            findMatchCount={0}
            activeMatchIndex={0}
            findFocusSeq={0}
            onTriageChange={() => {}}
            onToggleKeep={() => {}}
            onRefreshCopy={() => {}}
            onJumpToSaved={() => {}}
            onSetSavedHere={() => {}}
            onFindRequest={() => {}}
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onFindPrevious={() => {}}
            onFindNext={() => {}}
            onFindClose={() => {}}
          />
        </Collapsible>,
      );

      const findBtn = screen.getByRole("button", { name: "Find in Document" });
      const appearanceBtn = screen.getByRole("button", {
        name: "Reading appearance",
      });
      const more = screen.getByRole("button", {
        name: "More document actions",
      });

      findBtn.focus();
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(appearanceBtn);
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(more);
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(findBtn);
      desktopView.unmount();

      let mobileRefreshCalls = 0;
      mockViewport(true);
      render(
        <Collapsible open onOpenChange={() => {}}>
          <ReaderStickyDock
            backLink={<a href="/inbox">Back to Inbox</a>}
            readingStatus="inbox"
            brainStatus="none"
            busyTriage={false}
            busyRefresh={false}
            canRefreshCopy
            onOpenDetails={() => {}}
            onDelete={() => {}}
            preferences={READER_PREFERENCES}
            currentProgress={0.15}
            savedProgress={0.62}
            scrollable
            isDiverged
            canMoveResumeHere
            findOpen={false}
            findQuery=""
            findMatchCount={0}
            activeMatchIndex={0}
            findFocusSeq={0}
            onTriageChange={() => {}}
            onToggleKeep={() => {}}
            onRefreshCopy={() => {
              mobileRefreshCalls += 1;
            }}
            onJumpToSaved={() => {}}
            onSetSavedHere={() => {}}
            onFindRequest={() => {}}
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onFindPrevious={() => {}}
            onFindNext={() => {}}
            onFindClose={() => {}}
          />
        </Collapsible>,
      );

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Refresh copy" }),
        ).toBeNull();
      });
      const mobileFind = screen.getByRole("button", {
        name: "Find in Document",
      });
      const mobileAppearance = screen.getByRole("button", {
        name: "Reading appearance",
      });
      const moreBtn = screen.getByRole("button", {
        name: "More document actions",
      });

      mobileFind.focus();
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(mobileAppearance);
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(moreBtn);
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(mobileFind);

      await user.click(moreBtn);
      const refreshMenuItem = await screen.findByRole("menuitem", {
        name: "Refresh copy",
      });
      await user.click(refreshMenuItem);
      expect(mobileRefreshCalls).toBe(1);
    } finally {
      Reflect.set(window, "matchMedia", originalMatchMedia);
    }
  });

  test("transfers focus cleanly when scroll convergence unmounts a focused divergence action", async () => {
    const user = userEvent.setup();

    function ConvergenceHarness({
      currentProgress,
      isDiverged,
    }: {
      readonly currentProgress: number;
      readonly isDiverged: boolean;
    }) {
      return (
        <Collapsible open onOpenChange={() => {}}>
          <ReaderStickyDock
            backLink={<a href="/inbox">Back to Inbox</a>}
            readingStatus="inbox"
            brainStatus="none"
            busyTriage={false}
            busyRefresh={false}
            canRefreshCopy={false}
            onOpenDetails={() => {}}
            onDelete={() => {}}
            preferences={READER_PREFERENCES}
            currentProgress={currentProgress}
            savedProgress={0.6}
            scrollable
            isDiverged={isDiverged}
            canMoveResumeHere={isDiverged}
            findOpen={false}
            findQuery=""
            findMatchCount={0}
            activeMatchIndex={0}
            findFocusSeq={0}
            onTriageChange={() => {}}
            onToggleKeep={() => {}}
            onRefreshCopy={() => {}}
            onJumpToSaved={() => {}}
            onSetSavedHere={() => {}}
            onFindRequest={() => {}}
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onFindPrevious={() => {}}
            onFindNext={() => {}}
            onFindClose={() => {}}
          />
        </Collapsible>
      );
    }

    const view = render(
      <ConvergenceHarness currentProgress={0.54} isDiverged />,
    );
    const position = screen.getByRole("button", { name: /Reading position/ });
    const hint = screen.getByRole("button", { name: /Return to 60%/ });
    hint.focus();
    view.rerender(
      <ConvergenceHarness currentProgress={0.59} isDiverged={false} />,
    );
    expect(document.activeElement).toBe(position);
    view.rerender(<ConvergenceHarness currentProgress={0.54} isDiverged />);
    await user.click(position);
    const setHereBtn = screen.getByRole("button", {
      name: "Set here (54% saved reading position)",
    });
    setHereBtn.focus();
    expect(document.activeElement).toBe(setHereBtn);
    view.rerender(
      <ConvergenceHarness currentProgress={0.59} isDiverged={false} />,
    );
    await waitFor(() => expect(document.activeElement).toBe(position));

    view.rerender(<ConvergenceHarness currentProgress={0.54} isDiverged />);
    const finish = screen.getByRole("button", { name: "Mark as read" });
    finish.focus();
    view.rerender(
      <ConvergenceHarness currentProgress={0.59} isDiverged={false} />,
    );
    expect(document.activeElement).toBe(finish);
  });

  test("arms programmatic scroll guard when divergence chips change dock height without firing when height stays constant", () => {
    let guardCalls = 0;
    let mockHeight = 88;
    const handleProgrammaticScroll = () => {
      guardCalls += 1;
    };

    function HeightHarness({ isDiverged }: { readonly isDiverged: boolean }) {
      return (
        <Collapsible open onOpenChange={() => {}}>
          <ReaderStickyDock
            backLink={<a href="/inbox">Back to Inbox</a>}
            readingStatus="inbox"
            brainStatus="none"
            busyTriage={false}
            busyRefresh={false}
            canRefreshCopy={false}
            onOpenDetails={() => {}}
            onDelete={() => {}}
            preferences={READER_PREFERENCES}
            currentProgress={isDiverged ? 1 : 0.6}
            savedProgress={0.6}
            scrollable
            isDiverged={isDiverged}
            canMoveResumeHere={isDiverged}
            findOpen={false}
            findQuery=""
            findMatchCount={0}
            activeMatchIndex={0}
            findFocusSeq={0}
            onTriageChange={() => {}}
            onToggleKeep={() => {}}
            onRefreshCopy={() => {}}
            onJumpToSaved={() => {}}
            onSetSavedHere={() => {}}
            onFindRequest={() => {}}
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onFindPrevious={() => {}}
            onFindNext={() => {}}
            onFindClose={() => {}}
            onProgrammaticScroll={handleProgrammaticScroll}
          />
        </Collapsible>
      );
    }

    const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockRect(
      this: HTMLElement,
    ): DOMRect {
      if (this.getAttribute("data-slot") === "reader-sticky-dock") {
        return {
          top: 0,
          bottom: mockHeight,
          height: mockHeight,
          left: 0,
          right: 375,
          width: 375,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      return originalGetRect.call(this);
    };

    try {
      const view = render(<HeightHarness isDiverged={false} />);
      expect(guardCalls).toBe(0);

      mockHeight = 108;
      view.rerender(<HeightHarness isDiverged />);
      expect(guardCalls).toBe(1);

      view.rerender(<HeightHarness isDiverged={false} />);
      expect(guardCalls).toBe(1);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetRect;
    }
  });
});
