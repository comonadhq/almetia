import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  buildReverseImportGraph,
  loadFullSuiteInputsConfig,
  selectAffectedTests,
} from "../../../../tooling/ci-affected";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  testNavigation,
  userEvent,
  waitFor,
  within,
} from "./setup";

const mockedCookies = new Map<string, string>();
mock.module("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = mockedCookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));

const { Input, SIDEBAR_COOKIE, Textarea } = await import("@almetia/ui");

const ORIGINAL_MATCH_MEDIA = window.matchMedia;

function clearSidebarCookie(): void {
  document.cookie = `${SIDEBAR_COOKIE}=; Path=/; Max-Age=0`;
}

afterEach(() => {
  cleanup();
  clearSidebarCookie();
  window.matchMedia = ORIGINAL_MATCH_MEDIA;
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
});

describe("AppShell collapsible sidebar, hotkeys, Drawer resize, and CI selection [control:b01-sidebar-ssr-collapse]", () => {
  test("honors SSR initialSidebarState collapsed, toggles via Cmd+B and button, writes cookie, and ignores Cmd+B inside inputs", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");

    const { container } = render(
      <AppShell userEmail="reader@example.com" initialSidebarState="collapsed">
        <div>
          <Input aria-label="Article note" type="text" />
          <Textarea aria-label="Reflection draft" />
        </div>
      </AppShell>,
    );

    const aside = container.querySelector("aside");
    expect(aside).not.toBeNull();
    if (!(aside instanceof HTMLElement)) {
      throw new Error("Expected desktop aside element");
    }
    expect(aside.getAttribute("data-sidebar")).toBe("collapsed");
    expect(aside.classList.contains("md:w-16")).toBe(true);

    const toggleButton = screen.getByRole("button", { name: "Expand sidebar" });
    expect(toggleButton.getAttribute("aria-expanded")).toBe("false");

    const desktopNav = within(aside).getByRole("navigation", {
      name: "Main navigation",
    });
    for (const label of [
      "Today",
      "Inbox",
      "Library",
      "Review",
      "Highlights",
      "Notes",
      "Projects",
      "Search",
      "Import",
      "Settings",
    ]) {
      expect(
        within(desktopNav).getByRole("link", { name: label }),
      ).toBeTruthy();
    }

    const inboxLink = within(desktopNav).getByRole("link", { name: "Inbox" });
    expect(inboxLink.className).toContain("border-0");
    expect(inboxLink.className).toContain("bg-transparent");
    await user.hover(inboxLink);
    const inboxTooltip = await screen.findByRole("tooltip");
    expect(inboxTooltip.textContent).toContain("Inbox");
    await user.unhover(inboxLink);

    const input = screen.getByRole("textbox", { name: "Article note" });
    input.focus();
    const inputShortcut = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(inputShortcut);
    expect(inputShortcut.defaultPrevented).toBe(false);
    expect(aside?.getAttribute("data-sidebar")).toBe("collapsed");

    const textarea = screen.getByRole("textbox", { name: "Reflection draft" });
    textarea.focus();
    const textareaShortcut = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(textareaShortcut);
    expect(textareaShortcut.defaultPrevented).toBe(false);
    expect(aside?.getAttribute("data-sidebar")).toBe("collapsed");

    textarea.blur();
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true });
    expect(aside?.getAttribute("data-sidebar")).toBe("expanded");
    expect(aside?.classList.contains("md:w-64")).toBe(true);
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=expanded`);

    const collapseButton = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");

    await user.click(collapseButton);
    expect(aside?.getAttribute("data-sidebar")).toBe("collapsed");
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=collapsed`);
  });

  test("renders live-only grouped navigation with badge slots and rail tooltips", async () => {
    const { AppShell } = await import("../components/app-shell");

    const { container } = render(
      <AppShell
        userEmail="reader@example.com"
        initialSidebarState="expanded"
        badgeCounts={{ inbox: 4, review: 7 }}
      >
        <div>Body</div>
      </AppShell>,
    );

    const aside = container.querySelector("aside");
    expect(aside).not.toBeNull();
    if (!(aside instanceof HTMLElement)) {
      throw new Error("Expected desktop aside element");
    }
    const desktopScope = within(aside);
    expect(desktopScope.getByText("Read")).toBeTruthy();
    expect(desktopScope.getByText("Remember")).toBeTruthy();
    expect(desktopScope.getByText("Organise")).toBeTruthy();
    expect(desktopScope.getByText("Manage")).toBeTruthy();

    const hrefs = desktopScope
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).not.toContain("/feeds");
    expect(hrefs).not.toContain("/review");
    expect(hrefs).not.toContain("/search");
    expect(hrefs).toContain("/recall");
    expect(hrefs).toContain("/brain");
    expect(hrefs).toContain("/import");

    expect(desktopScope.getByText("4")).toBeTruthy();
    expect(desktopScope.getByText("7")).toBeTruthy();
  });

  test("toggles Command palette open and closed via modal-layer Cmd+K, filters by keywords, and opens shift+? help", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");

    render(
      <AppShell userEmail="reader@example.com">
        <div>Body</div>
      </AppShell>,
    );

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    const paletteInput = await screen.findByRole("combobox", {
      name: "Search commands",
    });
    expect(paletteInput).toBeTruthy();

    await user.type(paletteInput, "rss");
    expect(screen.getByRole("option", { name: /Import/ })).toBeTruthy();

    fireEvent.keyDown(paletteInput, { key: "k", code: "KeyK", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("combobox", { name: "Search commands" }),
      ).toBeNull();
    });

    const toggleButton = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    toggleButton.focus();
    fireEvent.keyDown(toggleButton, {
      key: "?",
      code: "Slash",
      shiftKey: true,
    });

    const helpDialog = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(helpDialog.textContent).toContain("Open command palette");
    expect(helpDialog.textContent).toContain("Toggle sidebar");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
      ).toBeNull();
    });
    expect(document.activeElement).toBe(toggleButton);
  });

  test("closes mobile Drawer on desktop resize and restores focus to a visible desktop control", async () => {
    const user = userEvent.setup();
    const listeners = new Set<EventListener>();
    let isDesktop = false;

    window.matchMedia = (query: string) => {
      const mql: MediaQueryList = {
        matches: query.includes("768px") ? isDesktop : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject,
        ) => {
          if (
            query.includes("768px") &&
            type === "change" &&
            typeof listener === "function"
          ) {
            listeners.add(listener);
          }
        },
        removeEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject,
        ) => {
          if (type === "change" && typeof listener === "function") {
            listeners.delete(listener);
          }
        },
        dispatchEvent: () => false,
      };
      return mql;
    };

    const { AppShell } = await import("../components/app-shell");
    const { container } = render(
      <AppShell userEmail="reader@example.com" initialSidebarState="expanded">
        <div>Body</div>
      </AppShell>,
    );

    const openDrawer = screen.getByRole("button", { name: "Open navigation" });
    await user.click(openDrawer);
    const mobileDialog = await screen.findByRole("dialog", { name: "Almetia" });
    expect(mobileDialog).toBeTruthy();

    await user.click(
      within(mobileDialog).getByRole("button", { name: /Shortcuts/ }),
    );
    const mobileHelp = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(mobileHelp.textContent).toContain("Open command palette");
    expect(mobileHelp.textContent).toContain("Toggle sidebar");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
      ).toBeNull();
    });

    await user.click(openDrawer);
    expect(await screen.findByRole("dialog", { name: "Almetia" })).toBeTruthy();

    let mobileTriggerFocusAfterResize = 0;
    openDrawer.addEventListener("focus", () => {
      mobileTriggerFocusAfterResize += 1;
    });

    isDesktop = true;
    const changeEvent = new Event("change");
    Object.defineProperty(changeEvent, "matches", { value: true });
    await act(async () => {
      for (const listener of listeners) {
        listener(changeEvent);
      }
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Almetia" })).toBeNull();
    });
    expect(container.querySelector("aside")?.getAttribute("data-sidebar")).toBe(
      "expanded",
    );

    const desktopToggle = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    expect(document.activeElement).toBe(desktopToggle);
    expect(mobileTriggerFocusAfterResize).toBe(0);
  });

  test("PortalLayout renders SSR sidebar state from SIDEBAR_COOKIE and full-suite-inputs selects UI specs for packages/ui/src/lib", async () => {
    const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

    try {
      const { default: PortalLayout } = await import("../app/(portal)/layout");

      mockedCookies.clear();
      mockedCookies.set(SIDEBAR_COOKIE, "collapsed");
      const collapsedTree = await PortalLayout({
        children: <div>Collapsed body</div>,
      });
      const collapsedView = render(collapsedTree);
      expect(
        collapsedView.container
          .querySelector("aside")
          ?.getAttribute("data-sidebar"),
      ).toBe("collapsed");
      collapsedView.unmount();

      mockedCookies.set(SIDEBAR_COOKIE, "invalid-value");
      const fallbackTree = await PortalLayout({
        children: <div>Fallback body</div>,
      });
      const fallbackView = render(fallbackTree);
      expect(
        fallbackView.container
          .querySelector("aside")
          ?.getAttribute("data-sidebar"),
      ).toBe("expanded");
      fallbackView.unmount();
    } finally {
      mockedCookies.clear();
      if (previousUrl !== undefined) {
        process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
      }
      if (previousKey !== undefined) {
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = previousKey;
      }
    }

    const graph = buildReverseImportGraph();
    const config = loadFullSuiteInputsConfig();
    const hotkeysRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["packages/ui/src/lib/hotkeys.ts"],
      ...graph,
      config,
    });
    expect(hotkeysRes.ok).toBe(true);
    expect(hotkeysRes.uiFiles).toEqual(graph.allUiFiles);

    const cookieRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["packages/ui/src/lib/sidebar-cookie.ts"],
      ...graph,
      config,
    });
    expect(cookieRes.ok).toBe(true);
    expect(cookieRes.uiFiles).toEqual(graph.allUiFiles);
  });
});
