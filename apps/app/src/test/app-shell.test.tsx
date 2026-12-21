import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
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
  readTrpcInput,
  testNavigation,
  trpcOk,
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
const ORIGINAL_FETCH = globalThis.fetch;

interface LibraryRequest {
  readonly input: unknown;
  readonly signal: AbortSignal | null;
  readonly respond: (response: Response) => void;
}

function installLibraryFetch(): LibraryRequest[] {
  const requests: LibraryRequest[] = [];
  Reflect.set(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.includes("/trpc/library.search")) {
        throw new Error(`Unexpected request: ${url}`);
      }
      const signal = init?.signal ?? null;
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
        requests.push({
          input: readTrpcInput(url, init),
          signal,
          respond: resolve,
        });
      });
    },
  );
  return requests;
}

const DOCUMENT_ID = "30000000-0000-4000-8000-000000000001";
const HIGHLIGHT_ID = "40000000-0000-4000-8000-000000000001";

function libraryOutput(query: string) {
  return {
    query,
    requestedMode: "hybrid",
    effectiveMode: "hybrid",
    nextCursor: null,
    hits: [
      {
        kind: "document",
        id: DOCUMENT_ID,
        title: "Spaced practice",
        snippet:
          "The <mark>spacing</mark> effect <script>alert(1)</script> holds",
        snippetMasked: false,
        matchedIn: ["title", "body"],
        sources: ["fts", "vector"],
        score: 0.9,
        appUrl: `https://app.almetia.com/documents/${DOCUMENT_ID}`,
        citation: {
          kind: "document",
          documentId: DOCUMENT_ID,
          title: "Spaced practice",
          author: null,
          canonicalUrl: null,
          projectIds: [],
        },
      },
      {
        kind: "highlight",
        id: HIGHLIGHT_ID,
        title: null,
        snippet: "Review with <mark>spacing</mark> intervals",
        snippetMasked: false,
        matchedIn: ["highlight"],
        sources: ["fts"],
        score: 0.8,
        appUrl: `https://app.almetia.com/highlights/${HIGHLIGHT_ID}`,
        citation: {
          kind: "highlight",
          highlightId: HIGHLIGHT_ID,
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          canonicalUrl: null,
          locationStart: null,
          locationEnd: null,
          chapter: null,
          anchor: null,
          provenance: null,
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          projectIds: [],
        },
      },
    ],
  };
}

function inputValue(element: HTMLElement): string {
  if (!(element instanceof HTMLInputElement)) {
    throw new Error("Expected an input element");
  }
  return element.value;
}

function paletteStatus(): HTMLElement {
  const status = screen
    .getByRole("dialog", { name: "Command palette" })
    .querySelector('[data-slot="command-status"]');
  if (!(status instanceof HTMLElement)) {
    throw new Error("Expected the Command palette status region");
  }
  return status;
}

async function openPaletteFrom(trigger: HTMLElement): Promise<HTMLElement> {
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "k", code: "KeyK", ctrlKey: true });
  return screen.findByRole("combobox", { name: "Search commands" });
}

function clearSidebarCookie(): void {
  document.cookie = `${SIDEBAR_COOKIE}=; Path=/; Max-Age=0`;
}

function installDesktopShortcut() {
  const listeners = new Set<() => void>();
  Reflect.set(window, "almetiaDesktop", {
    onQuickCapture(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    listeners,
    press() {
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "almetiaDesktop");
  clearSidebarCookie();
  window.matchMedia = ORIGINAL_MATCH_MEDIA;
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
});

describe("AppShell collapsible sidebar, hotkeys, Drawer resize, and CI selection [control:b01-sidebar-ssr-collapse]", () => {
  test("Document detail keeps keyboard tools and restores the saved sidebar on return [criterion:READ-FOCUS]", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");
    const shell = () => (
      <AppShell userEmail="reader@example.com">
        <a href="/library">Back to Library</a>
      </AppShell>
    );
    testNavigation.pathname = "/library";
    const view = render(shell());
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=collapsed`);

    testNavigation.pathname = `/documents/${DOCUMENT_ID}`;
    view.rerender(shell());
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open navigation" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    expect(
      view.container.querySelectorAll('[data-slot="toast-region"]'),
    ).toHaveLength(1);

    const back = screen.getByRole("link", { name: "Back to Library" });
    await user.tab();
    expect(document.activeElement).toBe(back);
    fireEvent.keyDown(back, { key: "b", code: "KeyB", ctrlKey: true });
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=collapsed`);
    await openPaletteFrom(back);
    expect(screen.getByRole("option", { name: /^Library$/ }).textContent).toBe(
      "Library",
    );
    expect(screen.queryByRole("option", { name: /sidebar/i })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(back));

    fireEvent.keyDown(back, { key: "?", code: "Slash", shiftKey: true });
    const help = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(help.textContent).toContain("Open command palette");
    expect(help.textContent).not.toContain("Toggle sidebar");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(back));

    for (const path of [
      "/documents",
      `/documents/${DOCUMENT_ID}/edit`,
      "/library",
    ]) {
      testNavigation.pathname = path;
      view.rerender(shell());
      expect(
        screen
          .getByRole("button", { name: "Expand sidebar" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    }
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=collapsed`);
  });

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
    expect(aside.getAttribute("data-sidebar")).toBe("collapsed");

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
    expect(aside.getAttribute("data-sidebar")).toBe("collapsed");

    textarea.blur();
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true });
    expect(aside.getAttribute("data-sidebar")).toBe("expanded");
    expect(aside.classList.contains("md:w-64")).toBe(true);
    expect(document.cookie).toContain(`${SIDEBAR_COOKIE}=expanded`);

    const collapseButton = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");

    await user.click(collapseButton);
    expect(aside.getAttribute("data-sidebar")).toBe("collapsed");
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
    expect(hrefs).toContain("/feeds");
    expect(hrefs).toContain("/review");
    expect(hrefs).toContain("/search");
    expect(hrefs).not.toContain("/recall");
    expect(hrefs).not.toContain("/brain");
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
    expect(screen.getByRole("option", { name: /Feeds/ })).toBeTruthy();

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

  test("Desktop Save keeps one layer over a Document and returns to the draft on Escape [control:desktop-save]", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");
    const shortcut = installDesktopShortcut();
    using readText = spyOn(navigator.clipboard, "readText");
    using read = spyOn(navigator.clipboard, "read");
    const requests = mock(() => Promise.resolve(new Response()));
    Reflect.set(globalThis, "fetch", requests);
    testNavigation.pathname = `/documents/${DOCUMENT_ID}`;
    const view = render(
      <AppShell userEmail="reader@example.com">
        <Textarea aria-label="Passage note" />
      </AppShell>,
    );
    const draft = screen.getByRole("textbox", { name: "Passage note" });
    await user.type(draft, "A draft from the train.");
    shortcut.press();
    const dialog = screen.getByRole("dialog", { name: "Save" });
    const actions = within(dialog);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        actions.getByRole("button", { name: "Save link" }),
      ),
    );
    await user.tab();
    const passage = actions.getByRole("button", { name: "Save passage" });
    expect(document.activeElement).toBe(passage);
    shortcut.press();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(document.activeElement).toBe(passage);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(draft));
    expect(screen.getByDisplayValue("A draft from the train.")).toBe(draft);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(testNavigation.pushed).toEqual([]);
    expect(requests.mock.calls).toEqual([]);
    expect(readText.mock.calls).toEqual([]);
    expect(read.mock.calls).toEqual([]);
    view.unmount();
    expect(shortcut.listeners.size).toBe(0);
  });

  test("The keyboard opens either Save destination after dismissal and remount [control:desktop-save-actions]", async () => {
    const user = userEvent.setup();
    const { AppShell } = await import("../components/app-shell");
    const shortcut = installDesktopShortcut();
    testNavigation.pathname = "/library";
    const shell = <AppShell userEmail="reader@example.com">Library</AppShell>;
    render(shell).unmount();
    render(shell);
    expect(shortcut.listeners.size).toBe(1);
    shortcut.press();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(testNavigation.pushed).toEqual([]);
    shortcut.press();
    await user.keyboard("{Enter}");
    expect(testNavigation.pushed).toEqual(["/inbox?save=link"]);
    expect(screen.queryByRole("dialog")).toBeNull();
    shortcut.press();
    await user.keyboard("{Tab}{Enter}");
    expect(testNavigation.pushed).toEqual([
      "/inbox?save=link",
      "/highlights?save=passage",
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("Save offers direct link and passage capture from the library [control:passage-entry]", async () => {
    const user = userEvent.setup();
    testNavigation.pathname = "/library";
    const { AppShell } = await import("../components/app-shell");
    render(
      <AppShell userEmail="reader@example.com">
        <div>Body</div>
      </AppShell>,
    );
    const desktop = within(screen.getByRole("complementary"));
    const trigger = desktop.getByRole("button", { name: "Save" });
    await user.click(trigger);
    await user.click(
      await screen.findByRole("menuitem", { name: "Save passage" }),
    );
    expect(testNavigation.pushed).toEqual(["/highlights?save=passage"]);
    await user.click(trigger);
    await user.click(
      await screen.findByRole("menuitem", { name: "Save link" }),
    );
    expect(testNavigation.pushed).toEqual([
      "/highlights?save=passage",
      "/inbox?save=link",
    ]);
  });

  test("Cmd+K debounces library.search, aborts stale requests, renders latest-only safe <mark> hits, and navigates to hits and /search [criterion:LIB-SEARCH-UX-1] [control:cmdk-library-search]", async () => {
    const user = userEvent.setup();
    const requests = installLibraryFetch();
    const { AppShell } = await import("../components/app-shell");
    render(
      <AppShell userEmail="reader@example.com">
        <div>Body</div>
      </AppShell>,
    );

    const trigger = screen.getByRole("button", { name: "Collapse sidebar" });
    const paletteInput = await openPaletteFrom(trigger);
    expect(screen.getByRole("option", { name: /Feeds/ })).toBeTruthy();

    await user.type(paletteInput, "s");
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(requests).toHaveLength(0);

    await user.type(paletteInput, "pa");
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.input).toEqual({ query: "spa", limit: 6 });
    const listbox = screen.getByRole("listbox");
    expect(listbox.getAttribute("aria-busy")).toBe("true");
    expect(paletteStatus().textContent).toBe("Searching library…");

    await user.type(paletteInput, "cing");
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(requests[1]?.signal?.aborted).toBe(false);
    expect(requests[1]?.input).toEqual({ query: "spacing", limit: 6 });

    await act(async () => {
      requests[0]?.respond(trpcOk(libraryOutput("spa")));
      await Promise.resolve();
    });
    expect(
      screen.queryByRole("option", { name: /Spaced practice/ }),
    ).toBeNull();

    await act(async () => {
      requests[1]?.respond(trpcOk(libraryOutput("spacing")));
      await Promise.resolve();
    });
    const documentOption = await screen.findByRole("option", {
      name: /Spaced practice/,
    });
    expect(paletteStatus().textContent).toBe("2 library results");
    expect(listbox.getAttribute("aria-busy")).not.toBe("true");
    expect(within(documentOption).getByText("Document")).toBeTruthy();
    const marks = documentOption.querySelectorAll("mark");
    expect(Array.from(marks, (mark) => mark.textContent)).toEqual(["spacing"]);
    expect(document.querySelectorAll("script")).toHaveLength(0);
    expect(documentOption.textContent).toContain("<script>alert(1)</script>");
    const highlightOption = screen.getByRole("option", {
      name: /Review with spacing intervals/,
    });
    expect(within(highlightOption).getByText("Highlight")).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Feeds/ })).toBeNull();
    expect(
      screen.getByRole("option", { name: /Search all for .spacing./ }),
    ).toBeTruthy();

    await user.click(highlightOption);
    await waitFor(() => {
      expect(
        screen.queryByRole("combobox", { name: "Search commands" }),
      ).toBeNull();
    });
    expect(testNavigation.pushed).toEqual([
      `/highlights/${HIGHLIGHT_ID}?from=%2Fsearch%3Fq%3Dspacing`,
    ]);

    const reopened = await openPaletteFrom(trigger);
    expect(inputValue(reopened)).toBe("");
    await user.type(reopened, "spacing");
    await waitFor(() => expect(requests).toHaveLength(3));
    await act(async () => {
      requests[2]?.respond(trpcOk(libraryOutput("spacing")));
      await Promise.resolve();
    });
    await screen.findByRole("option", { name: /Spaced practice/ });
    expect(
      screen
        .getByRole("option", { name: /Search all for .spacing./ })
        .hasAttribute("data-highlighted"),
    ).toBe(true);
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => {
      expect(testNavigation.pushed).toEqual([
        `/highlights/${HIGHLIGHT_ID}?from=%2Fsearch%3Fq%3Dspacing`,
        `/documents/${DOCUMENT_ID}?from=%2Fsearch%3Fq%3Dspacing`,
      ]);
    });

    const third = await openPaletteFrom(trigger);
    await user.type(third, "spaced rep");
    await user.click(
      screen.getByRole("option", { name: /Search all for .spaced rep./ }),
    );
    expect(testNavigation.pushed.at(-1)).toBe("/search?q=spaced%20rep");
  });

  test("Cmd+K closing aborts in-flight library.search, resets the query, restores focus, and keeps static commands on search failure [control:cmdk-abort-focus]", async () => {
    const user = userEvent.setup();
    const requests = installLibraryFetch();
    const { AppShell } = await import("../components/app-shell");
    render(
      <AppShell userEmail="reader@example.com">
        <div>Body</div>
      </AppShell>,
    );
    const trigger = screen.getByRole("button", { name: "Collapse sidebar" });

    const input = await openPaletteFrom(trigger);
    await user.type(input, "recall");
    await waitFor(() => expect(requests).toHaveLength(1));
    fireEvent.keyDown(input, { key: "k", code: "KeyK", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("combobox", { name: "Search commands" }),
      ).toBeNull();
    });
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(document.activeElement).toBe(trigger);

    const emptyInput = await openPaletteFrom(trigger);
    expect(inputValue(emptyInput)).toBe("");
    expect(screen.getByRole("option", { name: /Feeds/ })).toBeTruthy();
    expect(screen.getByRole("listbox").className).toContain(
      "max-h-[min(28rem,60dvh)]",
    );
    await user.type(emptyInput, "recall");
    await waitFor(() => expect(requests).toHaveLength(2));
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(inputValue(emptyInput)).toBe("");
    });
    expect(requests[1]?.signal?.aborted).toBe(true);
    expect(screen.getByRole("option", { name: /Feeds/ })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("combobox", { name: "Search commands" }),
      ).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);

    const failing = await openPaletteFrom(trigger);
    await user.type(failing, "review");
    await waitFor(() => expect(requests).toHaveLength(3));
    await act(async () => {
      requests[2]?.respond(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Search unavailable",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(paletteStatus().textContent).toBe(
        "Library search failed. Commands still work.",
      );
    });
    expect(screen.getByRole("option", { name: /^Review$/ })).toBeTruthy();
    expect(
      screen.getByRole("option", { name: /Search all for .review./ }),
    ).toBeTruthy();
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
