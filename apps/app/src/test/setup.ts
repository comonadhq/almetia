import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import superjson from "superjson";

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}

export const testNavigation: {
  pathname: string;
  params: Record<string, string>;
  pushed: string[];
  redirected: string[];
  searchParams: URLSearchParams;
} = {
  pathname: "/",
  params: {},
  pushed: [],
  redirected: [],
  searchParams: new URLSearchParams(),
};

export class TestNextRedirectError extends Error {
  readonly target: string;
  readonly permanent: boolean;
  constructor(target: string, permanent: boolean) {
    super(`NEXT_REDIRECT:${target}`);
    this.name = "TestNextRedirectError";
    this.target = target;
    this.permanent = permanent;
  }
}

let initialized = false;

const FORCE_WINDOW_GLOBALS = new Set([
  "window",
  "document",
  "navigator",
  "AbortController",
  "AbortSignal",
  "Event",
  "EventTarget",
  "CustomEvent",
  "getComputedStyle",
  "localStorage",
  "sessionStorage",
]);

const SKIP_WINDOW_GLOBALS = new Set([
  "globalThis",
  "self",
  "top",
  "parent",
  "frames",
  "length",
  "name",
  "location",
  "history",
  "console",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "fetch",
  "Request",
  "Response",
  "Headers",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "atob",
  "btoa",
  "structuredClone",
  "performance",
  "crypto",
]);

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

    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (SKIP_WINDOW_GLOBALS.has(key)) {
        continue;
      }
      const shouldCopy =
        FORCE_WINDOW_GLOBALS.has(key) ||
        (/^[A-Z]/.test(key) && Reflect.get(globalThis, key) === undefined);
      if (!shouldCopy) {
        continue;
      }
      const value: unknown = Reflect.get(dom.window, key);
      if (value !== undefined) {
        Reflect.set(globalThis, key, value);
      }
    }

    if (typeof Reflect.get(globalThis, "PointerEvent") === "undefined") {
      Reflect.set(globalThis, "PointerEvent", dom.window.MouseEvent);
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
  if (typeof Range !== "undefined") {
    if (typeof Range.prototype.getClientRects !== "function") {
      Reflect.set(Range.prototype, "getClientRects", () => []);
    }
    if (typeof Range.prototype.getBoundingClientRect !== "function") {
      Reflect.set(Range.prototype, "getBoundingClientRect", () => ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      }));
    }
  }
  if (typeof Element.prototype.getClientRects !== "function") {
    Reflect.set(Element.prototype, "getClientRects", () => []);
  }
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

  mock.module("next/navigation", () => ({
    useParams: () => testNavigation.params,
    usePathname: () => testNavigation.pathname,
    useSearchParams: () => testNavigation.searchParams,
    redirect: (href: string): never => {
      testNavigation.redirected.push(href);
      throw new TestNextRedirectError(href, false);
    },
    permanentRedirect: (href: string): never => {
      testNavigation.redirected.push(href);
      throw new TestNextRedirectError(href, true);
    },
    useRouter: () => ({
      push: (href: string) => {
        testNavigation.pushed.push(href);
      },
      replace: (href: string) => {
        testNavigation.pushed.push(href);
      },
      refresh: () => {},
    }),
  }));

  mock.module("next/link", () => ({
    default: ({
      href,
      children,
      ...rest
    }: {
      readonly href: string | { readonly pathname?: string };
      readonly children?: React.ReactNode;
      readonly [key: string]: unknown;
    }) => {
      const resolvedHref =
        typeof href === "string" ? href : (href.pathname ?? "/");
      return React.createElement(
        "a",
        { href: resolvedHref, ...rest },
        children,
      );
    },
  }));
}

ensureDom();

export function trpcOk(data: unknown): Response {
  return new Response(
    JSON.stringify({ result: { data: superjson.serialize(data) } }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

export function trpcConflict(
  message: string,
  existingHighlightId: string,
): Response {
  return new Response(
    JSON.stringify({
      error: superjson.serialize({
        code: -32009,
        message,
        data: {
          code: "CONFLICT",
          httpStatus: 409,
          reason: "target_conflict",
          existingHighlightId,
        },
      }),
    }),
    {
      status: 409,
      headers: { "content-type": "application/json" },
    },
  );
}

export function readTrpcInput(url: string, init?: RequestInit): unknown {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET") {
    const parsedUrl = new URL(url);
    const rawInput = parsedUrl.searchParams.get("input");
    if (rawInput === null) return undefined;
    return superjson.parse(rawInput);
  }
  const body = typeof init?.body === "string" ? init.body : "{}";
  return superjson.parse(body);
}

const testingLibrary = await import("@testing-library/react");
const userEventModule = await import("@testing-library/user-event");

export const { act, fireEvent, render, screen, waitFor, within } =
  testingLibrary;

export function cleanup(): void {
  testingLibrary.cleanup();
  for (const announcer of document.querySelectorAll(
    "[data-ui-sdk-announcer]",
  )) {
    announcer.remove();
  }
}

export const userEvent = userEventModule.default;

export async function openReaderAction(name: string) {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: "More document actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name }));
}
