import { z } from "zod";

const IsoDatetimeSchema = z.iso.datetime({ offset: true });

export const DEFAULT_DAILY_RECALL_LIMIT = 15 as const;
export const MAX_EMAIL_ALLOWLIST_RULES = 100 as const;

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
  })
  .refine(
    (input) =>
      input.onboardingDismissed !== undefined ||
      input.onboardingDismissedAt !== undefined ||
      input.dailyRecallLimit !== undefined ||
      input.timezone !== undefined ||
      input.emailAllowlist !== undefined,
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

  return {
    onboardingDismissed,
    onboardingDismissedAt,
    dailyRecallLimit,
    timezone,
    emailAllowlist,
  };
}
