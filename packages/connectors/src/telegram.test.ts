import { describe, expect, test } from "bun:test";
import { parseTelegramUpdate } from "./telegram";

describe("B25 Telegram update parsing", () => {
  test("ignores non-private chats, bot messages, and updates without messages [prop:b25-telegram-idempotent]", () => {
    expect(
      parseTelegramUpdate({
        update_id: 10,
        message: {
          message_id: 1,
          chat: { id: -1001234567890, type: "supergroup", title: "Group" },
          from: { id: 123, is_bot: false, first_name: "Alice" },
          text: "https://example.com/group-link",
        },
      }),
    ).toEqual({
      kind: "ignored",
      updateId: 10,
      reason: "non_private_chat",
    });

    expect(
      parseTelegramUpdate({
        update_id: 11,
        message: {
          message_id: 2,
          chat: { id: 12345, type: "private" },
          from: { id: 999, is_bot: true, first_name: "Bot" },
          text: "https://example.com/bot-link",
        },
      }),
    ).toEqual({
      kind: "ignored",
      updateId: 11,
      reason: "bot_message",
    });

    expect(parseTelegramUpdate({ update_id: 12 })).toEqual({
      kind: "ignored",
      updateId: 12,
      reason: "no_message",
    });
  });

  test("parses /start deep-link token on direct private messages and never on forwards [prop:b25-telegram-link-auth]", () => {
    const token = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    expect(
      parseTelegramUpdate({
        update_id: 20,
        message: {
          message_id: 3,
          chat: { id: 42001, type: "private", username: "reader_one" },
          from: {
            id: 42001,
            is_bot: false,
            username: "reader_one",
            first_name: "Ada",
          },
          text: `/start ${token}`,
        },
      }),
    ).toEqual({
      kind: "link_token",
      updateId: 20,
      chatId: 42001,
      username: "reader_one",
      firstName: "Ada",
      token,
    });

    const forwardedStart = parseTelegramUpdate({
      update_id: 21,
      message: {
        message_id: 4,
        chat: { id: 42001, type: "private" },
        from: { id: 42001, is_bot: false, first_name: "Ada" },
        forward_origin: { type: "hidden_user", sender_user_name: "Attacker" },
        text: `/start ${token}`,
      },
    });
    expect(forwardedStart.kind).toBe("capture_text");
  });

  test("extracts http/https URLs, text_link entities, and #project-alias without mistaking URL fragments [prop:b25-telegram-capture-routing]", () => {
    const res = parseTelegramUpdate({
      update_id: 30,
      message: {
        message_id: 5,
        date: 1733184000,
        chat: { id: 50001, type: "private", username: "ada" },
        from: { id: 50001, is_bot: false, username: "ada", first_name: "Ada" },
        text: "Check https://example.com/essay#section-2 and read this #AI-Research",
        entities: [
          { type: "url", offset: 6, length: 35 },
          {
            type: "text_link",
            offset: 46,
            length: 9,
            url: "https://almetia.example/paper",
          },
        ],
      },
    });
    expect(res).toEqual({
      kind: "capture_urls",
      updateId: 30,
      chatId: 50001,
      messageId: 5,
      username: "ada",
      firstName: "Ada",
      urls: [
        "https://example.com/essay#section-2",
        "https://almetia.example/paper",
      ],
      projectAlias: "ai-research",
      attribution: null,
      sentAtIso: "2024-12-03T00:00:00.000Z",
    });

    const jsLink = parseTelegramUpdate({
      update_id: 31,
      message: {
        message_id: 6,
        chat: { id: 50001, type: "private" },
        text: "Click",
        entities: [
          {
            type: "text_link",
            offset: 0,
            length: 5,
            url: "javascript:alert(1)",
          },
        ],
      },
    });
    expect(jsLink.kind).toBe("capture_text");
  });

  test("captures forwarded plain-text passages with sender attribution and strips #project-alias cleanly", () => {
    const res = parseTelegramUpdate({
      update_id: 40,
      message: {
        message_id: 7,
        date: 1733184000,
        chat: { id: 50001, type: "private" },
        from: { id: 50001, is_bot: false, first_name: "Ada" },
        forward_origin: {
          type: "channel",
          chat: { id: -100999, type: "channel", title: "Systems Weekly" },
          author_signature: "E. Dijkstra",
        },
        text: "Simplicity is prerequisite for reliability. #systems",
      },
    });
    expect(res).toEqual({
      kind: "capture_text",
      updateId: 40,
      chatId: 50001,
      messageId: 7,
      username: null,
      firstName: "Ada",
      text: "Simplicity is prerequisite for reliability.",
      projectAlias: "systems",
      attribution: "Forwarded from Systems Weekly — E. Dijkstra (Telegram)",
      sentAtIso: "2024-12-03T00:00:00.000Z",
    });
  });

  test("handles /help, short /start arguments without persisting highlights, and unknown future forward_origin types [prop:b25-telegram-capture-routing]", () => {
    expect(
      parseTelegramUpdate({
        update_id: 41,
        message: {
          message_id: 8,
          chat: { id: 50001, type: "private" },
          from: { id: 50001, is_bot: false },
          text: "/help",
        },
      }),
    ).toEqual({
      kind: "help",
      updateId: 41,
      chatId: 50001,
    });

    expect(
      parseTelegramUpdate({
        update_id: 42,
        message: {
          message_id: 9,
          chat: { id: 50001, type: "private" },
          from: { id: 50001, is_bot: false, username: "ada" },
          text: "/start short",
        },
      }),
    ).toEqual({
      kind: "link_token",
      updateId: 42,
      chatId: 50001,
      username: "ada",
      firstName: null,
      token: "short",
    });

    const futureForward = parseTelegramUpdate({
      update_id: 43,
      message: {
        message_id: 10,
        chat: { id: 50001, type: "private" },
        from: { id: 50001, is_bot: false },
        forward_origin: {
          type: "future_story_origin",
          story_id: 99,
        },
        text: "Forwarded future passage",
      },
    });
    expect(futureForward.kind).toBe("capture_text");
    if (futureForward.kind === "capture_text") {
      expect(futureForward.attribution).toBe("Forwarded via Telegram");
      expect(futureForward.text).toBe("Forwarded future passage");
    }
  });
});
