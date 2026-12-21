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

    const multiDoc = new JSDOM(
      `<!doctype html><html><body>
        <p>Alpha intro.</p><p>Repeated   quote</p><p>First tail.</p>
        <p>Beta intro.</p><p>Repeated   quote</p><p>Second tail.</p>
      </body></html>`,
    ).window.document;
    const multiRange = findQuoteRangeInDocument(multiDoc, {
      exact: "Alpha intro.\nRepeated quote",
    });
    expect(multiRange).not.toBeNull();

    const disambigRange = findQuoteRangeInDocument(multiDoc, {
      exact: "Repeated quote",
      prefix: "Beta intro.",
      suffix: "Second tail.",
    });
    expect(disambigRange).not.toBeNull();
    expect(
      disambigRange?.startContainer.parentElement?.previousElementSibling
        ?.textContent,
    ).toBe("Beta intro.");

    const brDoc = new JSDOM(
      `<!doctype html><html><body><p>First line<br>Second line</p></body></html>`,
    ).window.document;
    expect(
      applyPageHighlight(brDoc, {
        id: "hl-br",
        text: "First line\nSecond line",
      }),
    ).toBe(true);
    expect(
      brDoc.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}="hl-br"]`).length,
    ).toBe(2);
    expect(brDoc.querySelector("br")).not.toBeNull();
  });

  test("opens the selection toolbar by keyboard and cancels without saving [control:capture-keyboard]", () => {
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
      const bar = host?.shadowRoot?.querySelector(".bar");
      expect(buttons?.length).toBe(2);
      doc.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Tab" }),
      );
      expect(host?.shadowRoot?.activeElement).toBe(buttons?.[0]);
      doc.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape" }),
      );
      doc.dispatchEvent(
        new dom.window.KeyboardEvent("keyup", { key: "Escape" }),
      );
      expect(bar?.getAttribute("data-visible")).toBe("false");
      expect(saved).toEqual([]);
      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
      buttons?.[0]?.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      buttons?.[0]?.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true, composed: true }),
      );
      expect(bar?.getAttribute("data-visible")).toBe("false");
      expect(saved).toMatchObject([
        {
          text: "Spaced repetition",
          suffix: " turns highlights into durable recall.",
          standalone: false,
        },
      ]);

      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
      expect(bar?.getAttribute("data-visible")).toBe("true");
      buttons?.[1]?.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true }),
      );
      expect(saved).toMatchObject([
        { text: "Spaced repetition", standalone: false },
        { text: "Spaced repetition", standalone: true },
      ]);

      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
      expect(bar?.getAttribute("data-visible")).toBe("true");
      dom.window.dispatchEvent(new dom.window.Event("scroll"));
      expect(bar?.getAttribute("data-visible")).toBe("false");
    }

    unmount();
    expect(doc.querySelector(`[${HIGHLIGHT_HOST_ATTR}="true"]`)).toBeNull();
  });

  test("waits for a confirmed Highlight identity before marking a selection [control:capture-mark]", async () => {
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
          return { ok: true, queuedOffline: true, queueEntryId: "pending" };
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
      const doc = dom.window.document;
      const range = doc.createRange();
      const target = doc.querySelector("p");
      if (!target) throw new Error("Missing paragraph");
      range.selectNodeContents(target);
      Reflect.set(range, "getBoundingClientRect", () => ({
        top: 150,
        left: 10,
      }));
      doc.defaultView?.getSelection()?.addRange(range);
      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
      doc
        .querySelector(`[${HIGHLIGHT_HOST_ATTR}]`)
        ?.shadowRoot?.querySelector("button")
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(sent).toHaveLength(1);
      expect(doc.querySelector(`mark[${HIGHLIGHT_MARK_ATTR}]`)).toBeNull();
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

  test("preserves the selected duplicate occurrence via toolbar context and renders saved Highlights using prefix/suffix", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <p id="first">Alpha intro: deep reading builds memory.</p>
        <p id="second">Beta conclusion: deep reading compounds recall.</p>
      </body></html>`,
    );
    const doc = dom.window.document;
    const saved: SelectionToolbarSaveEvent[] = [];

    const unmount = mountSelectionHighlightToolbar(doc, (event) => {
      saved.push(event);
    });

    const secondP = doc.getElementById("second");
    const secondText = secondP?.firstChild;
    expect(secondText).not.toBeNull();
    if (secondText !== null && secondText !== undefined) {
      const textVal = secondText.nodeValue ?? "";
      const start = textVal.indexOf("deep reading");
      const range = doc.createRange();
      range.setStart(secondText, start);
      range.setEnd(secondText, start + "deep reading".length);
      Reflect.set(range, "getBoundingClientRect", () => ({
        top: 140,
        left: 40,
        width: 90,
        height: 18,
      }));
      const sel = doc.defaultView?.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      doc.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );

      const host = doc.querySelector(`[${HIGHLIGHT_HOST_ATTR}="true"]`);
      const highlightBtn = host?.shadowRoot?.querySelectorAll("button")?.[0];
      highlightBtn?.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
    }

    expect(saved).toHaveLength(1);
    const captured = saved[0];
    expect(captured).toBeDefined();
    if (captured !== undefined) {
      expect(
        applyPageHighlight(doc, {
          id: "hl-selected-second",
          ...captured,
        }),
      ).toBe(true);
    }
    expect(
      doc
        .getElementById("first")
        ?.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}]`).length,
    ).toBe(0);
    expect(
      doc
        .getElementById("second")
        ?.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}="hl-selected-second"]`)
        .length,
    ).toBe(1);

    clearPageHighlights(doc);

    expect(
      applyPageHighlight(doc, {
        id: "hl-saved-second",
        text: "deep reading",
        prefix: "Beta conclusion: ",
        suffix: " compounds recall.",
      }),
    ).toBe(true);
    expect(
      doc
        .getElementById("first")
        ?.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}]`).length,
    ).toBe(0);
    expect(
      doc
        .getElementById("second")
        ?.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}="hl-saved-second"]`)
        .length,
    ).toBe(1);

    unmount();
  });
});
