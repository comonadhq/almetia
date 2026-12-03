import { ProjectEmailAliasSchema } from "@almetia/schemas";
import { z } from "zod";

export const MAX_TELEGRAM_CAPTURE_URLS = 5 as const;
export const MAX_TELEGRAM_PASSAGE_CHARS = 20_000 as const;

const TelegramUserSchema = z.object({
  id: z.number().int().optional(),
  is_bot: z.boolean().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

const TelegramChatSchema = z.object({
  id: z.number().int().safe(),
  type: z.string().min(1),
  title: z.string().optional(),
  username: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
});

const TelegramEntitySchema = z.object({
  type: z.string().min(1),
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive(),
  url: z.string().optional(),
});

const KnownTelegramForwardOriginSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user"),
    sender_user: TelegramUserSchema,
  }),
  z.object({
    type: z.literal("hidden_user"),
    sender_user_name: z.string(),
  }),
  z.object({
    type: z.literal("chat"),
    sender_chat: TelegramChatSchema,
    author_signature: z.string().optional(),
  }),
  z.object({
    type: z.literal("channel"),
    chat: TelegramChatSchema,
    author_signature: z.string().optional(),
  }),
]);

const TelegramForwardOriginSchema = z.union([
  KnownTelegramForwardOriginSchema,
  z.object({ type: z.string().min(1) }),
]);

const TelegramMessageSchema = z.object({
  message_id: z.number().int().nonnegative(),
  date: z.number().int().nonnegative().optional(),
  chat: TelegramChatSchema,
  from: TelegramUserSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z.array(TelegramEntitySchema).optional(),
  caption_entities: z.array(TelegramEntitySchema).optional(),
  forward_origin: TelegramForwardOriginSchema.optional(),
  forward_from: TelegramUserSchema.optional(),
  forward_sender_name: z.string().optional(),
  forward_from_chat: TelegramChatSchema.optional(),
  forward_signature: z.string().optional(),
});

export const TelegramRawUpdateSchema = z.object({
  update_id: z.number().int().nonnegative().safe(),
  message: TelegramMessageSchema.optional(),
});
export type TelegramRawUpdate = z.infer<typeof TelegramRawUpdateSchema>;

export type TelegramIgnoreReason =
  | "invalid_update"
  | "no_message"
  | "non_private_chat"
  | "bot_message"
  | "unsupported_content";

export type TelegramParsedAction =
  | {
      readonly kind: "ignored";
      readonly updateId: number | null;
      readonly reason: TelegramIgnoreReason;
    }
  | {
      readonly kind: "help";
      readonly updateId: number;
      readonly chatId: number;
    }
  | {
      readonly kind: "link_token";
      readonly updateId: number;
      readonly chatId: number;
      readonly username: string | null;
      readonly firstName: string | null;
      readonly token: string;
    }
  | {
      readonly kind: "capture_urls";
      readonly updateId: number;
      readonly chatId: number;
      readonly messageId: number;
      readonly username: string | null;
      readonly firstName: string | null;
      readonly urls: readonly string[];
      readonly projectAlias: string | null;
      readonly attribution: string | null;
      readonly sentAtIso: string | null;
    }
  | {
      readonly kind: "capture_text";
      readonly updateId: number;
      readonly chatId: number;
      readonly messageId: number;
      readonly username: string | null;
      readonly firstName: string | null;
      readonly text: string;
      readonly projectAlias: string | null;
      readonly attribution: string | null;
      readonly sentAtIso: string | null;
    };

function normalizeOptionalName(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.slice(0, 128) : null;
}

function formatUserDisplayName(
  user: z.infer<typeof TelegramUserSchema> | undefined,
): string | null {
  if (!user) return null;
  const full = [user.first_name?.trim(), user.last_name?.trim()]
    .filter((part): part is string => Boolean(part && part.length > 0))
    .join(" ");
  if (full.length > 0) return full.slice(0, 128);
  const uname = normalizeOptionalName(user.username);
  return uname !== null ? `@${uname}` : null;
}

function extractForwardAttribution(
  message: z.infer<typeof TelegramMessageSchema>,
): string | null {
  const rawOrigin = message.forward_origin;
  if (rawOrigin !== undefined) {
    const known = KnownTelegramForwardOriginSchema.safeParse(rawOrigin);
    if (known.success) {
      const origin = known.data;
      switch (origin.type) {
        case "user": {
          const display = formatUserDisplayName(origin.sender_user);
          return display !== null
            ? `Forwarded from ${display} (Telegram)`
            : null;
        }
        case "hidden_user": {
          const name = normalizeOptionalName(origin.sender_user_name);
          return name !== null ? `Forwarded from ${name} (Telegram)` : null;
        }
        case "chat": {
          const title =
            normalizeOptionalName(origin.sender_chat.title) ??
            normalizeOptionalName(origin.sender_chat.username);
          const sig = normalizeOptionalName(origin.author_signature);
          if (title !== null && sig !== null) {
            return `Forwarded from ${title} — ${sig} (Telegram)`;
          }
          return title !== null ? `Forwarded from ${title} (Telegram)` : null;
        }
        case "channel": {
          const title =
            normalizeOptionalName(origin.chat.title) ??
            normalizeOptionalName(origin.chat.username);
          const sig = normalizeOptionalName(origin.author_signature);
          if (title !== null && sig !== null) {
            return `Forwarded from ${title} — ${sig} (Telegram)`;
          }
          return title !== null ? `Forwarded from ${title} (Telegram)` : null;
        }
        default: {
          const _exhaustive: never = origin;
          return _exhaustive;
        }
      }
    }
    return "Forwarded via Telegram";
  }

  const legacyUser = formatUserDisplayName(message.forward_from);
  if (legacyUser !== null) {
    return `Forwarded from ${legacyUser} (Telegram)`;
  }
  const legacyHidden = normalizeOptionalName(message.forward_sender_name);
  if (legacyHidden !== null) {
    return `Forwarded from ${legacyHidden} (Telegram)`;
  }
  const legacyChat =
    normalizeOptionalName(message.forward_from_chat?.title) ??
    normalizeOptionalName(message.forward_from_chat?.username);
  if (legacyChat !== null) {
    const sig = normalizeOptionalName(message.forward_signature);
    return sig !== null
      ? `Forwarded from ${legacyChat} — ${sig} (Telegram)`
      : `Forwarded from ${legacyChat} (Telegram)`;
  }
  return null;
}

function isForwardedMessage(
  message: z.infer<typeof TelegramMessageSchema>,
): boolean {
  return (
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_sender_name !== undefined ||
    message.forward_from_chat !== undefined
  );
}

function normalizeHttpUrl(
  rawCandidate: string,
  allowBareHost: boolean,
): string | null {
  let cleaned = rawCandidate.trim();
  while (cleaned.length > 0 && /[.,;:!?'"]$/.test(cleaned)) {
    cleaned = cleaned.slice(0, -1);
  }
  while (cleaned.endsWith(")")) {
    const opens = (cleaned.match(/\(/g) ?? []).length;
    const closes = (cleaned.match(/\)/g) ?? []).length;
    if (closes > opens) {
      cleaned = cleaned.slice(0, -1);
    } else {
      break;
    }
  }
  if (cleaned.length === 0) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned);
  const candidate =
    !hasScheme && allowBareHost ? `https://${cleaned}` : cleaned;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.hostname.length === 0 || !parsed.hostname.includes(".")) {
    return null;
  }
  return parsed.toString();
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

function extractUrlsAndSpans(
  rawText: string,
  entities: readonly z.infer<typeof TelegramEntitySchema>[],
): { readonly urls: readonly string[]; readonly spans: readonly TextSpan[] } {
  const urls: string[] = [];
  const seen = new Set<string>();
  const spans: TextSpan[] = [];

  const addUrl = (url: string | null) => {
    if (url === null || seen.has(url)) return;
    if (urls.length >= MAX_TELEGRAM_CAPTURE_URLS) return;
    seen.add(url);
    urls.push(url);
  };

  for (const entity of entities) {
    if (entity.type === "url") {
      const end = Math.min(rawText.length, entity.offset + entity.length);
      if (entity.offset < end) {
        const rawSlice = rawText.slice(entity.offset, end);
        spans.push({ start: entity.offset, end });
        addUrl(normalizeHttpUrl(rawSlice, true));
      }
    } else if (entity.type === "text_link" && entity.url !== undefined) {
      addUrl(normalizeHttpUrl(entity.url, false));
    }
  }

  const rawUrlRe = /https?:\/\/[^\s<>[\]{}"']+/gi;
  let match = rawUrlRe.exec(rawText);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    spans.push({ start, end });
    addUrl(normalizeHttpUrl(match[0], false));
    match = rawUrlRe.exec(rawText);
  }

  return { urls, spans };
}

function stripSpans(rawText: string, spans: readonly TextSpan[]): string {
  if (spans.length === 0) return rawText;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.start > cursor) {
      parts.push(rawText.slice(cursor, span.start));
    }
    if (span.end > cursor) {
      parts.push(" ");
      cursor = span.end;
    }
  }
  if (cursor < rawText.length) {
    parts.push(rawText.slice(cursor));
  }
  return parts.join("");
}

function extractProjectAliasAndStripTag(textWithoutUrls: string): {
  readonly projectAlias: string | null;
  readonly strippedText: string;
} {
  const tagRe = /(^|[\s(])#([a-zA-Z0-9][a-zA-Z0-9-]{0,31})(?=$|[\s.,;:!?)])/g;
  let projectAlias: string | null = null;
  let matchSpan: { readonly start: number; readonly end: number } | null = null;

  let match = tagRe.exec(textWithoutUrls);
  while (match !== null) {
    const prefix = match[1] ?? "";
    const rawCandidate = (match[2] ?? "").toLowerCase();
    const parsed = ProjectEmailAliasSchema.safeParse(rawCandidate);
    if (parsed.success) {
      projectAlias = parsed.data;
      matchSpan = {
        start: match.index + prefix.length,
        end: match.index + match[0].length,
      };
      break;
    }
    match = tagRe.exec(textWithoutUrls);
  }

  if (matchSpan === null) {
    return { projectAlias: null, strippedText: textWithoutUrls.trim() };
  }

  const before = textWithoutUrls.slice(0, matchSpan.start);
  const after = textWithoutUrls.slice(matchSpan.end);
  const strippedText = `${before}${after}`
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .trim();
  return { projectAlias, strippedText };
}

/** Parses a raw Telegram Bot API update into a typed private-chat action. */
export function parseTelegramUpdate(rawUpdate: unknown): TelegramParsedAction {
  const parsed = TelegramRawUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) {
    return {
      kind: "ignored",
      updateId: null,
      reason: "invalid_update",
    };
  }

  const { update_id: updateId, message } = parsed.data;
  if (message === undefined) {
    return {
      kind: "ignored",
      updateId,
      reason: "no_message",
    };
  }

  if (message.chat.type !== "private" || message.chat.id <= 0) {
    return {
      kind: "ignored",
      updateId,
      reason: "non_private_chat",
    };
  }

  if (message.from?.is_bot === true) {
    return {
      kind: "ignored",
      updateId,
      reason: "bot_message",
    };
  }

  const chatId = message.chat.id;
  const username =
    normalizeOptionalName(message.from?.username) ??
    normalizeOptionalName(message.chat.username);
  const firstName =
    normalizeOptionalName(message.from?.first_name) ??
    normalizeOptionalName(message.chat.first_name);
  const sentAtIso =
    message.date !== undefined
      ? new Date(message.date * 1000).toISOString()
      : null;

  const forwarded = isForwardedMessage(message);
  if (!forwarded && message.text !== undefined) {
    const trimmedCommand = message.text.trim();
    if (/^\/help(?:@[A-Za-z0-9_]+)?(?:\s+.*)?$/s.test(trimmedCommand)) {
      return {
        kind: "help",
        updateId,
        chatId,
      };
    }
    const startMatch = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/s.exec(
      trimmedCommand,
    );
    if (startMatch !== null) {
      const arg = (startMatch[1] ?? "").trim();
      if (arg.length === 0) {
        return {
          kind: "help",
          updateId,
          chatId,
        };
      }
      return {
        kind: "link_token",
        updateId,
        chatId,
        username,
        firstName,
        token: arg.slice(0, 128),
      };
    }
  }

  const rawText = message.text ?? message.caption ?? "";
  if (rawText.trim().length === 0) {
    return {
      kind: "ignored",
      updateId,
      reason: "unsupported_content",
    };
  }

  const activeEntities =
    message.text !== undefined
      ? (message.entities ?? [])
      : (message.caption_entities ?? []);

  const { urls, spans } = extractUrlsAndSpans(rawText, activeEntities);
  const textWithoutUrls = stripSpans(rawText, spans);
  const { projectAlias, strippedText } =
    extractProjectAliasAndStripTag(textWithoutUrls);
  const attribution = extractForwardAttribution(message);

  if (urls.length > 0) {
    return {
      kind: "capture_urls",
      updateId,
      chatId,
      messageId: message.message_id,
      username,
      firstName,
      urls,
      projectAlias,
      attribution,
      sentAtIso,
    };
  }

  const passageText = strippedText.slice(0, MAX_TELEGRAM_PASSAGE_CHARS).trim();
  if (passageText.length === 0) {
    return {
      kind: "ignored",
      updateId,
      reason: "unsupported_content",
    };
  }

  return {
    kind: "capture_text",
    updateId,
    chatId,
    messageId: message.message_id,
    username,
    firstName,
    text: passageText,
    projectAlias,
    attribution,
    sentAtIso,
  };
}
