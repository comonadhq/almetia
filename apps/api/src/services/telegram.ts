import { createHash, randomBytes } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import { logError } from "@almetia/logger";
import {
  isSpaceEntitled,
  type SpacePlan,
  SpacePlanSchema,
  TELEGRAM_LINK_TOKEN_TTL_SECONDS,
  type TelegramCreateLinkTokenResult,
  type TelegramStatus,
  type TelegramUnlinkResult,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";

export type SendTelegramReplyFn = (input: {
  readonly chatId: number;
  readonly text: string;
}) => Promise<void>;

export interface TelegramDeps {
  readonly botToken?: string | undefined;
  readonly botUsername?: string | undefined;
  readonly webhookSecret?: string | undefined;
  readonly sendReply?: SendTelegramReplyFn | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface LinkedTelegramSpace {
  readonly spaceId: string;
  readonly ownerId: string;
  readonly plan: SpacePlan;
  readonly trialEndsAt: Date | null;
  readonly telegramUsername: string | null;
  readonly telegramFirstName: string | null;
}

export type ClaimTelegramLinkTokenOutcome =
  | {
      readonly kind: "linked";
      readonly spaceId: string;
      readonly chatId: number;
    }
  | { readonly kind: "invalid_token" }
  | { readonly kind: "already_used" }
  | { readonly kind: "expired" }
  | { readonly kind: "space_lapsed" }
  | { readonly kind: "chat_already_linked" };

const BOT_USERNAME_RE = /^[A-Za-z0-9_]{3,64}$/;
const TELEGRAM_SEND_TIMEOUT_MS = 5_000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toNullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

function getPgErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const direct = Reflect.get(error, "code");
  if (typeof direct === "string") return direct;
  const cause = Reflect.get(error, "cause");
  if (typeof cause === "object" && cause !== null) {
    const nested = Reflect.get(cause, "code");
    if (typeof nested === "string") return nested;
  }
  return null;
}

export function resolveTelegramBotUsername(deps?: TelegramDeps): string | null {
  const raw = (deps?.botUsername ?? process.env.TELEGRAM_BOT_USERNAME ?? "")
    .trim()
    .replace(/^@+/, "");
  return BOT_USERNAME_RE.test(raw) ? raw : null;
}

export function resolveTelegramWebhookSecret(
  deps?: TelegramDeps,
): string | null {
  const raw = (
    deps?.webhookSecret ??
    process.env.TELEGRAM_WEBHOOK_SECRET ??
    ""
  ).trim();
  return raw.length > 0 ? raw : null;
}

export async function sendTelegramReplyBestEffort(
  deps: TelegramDeps | undefined,
  chatId: number,
  text: string,
): Promise<void> {
  try {
    if (deps?.sendReply !== undefined) {
      await deps.sendReply({ chatId, text });
      return;
    }
    const token = (
      deps?.botToken ??
      process.env.TELEGRAM_BOT_TOKEN ??
      ""
    ).trim();
    if (token.length === 0) return;

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      TELEGRAM_SEND_TIMEOUT_MS,
    );
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        logError("telegram.reply_http_error", {
          chatId,
          status: response.status,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    logError("telegram.reply_failed", {
      chatId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function getTelegramStatus(
  spaceDb: SpaceDb,
  spaceId: string,
  deps?: TelegramDeps,
): Promise<TelegramStatus> {
  const botUsername = resolveTelegramBotUsername(deps);
  const webhookSecret = resolveTelegramWebhookSecret(deps);
  const rows = await spaceDb.client<
    {
      telegram_username: string | null;
      telegram_first_name: string | null;
      linked_at: Date | string;
    }[]
  >`
    select telegram_username, telegram_first_name, linked_at
      from private.telegram_links
     where space_id = ${spaceId}::uuid
     limit 1
  `;
  const row = rows[0];
  return {
    botConfigured: botUsername !== null && webhookSecret !== null,
    botUsername,
    linked: row !== undefined,
    link:
      row !== undefined
        ? {
            telegramUsername: row.telegram_username,
            telegramFirstName: row.telegram_first_name,
            linkedAt: toIsoString(row.linked_at),
          }
        : null,
  };
}

export async function createTelegramLinkToken(
  spaceDb: SpaceDb,
  spaceId: string,
  deps?: TelegramDeps,
): Promise<TelegramCreateLinkTokenResult> {
  const botUsername = resolveTelegramBotUsername(deps);
  const webhookSecret = resolveTelegramWebhookSecret(deps);
  if (botUsername === null || webhookSecret === null) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "Telegram bot is not configured on this server",
    });
  }

  const nowMs = (deps?.nowMs ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(
    nowMs + TELEGRAM_LINK_TOKEN_TTL_SECONDS * 1_000,
  ).toISOString();
  const rawToken = randomBytes(24).toString("base64url");
  const tokenHash = sha256Hex(rawToken);

  await spaceDb.client.begin(async (sqlTx) => {
    await sqlTx`
      select pg_advisory_xact_lock(
        hashtextextended('telegram_link_space:' || ${spaceId}, 0)
      )
    `;
    await sqlTx`
      update private.telegram_link_tokens
         set consumed_at = ${nowIso}::timestamptz
       where space_id = ${spaceId}::uuid
         and consumed_at is null
    `;
    await sqlTx`
      insert into private.telegram_link_tokens (space_id, token_hash, expires_at, created_at)
      values (${spaceId}::uuid, ${tokenHash}, ${expiresAtIso}::timestamptz, ${nowIso}::timestamptz)
    `;
  });

  return {
    deepLinkUrl: `https://t.me/${botUsername}?start=${rawToken}`,
    botUsername,
    expiresAt: expiresAtIso,
  };
}

export async function unlinkTelegramSpace(
  spaceDb: SpaceDb,
  spaceId: string,
  deps?: TelegramDeps,
): Promise<TelegramUnlinkResult> {
  const nowIso = new Date((deps?.nowMs ?? Date.now)()).toISOString();
  const deletedCount = await spaceDb.client.begin(async (sqlTx) => {
    await sqlTx`
      select pg_advisory_xact_lock(
        hashtextextended('telegram_link_space:' || ${spaceId}, 0)
      )
    `;
    await sqlTx`
      update private.telegram_link_tokens
         set consumed_at = ${nowIso}::timestamptz
       where space_id = ${spaceId}::uuid
         and consumed_at is null
    `;
    const deleted = await sqlTx<{ id: string }[]>`
      delete from private.telegram_links
       where space_id = ${spaceId}::uuid
      returning id::text as id
    `;
    return deleted.length;
  });
  return { unlinked: deletedCount > 0 };
}

export async function claimTelegramLinkToken(
  spaceDb: SpaceDb,
  input: {
    readonly rawToken: string;
    readonly chatId: number;
    readonly username: string | null;
    readonly firstName: string | null;
  },
  deps?: TelegramDeps,
): Promise<ClaimTelegramLinkTokenOutcome> {
  const nowMs = (deps?.nowMs ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const tokenHash = sha256Hex(input.rawToken);

  try {
    return await spaceDb.client.begin(async (sqlTx) => {
      const lookupRows = await sqlTx<{ space_id: string }[]>`
        select space_id::text as space_id
          from private.telegram_link_tokens
         where token_hash = ${tokenHash}
         limit 1
      `;
      const lookup = lookupRows[0];
      if (lookup === undefined) {
        return { kind: "invalid_token" } as const;
      }

      await sqlTx`
        select pg_advisory_xact_lock(
          hashtextextended('telegram_link_space:' || ${lookup.space_id}, 0)
        )
      `;

      const tokenRows = await sqlTx<
        {
          id: string;
          space_id: string;
          expires_at: Date | string;
          consumed_at: Date | string | null;
          plan: string;
          trial_ends_at: Date | string | null;
        }[]
      >`
        select t.id::text as id,
               t.space_id::text as space_id,
               t.expires_at,
               t.consumed_at,
               s.plan,
               s.trial_ends_at
          from private.telegram_link_tokens t
          join public.spaces s on s.id = t.space_id
         where t.token_hash = ${tokenHash}
           for update of t
      `;
      const tokenRow = tokenRows[0];
      if (tokenRow === undefined) {
        return { kind: "invalid_token" } as const;
      }
      if (tokenRow.consumed_at !== null) {
        return { kind: "already_used" } as const;
      }
      const expiresAtMs = new Date(tokenRow.expires_at).getTime();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        return { kind: "expired" } as const;
      }
      const plan = SpacePlanSchema.parse(tokenRow.plan);
      const trialEndsAt = toNullableDate(tokenRow.trial_ends_at);
      if (!isSpaceEntitled({ plan, trialEndsAt }, nowMs)) {
        return { kind: "space_lapsed" } as const;
      }

      const existingChatRows = await sqlTx<{ space_id: string }[]>`
        select space_id::text as space_id
          from private.telegram_links
         where telegram_chat_id = ${input.chatId}::bigint
           for update
      `;
      const existingChat = existingChatRows[0];
      if (
        existingChat !== undefined &&
        existingChat.space_id !== tokenRow.space_id
      ) {
        return { kind: "chat_already_linked" } as const;
      }

      const consumed = await sqlTx<{ id: string }[]>`
        update private.telegram_link_tokens
           set consumed_at = ${nowIso}::timestamptz
         where id = ${tokenRow.id}::uuid
           and consumed_at is null
        returning id::text as id
      `;
      if (consumed.length === 0) {
        return { kind: "already_used" } as const;
      }

      await sqlTx`
        insert into private.telegram_links (
          space_id,
          telegram_chat_id,
          telegram_username,
          telegram_first_name,
          linked_at
        )
        values (
          ${tokenRow.space_id}::uuid,
          ${input.chatId}::bigint,
          ${input.username},
          ${input.firstName},
          ${nowIso}::timestamptz
        )
        on conflict (space_id) do update
          set telegram_chat_id = excluded.telegram_chat_id,
              telegram_username = excluded.telegram_username,
              telegram_first_name = excluded.telegram_first_name,
              linked_at = excluded.linked_at
      `;

      return {
        kind: "linked",
        spaceId: tokenRow.space_id,
        chatId: input.chatId,
      } as const;
    });
  } catch (err) {
    if (getPgErrorCode(err) === "23505") {
      return { kind: "chat_already_linked" };
    }
    throw err;
  }
}

export async function lookupLinkedSpaceByTelegramChat(
  spaceDb: SpaceDb,
  chatId: number,
): Promise<LinkedTelegramSpace | null> {
  const rows = await spaceDb.client<
    {
      space_id: string;
      owner_id: string;
      plan: string;
      trial_ends_at: Date | string | null;
      telegram_username: string | null;
      telegram_first_name: string | null;
    }[]
  >`
    select s.id::text as space_id,
           s.owner_id::text as owner_id,
           s.plan,
           s.trial_ends_at,
           l.telegram_username,
           l.telegram_first_name
      from private.telegram_links l
      join public.spaces s on s.id = l.space_id
     where l.telegram_chat_id = ${chatId}::bigint
     limit 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    spaceId: row.space_id,
    ownerId: row.owner_id,
    plan: SpacePlanSchema.parse(row.plan),
    trialEndsAt: toNullableDate(row.trial_ends_at),
    telegramUsername: row.telegram_username,
    telegramFirstName: row.telegram_first_name,
  };
}
