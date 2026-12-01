import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, trpcOk, userEvent, waitFor } from "./setup";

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

describe("Inbox failed captures UI [control:b08-inbox-ui]", () => {
  afterEach(() => {
    cleanup();
    Reflect.set(globalThis, "fetch", ORIGINAL_FETCH);
  });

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
