import { afterEach, describe, expect, test } from "bun:test";
import {
  findReaderMatches,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { useRef, useState } from "react";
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

const { Button, Input, toast, Toaster } = await import("@almetia/ui");
const { useReadingProgressSync } = await import("./reader-progress");
const { READER_PREFERENCES } = await import("./reader-preferences");
const { ReaderSurface } = await import("./reader-surface");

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
  toast.dismiss();
  globalThis.fetch = ORIGINAL_FETCH;
  Reflect.set(window, "scrollTo", ORIGINAL_SCROLL_TO);
});

describe("useReadingProgressSync dual markers and guards [criterion:PROG-FAIL-1] [criterion:PROG-FAIL-2] [criterion:PROG-RACE-1] [criterion:PROG-NAV-1] [criterion:PROG-JUMP-1] [criterion:PROG-SHORT-1] [control:reader-dual-progress-hook]", () => {
  test("a progress reply for another Document rolls back Set here", async () => {
    const user = userEvent.setup();
    setScrollMetrics({ scrollY: 0, scrollHeight: 2000, innerHeight: 1000 });
    const writes: unknown[] = [];
    installFetchMock((url, init) => {
      writes.push(readTrpcInput(url, init));
      return trpcOk({
        document: {
          id: DOC_B,
          readingProgress: 0.15,
          previousSyncSeq: 1,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      });
    });
    const scrollCalls: number[] = [];
    Reflect.set(window, "scrollTo", (options: ScrollToOptions) =>
      scrollCalls.push(options.top ?? 0),
    );
    render(<ProgressHarness documentId={DOC_A} initialProgress={0.6} />);
    await waitFor(() => expect(scrollCalls).toEqual([600]));
    setScrollMetrics({ scrollY: 150, scrollHeight: 2000, innerHeight: 1000 });
    fireEvent.scroll(window);
    await waitFor(() =>
      expect(screen.getByTestId("current").textContent).toBe("0.15"),
    );
    await user.click(screen.getByRole("button", { name: "Set here" }));
    await waitFor(() =>
      expect(writes).toEqual([
        {
          documentId: DOC_A,
          readingProgress: 0.15,
          readingProgressUnit: "utf16",
        },
      ]),
    );
    await waitFor(() =>
      expect(screen.getByTestId("saved").textContent).toBe("0.6"),
    );
  });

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

  test("restores a legacy scroll-fraction web bookmark at block 150 with zero writes and upgrades later saves to utf16", async () => {
    const user = userEvent.setup();
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );

    const contentTop = 428;
    const viewportHeight = 800;
    const anchorTopY = 140;
    let cursorY = 0;
    const blockMetrics: {
      readonly id: string;
      readonly docTop: number;
      readonly height: number;
    }[] = [];
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 150 ? 44 : 210;
      blockMetrics.push({ id: block.id, docTop: contentTop + cursorY, height });
      cursorY += height;
    }
    const contentHeight = cursorY;
    const scrollable = contentHeight - viewportHeight;
    const block150Metric = blockMetrics[150];
    const block150 = projection.blocks[150];
    if (block150Metric === undefined || block150 === undefined) {
      throw new Error("Expected block 150");
    }

    const legacyScrollYAtBlock150 = Math.round(
      block150Metric.docTop - anchorTopY,
    );
    const legacyProgress =
      Math.round(
        ((legacyScrollYAtBlock150 - contentTop) / scrollable) * 10_000,
      ) / 10_000;
    const expectedUtf16Progress =
      Math.round(
        (block150.startOffset / projection.plainText.length) * 10_000,
      ) / 10_000;

    let currentScrollY = 0;
    const scrollCalls: number[] = [];
    const writes: {
      readonly readingProgress: number;
      readonly readingProgressUnit?: string | undefined;
    }[] = [];

    const applyScrollY = (nextY: number) => {
      currentScrollY = nextY;
      setScrollMetrics({
        scrollY: nextY,
        scrollHeight: contentTop + contentHeight,
        innerHeight: viewportHeight,
      });
    };
    applyScrollY(0);

    Reflect.set(
      window,
      "scrollTo",
      (options?: ScrollToOptions | number, y?: number) => {
        const nextY =
          typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
        scrollCalls.push(nextY);
        applyScrollY(nextY);
      },
    );

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({
            readingProgress: z.number(),
            readingProgressUnit: z.enum(["scroll", "utf16"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        writes.push(parsed);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            readingProgressUnit: parsed.readingProgressUnit ?? "scroll",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-04-06T00:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    function LegacyWebHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: legacyProgress,
        initialProgressUnit: "scroll",
        ready: true,
        contentRef,
        projection,
        getAnchorTopY: () => anchorTopY,
        debounceMs: 30,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="legacy-prose">
            {projection.blocks.map((block) => (
              <p key={block.id} data-reader-block-id={block.id}>
                {block.text}
              </p>
            ))}
          </div>
          <output data-testid="legacy-current">{sync.currentProgress}</output>
          <output data-testid="legacy-saved">{sync.savedProgress}</output>
          <output data-testid="legacy-diverged">
            {String(sync.isDiverged)}
          </output>
          <Button type="button" onClick={sync.jumpToSaved}>
            Return legacy
          </Button>
          <Button type="button" onClick={sync.setSavedHere}>
            Set here legacy
          </Button>
        </div>
      );
    }

    render(<LegacyWebHarness />);
    const proseEl = screen.getByTestId("legacy-prose");
    proseEl.getBoundingClientRect = () => ({
      top: contentTop - currentScrollY,
      bottom: contentTop + contentHeight - currentScrollY,
      height: contentHeight,
      left: 0,
      right: 680,
      width: 680,
      x: 0,
      y: contentTop - currentScrollY,
      toJSON: () => ({}),
    });
    const blockEls = proseEl.querySelectorAll("[data-reader-block-id]");
    blockEls.forEach((node, idx) => {
      const metric = blockMetrics[idx];
      if (metric === undefined) return;
      node.getBoundingClientRect = () => ({
        top: metric.docTop - currentScrollY,
        bottom: metric.docTop + metric.height - currentScrollY,
        height: metric.height,
        left: 0,
        right: 680,
        width: 680,
        x: 0,
        y: metric.docTop - currentScrollY,
        toJSON: () => ({}),
      });
    });

    await waitFor(() => {
      expect(scrollCalls).toEqual([legacyScrollYAtBlock150]);
    });
    expect(Number(screen.getByTestId("legacy-saved").textContent)).toBeCloseTo(
      expectedUtf16Progress,
      4,
    );
    expect(
      Number(screen.getByTestId("legacy-current").textContent),
    ).toBeCloseTo(expectedUtf16Progress, 4);
    expect(screen.getByTestId("legacy-diverged").textContent).toBe("false");
    expect(writes).toEqual([]);

    const block10Metric = blockMetrics[10];
    if (block10Metric === undefined) throw new Error("Expected block 10");
    applyScrollY(Math.round(block10Metric.docTop - anchorTopY));
    fireEvent.scroll(window);
    expect(screen.getByTestId("legacy-diverged").textContent).toBe("true");
    expect(writes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Return legacy" }));
    expect(scrollCalls.at(-1)).toBe(legacyScrollYAtBlock150);

    applyScrollY(Math.round(block10Metric.docTop - anchorTopY));
    fireEvent.scroll(window);
    await user.click(screen.getByRole("button", { name: "Set here legacy" }));
    await waitFor(() => {
      expect(writes.length).toBe(1);
    });
    expect(writes[0]?.readingProgressUnit).toBe("utf16");
  });

  test("persists sub-percent passive forward scrolls on a book-length Document and restores the latest paragraph across viewports", async () => {
    const longParagraph =
      "Long book chapter prose explaining cross-device passage synchronization across viewports and typography settings. ".repeat(
        10,
      );
    const shortReply = "Short note.";
    const paragraphs = [
      ...Array.from(
        { length: 256 },
        (_, i) => `Section ${String(i + 1)}. ${longParagraph}`,
      ),
      ...Array.from(
        { length: 160 },
        (_, i) => `Reply ${String(i + 1)}: ${shortReply}`,
      ),
      ...Array.from(
        { length: 256 },
        (_, i) => `Closing ${String(i + 1)}. ${longParagraph}`,
      ),
    ];
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));

    const contentTop = 0;
    const viewportHeight = 667;
    const anchorTopY = 12;
    let cursorY = 0;
    const blockMetrics: {
      readonly id: string;
      readonly docTop: number;
      readonly height: number;
    }[] = [];
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i >= 256 && i < 416 ? 32 : 340;
      blockMetrics.push({ id: block.id, docTop: cursorY, height });
      cursorY += height;
    }
    const contentHeight = cursorY;
    const block277 = projection.blocks[277];
    const block301 = projection.blocks[301];
    const block277Metric = blockMetrics[277];
    const block301Metric = blockMetrics[301];
    if (
      block277 === undefined ||
      block301 === undefined ||
      block277Metric === undefined ||
      block301Metric === undefined
    ) {
      throw new Error("Expected blocks 277 and 301");
    }

    let currentScrollY = 0;
    const writes: {
      readonly readingProgress: number;
      readonly readingProgressUnit?: string | undefined;
    }[] = [];

    const applyScrollY = (nextY: number) => {
      currentScrollY = nextY;
      setScrollMetrics({
        scrollY: nextY,
        scrollHeight: contentHeight,
        innerHeight: viewportHeight,
      });
    };
    applyScrollY(0);

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({
            readingProgress: z.number(),
            readingProgressUnit: z.enum(["scroll", "utf16"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        writes.push(parsed);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            readingProgressUnit: parsed.readingProgressUnit ?? "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-15T20:00:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    function BookProgressHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0,
        initialProgressUnit: "utf16",
        ready: true,
        contentRef,
        projection,
        getAnchorTopY: () => anchorTopY,
        debounceMs: 30,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="book-prose">
            {projection.blocks.map((block) => (
              <p key={block.id} data-reader-block-id={block.id}>
                {block.text}
              </p>
            ))}
          </div>
          <output data-testid="book-saved">{sync.savedProgress}</output>
        </div>
      );
    }

    render(<BookProgressHarness />);
    const proseEl = screen.getByTestId("book-prose");
    proseEl.getBoundingClientRect = () => ({
      top: contentTop - currentScrollY,
      bottom: contentTop + contentHeight - currentScrollY,
      height: contentHeight,
      left: 0,
      right: 375,
      width: 375,
      x: 0,
      y: contentTop - currentScrollY,
      toJSON: () => ({}),
    });
    const blockEls = proseEl.querySelectorAll("[data-reader-block-id]");
    blockEls.forEach((node, idx) => {
      const metric = blockMetrics[idx];
      if (metric === undefined) return;
      node.getBoundingClientRect = () => ({
        top: metric.docTop - currentScrollY,
        bottom: metric.docTop + metric.height - currentScrollY,
        height: metric.height,
        left: 0,
        right: 375,
        width: 375,
        x: 0,
        y: metric.docTop - currentScrollY,
        toJSON: () => ({}),
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    applyScrollY(Math.round(block277Metric.docTop - anchorTopY));
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(writes.length).toBe(1);
    });
    const firstWrite = writes[0];
    expect(firstWrite?.readingProgressUnit).toBe("utf16");

    applyScrollY(Math.round(block301Metric.docTop - anchorTopY));
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(writes.length).toBe(2);
    });
    const secondWrite = writes[1];
    expect(secondWrite?.readingProgressUnit).toBe("utf16");
    expect(secondWrite?.readingProgress).toBeGreaterThan(
      firstWrite?.readingProgress ?? 0,
    );
    expect(
      (secondWrite?.readingProgress ?? 0) - (firstWrite?.readingProgress ?? 0),
    ).toBeLessThan(0.01);
  });

  test("measures bottom-clamped UTF-16 open and Return as 100% while preserving unclamped UTF-16 Return progress", async () => {
    const user = userEvent.setup();
    const longParagraphs = Array.from({ length: 60 }, (_, idx) =>
      idx === 49
        ? "# Chapter Ten"
        : `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const longProjection = projectMarkdownToReaderText(
      longParagraphs.join("\n\n"),
    );
    const rowHeight = 44;
    const contentTop = 0;
    const viewportHeight = 900;
    const anchorTopY = 12;
    const longContentHeight = longProjection.blocks.length * rowHeight;
    const maxScrollY = longContentHeight - viewportHeight;

    let currentScrollY = 0;
    const writes: {
      readonly readingProgress: number;
      readonly readingProgressUnit?: string | undefined;
    }[] = [];

    const applyScrollY = (nextY: number) => {
      currentScrollY = Math.max(0, Math.min(maxScrollY, nextY));
      setScrollMetrics({
        scrollY: currentScrollY,
        scrollHeight: longContentHeight,
        innerHeight: viewportHeight,
      });
    };
    applyScrollY(0);

    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number, y?: number) => {
        const nextY =
          typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
        applyScrollY(nextY);
      },
    });

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({
            readingProgress: z.number(),
            readingProgressUnit: z.enum(["scroll", "utf16"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        writes.push(parsed);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            readingProgressUnit: parsed.readingProgressUnit ?? "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-16T05:10:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    function ClampedWebHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0.8,
        initialProgressUnit: "utf16",
        ready: true,
        contentRef,
        projection: longProjection,
        getAnchorTopY: () => anchorTopY,
        debounceMs: 30,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="clamped-prose">
            {longProjection.blocks.map((block) => (
              <p key={block.id} data-reader-block-id={block.id}>
                {block.text}
              </p>
            ))}
          </div>
          <output data-testid="clamped-current">{sync.currentProgress}</output>
          <output data-testid="clamped-saved">{sync.savedProgress}</output>
          <output data-testid="clamped-diverged">
            {String(sync.isDiverged)}
          </output>
          <Button type="button" onClick={sync.jumpToSaved}>
            Return clamped
          </Button>
          <Button type="button" onClick={sync.setSavedHere}>
            Set here clamped
          </Button>
          <Button
            type="button"
            onClick={() =>
              sync.runProgrammaticScroll(() => {
                window.scrollTo({ top: maxScrollY, behavior: "auto" });
              })
            }
          >
            Find bottom
          </Button>
        </div>
      );
    }

    const clampedView = render(<ClampedWebHarness />);
    const clampedProse = screen.getByTestId("clamped-prose");
    clampedProse.getBoundingClientRect = () => ({
      top: contentTop - currentScrollY,
      bottom: contentTop + longContentHeight - currentScrollY,
      height: longContentHeight,
      left: 0,
      right: 1024,
      width: 1024,
      x: 0,
      y: contentTop - currentScrollY,
      toJSON: () => ({}),
    });
    clampedProse
      .querySelectorAll("[data-reader-block-id]")
      .forEach((node, idx) => {
        const docTop = idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - currentScrollY,
          bottom: docTop + rowHeight - currentScrollY,
          height: rowHeight,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        });
      });

    await waitFor(() => {
      expect(currentScrollY).toBe(maxScrollY);
    });
    expect(Number(screen.getByTestId("clamped-saved").textContent)).toBe(0.8);
    expect(Number(screen.getByTestId("clamped-current").textContent)).toBe(1);
    expect(screen.getByTestId("clamped-diverged").textContent).toBe("true");
    expect(writes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Find bottom" }));
    await user.click(screen.getByRole("button", { name: "Return clamped" }));
    expect(Number(screen.getByTestId("clamped-saved").textContent)).toBe(0.8);
    expect(Number(screen.getByTestId("clamped-current").textContent)).toBe(1);
    expect(screen.getByTestId("clamped-diverged").textContent).toBe("true");
    expect(writes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Set here clamped" }));
    await waitFor(() => {
      expect(writes.length).toBe(1);
    });
    expect(writes[0]?.readingProgress).toBe(1);
    expect(writes[0]?.readingProgressUnit).toBe("utf16");
    clampedView.unmount();

    const shortParagraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const shortProjection = projectMarkdownToReaderText(
      shortParagraphs.join("\n\n"),
    );
    const shortViewportHeight = 380;
    const shortContentHeight =
      24 + shortProjection.blocks.length * rowHeight + 128;
    const shortMaxScrollY = shortContentHeight - shortViewportHeight;
    let shortScrollY = 0;
    const applyShortScrollY = (nextY: number) => {
      shortScrollY = Math.max(0, Math.min(shortMaxScrollY, nextY));
      setScrollMetrics({
        scrollY: shortScrollY,
        scrollHeight: shortContentHeight,
        innerHeight: shortViewportHeight,
      });
    };
    applyShortScrollY(0);
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number, y?: number) => {
        const nextY =
          typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
        applyShortScrollY(nextY);
      },
    });
    writes.length = 0;

    function ShortWebHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_B,
        initialProgress: 0.41,
        initialProgressUnit: "utf16",
        ready: true,
        contentRef,
        projection: shortProjection,
        getAnchorTopY: () => anchorTopY,
        debounceMs: 30,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="short-prose">
            {shortProjection.blocks.map((block) => (
              <p key={block.id} data-reader-block-id={block.id}>
                {block.text}
              </p>
            ))}
          </div>
          <output data-testid="short-current">{sync.currentProgress}</output>
          <output data-testid="short-diverged">
            {String(sync.isDiverged)}
          </output>
          <Button type="button" onClick={sync.jumpToSaved}>
            Return short
          </Button>
        </div>
      );
    }

    const shortView = render(<ShortWebHarness />);
    const shortProse = screen.getByTestId("short-prose");
    shortProse.getBoundingClientRect = () => ({
      top: -shortScrollY,
      bottom: shortContentHeight - shortScrollY,
      height: shortContentHeight,
      left: 0,
      right: 1024,
      width: 1024,
      x: 0,
      y: -shortScrollY,
      toJSON: () => ({}),
    });
    shortProse
      .querySelectorAll("[data-reader-block-id]")
      .forEach((node, idx) => {
        const docTop = 24 + idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - shortScrollY,
          bottom: docTop + 24 - shortScrollY,
          height: 24,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - shortScrollY,
          toJSON: () => ({}),
        });
      });

    await waitFor(() => {
      expect(shortScrollY).toBeGreaterThan(0);
    });
    applyShortScrollY(0);
    fireEvent.scroll(window);
    expect(screen.getByTestId("short-diverged").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Return short" }));
    fireEvent.scroll(window);
    expect(Number(screen.getByTestId("short-current").textContent)).toBe(0.41);
    expect(screen.getByTestId("short-diverged").textContent).toBe("false");
    expect(writes).toEqual([]);
    shortView.unmount();
  });

  test("preserves UTF-16 and completed web bookmarks across viewport height resizes without passive writes", async () => {
    const writes: {
      readonly readingProgress: number;
      readonly readingProgressUnit?: string | undefined;
    }[] = [];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({
            readingProgress: z.number(),
            readingProgressUnit: z.enum(["scroll", "utf16"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        writes.push(parsed);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            readingProgressUnit: parsed.readingProgressUnit ?? "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-16T05:40:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    const waitTwoFrames = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    const runShortResizeCase = async (
      docId: string,
      savedBookmark: number,
      initialHeight: number,
      sequence: readonly number[],
      doFindAndReturn: boolean,
    ) => {
      writes.length = 0;
      const paragraphs = Array.from(
        { length: 12 },
        (_, idx) =>
          `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
      );
      const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
      const rowHeight = 44;
      const contentTop = 140;
      const anchorTopY = 140;
      const contentHeight = projection.blocks.length * rowHeight + 120;
      let viewportHeight = initialHeight;
      let currentScrollY = 0;
      const maxScroll = () =>
        Math.max(0, contentTop + contentHeight - viewportHeight);
      const syncMetrics = (nextY: number) => {
        currentScrollY = Math.max(0, Math.min(maxScroll(), nextY));
        setScrollMetrics({
          scrollY: currentScrollY,
          scrollHeight: contentTop + contentHeight,
          innerHeight: viewportHeight,
        });
      };
      syncMetrics(0);
      Object.defineProperty(window, "scrollTo", {
        configurable: true,
        writable: true,
        value: (options: ScrollToOptions | number, y?: number) => {
          const nextY =
            typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
          syncMetrics(nextY);
        },
      });

      function ResizeHarness() {
        const contentRef = useRef<HTMLDivElement | null>(null);
        const sync = useReadingProgressSync({
          documentId: docId,
          initialProgress: savedBookmark,
          initialProgressUnit: "utf16",
          ready: true,
          contentRef,
          projection,
          getAnchorTopY: () => anchorTopY,
          debounceMs: 30,
        });
        return (
          <div>
            <div ref={contentRef} data-testid="resize-prose">
              {projection.blocks.map((block) => (
                <p key={block.id} data-reader-block-id={block.id}>
                  {block.text}
                </p>
              ))}
            </div>
            <output data-testid="resize-current">{sync.currentProgress}</output>
            <output data-testid="resize-saved">{sync.savedProgress}</output>
            <output data-testid="resize-diverged">
              {String(sync.isDiverged)}
            </output>
            <Button
              type="button"
              onClick={() =>
                sync.runProgrammaticScroll(
                  () => {
                    window.scrollTo({ top: 0, behavior: "auto" });
                  },
                  { preserveGeometryAnchor: false },
                )
              }
            >
              Find first
            </Button>
            <Button type="button" onClick={sync.jumpToSaved}>
              Return bookmark
            </Button>
          </div>
        );
      }

      const view = render(<ResizeHarness />);
      const prose = screen.getByTestId("resize-prose");
      prose.getBoundingClientRect = () => ({
        top: contentTop - currentScrollY,
        bottom: contentTop + contentHeight - currentScrollY,
        height: contentHeight,
        left: 0,
        right: 1024,
        width: 1024,
        x: 0,
        y: contentTop - currentScrollY,
        toJSON: () => ({}),
      });
      prose.querySelectorAll("[data-reader-block-id]").forEach((node, idx) => {
        const docTop = contentTop + idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - currentScrollY,
          bottom: docTop + 24 - currentScrollY,
          height: 24,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        });
      });

      await waitTwoFrames();
      if (doFindAndReturn) {
        fireEvent.click(screen.getByRole("button", { name: "Find first" }));
        fireEvent.click(
          screen.getByRole("button", { name: "Return bookmark" }),
        );
        await waitTwoFrames();
      }
      expect(Number(screen.getByTestId("resize-current").textContent)).toBe(
        savedBookmark,
      );
      expect(screen.getByTestId("resize-diverged").textContent).toBe("false");

      for (const nextHeight of sequence) {
        viewportHeight = nextHeight;
        syncMetrics(currentScrollY);
        fireEvent(window, new Event("resize"));
        await waitTwoFrames();
        expect(Number(screen.getByTestId("resize-current").textContent)).toBe(
          savedBookmark,
        );
        expect(screen.getByTestId("resize-diverged").textContent).toBe("false");
        if (savedBookmark === 1 && contentHeight - nextHeight > 1) {
          expect(currentScrollY).toBe(maxScroll());
        }
      }
      expect(writes).toEqual([]);
      view.unmount();
    };

    await runShortResizeCase(DOC_A, 0.41, 380, [340], true);
    await runShortResizeCase(DOC_B, 0.07, 380, [340], true);
    await runShortResizeCase(DOC_A, 1, 1600, [380, 1600, 380], false);

    writes.length = 0;
    const longParagraphs = Array.from({ length: 60 }, (_, idx) =>
      idx === 49
        ? "# Chapter Ten"
        : `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const longProjection = projectMarkdownToReaderText(
      longParagraphs.join("\n\n"),
    );
    const rowHeight = 44;
    const contentTop = 140;
    const anchorTopY = 140;
    const longContentHeight = longProjection.blocks.length * rowHeight + 120;
    let longViewportHeight = 900;
    let longScrollY = 0;
    const longMaxScroll = () =>
      Math.max(0, contentTop + longContentHeight - longViewportHeight);
    const syncLongMetrics = (nextY: number) => {
      longScrollY = Math.max(0, Math.min(longMaxScroll(), nextY));
      setScrollMetrics({
        scrollY: longScrollY,
        scrollHeight: contentTop + longContentHeight,
        innerHeight: longViewportHeight,
      });
    };
    syncLongMetrics(0);
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number, y?: number) => {
        const nextY =
          typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
        syncLongMetrics(nextY);
      },
    });

    function LongResizeHarness() {
      const contentRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_B,
        initialProgress: 0.85,
        initialProgressUnit: "utf16",
        ready: true,
        contentRef,
        projection: longProjection,
        getAnchorTopY: () => anchorTopY,
        debounceMs: 30,
      });
      return (
        <div>
          <div ref={contentRef} data-testid="long-resize-prose">
            {longProjection.blocks.map((block) => (
              <p key={block.id} data-reader-block-id={block.id}>
                {block.text}
              </p>
            ))}
          </div>
          <output data-testid="long-resize-current">
            {sync.currentProgress}
          </output>
          <output data-testid="long-resize-diverged">
            {String(sync.isDiverged)}
          </output>
          <Button
            type="button"
            onClick={() =>
              sync.runProgrammaticScroll(
                () => {
                  window.scrollTo({ top: longMaxScroll(), behavior: "auto" });
                },
                { preserveGeometryAnchor: false },
              )
            }
          >
            Find last
          </Button>
          <Button type="button" onClick={sync.jumpToSaved}>
            Return long
          </Button>
        </div>
      );
    }

    const longView = render(<LongResizeHarness />);
    const longProse = screen.getByTestId("long-resize-prose");
    longProse.getBoundingClientRect = () => ({
      top: contentTop - longScrollY,
      bottom: contentTop + longContentHeight - longScrollY,
      height: longContentHeight,
      left: 0,
      right: 1024,
      width: 1024,
      x: 0,
      y: contentTop - longScrollY,
      toJSON: () => ({}),
    });
    longProse
      .querySelectorAll("[data-reader-block-id]")
      .forEach((node, idx) => {
        const docTop = contentTop + idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - longScrollY,
          bottom: docTop + 24 - longScrollY,
          height: 24,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - longScrollY,
          toJSON: () => ({}),
        });
      });

    await waitTwoFrames();
    expect(Number(screen.getByTestId("long-resize-current").textContent)).toBe(
      1,
    );
    fireEvent.click(screen.getByRole("button", { name: "Find last" }));
    fireEvent.click(screen.getByRole("button", { name: "Return long" }));
    await waitTwoFrames();
    expect(Number(screen.getByTestId("long-resize-current").textContent)).toBe(
      1,
    );

    const scrollAt900 = longScrollY;
    longViewportHeight = 240;
    syncLongMetrics(longScrollY);
    fireEvent(window, new Event("resize"));
    await waitTwoFrames();
    expect(longScrollY).toBeGreaterThan(scrollAt900);
    expect(Number(screen.getByTestId("long-resize-current").textContent)).toBe(
      0.85,
    );
    expect(screen.getByTestId("long-resize-diverged").textContent).toBe(
      "false",
    );

    longViewportHeight = 900;
    syncLongMetrics(longScrollY);
    fireEvent.scroll(window);
    fireEvent(window, new Event("resize"));
    await waitTwoFrames();
    expect(Number(screen.getByTestId("long-resize-current").textContent)).toBe(
      1,
    );
    expect(screen.getByTestId("long-resize-diverged").textContent).toBe("true");

    longViewportHeight = 240;
    syncLongMetrics(longScrollY);
    fireEvent(window, new Event("resize"));
    await waitTwoFrames();
    expect(Number(screen.getByTestId("long-resize-current").textContent)).toBe(
      0.85,
    );
    expect(screen.getByTestId("long-resize-diverged").textContent).toBe(
      "false",
    );
    expect(writes).toEqual([]);
    longView.unmount();
  });

  test("converts deferred web legacy bookmarks once geometry becomes scrollable without overwriting later passages", async () => {
    const writes: {
      readonly readingProgress: number;
      readonly readingProgressUnit?: string | undefined;
    }[] = [];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({
            readingProgress: z.number(),
            readingProgressUnit: z.enum(["scroll", "utf16"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        writes.push(parsed);
        return trpcOk({
          document: {
            id: DOC_A,
            readingProgress: parsed.readingProgress,
            readingProgressUnit: parsed.readingProgressUnit ?? "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-16T06:05:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    const waitSettle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    };

    const paragraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const rowHeight = 44;
    const contentTop = 140;
    const anchorTopY = 140;
    const contentHeight = projection.blocks.length * rowHeight + 220;

    const mountLegacyHarness = (
      docId: string,
      savedLegacy: number,
      initialHeight: number,
    ) => {
      let viewportHeight = initialHeight;
      let currentContentHeight = contentHeight;
      let currentScrollY = 0;
      const maxScroll = () =>
        Math.max(0, contentTop + currentContentHeight - viewportHeight);
      const syncMetrics = (nextY: number) => {
        currentScrollY = Math.max(0, Math.min(maxScroll(), nextY));
        setScrollMetrics({
          scrollY: currentScrollY,
          scrollHeight: contentTop + currentContentHeight,
          innerHeight: viewportHeight,
        });
      };
      syncMetrics(0);
      Object.defineProperty(window, "scrollTo", {
        configurable: true,
        writable: true,
        value: (options: ScrollToOptions | number, y?: number) => {
          const nextY =
            typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
          syncMetrics(nextY);
        },
      });

      function LegacyDeferredHarness() {
        const contentRef = useRef<HTMLDivElement | null>(null);
        const sync = useReadingProgressSync({
          documentId: docId,
          initialProgress: savedLegacy,
          initialProgressUnit: "scroll",
          ready: true,
          contentRef,
          projection,
          getAnchorTopY: () => anchorTopY,
          debounceMs: 25,
        });
        return (
          <div>
            <div ref={contentRef} data-testid="legacy-def-prose">
              {projection.blocks.map((block) => (
                <p key={block.id} data-reader-block-id={block.id}>
                  {block.text}
                </p>
              ))}
            </div>
            <output data-testid="legacy-def-current">
              {sync.currentProgress}
            </output>
            <output data-testid="legacy-def-saved">{sync.savedProgress}</output>
            <output data-testid="legacy-def-scrollable">
              {String(sync.scrollable)}
            </output>
            <Button
              type="button"
              onClick={() =>
                sync.runProgrammaticScroll(
                  () => {
                    window.scrollTo({ top: 0, behavior: "auto" });
                  },
                  { preserveGeometryAnchor: false },
                )
              }
            >
              Find first legacy
            </Button>
          </div>
        );
      }

      const view = render(<LegacyDeferredHarness />);
      const prose = screen.getByTestId("legacy-def-prose");
      prose.getBoundingClientRect = () => ({
        top: contentTop - currentScrollY,
        bottom: contentTop + currentContentHeight - currentScrollY,
        height: currentContentHeight,
        left: 0,
        right: 1024,
        width: 1024,
        x: 0,
        y: contentTop - currentScrollY,
        toJSON: () => ({}),
      });
      prose.querySelectorAll("[data-reader-block-id]").forEach((node, idx) => {
        const docTop = contentTop + idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - currentScrollY,
          bottom: docTop + 24 - currentScrollY,
          height: 24,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        });
      });

      return {
        view,
        getScrollY: () => currentScrollY,
        setViewportHeight: (nextHeight: number) => {
          viewportHeight = nextHeight;
          syncMetrics(currentScrollY);
        },
        setContentHeight: (nextHeight: number) => {
          currentContentHeight = nextHeight;
          syncMetrics(currentScrollY);
        },
        scrollUserTo: (nextY: number) => {
          syncMetrics(nextY);
          fireEvent.scroll(window);
        },
      };
    };

    const direct = mountLegacyHarness(DOC_A, 0.41, 240);
    await waitSettle();
    const directSaved = Number(
      screen.getByTestId("legacy-def-saved").textContent,
    );
    const directScrollY = direct.getScrollY();
    expect(directSaved).toBeGreaterThan(0.45);
    expect(directScrollY).toBeGreaterThan(200);
    expect(writes).toEqual([]);
    direct.view.unmount();

    writes.length = 0;
    const resized = mountLegacyHarness(DOC_B, 0.41, 1600);
    await waitSettle();
    expect(Number(screen.getByTestId("legacy-def-current").textContent)).toBe(
      0.41,
    );
    expect(screen.getByTestId("legacy-def-scrollable").textContent).toBe(
      "false",
    );

    resized.setViewportHeight(240);
    fireEvent(window, new Event("resize"));
    await waitSettle();
    expect(resized.getScrollY()).toBe(directScrollY);
    expect(Number(screen.getByTestId("legacy-def-saved").textContent)).toBe(
      directSaved,
    );
    expect(Number(screen.getByTestId("legacy-def-current").textContent)).toBe(
      directSaved,
    );
    expect(writes).toEqual([]);

    resized.scrollUserTo(0);
    await waitSettle();
    resized.scrollUserTo(directScrollY - 60);
    await waitSettle();
    expect(Number(screen.getByTestId("legacy-def-saved").textContent)).toBe(
      directSaved,
    );
    expect(writes).toEqual([]);

    resized.scrollUserTo(directScrollY + 120);
    await waitSettle();
    expect(writes.length).toBe(1);
    expect(writes[0]?.readingProgressUnit).toBe("utf16");
    expect(writes[0]?.readingProgress).toBeGreaterThan(directSaved);
    resized.view.unmount();

    writes.length = 0;
    const scrollWithoutResize = mountLegacyHarness(DOC_A, 0.41, 1600);
    await waitSettle();
    scrollWithoutResize.setContentHeight(2108);
    scrollWithoutResize.scrollUserTo(240);
    await waitSettle();
    expect(
      Number(screen.getByTestId("legacy-def-saved").textContent),
    ).toBeGreaterThan(0.5);
    expect(writes).toEqual([]);
    scrollWithoutResize.view.unmount();

    writes.length = 0;
    const jumpedBeforeResize = mountLegacyHarness(DOC_B, 0.41, 1600);
    await waitSettle();
    fireEvent.click(screen.getByRole("button", { name: "Find first legacy" }));
    jumpedBeforeResize.setViewportHeight(240);
    fireEvent(window, new Event("resize"));
    await waitSettle();
    expect(jumpedBeforeResize.getScrollY()).toBe(0);
    expect(Number(screen.getByTestId("legacy-def-saved").textContent)).toBe(
      directSaved,
    );
    jumpedBeforeResize.scrollUserTo(directScrollY - 60);
    await waitSettle();
    expect(writes).toEqual([]);
    jumpedBeforeResize.view.unmount();
  });

  test("re-centers an active web Find match when shrinking from a non-scrollable viewport to a scrollable viewport", async () => {
    const writes: number[] = [];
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
            readingProgressUnit: "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-16T06:40:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    const paragraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const matches = findReaderMatches(projection.plainText, "Paragraph 06");
    expect(matches).toHaveLength(1);
    const rowHeight = 44;
    const contentTop = 140;
    const contentHeight = projection.blocks.length * rowHeight + 120;
    let viewportHeight = 1600;
    let currentScrollY = 0;
    const maxScroll = () =>
      Math.max(0, contentTop + contentHeight - viewportHeight);
    const syncMetrics = (nextY: number) => {
      currentScrollY = Math.max(0, Math.min(maxScroll(), nextY));
      setScrollMetrics({
        scrollY: currentScrollY,
        scrollHeight: contentTop + contentHeight,
        innerHeight: viewportHeight,
      });
    };
    syncMetrics(0);

    const scrolledMatches: string[] = [];
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledMatches.push(this.textContent ?? "");
      const blockEl = this.closest("[data-reader-block-id]");
      const blockId = blockEl?.getAttribute("data-reader-block-id") ?? "";
      const idx = projection.blocks.findIndex((b) => b.id === blockId);
      if (idx >= 0) {
        const docTop = contentTop + idx * rowHeight;
        const centeredY = Math.round(docTop - (viewportHeight - 24) / 2);
        syncMetrics(centeredY);
      }
    };
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number, y?: number) => {
        const nextY =
          typeof options === "number" ? (y ?? 0) : (options.top ?? 0);
        syncMetrics(nextY);
      },
    });

    function FindResizeHarness() {
      const proseRef = useRef<HTMLDivElement | null>(null);
      const [activeIdx, setActiveIdx] = useState(-1);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0.41,
        initialProgressUnit: "scroll",
        ready: true,
        contentRef: proseRef,
        projection,
        getAnchorTopY: () => 140,
        debounceMs: 25,
      });
      return (
        <div>
          <Button type="button" onClick={() => setActiveIdx(0)}>
            Activate Find
          </Button>
          <Button type="button" onClick={() => setActiveIdx(-1)}>
            Clear Find
          </Button>
          <output data-testid="find-resize-saved">{sync.savedProgress}</output>
          <ReaderSurface
            snapshotId="snap-find-resize"
            projection={projection}
            preferences={READER_PREFERENCES}
            highlightSpans={[]}
            findMatches={activeIdx >= 0 ? matches : []}
            activeMatchIndex={activeIdx}
            focusedHighlightId={null}
            proseContainerRef={proseRef}
            onProgrammaticScroll={sync.runProgrammaticScroll}
            onTypographyReflow={sync.remeasureGeometry}
            savingSelection={false}
            onSaveSelectionHighlight={async () => false}
          />
        </div>
      );
    }

    const view = render(<FindResizeHarness />);
    try {
      const prose = document.querySelector('[data-slot="reader-prose"]');
      expect(prose).toBeInstanceOf(HTMLElement);
      if (!(prose instanceof HTMLElement)) return;
      prose.getBoundingClientRect = () => ({
        top: contentTop - currentScrollY,
        bottom: contentTop + contentHeight - currentScrollY,
        height: contentHeight,
        left: 0,
        right: 1024,
        width: 1024,
        x: 0,
        y: contentTop - currentScrollY,
        toJSON: () => ({}),
      });
      prose.querySelectorAll("[data-reader-block-id]").forEach((node, idx) => {
        const docTop = contentTop + idx * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - currentScrollY,
          bottom: docTop + 24 - currentScrollY,
          height: 24,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        });
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      fireEvent.click(screen.getByRole("button", { name: "Activate Find" }));
      await waitFor(() => {
        expect(scrolledMatches).toEqual(["Paragraph 06"]);
      });
      expect(currentScrollY).toBe(0);

      viewportHeight = 240;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));

      const expectedCenterY = Math.round(
        contentTop + 5 * rowHeight - (240 - 24) / 2,
      );
      expect(currentScrollY).toBe(expectedCenterY);
      expect(scrolledMatches).toHaveLength(2);
      expect(
        Number(screen.getByTestId("find-resize-saved").textContent),
      ).toBeGreaterThan(0.45);
      expect(writes).toEqual([]);

      viewportHeight = 1600;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      viewportHeight = 240;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(currentScrollY).toBe(expectedCenterY);
      expect(writes).toEqual([]);

      syncMetrics(0);
      fireEvent.scroll(window);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const countAfterManualScroll = scrolledMatches.length;
      viewportHeight = 260;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(scrolledMatches).toHaveLength(countAfterManualScroll);
      expect(currentScrollY).toBe(0);

      fireEvent.click(screen.getByRole("button", { name: "Clear Find" }));
      fireEvent.click(screen.getByRole("button", { name: "Activate Find" }));
      await new Promise((resolve) => setTimeout(resolve, 40));
      fireEvent.click(screen.getByRole("button", { name: "Clear Find" }));
      const countAfterClear = scrolledMatches.length;
      viewportHeight = 240;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(scrolledMatches).toHaveLength(countAfterClear);
      expect(writes).toEqual([]);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      view.unmount();
    }
  });

  test("[criterion:READ-1] [criterion:READ-2] preserves intra-image media anchor for converted web legacy bookmarks across resizes", async () => {
    const writes: number[] = [];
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
            readingProgressUnit: "utf16",
            syncSeq: writes.length,
            syncXid: writes.length,
            updatedAt: "2026-12-16T07:20:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    const paragraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const md = [
      ...paragraphs.slice(0, 4),
      "![Mid figure](almetia-media:33333333-3333-4333-8333-333333333333)",
      ...paragraphs.slice(4),
    ].join("\n\n");
    const projection = projectMarkdownToReaderText(md);

    let currentScrollY = 0;
    let viewportHeight = 380;
    const contentTop = 24;
    const rowHeight = 44;
    const mediaTop = contentTop + 4 * rowHeight;
    const mediaHeight = 900;
    const contentHeight = 4 * rowHeight + mediaHeight + 8 * rowHeight + 80;
    const syncMetrics = (nextY: number) => {
      const maxScroll = Math.max(
        0,
        contentTop + contentHeight - viewportHeight,
      );
      currentScrollY = Math.max(0, Math.min(maxScroll, nextY));
      setScrollMetrics({
        scrollY: currentScrollY,
        scrollHeight: contentTop + contentHeight,
        innerHeight: viewportHeight,
      });
    };
    syncMetrics(0);
    Object.defineProperty(window, "scrollTo", {
      value: (arg: number | ScrollToOptions) => {
        const nextTop = typeof arg === "number" ? arg : (arg.top ?? 0);
        syncMetrics(nextTop);
      },
      configurable: true,
    });

    function LegacyMediaHarness() {
      const proseRef = useRef<HTMLDivElement | null>(null);
      const sync = useReadingProgressSync({
        documentId: DOC_A,
        initialProgress: 0.41,
        initialProgressUnit: "scroll",
        ready: true,
        contentRef: proseRef,
        projection,
        getAnchorTopY: () => 12,
        debounceMs: 25,
      });
      return (
        <div>
          <output data-testid="web-media-current">
            {sync.currentProgress}
          </output>
          <output data-testid="web-media-saved">{sync.savedProgress}</output>
          <Button
            type="button"
            onClick={() =>
              sync.runProgrammaticScroll(
                () => {
                  window.scrollTo({ top: 0, behavior: "auto" });
                },
                { preserveGeometryAnchor: false },
              )
            }
          >
            Jump media top
          </Button>
          <Button type="button" onClick={() => sync.jumpToSaved()}>
            Return media saved
          </Button>
          <ReaderSurface
            snapshotId="snap-web-legacy-media"
            projection={projection}
            preferences={READER_PREFERENCES}
            highlightSpans={[]}
            findMatches={[]}
            activeMatchIndex={-1}
            focusedHighlightId={null}
            proseContainerRef={proseRef}
            onProgrammaticScroll={sync.runProgrammaticScroll}
            onTypographyReflow={sync.remeasureGeometry}
            savingSelection={false}
            onSaveSelectionHighlight={async () => false}
          />
        </div>
      );
    }

    const view = render(<LegacyMediaHarness />);
    try {
      const prose = document.querySelector('[data-slot="reader-prose"]');
      expect(prose).toBeInstanceOf(HTMLElement);
      if (!(prose instanceof HTMLElement)) return;
      prose.getBoundingClientRect = () => ({
        top: contentTop - currentScrollY,
        bottom: contentTop + contentHeight - currentScrollY,
        height: contentHeight,
        left: 0,
        right: 1024,
        width: 1024,
        x: 0,
        y: contentTop - currentScrollY,
        toJSON: () => ({}),
      });
      const figure = prose.querySelector('[data-slot="reader-media-figure"]');
      expect(figure).toBeInstanceOf(HTMLElement);
      if (figure instanceof HTMLElement) {
        figure.getBoundingClientRect = () => ({
          top: mediaTop - currentScrollY,
          bottom: mediaTop + mediaHeight - currentScrollY,
          height: mediaHeight,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: mediaTop - currentScrollY,
          toJSON: () => ({}),
        });
      }
      prose.querySelectorAll("[data-reader-block-id]").forEach((node, idx) => {
        const docTop =
          idx < 4
            ? contentTop + idx * rowHeight
            : mediaTop + mediaHeight + (idx - 4) * rowHeight;
        node.getBoundingClientRect = () => ({
          top: docTop - currentScrollY,
          bottom: docTop + rowHeight - currentScrollY,
          height: rowHeight,
          left: 0,
          right: 1024,
          width: 1024,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        });
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      const initialY = currentScrollY;
      const initialSaved = Number(
        screen.getByTestId("web-media-saved").textContent,
      );
      expect(initialY).toBeGreaterThan(mediaTop + 100);
      expect(initialY).toBeLessThan(mediaTop + mediaHeight - 100);

      viewportHeight = 360;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
      expect(Number(screen.getByTestId("web-media-current").textContent)).toBe(
        initialSaved,
      );

      viewportHeight = 380;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);

      viewportHeight = 2400;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      viewportHeight = 380;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
      expect(Number(screen.getByTestId("web-media-current").textContent)).toBe(
        initialSaved,
      );
      expect(writes).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Jump media top" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(currentScrollY).toBe(0);
      expect(writes).toEqual([]);

      fireEvent.click(
        screen.getByRole("button", { name: "Return media saved" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
      expect(Number(screen.getByTestId("web-media-current").textContent)).toBe(
        initialSaved,
      );
      expect(writes).toEqual([]);

      viewportHeight = 360;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);

      viewportHeight = 380;
      syncMetrics(currentScrollY);
      fireEvent(window, new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      fireEvent.click(screen.getByRole("button", { name: "Jump media top" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      fireEvent.click(
        screen.getByRole("button", { name: "Return media saved" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
      expect(writes).toEqual([]);

      const paragraph8Top = mediaTop + mediaHeight + 3 * rowHeight - 12;
      syncMetrics(paragraph8Top);
      fireEvent.scroll(window);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(writes.length).toBeGreaterThanOrEqual(1);
      const advancedSaved = Number(
        screen.getByTestId("web-media-saved").textContent,
      );
      expect(advancedSaved).toBeGreaterThan(initialSaved);
      fireEvent.click(screen.getByRole("button", { name: "Jump media top" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      fireEvent.click(
        screen.getByRole("button", { name: "Return media saved" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(currentScrollY).toBeGreaterThan(mediaTop + mediaHeight - 20);
    } finally {
      view.unmount();
    }
  });
});
