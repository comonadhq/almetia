import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { useRef, useState } from "react";
import type { HotkeyCatalog } from "../index";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
} from "../test/setup";

const {
  Button,
  Card,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
  listShortcutHelp,
  parseSidebarCookieValue,
  readSidebarCookieFromHeader,
  Separator,
  ShortcutHelpDialog,
  SIDEBAR_COOKIE,
  Skeleton,
  serializeSidebarCookie,
  shortcuts,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toggleSidebarRail,
  useHotkeys,
} = await import("../index");

afterEach(cleanup);

const REVIEW_TEST_CATALOG = {
  reveal: {
    keys: "space",
    description: "Show answer",
    group: "Review",
  },
  continue: {
    keys: "enter",
    description: "Continue",
    group: "Review",
  },
  again: {
    keys: "1",
    description: "Rate Again",
    group: "Review",
  },
  skip: {
    keys: "s",
    description: "Skip card",
    group: "Review",
  },
  sidebar: {
    keys: "mod+b",
    description: "Toggle sidebar",
    group: "General",
    allowInInput: false,
  },
  save: {
    keys: "mod+enter",
    description: "Save reflection",
    group: "Review",
    allowInInput: true,
  },
} as const satisfies HotkeyCatalog;

describe("useHotkeys focus, IME, editable, and modal layer policies [control:b01-hotkeys-focus-policy]", () => {
  test("fires 1 and s on focused buttons and tabs, yields space/enter on focused controls, and ignores held repeats", () => {
    const events: string[] = [];

    function ReviewHarness() {
      const [revealed, setRevealed] = useState(false);
      useHotkeys(REVIEW_TEST_CATALOG, {
        reveal: !revealed
          ? () => {
              events.push("hotkey:reveal");
              setRevealed(true);
            }
          : false,
        continue: () => {
          events.push("hotkey:continue");
        },
        again: revealed
          ? () => {
              events.push("hotkey:again");
            }
          : null,
        skip: () => {
          events.push("hotkey:skip");
        },
      });

      return (
        <div>
          <Tabs defaultValue="all">
            <TabsList aria-label="Review modes">
              <TabsTab value="all">All</TabsTab>
              <TabsTab value="recall">Recall</TabsTab>
            </TabsList>
            <TabsPanel value="all">
              <Button
                type="button"
                onClick={() => {
                  events.push("button:reveal");
                  setRevealed(true);
                }}
              >
                Show answer
              </Button>
            </TabsPanel>
            <TabsPanel value="recall">Recall panel</TabsPanel>
          </Tabs>
        </div>
      );
    }

    render(<ReviewHarness />);

    expect(
      listShortcutHelp()
        .flatMap((section) => section.rows)
        .map((row) => row.description),
    ).not.toContain("Rate Again");

    const showButton = screen.getByRole("button", { name: "Show answer" });
    showButton.focus();

    const buttonSpace = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    });
    showButton.dispatchEvent(buttonSpace);
    expect(buttonSpace.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    const buttonEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
    });
    showButton.dispatchEvent(buttonEnter);
    expect(buttonEnter.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    showButton.blur();
    fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    expect(events).toEqual(["hotkey:reveal"]);

    const recallTab = screen.getByRole("tab", { name: "Recall" });
    recallTab.focus();

    fireEvent.keyDown(recallTab, { key: "1", code: "Digit1" });
    fireEvent.keyDown(recallTab, { key: "1", code: "Digit1", repeat: true });
    fireEvent.keyDown(recallTab, { key: "s", code: "KeyS" });

    expect(events).toEqual(["hotkey:reveal", "hotkey:again", "hotkey:skip"]);

    recallTab.blur();
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
    expect(events).toEqual([
      "hotkey:reveal",
      "hotkey:again",
      "hotkey:skip",
      "hotkey:continue",
    ]);
  });

  test("suppresses IME composition and suppresses mod+b inside editable fields while allowing mod+enter", () => {
    const events: string[] = [];

    function EditorHarness() {
      useHotkeys(REVIEW_TEST_CATALOG, {
        skip: () => {
          events.push("skip");
        },
        sidebar: () => {
          events.push("sidebar");
        },
        save: () => {
          events.push("save");
        },
      });

      return (
        <div>
          <input aria-label="Title" type="text" />
          <textarea aria-label="Reflection" />
          <div
            aria-label="Rich editor"
            contentEditable="true"
            suppressContentEditableWarning
          />
        </div>
      );
    }

    render(<EditorHarness />);

    const imeEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    document.body.dispatchEvent(imeEvent);
    expect(imeEvent.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    fireEvent.compositionStart(document.body);
    const duringComposition = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(duringComposition);
    fireEvent.compositionEnd(document.body);
    expect(duringComposition.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    const input = screen.getByRole("textbox", { name: "Title" });
    input.focus();
    const inputBold = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(inputBold);
    expect(inputBold.defaultPrevented).toBe(false);
    expect(events).toEqual([]);

    const textarea = screen.getByRole("textbox", { name: "Reflection" });
    textarea.focus();
    const textareaBold = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(textareaBold);
    expect(textareaBold.defaultPrevented).toBe(false);

    const textareaSave = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(textareaSave);
    expect(events).toEqual(["save"]);

    const editable = screen.getByLabelText("Rich editor");
    editable.focus();
    const editableBold = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    editable.dispatchEvent(editableBold);
    expect(editableBold.defaultPrevented).toBe(false);
    expect(events).toEqual(["save"]);

    editable.blur();
    const bodyBold = new KeyboardEvent("keydown", {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(bodyBold);
    expect(events).toEqual(["save", "sidebar"]);
  });

  test("pauses page shortcuts under a modal while running modal-layer shortcuts", async () => {
    const events: string[] = [];

    const MODAL_CATALOG = {
      toggle: {
        keys: "mod+k",
        description: "Toggle palette",
        group: "General",
      },
    } as const satisfies HotkeyCatalog;

    function ModalLayerHarness() {
      const [open, setOpen] = useState(false);
      const contentRef = useRef<HTMLDivElement>(null);

      useHotkeys(MODAL_CATALOG, {
        toggle: () => {
          events.push("page:open");
          setOpen(true);
        },
      });
      useHotkeys(
        MODAL_CATALOG,
        {
          toggle: open
            ? () => {
                events.push("modal:close");
                setOpen(false);
              }
            : false,
        },
        { layer: contentRef },
      );

      return (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogBackdrop />
          <DialogContent ref={contentRef}>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>
              Press shortcut again to close.
            </DialogDescription>
          </DialogContent>
        </Dialog>
      );
    }

    render(<ModalLayerHarness />);

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeTruthy();

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).toBeNull();
    });

    expect(events).toEqual(["page:open", "modal:close"]);
  });

  test("registers shortcuts synchronously on DOM commit when async state enables handlers [control:usehotkeys-commit-sync]", async () => {
    const NAVIGATION_CATALOG = {
      next: {
        keys: "j",
        description: "Select next item",
        group: "Navigation",
      },
    } as const satisfies HotkeyCatalog;

    let triggerReady: (() => void) | null = null;
    let nextCount = 0;

    function AsyncHotkeysHarness() {
      const [ready, setReady] = useState(false);
      triggerReady = () => {
        setReady(true);
      };

      useHotkeys(NAVIGATION_CATALOG, {
        next: ready
          ? () => {
              nextCount += 1;
            }
          : null,
      });

      return <div>{ready ? "Items Ready" : "Loading"}</div>;
    }

    const { container } = render(<AsyncHotkeysHarness />);
    expect(listShortcutHelp()).toEqual([]);

    const observed = new Promise<{
      readonly registeredKeys: readonly string[];
      readonly countAfterDispatch: number;
    }>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!container.textContent?.includes("Items Ready")) {
          return;
        }
        observer.disconnect();
        const registeredKeys = listShortcutHelp().flatMap((section) =>
          section.rows.map((row) => row.keys),
        );
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "j",
            code: "KeyJ",
            bubbles: true,
            cancelable: true,
          }),
        );
        resolve({ registeredKeys, countAfterDispatch: nextCount });
      });
      observer.observe(container, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });

    setTimeout(() => {
      triggerReady?.();
    }, 0);

    const snapshot = await observed;
    expect(snapshot.registeredKeys).toContain("j");
    expect(snapshot.countAfterDispatch).toBe(1);
  });
});

describe("ShortcutHelpDialog [control:b01-shortcut-help-snapshot]", () => {
  test("shift+? snapshots shortcuts before opening and Escape restores prior focus", async () => {
    const user = userEvent.setup();

    function HelpHarness() {
      useHotkeys(REVIEW_TEST_CATALOG, {
        reveal: () => {},
        skip: () => {},
        sidebar: () => {},
      });

      return (
        <div>
          <Button type="button">Focus anchor</Button>
          <ShortcutHelpDialog />
        </div>
      );
    }

    render(<HelpHarness />);

    const anchor = screen.getByRole("button", { name: "Focus anchor" });
    anchor.focus();
    expect(document.activeElement).toBe(anchor);

    fireEvent.keyDown(anchor, { key: "?", code: "Slash", shiftKey: true });

    const dialog = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(dialog.textContent).toContain("Review");
    expect(dialog.textContent).toContain("Show answer");
    expect(dialog.textContent).toContain("Skip card");
    expect(dialog.textContent).toContain("General");
    expect(dialog.textContent).toContain("Toggle sidebar");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
      ).toBeNull();
    });
    expect(document.activeElement).toBe(anchor);
  });

  test("controlled open without explicit sections snapshots active shortcuts before modal pause", async () => {
    const user = userEvent.setup();

    function ControlledHelpHarness() {
      const [open, setOpen] = useState(false);
      useHotkeys(REVIEW_TEST_CATALOG, {
        skip: () => {},
        sidebar: () => {},
      });

      return (
        <div>
          <Button type="button" onClick={() => setOpen(true)}>
            Open shortcuts
          </Button>
          <ShortcutHelpDialog open={open} onOpenChange={setOpen} />
        </div>
      );
    }

    render(<ControlledHelpHarness />);

    await user.click(screen.getByRole("button", { name: "Open shortcuts" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(dialog.textContent).toContain("Skip card");
    expect(dialog.textContent).toContain("Toggle sidebar");
  });
});

describe("Server-safe sidebar-cookie and new UI exports [control:b01-cookie-pref-safe]", () => {
  test("sidebar-cookie.ts omits use client, parses safely, and round-trips Path=/ SameSite=Lax", () => {
    const source = readFileSync(
      resolve(import.meta.dir, "../lib/sidebar-cookie.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/["']use client["']/);

    expect(parseSidebarCookieValue("collapsed")).toBe("collapsed");
    expect(parseSidebarCookieValue("expanded")).toBe("expanded");
    expect(parseSidebarCookieValue(undefined)).toBe("expanded");
    expect(parseSidebarCookieValue(null)).toBe("expanded");
    expect(parseSidebarCookieValue("unexpected")).toBe("expanded");

    for (const state of ["collapsed", "expanded"] as const) {
      const serialized = serializeSidebarCookie(state);
      expect(serialized).toContain(`${SIDEBAR_COOKIE}=${state}`);
      expect(serialized).toContain("Path=/");
      expect(serialized).toContain("SameSite=Lax");
      expect(serialized).toContain("Max-Age=");
      expect(readSidebarCookieFromHeader(`theme=dark; ${serialized}`)).toBe(
        state,
      );
    }
    expect(readSidebarCookieFromHeader(`${SIDEBAR_COOKIE}=%E0%A4%A`)).toBe(
      "expanded",
    );
    expect(toggleSidebarRail("expanded")).toBe("collapsed");
    expect(toggleSidebarRail("collapsed")).toBe("expanded");
  });

  test("exports Collapsible, Separator, Skeleton, CardTitle levels, and shortcuts registry", async () => {
    const user = userEvent.setup();

    const { container } = render(
      <div>
        <Card>
          <CardHeader>
            <CardTitle level={2}>Section heading</CardTitle>
            <CardTitle>Default heading</CardTitle>
          </CardHeader>
        </Card>
        <Collapsible>
          <CollapsibleTrigger>Inspector details</CollapsibleTrigger>
          <CollapsiblePanel>Hidden body</CollapsiblePanel>
        </Collapsible>
        <Separator orientation="vertical" />
        <Separator decorative />
        <Skeleton className="h-4 w-24" />
      </div>,
    );

    expect(
      screen.getByRole("heading", { level: 2, name: "Section heading" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { level: 3, name: "Default heading" }),
    ).toBeTruthy();

    const trigger = screen.getByRole("button", { name: "Inspector details" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Hidden body")).toBeNull();
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Hidden body")).toBeTruthy();

    const separator = screen.getByRole("separator");
    expect(separator.getAttribute("aria-orientation")).toBe("vertical");
    expect(
      container.querySelector('[role="none"][data-slot="separator"]'),
    ).not.toBeNull();

    const skeleton = container.querySelector('[data-slot="skeleton"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.getAttribute("aria-hidden")).toBe("true");

    shortcuts.setScope("b01-check", true);
    expect(shortcuts.isScopeActive("b01-check")).toBe(true);
    shortcuts.setScope("b01-check", false);
    expect(shortcuts.isScopeActive("b01-check")).toBe(false);
  });
});
