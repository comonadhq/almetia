import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import {
  applyPageHighlight,
  clearPageHighlights,
  findQuoteRangeInDocument,
  HIGHLIGHT_HOST_ATTR,
  HIGHLIGHT_MARK_ATTR,
  mountSelectionHighlightToolbar,
  type SelectionToolbarSaveEvent,
} from "./page-highlights";

describe("page Highlight matching, mark rendering, and Shadow DOM toolbar [criterion:B10-HIGHLIGHT-1] [control:b10-page-highlights]", () => {
  test("matches TextQuoteSelector across inline markup, disambiguates duplicates via prefix/suffix, and wraps/unwraps marks idempotently", () => {
    const dom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <article>
            <p>Alpha intro: <strong>deep reading</strong> builds memory.</p>
            <p>Beta note: <em>deep reading</em> compounds over time.</p>
          </article>
        </body>
      </html>`,
    );
    const doc = dom.window.document;

    const range = findQuoteRangeInDocument(doc, {
      exact: "deep reading",
      prefix: "Beta note: ",
      suffix: " compounds",
    });
    expect(range).not.toBeNull();
    expect(range?.toString()).toBe("deep reading");
    expect(range?.startContainer.parentElement?.tagName.toLowerCase()).toBe(
      "em",
    );

    const appliedFirst = applyPageHighlight(doc, {
      id: "hl-1",
      text: "deep reading builds memory",
      color: "blue",
      note: "Important takeaway",
    });
    expect(appliedFirst).toBe(true);
    const marks = doc.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}="hl-1"]`);
    expect(marks.length).toBeGreaterThanOrEqual(1);
    expect(marks[0]?.getAttribute("title")).toBe("Important takeaway");

    const countBeforeRepeat = doc.querySelectorAll(
      `mark[${HIGHLIGHT_MARK_ATTR}]`,
    ).length;
    expect(
      applyPageHighlight(doc, {
        id: "hl-1",
        text: "deep reading builds memory",
      }),
    ).toBe(true);
    expect(doc.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}]`).length).toBe(
      countBeforeRepeat,
    );

    const removed = clearPageHighlights(doc);
    expect(removed).toBe(countBeforeRepeat);
    expect(doc.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}]`).length).toBe(0);
    expect(doc.body.textContent).toContain("deep reading builds memory.");
  });

  test("mounts Shadow DOM selection toolbar with Geist tokens and fires highlight/standalone callbacks cleanly", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><p id="p1">Spaced repetition turns highlights into durable recall.</p></body></html>`,
    );
    const doc = dom.window.document;
    const saved: SelectionToolbarSaveEvent[] = [];

    const unmount = mountSelectionHighlightToolbar(doc, (event) => {
      saved.push(event);
    });

    const host = doc.querySelector(`[${HIGHLIGHT_HOST_ATTR}="true"]`);
    expect(host).not.toBeNull();
    expect(host?.shadowRoot).not.toBeNull();

    const p = doc.getElementById("p1");
    const textNode = p?.firstChild;
    expect(textNode).not.toBeNull();
    if (textNode !== null && textNode !== undefined) {
      const range = doc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 17);
      Reflect.set(range, "getBoundingClientRect", () => ({
        top: 120,
        left: 60,
        width: 100,
        height: 18,
      }));
      const sel = doc.defaultView?.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );

      const buttons = host?.shadowRoot?.querySelectorAll("button");
      expect(buttons?.length).toBe(2);
      buttons?.[0]?.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      expect(saved).toEqual([{ text: "Spaced repetition", standalone: false }]);
    }

    unmount();
    expect(doc.querySelector(`[${HIGHLIGHT_HOST_ATTR}="true"]`)).toBeNull();
  });

  test("boots content-highlights runtime listener in real content scripts without chrome.tabs", async () => {
    const dom = new JSDOM(
      "<!doctype html><html><body><p>Alpha content highlight target</p></body></html>",
      { url: "https://example.invalid/article" },
    );
    const listeners: Array<
      (
        message: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void,
      ) => unknown
    > = [];
    const sent: unknown[] = [];

    const prevChrome = Reflect.get(globalThis, "chrome");
    const prevDocument = Reflect.get(globalThis, "document");
    const prevWindow = Reflect.get(globalThis, "window");
    Reflect.deleteProperty(globalThis, "__ALMETIA_HIGHLIGHTS_MOUNTED__");
    Reflect.set(globalThis, "document", dom.window.document);
    Reflect.set(globalThis, "window", dom.window);
    Reflect.set(globalThis, "chrome", {
      runtime: {
        onMessage: {
          addListener(
            fn: (
              message: unknown,
              sender: unknown,
              sendResponse: (response?: unknown) => void,
            ) => unknown,
          ) {
            listeners.push(fn);
          },
        },
        sendMessage: async (msg: unknown) => {
          sent.push(msg);
          return { ok: true, highlightId: "hl-1" };
        },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
    });

    try {
      await import(`../content-highlights.ts?f1=${Date.now()}`);
      expect(listeners.length).toBe(1);
      let reply: unknown = null;
      listeners[0]?.(
        {
          type: "almetia:render_highlights",
          highlights: [{ id: "hl-1", text: "Alpha content highlight target" }],
        },
        {},
        (res) => {
          reply = res;
        },
      );
      expect(reply).toEqual({ ok: true, matched: 1, total: 1 });
      expect(
        dom.window.document.querySelectorAll(
          `mark[${HIGHLIGHT_MARK_ATTR}="hl-1"]`,
        ).length,
      ).toBe(1);
    } finally {
      Reflect.deleteProperty(globalThis, "__ALMETIA_HIGHLIGHTS_MOUNTED__");
      if (prevChrome === undefined) {
        Reflect.deleteProperty(globalThis, "chrome");
      } else {
        Reflect.set(globalThis, "chrome", prevChrome);
      }
      if (prevDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDocument);
      }
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Reflect.set(globalThis, "window", prevWindow);
      }
    }
  });
});
