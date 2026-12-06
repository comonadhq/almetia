import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "b2300000-0000-4000-8000-000000000001";
const FEED_ID = "b2300000-0000-4000-8000-000000000010";
const UPLOAD_ID = "b2300000-0000-4000-8000-000000000020";
const CAPTURE_ID = "b2300000-0000-4000-8000-000000000030";
const PROJECT_ID = "b2300000-0000-4000-8000-000000000040";

function installTrpcMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): { readonly urls: string[] } {
  const urls: string[] = [];
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    urls.push(url);
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
  return { urls };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

describe("B23 portal /import Feeds & OPML panel [criterion:B23-UI-1]", () => {
  test("subscribes to a feed, polls, imports OPML via captures.upload, and unsubscribes over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const subscribeInputs: unknown[] = [];
    const pollInputs: unknown[] = [];
    const opmlInputs: unknown[] = [];
    const unsubInputs: unknown[] = [];
    let feedList: Record<string, unknown>[] = [];

    const feedRecord = {
      id: FEED_ID,
      name: "Systems Journal",
      feedUrl: "https://systems.example.com/rss.xml",
      siteUrl: "https://systems.example.com/",
      defaultProjectId: null,
      etag: '"v1"',
      lastModified: null,
      lastSyncedAt: "2026-12-01T10:00:00.000Z",
      lastPolledAt: "2026-12-01T10:00:00.000Z",
      lastError: null,
      failureCount: 0,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    };

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc1234567",
          plan: "beta",
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({
          projects: [
            {
              id: PROJECT_ID,
              spaceId: SPACE_ID,
              name: "Distributed Systems",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              itemCount: 0,
              createdAt: "2026-12-01T08:00:00.000Z",
              updatedAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/feeds.list")) {
        return trpcOk({ feeds: feedList });
      }
      if (url.includes("/trpc/feeds.subscribe")) {
        subscribeInputs.push(readTrpcInput(url, init));
        feedList = [feedRecord];
        return trpcOk({
          feed: feedRecord,
          created: true,
          poll: {
            sourceId: FEED_ID,
            status: "ok",
            entriesFound: 3,
            entriesIngested: 3,
            entriesDuplicate: 0,
            cacheJobsDispatched: 1,
            error: null,
          },
        });
      }
      if (url.includes("/trpc/feeds.poll")) {
        pollInputs.push(readTrpcInput(url, init));
        return trpcOk({
          poll: {
            sourceId: FEED_ID,
            status: "not_modified",
            entriesFound: 0,
            entriesIngested: 0,
            entriesDuplicate: 0,
            cacheJobsDispatched: 0,
            error: null,
          },
        });
      }
      if (url.includes("/trpc/captures.upload")) {
        return trpcOk({
          upload: {
            id: UPLOAD_ID,
            spaceId: SPACE_ID,
            provider: "opml",
            filename: "subscriptions.opml",
            contentType: "text/xml",
            byteSize: 120,
            sha256: "b".repeat(64),
            createdAt: "2026-12-01T10:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/feeds.importOpml")) {
        opmlInputs.push(readTrpcInput(url, init));
        return trpcOk({
          captureEventId: CAPTURE_ID,
          feedsParsed: 2,
          feedsSubscribed: 1,
          feedsExisting: 1,
          feedsSkippedCap: 0,
          pollJobsDispatched: 1,
        });
      }
      if (url.includes("/trpc/feeds.unsubscribe")) {
        unsubInputs.push(readTrpcInput(url, init));
        feedList = [];
        return trpcOk({ id: FEED_ID, deleted: true });
      }
      return trpcOk({});
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Feeds & OPML/i }));
    await screen.findByText(/No feeds subscribed yet/i);

    const urlInput = screen.getByLabelText(/Feed or website URL/i);
    await user.type(urlInput, "https://systems.example.com/rss.xml");
    await user.click(
      screen.getByRole("button", { name: /Subscribe to Feed/i }),
    );

    await screen.findByText("Systems Journal");
    expect(subscribeInputs).toHaveLength(1);
    expect(subscribeInputs[0]).toMatchObject({
      url: "https://systems.example.com/rss.xml",
      defaultProjectId: null,
    });

    await user.click(screen.getByRole("button", { name: /Poll now/i }));
    await waitFor(() => {
      expect(pollInputs).toHaveLength(1);
    });

    const opmlFileInput = screen.getByLabelText(/Upload OPML file/i);
    const opmlFile = new File(
      [
        '<opml version="2.0"><body><outline text="Blog" type="rss" xmlUrl="https://blog.example.com/rss.xml" /></body></opml>',
      ],
      "subscriptions.opml",
      { type: "text/xml" },
    );
    fireEvent.change(opmlFileInput, { target: { files: [opmlFile] } });
    await screen.findByText("subscriptions.opml");
    await user.click(screen.getByRole("button", { name: /^Import OPML$/i }));
    await screen.findByText(/OPML Imported/i);
    expect(opmlInputs).toHaveLength(1);
    expect(opmlInputs[0]).toMatchObject({ uploadId: UPLOAD_ID });

    await user.click(screen.getByRole("button", { name: /^Unsubscribe$/i }));
    await user.click(
      await screen.findByRole("button", { name: /Confirm unsubscribe/i }),
    );
    await waitFor(() => {
      expect(unsubInputs).toHaveLength(1);
    });
    await screen.findByText(/No feeds subscribed yet/i);

    expect(tracker.urls.length).toBeGreaterThan(0);
    expect(tracker.urls.every((url) => url.includes("/trpc/"))).toBe(true);
    expect(tracker.urls.some((url) => url.includes("/v1/"))).toBe(false);
  });

  test("standalone /feeds route renders FeedsPanel directly over /trpc with 0 /v1 calls", async () => {
    const tracker = installTrpcMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/feeds.list")) {
        return trpcOk({
          feeds: [
            {
              id: FEED_ID,
              name: "Systems Journal",
              feedUrl: "https://systems.example.com/rss.xml",
              siteUrl: "https://systems.example.com/",
              defaultProjectId: null,
              etag: '"v1"',
              lastModified: null,
              lastSyncedAt: "2026-12-01T10:00:00.000Z",
              lastPolledAt: "2026-12-01T10:00:00.000Z",
              lastError: null,
              failureCount: 0,
              createdAt: "2026-12-01T10:00:00.000Z",
              updatedAt: "2026-12-01T10:00:00.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: FeedsPage } = await import("../app/(portal)/feeds/page");
    render(<FeedsPage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Feeds" }),
    ).toBeTruthy();
    await screen.findByText("Systems Journal");
    expect(tracker.urls.every((url) => url.includes("/trpc/"))).toBe(true);
    expect(tracker.urls.some((url) => url.includes("/v1/"))).toBe(false);
  });
});
