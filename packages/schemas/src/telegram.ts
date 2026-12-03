import { z } from "zod";
import { ProjectEmailAliasSchema } from "./projects";

export const TELEGRAM_LINK_TOKEN_TTL_SECONDS = 600 as const;

export const TelegramCaptureUrlsPayloadSchema = z.strictObject({
  kind: z.literal("telegram_urls"),
  updateId: z.number().int().nonnegative(),
  chatId: z.number().int().positive(),
  messageId: z.number().int().nonnegative(),
  urls: z.array(z.url()).min(1).max(10),
  projectAlias: ProjectEmailAliasSchema.nullable().default(null),
  attribution: z.string().max(256).nullable().default(null),
  sentAtIso: z.string().nullable().default(null),
});
export type TelegramCaptureUrlsPayload = z.infer<
  typeof TelegramCaptureUrlsPayloadSchema
>;

export const TelegramCaptureTextPayloadSchema = z.strictObject({
  kind: z.literal("telegram_text"),
  updateId: z.number().int().nonnegative(),
  chatId: z.number().int().positive(),
  messageId: z.number().int().nonnegative(),
  text: z.string().trim().min(1).max(20_000),
  projectAlias: ProjectEmailAliasSchema.nullable().default(null),
  attribution: z.string().max(256).nullable().default(null),
  username: z.string().max(128).nullable().default(null),
  firstName: z.string().max(128).nullable().default(null),
  sentAtIso: z.string().nullable().default(null),
});
export type TelegramCaptureTextPayload = z.infer<
  typeof TelegramCaptureTextPayloadSchema
>;

export const TelegramCapturePayloadSchema = z.discriminatedUnion("kind", [
  TelegramCaptureUrlsPayloadSchema,
  TelegramCaptureTextPayloadSchema,
]);
export type TelegramCapturePayload = z.infer<
  typeof TelegramCapturePayloadSchema
>;

export const TelegramLinkInfoSchema = z.strictObject({
  telegramUsername: z.string().min(1).nullable(),
  telegramFirstName: z.string().min(1).nullable(),
  linkedAt: z.iso.datetime(),
});
export type TelegramLinkInfo = z.infer<typeof TelegramLinkInfoSchema>;

export const TelegramStatusSchema = z.strictObject({
  botConfigured: z.boolean(),
  botUsername: z.string().min(1).nullable(),
  linked: z.boolean(),
  link: TelegramLinkInfoSchema.nullable(),
});
export type TelegramStatus = z.infer<typeof TelegramStatusSchema>;

export const TelegramCreateLinkTokenResultSchema = z.strictObject({
  deepLinkUrl: z.url(),
  botUsername: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type TelegramCreateLinkTokenResult = z.infer<
  typeof TelegramCreateLinkTokenResultSchema
>;

export const TelegramUnlinkResultSchema = z.strictObject({
  unlinked: z.boolean(),
});
export type TelegramUnlinkResult = z.infer<typeof TelegramUnlinkResultSchema>;
