import { afterEach } from "bun:test";
import { JSDOM } from "jsdom";

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}

let initialized = false;

export function ensureDom(): void {
  if (initialized) {
    return;
  }
  initialized = true;

  if (typeof globalThis.document === "undefined") {
    const dom = new JSDOM(
      "<!doctype html><html><head></head><body></body></html>",
      {
        url: "http://localhost/",
      },
    );
    const keys = [
      "window",
      "Window",
      "document",
      "Document",
      "ShadowRoot",
      "AbortController",
      "AbortSignal",
      "navigator",
      "HTMLElement",
      "HTMLButtonElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLSelectElement",
      "HTMLFormElement",
      "HTMLLabelElement",
      "HTMLAnchorElement",
      "HTMLDivElement",
      "HTMLSpanElement",
      "HTMLFieldSetElement",
      "HTMLDialogElement",
      "SVGElement",
      "Element",
      "Node",
      "Text",
      "DocumentFragment",
      "Event",
      "CustomEvent",
      "MouseEvent",
      "KeyboardEvent",
      "FocusEvent",
      "InputEvent",
      "MutationObserver",
      "DOMParser",
      "NodeFilter",
      "Range",
      "Selection",
      "CSSStyleSheet",
      "CSS",
      "DOMRect",
      "getComputedStyle",
      "localStorage",
      "sessionStorage",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const;

    for (const key of keys) {
      const value: unknown = Reflect.get(dom.window, key);
      if (value !== undefined) {
        Reflect.set(globalThis, key, value);
      }
    }

    if (
      typeof Reflect.get(globalThis, "requestAnimationFrame") === "undefined"
    ) {
      const raf = (cb: FrameRequestCallback): number =>
        Number(setTimeout(() => cb(Date.now()), 0));
      const caf = (id: number): void => {
        clearTimeout(id);
      };
      Reflect.set(dom.window, "requestAnimationFrame", raf);
      Reflect.set(dom.window, "cancelAnimationFrame", caf);
      Reflect.set(globalThis, "requestAnimationFrame", raf);
      Reflect.set(globalThis, "cancelAnimationFrame", caf);
    }

    if (typeof Reflect.get(globalThis, "PointerEvent") === "undefined") {
      Reflect.set(globalThis, "PointerEvent", dom.window.MouseEvent);
    }

    Reflect.set(dom.window, "matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    Reflect.set(globalThis, "matchMedia", dom.window.matchMedia);
  }

  globalThis.__UI_SDK_STRICT__ = true;

  Reflect.set(HTMLElement.prototype, "showPopover", function showPopover() {});
  Reflect.set(HTMLElement.prototype, "hidePopover", function hidePopover() {});
  Reflect.set(Element.prototype, "getAnimations", () => []);
  Reflect.set(
    Element.prototype,
    "scrollIntoView",
    function scrollIntoView() {},
  );
  Reflect.set(Element.prototype, "checkVisibility", () => true);
  Reflect.set(document, "elementFromPoint", () => null);
  Reflect.set(document, "elementsFromPoint", () => []);

  if (typeof globalThis.ResizeObserver === "undefined") {
    class MockResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    Reflect.set(globalThis, "ResizeObserver", MockResizeObserver);
  }

  const popoverStyle = document.createElement("style");
  popoverStyle.textContent = "[popover] { display: block !important }";
  document.head.append(popoverStyle);
}

ensureDom();

const testingLibrary = await import("@testing-library/react");
const userEventModule = await import("@testing-library/user-event");

export const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  testingLibrary;
export const userEvent = userEventModule.default;

afterEach(() => {
  cleanup();
});
