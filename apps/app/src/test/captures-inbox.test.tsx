import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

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

const CAPTURE_ID = "11111111-1111-4111-8111-111111111111";
const SPACE_ID = "22222222-2222-4222-8222-222222222222";
const STORED_DOCUMENT = {
  id: "33333333-3333-4333-8333-333333333333",
  title: "A stored essay",
  canonicalUrl: "https://example.com/essay",
  readingStatus: "archived",
  fetchStatus: "ready",
  fetchError: null,
};

async function renderInbox(save: () => Response) {
  const writes: string[] = [];
  installFetchMock((url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") writes.push(path);
    if (path === "/trpc/documents.list") return trpcOk({ documents: [] });
    if (path === "/trpc/captures.list") return trpcOk({ captures: [] });
    if (path === "/trpc/documents.saveUrl") return save();
    throw new Error(`Unexpected request: ${path}`);
  });
  const { default: TriageQueuePage } =
    await import("@/app/(portal)/inbox/page");
  const user = userEvent.setup();
  const view = render(<TriageQueuePage />);
  await screen.findByText("No Documents in Inbox");
  return {
    user,
    writes,
    field: screen.getByRole("textbox", { name: "URL" }),
    title: screen.getByRole("textbox", { name: "Optional title" }),
    submit: screen.getByRole("button", { name: "Save Link" }),
    rerender: () => view.rerender(<TriageQueuePage />),
  };
}

function makeFailedCapture(
  state: "failed" | "processing" | "discarded" = "failed",
) {
  return {
    id: CAPTURE_ID,
    spaceId: SPACE_ID,
    provider: "web_clip" as const,
    idempotencyKey: "clip-1",
    state,
    destinationProjectId: null,
    fallbackToInbox: true,
    resolvedToInbox: false,
    resultDocumentId: null,
    resultHighlightId: null,
    resultNoteId: null,
    errorCode: state === "failed" ? "network_error" : null,
    errorMessage:
      state === "failed" ? "Upstream host timed out during extraction" : null,
    retryCount: state === "processing" ? 1 : 0,
    payloadPurgedAt: null,
    syncSeq: 10,
    syncXid: 42,
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-11-30T10:00:00.000Z",
    completedAt: null,
  };
}

afterEach(() => {
  cleanup();
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
  Reflect.set(globalThis, "fetch", ORIGINAL_FETCH);
});

describe("Link capture in Inbox", () => {
  test("Save link focuses the URL once and leaves other query parameters and the fragment intact", async () => {
    const { user, field, title, writes, rerender } = await renderInbox(() =>
      trpcOk({}),
    );
    expect(field.matches(":focus")).toBe(false);

    window.history.replaceState(null, "", "/inbox?other=1&save=link#queue");
    testNavigation.searchParams = new URLSearchParams(window.location.search);
    rerender();
    expect(field.matches(":focus")).toBe(true);
    expect(window.location.search + window.location.hash).toBe(
      "?other=1#queue",
    );

    await user.tab();
    testNavigation.searchParams = new URLSearchParams(window.location.search);
    rerender();
    expect(title.matches(":focus")).toBe(true);
    expect(writes).toEqual([]);
  });

  test.each([
    ["Link saved. Copy queued.", "pending", true, false],
    ["Already saved. Copy queued.", "pending", true, true],
    ["Already saved. Copy pending.", "pending", false, true],
    ["Already saved. Copy in progress.", "fetching", false, true],
    ["Already saved. Copy ready.", "ready", false, true],
    [
      "Link saved. Copy failed. Open the Document to retry.",
      "failed",
      false,
      false,
    ],
    [
      "Already saved. Copy failed. Open the Document to retry.",
      "failed",
      false,
      true,
    ],
  ] as const)(
    "opens the stored Document and reports %s",
    async (message, fetchStatus, jobQueued, deduplicated) => {
      const { user, field, submit, writes } = await renderInbox(() =>
        trpcOk({
          document: {
            ...STORED_DOCUMENT,
            readingStatus: deduplicated ? "archived" : "inbox",
            fetchStatus,
            fetchError: fetchStatus === "failed" ? "timeout" : null,
          },
          jobQueued,
          deduplicated,
        }),
      );
      await user.type(field, "https://example.com/essay?ref=new");
      await user.click(submit);

      const result = within(
        screen.getByRole("status", { name: "Link save result" }),
      );
      expect(result.getByText(STORED_DOCUMENT.title)).toBeTruthy();
      expect(result.getByText(message)).toBeTruthy();
      expect(
        result
          .getByRole("link", { name: "Open Document" })
          .getAttribute("href"),
      ).toBe(`/documents/${STORED_DOCUMENT.id}?from=%2Finbox`);
      if (fetchStatus === "failed") {
        expect(
          result
            .getByRole("link", { name: "Open original" })
            .getAttribute("href"),
        ).toBe(STORED_DOCUMENT.canonicalUrl);
      }
      expect(writes).toEqual(["/trpc/documents.saveUrl"]);
    },
  );

  test("an unsafe original never becomes a link or a retry instruction", async () => {
    const { user, field, submit } = await renderInbox(() =>
      trpcOk({
        document: {
          ...STORED_DOCUMENT,
          canonicalUrl: "javascript:alert(1)",
          fetchStatus: "failed",
          fetchError: "timeout",
        },
        jobQueued: false,
        deduplicated: true,
      }),
    );
    await user.type(field, STORED_DOCUMENT.canonicalUrl);
    await user.click(submit);
    expect(screen.getByText("Already saved. Copy failed.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open original" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
  });

  test("a blocked copy keeps the original and omits the retry instruction", async () => {
    const { user, field, submit } = await renderInbox(() =>
      trpcOk({
        document: {
          ...STORED_DOCUMENT,
          fetchStatus: "failed",
          fetchError: "blocked_target",
        },
        jobQueued: false,
        deduplicated: true,
      }),
    );
    await user.type(field, STORED_DOCUMENT.canonicalUrl);
    await user.click(submit);
    expect(screen.getByText("Already saved. Copy failed.")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Open original" }).getAttribute("href"),
    ).toBe(STORED_DOCUMENT.canonicalUrl);
  });

  test("an incomplete receipt keeps the URL and offers a retry without claiming success", async () => {
    const { user, field, submit } = await renderInbox(() =>
      trpcOk({ document: STORED_DOCUMENT, jobQueued: false }),
    );
    await user.type(field, STORED_DOCUMENT.canonicalUrl);
    await user.click(submit);
    expect(field).toHaveProperty("value", STORED_DOCUMENT.canonicalUrl);
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not confirm the save. Try again.",
    );
    expect(screen.queryByRole("link", { name: "Open Document" })).toBeNull();
  });
});

describe("Inbox failed captures UI [control:b08-inbox-ui]", () => {
  test("renders failed captures on /inbox and triggers retry and discard over typed /trpc with 0 /v1 calls", async () => {
    let failedList = [makeFailedCapture("failed")];
    const requestedUrls: string[] = [];

    installFetchMock((url) => {
      requestedUrls.push(url);
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: failedList });
      }
      if (url.includes("/trpc/captures.retry")) {
        failedList = [makeFailedCapture("failed")];
        return trpcOk({
          capture: {
            ...makeFailedCapture("processing"),
            payload: { kind: "web_clip" },
            leaseExpiresAt: "2026-11-30T10:05:00.000Z",
          },
          jobQueued: true,
        });
      }
      if (url.includes("/trpc/captures.discard")) {
        failedList = [];
        return trpcOk({
          capture: {
            ...makeFailedCapture("discarded"),
            payload: { kind: "web_clip" },
            leaseExpiresAt: null,
          },
        });
      }
      return trpcOk({});
    });

    const { default: TriageQueuePage } =
      await import("@/app/(portal)/inbox/page");
    const user = userEvent.setup();
    render(<TriageQueuePage />);

    await waitFor(() => {
      expect(screen.getByText("Failed captures (1)")).toBeTruthy();
      expect(
        screen.getByText("Upstream host timed out during extraction"),
      ).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(
        requestedUrls.some((u) => u.includes("/trpc/captures.retry")),
      ).toBe(true);
    });

    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(
        requestedUrls.some((u) => u.includes("/trpc/captures.discard")),
      ).toBe(true);
      expect(screen.queryByText("Failed captures (1)")).toBeNull();
    });

    expect(requestedUrls.some((u) => u.includes("/v1/"))).toBe(false);
    expect(
      requestedUrls.some(
        (u) =>
          u.includes("/trpc/captures.list") &&
          decodeURIComponent(u).includes('"includeExpiredProcessing":true'),
      ),
    ).toBe(true);
  });

  test("renders expired processing captures with a lease-expired message and recovery actions", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: [makeFailedCapture("processing")] });
      }
      return trpcOk({});
    });

    const { default: TriageQueuePage } =
      await import("@/app/(portal)/inbox/page");
    render(<TriageQueuePage />);

    await waitFor(() => {
      expect(screen.getByText("Failed captures (1)")).toBeTruthy();
      expect(
        screen.getByText("Capture lease expired before completion"),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
    });
  });
});
