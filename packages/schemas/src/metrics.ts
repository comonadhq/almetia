import { z } from "zod";

const IsoDatetimeSchema = z.iso.datetime({ offset: true });

export const DEFAULT_DAILY_RECALL_LIMIT = 15 as const;
export const MAX_EMAIL_ALLOWLIST_RULES = 100 as const;
export const DEFAULT_DIGEST_LOCAL_SEND_HOUR = 8 as const;
export const DEFAULT_DIGEST_WEEKLY_DAY = 1 as const;
export const DEFAULT_DIGEST_MAX_ITEMS = 5 as const;
export const MIN_DIGEST_ITEMS = 3 as const;
export const MAX_DIGEST_ITEMS = 15 as const;
export const DEFAULT_DIGEST_TIMEZONE = "UTC" as const;

const IANA_TIMEZONE_SHAPE_RE =
  /^[A-Za-z_][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const DIGEST_DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface LocalScheduleSlot {
  readonly digestDate: string;
  readonly localHour: number;
  readonly localDayOfWeek: number;
}

export function isValidIanaTimeZone(value: string): boolean {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 100 ||
    !IANA_TIMEZONE_SHAPE_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function resolveLocalScheduleSlot(
  now: Date,
  timezone: string,
): LocalScheduleSlot {
  const safeTz = isValidIanaTimeZone(timezone) ? timezone.trim() : "UTC";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);

  let year = "1970";
  let month = "01";
  let day = "01";
  let localHour = 0;
  let localDayOfWeek = 0;

  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") {
      const parsed = Number.parseInt(part.value, 10);
      localHour = Number.isFinite(parsed) ? parsed % 24 : 0;
    } else if (part.type === "weekday") {
      localDayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
    }
  }

  return {
    digestDate: `${year}-${month}-${day}`,
    localHour,
    localDayOfWeek,
  };
}

export const IanaTimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(isValidIanaTimeZone, "Timezone must be a valid IANA timezone");

export const DigestCadenceSchema = z.enum(["daily", "weekly"]);
export type DigestCadence = z.infer<typeof DigestCadenceSchema>;

export const DigestChannelSchema = z.enum(["email", "telegram"]);
export type DigestChannel = z.infer<typeof DigestChannelSchema>;

export const DigestDeliveryStatusSchema = z.enum(["sending", "sent", "failed"]);
export type DigestDeliveryStatus = z.infer<typeof DigestDeliveryStatusSchema>;

export const DigestDateSchema = z
  .string()
  .regex(DIGEST_DATE_RE, "Digest date must use YYYY-MM-DD format");
export type DigestDate = z.infer<typeof DigestDateSchema>;

export const DigestChannelsSchema = z.strictObject({
  email: z.boolean().default(true),
  telegram: z.boolean().default(false),
});
export type DigestChannels = z.infer<typeof DigestChannelsSchema>;

export const DigestSettingsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  cadence: DigestCadenceSchema.default("daily"),
  localSendHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .default(DEFAULT_DIGEST_LOCAL_SEND_HOUR),
  weeklyDay: z.number().int().min(0).max(6).default(DEFAULT_DIGEST_WEEKLY_DAY),
  timezone: IanaTimeZoneSchema.default(DEFAULT_DIGEST_TIMEZONE),
  maxItems: z
    .number()
    .int()
    .min(MIN_DIGEST_ITEMS)
    .max(MAX_DIGEST_ITEMS)
    .default(DEFAULT_DIGEST_MAX_ITEMS),
  projectId: z.uuid().nullable().default(null),
  channels: DigestChannelsSchema.default({ email: true, telegram: false }),
});
export type DigestSettings = z.infer<typeof DigestSettingsSchema>;

export const DEFAULT_DIGEST_SETTINGS: DigestSettings = {
  enabled: false,
  cadence: "daily",
  localSendHour: DEFAULT_DIGEST_LOCAL_SEND_HOUR,
  weeklyDay: DEFAULT_DIGEST_WEEKLY_DAY,
  timezone: DEFAULT_DIGEST_TIMEZONE,
  maxItems: DEFAULT_DIGEST_MAX_ITEMS,
  projectId: null,
  channels: {
    email: true,
    telegram: false,
  },
};

export const DigestSettingsUpdateInputSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    cadence: DigestCadenceSchema.optional(),
    localSendHour: z.number().int().min(0).max(23).optional(),
    weeklyDay: z.number().int().min(0).max(6).optional(),
    timezone: IanaTimeZoneSchema.optional(),
    maxItems: z
      .number()
      .int()
      .min(MIN_DIGEST_ITEMS)
      .max(MAX_DIGEST_ITEMS)
      .optional(),
    projectId: z.uuid().nullable().optional(),
    channels: z
      .strictObject({
        email: z.boolean().optional(),
        telegram: z.boolean().optional(),
      })
      .optional(),
  })
  .refine(
    (input) =>
      input.enabled !== undefined ||
      input.cadence !== undefined ||
      input.localSendHour !== undefined ||
      input.weeklyDay !== undefined ||
      input.timezone !== undefined ||
      input.maxItems !== undefined ||
      input.projectId !== undefined ||
      (input.channels !== undefined &&
        (input.channels.email !== undefined ||
          input.channels.telegram !== undefined)),
    { message: "Provide at least one digest setting to update" },
  );
export type DigestSettingsUpdateInput = z.infer<
  typeof DigestSettingsUpdateInputSchema
>;

export const DigestPreviewInputSchema = z.strictObject({
  date: DigestDateSchema.optional(),
  maxItems: z.coerce
    .number()
    .int()
    .min(MIN_DIGEST_ITEMS)
    .max(MAX_DIGEST_ITEMS)
    .optional(),
  projectId: z.uuid().nullable().optional(),
});
export type DigestPreviewInput = z.infer<typeof DigestPreviewInputSchema>;

export const DigestPreviewItemSchema = z.strictObject({
  subjectKey: z.string().min(1),
  kind: z.enum(["highlight", "note"]),
  id: z.uuid(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  text: z.string().min(1),
  note: z.string().nullable(),
  documentId: z.uuid().nullable(),
  openUrl: z.string().min(1),
});
export type DigestPreviewItem = z.infer<typeof DigestPreviewItemSchema>;

export const DigestPreviewResultSchema = z.strictObject({
  digestDate: DigestDateSchema,
  cadence: DigestCadenceSchema,
  timezone: z.string().min(1),
  projectId: z.uuid().nullable(),
  subject: z.string().min(1),
  items: z.array(DigestPreviewItemSchema),
  html: z.string(),
  plainText: z.string(),
  telegramText: z.string(),
});
export type DigestPreviewResult = z.infer<typeof DigestPreviewResultSchema>;

export const DigestSendTestInputSchema = z.strictObject({
  channel: DigestChannelSchema.default("email"),
  date: DigestDateSchema.optional(),
  maxItems: z
    .number()
    .int()
    .min(MIN_DIGEST_ITEMS)
    .max(MAX_DIGEST_ITEMS)
    .optional(),
  projectId: z.uuid().nullable().optional(),
});
export type DigestSendTestInput = z.infer<typeof DigestSendTestInputSchema>;

export const DigestSendTestResultSchema = z.strictObject({
  status: z.enum(["sent", "skipped"]),
  channel: DigestChannelSchema,
  digestDate: DigestDateSchema,
  itemCount: z.number().int().nonnegative(),
  providerMessageId: z.string().nullable(),
  reason: z.string().nullable(),
});
export type DigestSendTestResult = z.infer<typeof DigestSendTestResultSchema>;

const EXACT_EMAIL_ALLOWLIST_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DOMAIN_EMAIL_ALLOWLIST_RE =
  /^@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isValidEmailAllowlistRule(value: string): boolean {
  if (value.length === 0 || value.length > 254) return false;
  if (value.startsWith("@")) {
    return DOMAIN_EMAIL_ALLOWLIST_RE.test(value);
  }
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex > 64) return false;
  const local = value.slice(0, atIndex);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return false;
  }
  return EXACT_EMAIL_ALLOWLIST_RE.test(value);
}

export const EmailAllowlistRuleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .refine(
    isValidEmailAllowlistRule,
    "Allowlist entry must be a valid email address or @domain.tld rule",
  );
export type EmailAllowlistRule = z.infer<typeof EmailAllowlistRuleSchema>;

export const OnboardingCompletedStepsSchema = z.strictObject({
  firstCapture: z.boolean(),
  firstHighlight: z.boolean(),
  firstReview: z.boolean(),
  firstExport: z.boolean(),
});
export type OnboardingCompletedSteps = z.infer<
  typeof OnboardingCompletedStepsSchema
>;

export const OnboardingChecklistStateSchema = z.strictObject({
  dismissed: z.boolean(),
  dismissedAt: IsoDatetimeSchema.nullable(),
  completedSteps: OnboardingCompletedStepsSchema,
});
export type OnboardingChecklistState = z.infer<
  typeof OnboardingChecklistStateSchema
>;

export const SpaceSettingsSchema = z.strictObject({
  onboardingDismissed: z.boolean(),
  onboardingDismissedAt: IsoDatetimeSchema.nullable(),
  dailyRecallLimit: z.number().int().min(1).max(100),
  timezone: z.string().nullable(),
  emailAllowlist: z
    .array(EmailAllowlistRuleSchema)
    .max(MAX_EMAIL_ALLOWLIST_RULES)
    .default([]),
  digest: DigestSettingsSchema.default(DEFAULT_DIGEST_SETTINGS),
});
export type SpaceSettings = z.infer<typeof SpaceSettingsSchema>;

export const SpaceSettingsUpdateInputSchema = z
  .strictObject({
    onboardingDismissed: z.boolean().optional(),
    onboardingDismissedAt: IsoDatetimeSchema.nullable().optional(),
    dailyRecallLimit: z.number().int().min(1).max(100).optional(),
    timezone: z.string().trim().min(1).max(100).nullable().optional(),
    emailAllowlist: z
      .array(EmailAllowlistRuleSchema)
      .max(MAX_EMAIL_ALLOWLIST_RULES)
      .optional(),
    digest: DigestSettingsUpdateInputSchema.optional(),
  })
  .refine(
    (input) =>
      input.onboardingDismissed !== undefined ||
      input.onboardingDismissedAt !== undefined ||
      input.dailyRecallLimit !== undefined ||
      input.timezone !== undefined ||
      input.emailAllowlist !== undefined ||
      input.digest !== undefined,
    { message: "Provide at least one setting to update" },
  );
export type SpaceSettingsUpdateInput = z.infer<
  typeof SpaceSettingsUpdateInputSchema
>;

export const WeeklyLoopInputSchema = z.strictObject({
  windowDays: z.coerce.number().int().min(1).max(28).default(7),
  asOf: IsoDatetimeSchema.optional(),
});
export type WeeklyLoopInput = z.infer<typeof WeeklyLoopInputSchema>;

export const WeeklyLoopMetricsSchema = z.strictObject({
  windowDays: z.number().int().min(1).max(28),
  windowStart: IsoDatetimeSchema,
  windowEnd: IsoDatetimeSchema,
  captureOrReadCount: z.number().int().nonnegative(),
  captureEventCount: z.number().int().nonnegative(),
  documentsReadCount: z.number().int().nonnegative(),
  highlightCount: z.number().int().nonnegative(),
  recallOrReflectCount: z.number().int().nonnegative(),
  hasCaptureOrRead: z.boolean(),
  hasHighlight: z.boolean(),
  hasRecallOrReflect: z.boolean(),
  loopCompleted: z.boolean(),
  onboarding: OnboardingChecklistStateSchema,
});
export type WeeklyLoopMetrics = z.infer<typeof WeeklyLoopMetricsSchema>;

export interface WeeklyLoopCounts {
  readonly captureEventCount: number;
  readonly documentsReadCount: number;
  readonly highlightCount: number;
  readonly recallOrReflectCount: number;
}

export function evaluateWeeklyLoop(counts: WeeklyLoopCounts): {
  readonly captureOrReadCount: number;
  readonly hasCaptureOrRead: boolean;
  readonly hasHighlight: boolean;
  readonly hasRecallOrReflect: boolean;
  readonly loopCompleted: boolean;
} {
  const captureOrReadCount =
    counts.captureEventCount + counts.documentsReadCount;
  const hasCaptureOrRead = captureOrReadCount > 0;
  const hasHighlight = counts.highlightCount > 0;
  const hasRecallOrReflect = counts.recallOrReflectCount > 0;
  return {
    captureOrReadCount,
    hasCaptureOrRead,
    hasHighlight,
    hasRecallOrReflect,
    loopCompleted: hasCaptureOrRead && hasHighlight && hasRecallOrReflect,
  };
}

const RawObjectSchema = z.record(z.string(), z.unknown());

export function parseDigestSettings(
  raw: unknown,
  fallbackTimezone?: string | null,
): DigestSettings {
  const parsedObj = RawObjectSchema.safeParse(raw);
  const obj = parsedObj.success ? parsedObj.data : {};

  const enabled =
    typeof obj.enabled === "boolean"
      ? obj.enabled
      : DEFAULT_DIGEST_SETTINGS.enabled;
  const cadenceParsed = DigestCadenceSchema.safeParse(obj.cadence);
  const cadence = cadenceParsed.success
    ? cadenceParsed.data
    : DEFAULT_DIGEST_SETTINGS.cadence;
  const localSendHour =
    typeof obj.localSendHour === "number" &&
    Number.isInteger(obj.localSendHour) &&
    obj.localSendHour >= 0 &&
    obj.localSendHour <= 23
      ? obj.localSendHour
      : DEFAULT_DIGEST_SETTINGS.localSendHour;
  const weeklyDay =
    typeof obj.weeklyDay === "number" &&
    Number.isInteger(obj.weeklyDay) &&
    obj.weeklyDay >= 0 &&
    obj.weeklyDay <= 6
      ? obj.weeklyDay
      : DEFAULT_DIGEST_SETTINGS.weeklyDay;
  const tzParsed = IanaTimeZoneSchema.safeParse(obj.timezone);
  const fallbackTzParsed = IanaTimeZoneSchema.safeParse(fallbackTimezone);
  const timezone = tzParsed.success
    ? tzParsed.data
    : fallbackTzParsed.success
      ? fallbackTzParsed.data
      : DEFAULT_DIGEST_SETTINGS.timezone;
  const maxItems =
    typeof obj.maxItems === "number" &&
    Number.isInteger(obj.maxItems) &&
    obj.maxItems >= MIN_DIGEST_ITEMS &&
    obj.maxItems <= MAX_DIGEST_ITEMS
      ? obj.maxItems
      : DEFAULT_DIGEST_SETTINGS.maxItems;
  const projectParsed = z.uuid().safeParse(obj.projectId);
  const projectId = projectParsed.success ? projectParsed.data : null;

  const rawChannels = RawObjectSchema.safeParse(obj.channels);
  const chObj = rawChannels.success ? rawChannels.data : {};
  const email =
    typeof chObj.email === "boolean"
      ? chObj.email
      : DEFAULT_DIGEST_SETTINGS.channels.email;
  const telegram =
    typeof chObj.telegram === "boolean"
      ? chObj.telegram
      : DEFAULT_DIGEST_SETTINGS.channels.telegram;

  return {
    enabled,
    cadence,
    localSendHour,
    weeklyDay,
    timezone,
    maxItems,
    projectId,
    channels: { email, telegram },
  };
}

export function parseSpaceSettings(raw: unknown): SpaceSettings {
  const parsedObj = RawObjectSchema.safeParse(raw);
  const obj = parsedObj.success ? parsedObj.data : {};
  const onboardingDismissed =
    typeof obj.onboardingDismissed === "boolean"
      ? obj.onboardingDismissed
      : false;
  const parsedDismissedAt = IsoDatetimeSchema.safeParse(
    obj.onboardingDismissedAt,
  );
  const onboardingDismissedAt = parsedDismissedAt.success
    ? parsedDismissedAt.data
    : null;
  const rawLimit = obj.dailyRecallLimit;
  const dailyRecallLimit =
    typeof rawLimit === "number" &&
    Number.isInteger(rawLimit) &&
    rawLimit >= 1 &&
    rawLimit <= 100
      ? rawLimit
      : DEFAULT_DAILY_RECALL_LIMIT;
  const timezone =
    typeof obj.timezone === "string" && obj.timezone.trim().length > 0
      ? obj.timezone.trim()
      : null;
  const emailAllowlist: EmailAllowlistRule[] = [];
  if (Array.isArray(obj.emailAllowlist)) {
    const seenRules = new Set<string>();
    for (const item of obj.emailAllowlist) {
      if (emailAllowlist.length >= MAX_EMAIL_ALLOWLIST_RULES) break;
      const checked = EmailAllowlistRuleSchema.safeParse(item);
      if (checked.success && !seenRules.has(checked.data)) {
        seenRules.add(checked.data);
        emailAllowlist.push(checked.data);
      }
    }
  }
  const digest = parseDigestSettings(obj.digest, timezone);

  return {
    onboardingDismissed,
    onboardingDismissedAt,
    dailyRecallLimit,
    timezone,
    emailAllowlist,
    digest,
  };
}
