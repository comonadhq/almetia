import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_DIGEST_SETTINGS } from "@almetia/schemas";
import { cleanup, render, screen, userEvent, waitFor } from "./setup";

const { DigestPreferencesCard } =
  await import("@/components/settings/digest-preferences-card");
const { TelegramBotCard } =
  await import("@/components/settings/telegram-bot-card");

afterEach(cleanup);

function makeTrpcOk(data: unknown): Response {
  return new Response(JSON.stringify({ result: { data: { json: data } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("B27 Settings DigestPreferencesCard [criterion:B27-M7-E2E-1]", () => {
  test("loads settings, saves preferences, previews, and sends test digests over /trpc with 0 /v1 calls", async () => {
    const calls: { url: string; body: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, body });

      if (url.includes("space.me")) {
        return makeTrpcOk({
          id: "11111111-1111-4111-8111-111111111111",
          ownerId: "22222222-2222-4222-8222-222222222222",
          name: "Personal",
          inboxSlug: "abcde12345",
          plan: "trial",
          createdAt: "2026-12-01T00:00:00.000Z",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 15,
            timezone: "America/New_York",
            emailAllowlist: [],
            digest: {
              ...DEFAULT_DIGEST_SETTINGS,
              enabled: false,
              timezone: "America/New_York",
            },
          },
        });
      }
      if (url.includes("projects.list")) {
        return makeTrpcOk({
          projects: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              spaceId: "11111111-1111-4111-8111-111111111111",
              name: "Spaced Study",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              emailAlias: "spaced-study",
              documentCount: 1,
              highlightCount: 2,
              noteCount: 0,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("telegram.status")) {
        return makeTrpcOk({
          linked: true,
          botConfigured: true,
          botUsername: "almetia_bot",
          link: {
            telegramUsername: "reader",
            telegramFirstName: "Reader",
            linkedAt: "2026-12-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("space.updateSettings")) {
        return makeTrpcOk({
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 15,
            timezone: "America/New_York",
            emailAllowlist: [],
            digest: {
              ...DEFAULT_DIGEST_SETTINGS,
              enabled: true,
              timezone: "Europe/Berlin",
              maxItems: 7,
              channels: { email: true, telegram: true },
            },
          },
        });
      }
      if (url.includes("digests.preview")) {
        return makeTrpcOk({
          digestDate: "2026-12-03",
          cadence: "daily",
          timezone: "Europe/Berlin",
          projectId: null,
          subject: "Almetia Daily Digest (2026-12-03)",
          items: [
            {
              subjectKey: "highlight:44444444-4444-4444-8444-444444444444",
              kind: "highlight",
              id: "44444444-4444-4444-8444-444444444444",
              title: "Active Recall Essay",
              author: "E. Karpicke",
              text: "Retrieval practice builds durable memory traces.",
              note: null,
              documentId: "55555555-5555-4555-8555-555555555555",
              openUrl:
                "https://app.almetia.com/documents/55555555-5555-4555-8555-555555555555",
            },
          ],
          html: "<p>Preview</p>",
          plainText: "Preview",
          telegramText: "Preview",
        });
      }
      if (url.includes("digests.sendTest")) {
        return makeTrpcOk({
          status: "sent",
          channel: body.includes("telegram") ? "telegram" : "email",
          digestDate: "2026-12-03",
          itemCount: 1,
          providerMessageId: "re_ui_1",
          reason: null,
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    try {
      const user = userEvent.setup();
      render(<DigestPreferencesCard />);

      await waitFor(() => {
        expect(screen.getByText("Save digest preferences")).toBeTruthy();
      });

      await user.click(
        screen.getByRole("switch", { name: "Enable scheduled study digests" }),
      );
      const tzInput = screen.getByLabelText("IANA Timezone");
      await user.clear(tzInput);
      await user.type(tzInput, "Europe/Berlin");

      await user.click(
        screen.getByRole("button", { name: "Save digest preferences" }),
      );
      await waitFor(() => {
        expect(calls.some((c) => c.url.includes("space.updateSettings"))).toBe(
          true,
        );
      });

      await user.click(screen.getByRole("button", { name: "Preview digest" }));
      await waitFor(() => {
        expect(
          screen.getByText("Retrieval practice builds durable memory traces."),
        ).toBeTruthy();
      });

      await user.click(screen.getByRole("button", { name: "Send test email" }));
      await user.click(
        screen.getByRole("button", { name: "Send test Telegram" }),
      );
      await waitFor(() => {
        expect(
          calls.filter((c) => c.url.includes("digests.sendTest")),
        ).toHaveLength(2);
      });

      expect(calls.every((c) => c.url.includes("/trpc/"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/v1/"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("enables and disables Telegram digest controls immediately when TelegramBotCard links or unlinks", async () => {
    let telegramLinked = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("space.me")) {
        return makeTrpcOk({
          id: "11111111-1111-4111-8111-111111111111",
          ownerId: "22222222-2222-4222-8222-222222222222",
          name: "Personal",
          inboxSlug: "abcde12345",
          plan: "trial",
          createdAt: "2026-12-01T00:00:00.000Z",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 15,
            timezone: "America/New_York",
            emailAllowlist: [],
            digest: {
              ...DEFAULT_DIGEST_SETTINGS,
              enabled: true,
              timezone: "America/New_York",
            },
          },
        });
      }
      if (url.includes("projects.list")) {
        return makeTrpcOk({ projects: [] });
      }
      if (url.includes("telegram.status")) {
        return makeTrpcOk(
          telegramLinked
            ? {
                linked: true,
                botConfigured: true,
                botUsername: "almetia_bot",
                link: {
                  telegramUsername: "reader",
                  telegramFirstName: "Reader",
                  linkedAt: "2026-12-01T00:00:00.000Z",
                },
              }
            : {
                linked: false,
                botConfigured: true,
                botUsername: "almetia_bot",
                link: null,
              },
        );
      }
      if (url.includes("telegram.unlink")) {
        telegramLinked = false;
        return makeTrpcOk({ unlinked: true });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    try {
      const user = userEvent.setup();
      render(
        <>
          <DigestPreferencesCard />
          <TelegramBotCard />
        </>,
      );

      await waitFor(() => {
        expect(screen.getByText("Save digest preferences")).toBeTruthy();
        expect(screen.getByText("Generate Telegram link")).toBeTruthy();
      });

      const telegramSwitch = screen.getByRole("switch", {
        name: "Enable Telegram digest delivery",
      });
      expect(
        telegramSwitch.hasAttribute("disabled") ||
          telegramSwitch.getAttribute("aria-disabled") === "true" ||
          telegramSwitch.hasAttribute("data-disabled"),
      ).toBe(true);
      expect(
        screen.queryByRole("button", { name: "Send test Telegram" }),
      ).toBeNull();

      telegramLinked = true;
      await user.click(screen.getByRole("button", { name: "Refresh status" }));

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Send test Telegram" }),
        ).toBeTruthy();
      });
      const updatedSwitch = screen.getByRole("switch", {
        name: "Enable Telegram digest delivery",
      });
      expect(
        updatedSwitch.hasAttribute("disabled") ||
          updatedSwitch.getAttribute("aria-disabled") === "true" ||
          updatedSwitch.hasAttribute("data-disabled"),
      ).toBe(false);

      await user.click(screen.getByRole("button", { name: "Unlink Telegram" }));
      await user.click(screen.getByRole("button", { name: "Confirm unlink" }));

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Send test Telegram" }),
        ).toBeNull();
      });
      const disabledAgain = screen.getByRole("switch", {
        name: "Enable Telegram digest delivery",
      });
      expect(
        disabledAgain.hasAttribute("disabled") ||
          disabledAgain.getAttribute("aria-disabled") === "true" ||
          disabledAgain.hasAttribute("data-disabled"),
      ).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
