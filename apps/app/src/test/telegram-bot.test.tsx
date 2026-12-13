import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, trpcOk, userEvent, waitFor } from "./setup";

const { TelegramBotCard } =
  await import("@/components/settings/telegram-bot-card");

const ORIGINAL_FETCH = globalThis.fetch;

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
});

describe("B25 Settings Telegram Bot card [criterion:B25-UI-1]", () => {
  test("generates a 10-minute deep link, displays linked status, and unlinks over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    let linked = false;

    const tracker = installTrpcMock((url) => {
      if (url.includes("/trpc/telegram.status")) {
        return trpcOk({
          botConfigured: true,
          botUsername: "AlmetiaBot",
          linked,
          link: linked
            ? {
                telegramUsername: "ada_reader",
                telegramFirstName: "Ada",
                linkedAt: "2026-12-03T01:00:00.000Z",
              }
            : null,
        });
      }
      if (url.includes("/trpc/telegram.createLinkToken")) {
        return trpcOk({
          deepLinkUrl:
            "https://t.me/AlmetiaBot?start=AbCdEfGhIjKlMnOpQrStUvWxYz012345",
          botUsername: "AlmetiaBot",
          expiresAt: "2026-12-03T01:10:00.000Z",
        });
      }
      if (url.includes("/trpc/telegram.unlink")) {
        linked = false;
        return trpcOk({ unlinked: true });
      }
      return new Response(JSON.stringify({ error: "unexpected" }), {
        status: 404,
      });
    });

    render(<TelegramBotCard />);

    await waitFor(() => {
      expect(screen.getByText("Not linked")).toBeTruthy();
    });

    await user.click(
      screen.getByRole("button", { name: /Generate Telegram link/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "https://t.me/AlmetiaBot?start=AbCdEfGhIjKlMnOpQrStUvWxYz012345",
        ),
      ).toBeTruthy();
    });

    linked = true;
    await user.click(screen.getByRole("button", { name: /Refresh status/i }));

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
      expect(screen.getByText(/Linked to @ada_reader/i)).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: /Unlink Telegram/i }));
    await waitFor(() => {
      expect(screen.getByText("Unlink Telegram bot?")).toBeTruthy();
    });
    await user.click(screen.getByRole("button", { name: /Confirm unlink/i }));

    await waitFor(() => {
      expect(screen.getByText("Not linked")).toBeTruthy();
    });

    expect(tracker.urls.every((u) => u.includes("/trpc/"))).toBe(true);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("renders explicit error state with Retry when status loading fails", async () => {
    const user = userEvent.setup();
    let attempt = 0;

    installTrpcMock((url) => {
      if (url.includes("/trpc/telegram.status")) {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ message: "Backend offline" }), {
            status: 500,
          });
        }
        return trpcOk({
          botConfigured: false,
          botUsername: null,
          linked: false,
          link: null,
        });
      }
      return new Response("not found", { status: 404 });
    });

    render(<TelegramBotCard />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getByText("Not configured")).toBeTruthy();
    });
    const genBtn = screen.getByRole("button", {
      name: /Generate Telegram link/i,
    });
    expect(genBtn.hasAttribute("disabled")).toBe(true);
  });
});
