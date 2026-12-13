import { afterEach, describe, expect, test } from "bun:test";
import { useRef } from "react";
import { z } from "zod";
import {
  act,
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "../../test/setup";

const { Button, Input, Toaster } = await import("@almetia/ui");
const { useReadingProgressSync } = await import("./reader-progress");

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_SCROLL_TO = window.scrollTo;
const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "22222222-2222-4222-8222-222222222222";

function installFetchMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): void {
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
}

function setScrollMetrics(metrics: {
  readonly scrollY: number;
  readonly scrollHeight: number;
  readonly innerHeight: number;
}): void {
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    value: metrics.scrollY,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: metrics.innerHeight,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: metrics.scrollHeight,
  });
}

function ProgressHarness({
  documentId,
  initialProgress,
  ready = true,
  debounceMs = 40,
}: {
  readonly documentId: string | null;
  readonly initialProgress: number | undefined;
  readonly ready?: boolean;
  readonly debounceMs?: number;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sync = useReadingProgressSync({
    documentId,
    initialProgress,
    ready,
    contentRef,
    debounceMs,
  });
  return (
    <div>
      <Toaster />
      <div ref={contentRef} data-testid="content" />
      <output data-testid="current">{sync.currentProgress}</output>
      <output data-testid="saved">{sync.savedProgress}</output>
      <output data-testid="scrollable">{String(sync.scrollable)}</output>
      <output data-testid="diverged">{String(sync.isDiverged)}</output>
      <Button type="button" onClick={sync.jumpToSaved}>
        Jump saved
      </Button>
      <Button type="button" onClick={sync.setSavedHere}>
        Set here
      </Button>
      <Button
        type="button"
        onClick={() =>
          sync.runProgrammaticScroll(() => {
            setScrollMetrics({
              scrollY: 850,
              scrollHeight: 2000,
              innerHeight: 1000,
            });
            fireEvent.scroll(window);
          })
        }
      >
        Programmatic forward
      </Button>
      <Button
        type="button"
        onClick={() =>
          sync.runProgrammaticScroll(() => {
            window.scrollTo({ top: 400, behavior: "auto" });
          })
        }
      >
        Programmatic no event
      </Button>
      <Button type="button" onClick={sync.remeasureGeometry}>
        Remeasure
      </Button>
      <Button
        type="button"
        onClick={() =>
          sync.runProgrammaticScroll(() => {
            setScrollMetrics({
              scrollY: 850,
              scrollHeight: 2000,
              innerHeight: 1000,
            });
          })
        }
      >
        Programmatic async forward
      </Button>
      <Input aria-label="Harness find input" />
    </div>
  );
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  Reflect.set(window, "scrollTo", ORIGINAL_SCROLL_TO);
});

describe("useReadingProgressSync dual markers and guards [criterion:PROG-FAIL-1] [criterion:PROG-FAIL-2] [criterion:PROG-RACE-1] [criterion:PROG-NAV-1] [criterion:PROG-JUMP-1] [criterion:PROG-SHORT-1] [control:reader-dual-progress-hook]", () => {
  test("preserves savedProgress on passive upward scroll, jumps back, and flushes explicit setSavedHere immediately with rollback on error", async () => {
    const user = userEvent.setup();
    const writes: number[] = [];
    const scrollCalls: number[] = [];
    let failNext = false;

    Reflect.set(window, "scrollTo", (options?: ScrollToOptions | number) => {
      if (
        typeof options === "object" &&
        options !== null &&
        typeof options.top === "number"
      ) {
        scrollCalls.push(options.top);
      }
    });

    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        if (failNext) {
          failNext = false;
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Progress unavailable",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    render(<ProgressHarness documentId={DOC_A} initialProgress={0.6} />);

    await waitFor(() => {
      expect(scrollCalls).toEqual([600]);
    });
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
    expect(screen.getByTestId("scrollable").textContent).toBe("true");

    setScrollMetrics({ scrollY: 150, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(screen.getByTestId("current").textContent).toBe("0.15");
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
    expect(screen.getByTestId("diverged").textContent).toBe("true");
    expect(writes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Jump saved" }));
    expect(scrollCalls).toEqual([600, 600]);
    expect(screen.getByTestId("current").textContent).toBe("0.6");
    expect(screen.getByTestId("diverged").textContent).toBe("false");
    expect(writes).toEqual([]);

    setScrollMetrics({ scrollY: 150, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    expect(screen.getByTestId("diverged").textContent).toBe("true");

    failNext = true;
    await user.click(screen.getByRole("button", { name: "Set here" }));
    await waitFor(() => {
      expect(writes).toEqual([0.15]);
    });
    await screen.findByText("Could not save reading position.");
    await waitFor(() => {
      expect(screen.getByTestId("saved").textContent).toBe("0.6");
      expect(screen.getByTestId("diverged").textContent).toBe("true");
    });

    await user.click(screen.getByRole("button", { name: "Set here" }));
    await waitFor(() => {
      expect(writes).toEqual([0.15, 0.15]);
      expect(screen.getByTestId("saved").textContent).toBe("0.15");
      expect(screen.getByTestId("diverged").textContent).toBe("false");
    });
  });

  test("suppresses writes on forward programmatic jumps and never latches on 0-event jumps", async () => {
    const user = userEvent.setup();
    const writes: number[] = [];

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            syncSeq: 2,
            syncXid: 2,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    render(<ProgressHarness documentId={DOC_A} initialProgress={0.2} />);
    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    await user.click(
      screen.getByRole("button", { name: "Programmatic forward" }),
    );
    fireEvent(window, new Event("resize"));
    setScrollMetrics({ scrollY: 858, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("current").textContent).toBe("0.858");
    expect(screen.getByTestId("saved").textContent).toBe("0.2");
    expect(screen.getByTestId("diverged").textContent).toBe("true");
    expect(writes).toEqual([]);

    setScrollMetrics({ scrollY: 500, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("current").textContent).toBe("0.5");
    expect(screen.getByTestId("saved").textContent).toBe("0.2");
    expect(writes).toEqual([]);

    await user.click(
      screen.getByRole("button", { name: "Programmatic no event" }),
    );
    setScrollMetrics({ scrollY: 900, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);

    await waitFor(() => {
      expect(writes).toEqual([0.9]);
      expect(screen.getByTestId("saved").textContent).toBe("0.9");
    });
  });

  test("drops late Doc A writes after route switch and updates scrollable on remeasure without writing", async () => {
    const user = userEvent.setup();
    const writes: { readonly id: string; readonly progress: number }[] = [];
    const docAGate = Promise.withResolvers<Response>();

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ documentId: z.string(), readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push({
          id: parsed.documentId,
          progress: parsed.readingProgress,
        });
        if (parsed.documentId === DOC_A) {
          return docAGate.promise;
        }
        return trpcOk({
          document: {
            id: parsed.documentId,
            readingProgress: parsed.readingProgress,
            syncSeq: 3,
            syncXid: 3,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    const view = render(
      <ProgressHarness documentId={DOC_A} initialProgress={0.2} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    setScrollMetrics({ scrollY: 700, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(writes).toEqual([{ id: DOC_A, progress: 0.7 }]);
    });

    setScrollMetrics({ scrollY: 0, scrollHeight: 800, innerHeight: 1000 });
    view.rerender(
      <ProgressHarness documentId={DOC_B} initialProgress={0.65} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("saved").textContent).toBe("0.65");
      expect(screen.getByTestId("scrollable").textContent).toBe("false");
      expect(screen.getByTestId("diverged").textContent).toBe("false");
    });

    await act(async () => {
      docAGate.resolve(
        trpcOk({
          document: {
            id: DOC_A,
            readingProgress: 0.7,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId("saved").textContent).toBe("0.65");

    setScrollMetrics({ scrollY: 100, scrollHeight: 2000, innerHeight: 1000 });
    await user.click(screen.getByRole("button", { name: "Remeasure" }));
    expect(screen.getByTestId("scrollable").textContent).toBe("true");
    expect(screen.getByTestId("current").textContent).toBe("0.1");
    expect(screen.getByTestId("saved").textContent).toBe("0.65");
    expect(screen.getByTestId("diverged").textContent).toBe("true");
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(writes).toEqual([{ id: DOC_A, progress: 0.7 }]);
  });

  test("reconciles explicit setSavedHere queued while a forward write is in flight", async () => {
    const user = userEvent.setup();
    const writes: number[] = [];
    const firstWriteStarted = Promise.withResolvers<void>();
    const firstWriteGate = Promise.withResolvers<Response>();

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        if (writes.length === 1) {
          firstWriteStarted.resolve();
          return firstWriteGate.promise;
        }
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            syncSeq: 4,
            syncXid: 4,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    render(<ProgressHarness documentId={DOC_A} initialProgress={0.2} />);
    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    setScrollMetrics({ scrollY: 800, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await firstWriteStarted.promise;
    expect(writes).toEqual([0.8]);

    setScrollMetrics({ scrollY: 200, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("saved").textContent).toBe("0.8");

    await user.click(screen.getByRole("button", { name: "Set here" }));
    expect(screen.getByTestId("saved").textContent).toBe("0.2");
    expect(writes).toEqual([0.8]);

    await act(async () => {
      firstWriteGate.resolve(
        trpcOk({
          document: {
            id: DOC_A,
            readingProgress: 0.8,
            syncSeq: 3,
            syncXid: 3,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(writes).toEqual([0.8, 0.2]);
    });
  });

  test("ignores Space and Arrow keydown inside editable inputs during programmatic scroll", async () => {
    const writes: number[] = [];

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            syncSeq: 5,
            syncXid: 5,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    render(<ProgressHarness documentId={DOC_A} initialProgress={0.1} />);
    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Programmatic async forward" }),
    );
    const findInput = screen.getByRole("textbox", {
      name: "Harness find input",
    });
    fireEvent.keyDown(findInput, { key: " " });
    fireEvent.keyDown(findInput, { key: "ArrowDown" });
    fireEvent.scroll(window);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("current").textContent).toBe("0.85");
    expect(screen.getByTestId("saved").textContent).toBe("0.1");
    expect(writes).toEqual([]);
  });

  test("scrolls to top 0 rather than contentTop when jumpToSaved returns to 0%", async () => {
    const user = userEvent.setup();
    const scrollCalls: number[] = [];

    Reflect.set(window, "scrollTo", (options?: ScrollToOptions | number) => {
      if (
        typeof options === "object" &&
        options !== null &&
        typeof options.top === "number"
      ) {
        scrollCalls.push(options.top);
      }
    });
    setScrollMetrics({ scrollY: 0, scrollHeight: 2300, innerHeight: 1000 });
    installFetchMock(() => trpcOk({}));

    render(<ProgressHarness documentId={DOC_A} initialProgress={0} />);
    const content = screen.getByTestId("content");
    content.getBoundingClientRect = () => ({
      top: 300 - window.scrollY,
      bottom: 2300 - window.scrollY,
      height: 2000,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: 300 - window.scrollY,
      toJSON: () => ({}),
    });

    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    await user.click(
      screen.getByRole("button", { name: "Programmatic forward" }),
    );
    await user.click(screen.getByRole("button", { name: "Jump saved" }));
    expect(scrollCalls.at(-1)).toBe(0);
  });

  test("preserves savedProgress on upward scroll after Find when readings clamp to 100% or round to the same step", async () => {
    const writes: number[] = [];

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 6000, scrollHeight: 11200, innerHeight: 1000 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            syncSeq: 6,
            syncXid: 6,
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    function FindBottomHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0.6,
        ready: true,
        contentRef,
        debounceMs: 40,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="content" />
          <output data-testid="current">{sync.currentProgress}</output>
          <output data-testid="saved">{sync.savedProgress}</output>
          <output data-testid="scrollable">{String(sync.scrollable)}</output>
          <Button
            type="button"
            onClick={() =>
              sync.runProgrammaticScroll(() => {
                setScrollMetrics({
                  scrollY: 10200,
                  scrollHeight: 11200,
                  innerHeight: 1000,
                });
                fireEvent.scroll(window);
              })
            }
          >
            Find end
          </Button>
          <Button
            type="button"
            onClick={() =>
              sync.runProgrammaticScroll(() => {
                setScrollMetrics({
                  scrollY: 9800,
                  scrollHeight: 11200,
                  innerHeight: 1000,
                });
                fireEvent.scroll(window);
              })
            }
          >
            Find near end
          </Button>
        </div>
      );
    }

    render(<FindBottomHarness />);
    const content = screen.getByTestId("content");
    content.getBoundingClientRect = () => ({
      top: -window.scrollY,
      bottom: 11000 - window.scrollY,
      height: 11000,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: -window.scrollY,
      toJSON: () => ({}),
    });

    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    fireEvent.click(screen.getByRole("button", { name: "Find end" }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByTestId("current").textContent).toBe("1");
    expect(screen.getByTestId("saved").textContent).toBe("0.6");

    setScrollMetrics({
      scrollY: 10190,
      scrollHeight: 11200,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
    expect(writes).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Find near end" }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    setScrollMetrics({
      scrollY: 9360.4,
      scrollHeight: 11200,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    setScrollMetrics({
      scrollY: 9359.8,
      scrollHeight: 11200,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
    expect(writes).toEqual([]);
  });

  test("does not loop failed 100% writes when scroll anchoring shifts scrollY after dock expansion", async () => {
    const writes: number[] = [];
    let contentTop = 100;
    let contentHeight = 14800;

    Reflect.set(window, "scrollTo", () => {});
    setScrollMetrics({ scrollY: 8500, scrollHeight: 14900, innerHeight: 812 });
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        return new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Service unavailable",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return trpcOk({});
    });

    function MobileFailureHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0.6,
        ready: true,
        contentRef,
        debounceMs: 40,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="content" />
          <output data-testid="current">{sync.currentProgress}</output>
          <output data-testid="saved">{sync.savedProgress}</output>
          <output data-testid="scrollable">{String(sync.scrollable)}</output>
          <output data-testid="diverged">{String(sync.isDiverged)}</output>
          <Button
            type="button"
            onClick={() => sync.runProgrammaticScroll(() => {})}
          >
            Dock grew
          </Button>
        </div>
      );
    }

    const view = render(<MobileFailureHarness />);
    const content = screen.getByTestId("content");
    content.getBoundingClientRect = () => ({
      top: contentTop - window.scrollY,
      bottom: contentTop + contentHeight - window.scrollY,
      height: contentHeight,
      left: 0,
      right: 375,
      width: 375,
      x: 0,
      y: contentTop - window.scrollY,
      toJSON: () => ({}),
    });

    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    setScrollMetrics({
      scrollY: 14088,
      scrollHeight: 14900,
      innerHeight: 812,
    });
    fireEvent.scroll(window);

    await waitFor(() => {
      expect(writes).toEqual([1]);
      expect(screen.getByTestId("saved").textContent).toBe("0.6");
      expect(screen.getByTestId("diverged").textContent).toBe("true");
    });

    contentTop = 120;
    setScrollMetrics({
      scrollY: 14108,
      scrollHeight: 14920,
      innerHeight: 812,
    });
    fireEvent.scroll(window);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(writes).toEqual([1]);
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
    view.unmount();

    writes.length = 0;
    contentTop = 100;
    contentHeight = 1200;
    setScrollMetrics({ scrollY: 220, scrollHeight: 1300, innerHeight: 1000 });
    render(<MobileFailureHarness />);
    const shortContent = screen.getByTestId("content");
    shortContent.getBoundingClientRect = () => ({
      top: contentTop - window.scrollY,
      bottom: contentTop + contentHeight - window.scrollY,
      height: contentHeight,
      left: 0,
      right: 375,
      width: 375,
      x: 0,
      y: contentTop - window.scrollY,
      toJSON: () => ({}),
    });

    await waitFor(() => {
      expect(screen.getByTestId("scrollable").textContent).toBe("true");
    });

    setScrollMetrics({ scrollY: 300, scrollHeight: 1300, innerHeight: 1000 });
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(writes).toEqual([1]);
      expect(screen.getByTestId("saved").textContent).toBe("0.6");
    });

    contentTop = 120;
    fireEvent.click(screen.getByRole("button", { name: "Dock grew" }));
    setScrollMetrics({ scrollY: 320, scrollHeight: 1320, innerHeight: 1000 });
    fireEvent.scroll(window);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(writes).toEqual([1]);
    expect(screen.getByTestId("saved").textContent).toBe("0.6");
  });
});
