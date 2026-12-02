import { z } from "zod";

const IsoDatetimeSchema = z.iso.datetime({ offset: true });

export const DEFAULT_DAILY_RECALL_LIMIT = 15 as const;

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
});
export type SpaceSettings = z.infer<typeof SpaceSettingsSchema>;

export const SpaceSettingsUpdateInputSchema = z
  .strictObject({
    onboardingDismissed: z.boolean().optional(),
    onboardingDismissedAt: IsoDatetimeSchema.nullable().optional(),
    dailyRecallLimit: z.number().int().min(1).max(100).optional(),
    timezone: z.string().trim().min(1).max(100).nullable().optional(),
  })
  .refine(
    (input) =>
      input.onboardingDismissed !== undefined ||
      input.onboardingDismissedAt !== undefined ||
      input.dailyRecallLimit !== undefined ||
      input.timezone !== undefined,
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

  return {
    onboardingDismissed,
    onboardingDismissedAt,
    dailyRecallLimit,
    timezone,
  };
}
