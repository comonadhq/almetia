import { afterEach, describe, expect, test } from "bun:test";
import { type FetchLike, STORAGE_KEY_CONFIG } from "./lib/clipper";
import { cleanup, render, screen, userEvent, waitFor } from "./test/setup";

const { ClipperPopup } = await import("./popup");

afterEach(cleanup);

interface MockChromeOptions {
  readonly stored?: Record<string, unknown>;
  readonly tab?: {
    readonly id: number;
    readonly url: string;
    readonly title: string;
  };
  readonly selection?: string;
  readonly scriptResult?: unknown;
}

function installMockChrome(options: MockChromeOptions = {}): {
  readonly store: Map<string, unknown>;
} {
  const store = new Map<string, unknown>(Object.entries(options.stored ?? {}));
  const activeTab = options.tab ?? {
    id: 42,
    url: "https://example.com/articles/geist-kit",
    title: "Geist Kit Architecture",
  };
  const selection = options.selection ?? "";

  const mockChrome = {
    storage: {
      local: {
        async get(keys: string | string[]): Promise<Record<string, unknown>> {
          const list = typeof keys === "string" ? [keys] : keys;
          const result: Record<string, unknown> = {};
          for (const key of list) {
            if (store.has(key)) {
              result[key] = store.get(key);
            }
          }
          return result;
        },
        async set(items: Record<string, unknown>): Promise<void> {
          for (const [key, value] of Object.entries(items)) {
            store.set(key, value);
          }
        },
        async remove(keys: string | string[]): Promise<void> {
          const list = typeof keys === "string" ? [keys] : keys;
          for (const key of list) {
            store.delete(key);
          }
        },
      },
    },
    tabs: {
      async query() {
        return [activeTab];
      },
    },
    scripting: {
      async executeScript() {
        return [
          {
            result:
              options.scriptResult !== undefined
                ? options.scriptResult
                : selection,
          },
        ];
      },
    },
    contextMenus: {
      async removeAll() {},
      create() {},
      onClicked: { addListener() {} },
    },
    commands: {
      onCommand: { addListener() {} },
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
    },
    runtime: {
      onInstalled: { addListener() {} },
    },
  };

  Reflect.set(globalThis, "chrome", mockChrome);
  return { store };
}

describe("ClipperPopup", () => {
  test("reads stored config key and shows connected clip view", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
    });

    render(<ClipperPopup />);

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
      expect(screen.getByText("Geist Kit Architecture")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Save page to Almetia" }),
      ).toBeTruthy();
    });
  });

  test("clips the active page and saves an optional highlight with note", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
    });

    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body: parsedBody });

      if (url.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc_geist_1",
              title: "Geist Kit Architecture",
              canonicalUrl: "https://example.com/articles/geist-kit",
              readingStatus: "inbox",
              fetchStatus: "queued",
            },
            jobQueued: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/highlights")) {
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl_geist_1",
              documentId: "doc_geist_1",
              text: "Design tokens stay in one source file.",
              note: "Matches D1",
            },
            deduplicated: false,
            recallCardCreated: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save page to Almetia" }),
      ).toBeTruthy();
    });

    await user.type(
      screen.getByLabelText("Highlight excerpt (optional)"),
      "Design tokens stay in one source file.",
    );
    await user.type(screen.getByLabelText("Note (optional)"), "Matches D1");

    const submitButton = screen.getByRole("button", {
      name: "Save page and highlight",
    });
    await user.click(submitButton);

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Open in Almetia" });
      expect(link.getAttribute("href")).toBe(
        "https://app.almetia.com/documents/doc_geist_1",
      );
      expect(link.closest("[data-slot='card']")?.textContent).toContain(
        "Page and highlight saved.",
      );
    });

    expect(requests.map((entry) => entry.url)).toEqual([
      "https://api.almetia.com/v1/documents/save-url",
      "https://api.almetia.com/v1/highlights",
    ]);
    expect(requests[1]?.body).toEqual({
      documentId: "doc_geist_1",
      text: "Design tokens stay in one source file.",
      note: "Matches D1",
    });
  });

  test("clips a page without a highlight to the Triage Inbox", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc_inbox_2",
              title: "Geist Kit Architecture",
              canonicalUrl: "https://example.com/articles/geist-kit",
              readingStatus: "inbox",
              fetchStatus: "queued",
            },
            jobQueued: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    const saveButton = await waitFor(() =>
      screen.getByRole("button", { name: "Save page to Almetia" }),
    );
    await user.click(saveButton);

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Open in Almetia" });
      expect(link.getAttribute("href")).toBe(
        "https://app.almetia.com/documents/doc_inbox_2",
      );
      expect(link.closest("[data-slot='card']")?.textContent).toContain(
        "Saved to Triage Inbox.",
      );
    });
  });

  test("captures open YouTube tab title and visible transcript lines without background scraping [criterion:B26-UI-1]", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
      tab: {
        id: 77,
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=15",
        title: "Spaced Repetition Talk - YouTube",
      },
      scriptResult: {
        selection: "",
        title: "Spaced Repetition Talk",
        transcript: "[00:04] Active recall beats passive rereading.",
      },
    });

    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body: parsedBody });
      if (url.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc_yt_popup_1",
              title: "Spaced Repetition Talk",
              canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
              readingStatus: "inbox",
              fetchStatus: "pending",
            },
            jobQueued: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/documents/attach-transcript")) {
        return new Response(
          JSON.stringify({
            documentId: "doc_yt_popup_1",
            snapshotId: "snap_yt_popup_1",
            format: "txt",
            cueCount: 1,
            wordCount: 5,
            chunksCreated: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    const saveButton = await waitFor(() =>
      screen.getByRole("button", { name: "Save video and transcript" }),
    );
    expect(screen.getByText("Spaced Repetition Talk")).toBeTruthy();
    await user.click(saveButton);

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Open in Almetia" });
      expect(link.getAttribute("href")).toBe(
        "https://app.almetia.com/documents/doc_yt_popup_1",
      );
      expect(link.closest("[data-slot='card']")?.textContent).toContain(
        "Video and transcript saved.",
      );
    });
    expect(requests.map((r) => r.url)).toEqual([
      "https://api.almetia.com/v1/documents/save-url",
      "https://api.almetia.com/v1/documents/attach-transcript",
    ]);
    expect(requests.some((r) => r.url.includes("timedtext"))).toBe(false);
  });
});
