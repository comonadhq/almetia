import {
  type AlmetiaDb,
  captureEvents,
  documents,
  highlights,
  reviewEvents,
  spaces,
} from "@almetia/db";
import {
  evaluateWeeklyLoop,
  parseSpaceSettings,
  type SpaceSettings,
  type SpaceSettingsUpdateInput,
  type WeeklyLoopInput,
  type WeeklyLoopMetrics,
} from "@almetia/schemas";
import { and, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";

const CountRowSchema = z.object({
  count: z.coerce.number().int().nonnegative(),
});

const UpdatedSettingsRowSchema = z.object({
  settings: z.unknown(),
});

function hasFirstExportRecorded(rawSettings: unknown): boolean {
  if (
    typeof rawSettings !== "object" ||
    rawSettings === null ||
    !("onboardingFirstExportAt" in rawSettings)
  ) {
    return false;
  }
  return typeof rawSettings.onboardingFirstExportAt === "string";
}

/** Computes D16 weekly loop progress and onboarding checklist state strictly from Space data. */
export async function getWeeklyLoopMetrics(
  tx: AlmetiaDb,
  spaceId: string,
  input: WeeklyLoopInput,
  nowMs: number = Date.now(),
): Promise<WeeklyLoopMetrics | null> {
  const [spaceRow] = await tx
    .select({ id: spaces.id, settings: spaces.settings })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);

  if (spaceRow === undefined) {
    return null;
  }

  const explicitAsOf = input.asOf;
  const hasExplicitAsOf = explicitAsOf !== undefined;
  const windowEnd =
    explicitAsOf !== undefined ? new Date(explicitAsOf) : new Date(nowMs);
  const windowStart = new Date(
    windowEnd.getTime() - input.windowDays * 86_400_000,
  );

  const [
    captureWindowRows,
    readWindowRows,
    highlightWindowRows,
    reviewWindowRows,
    anyCaptureRows,
    anyDocumentRows,
    anyHighlightRows,
    anyReviewRows,
  ] = await Promise.all([
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceId),
          ne(captureEvents.state, "discarded"),
          gte(captureEvents.createdAt, windowStart),
          ...(hasExplicitAsOf ? [lte(captureEvents.createdAt, windowEnd)] : []),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          isNull(documents.deletedAt),
          gte(documents.lastReadAt, windowStart),
          ...(hasExplicitAsOf ? [lte(documents.lastReadAt, windowEnd)] : []),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          isNull(highlights.deletedAt),
          gte(highlights.createdAt, windowStart),
          ...(hasExplicitAsOf ? [lte(highlights.createdAt, windowEnd)] : []),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, spaceId),
          inArray(reviewEvents.mode, ["recall", "reflect"]),
          gte(reviewEvents.reviewedAt, windowStart),
          ...(hasExplicitAsOf ? [lte(reviewEvents.reviewedAt, windowEnd)] : []),
        ),
      ),
    tx
      .select({ id: captureEvents.id })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceId),
          ne(captureEvents.state, "discarded"),
        ),
      )
      .limit(1),
    tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId), isNull(documents.deletedAt)))
      .limit(1),
    tx
      .select({ id: highlights.id })
      .from(highlights)
      .where(and(eq(highlights.spaceId, spaceId), isNull(highlights.deletedAt)))
      .limit(1),
    tx
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, spaceId),
          inArray(reviewEvents.mode, ["rediscover", "recall", "reflect"]),
        ),
      )
      .limit(1),
  ]);

  const captureEventCount = CountRowSchema.parse(
    captureWindowRows[0] ?? { count: 0 },
  ).count;
  const documentsReadCount = CountRowSchema.parse(
    readWindowRows[0] ?? { count: 0 },
  ).count;
  const highlightCount = CountRowSchema.parse(
    highlightWindowRows[0] ?? { count: 0 },
  ).count;
  const recallOrReflectCount = CountRowSchema.parse(
    reviewWindowRows[0] ?? { count: 0 },
  ).count;

  const evaluated = evaluateWeeklyLoop({
    captureEventCount,
    documentsReadCount,
    highlightCount,
    recallOrReflectCount,
  });
  const settings = parseSpaceSettings(spaceRow.settings);

  return {
    windowDays: input.windowDays,
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    captureOrReadCount: evaluated.captureOrReadCount,
    captureEventCount,
    documentsReadCount,
    highlightCount,
    recallOrReflectCount,
    hasCaptureOrRead: evaluated.hasCaptureOrRead,
    hasHighlight: evaluated.hasHighlight,
    hasRecallOrReflect: evaluated.hasRecallOrReflect,
    loopCompleted: evaluated.loopCompleted,
    onboarding: {
      dismissed: settings.onboardingDismissed,
      dismissedAt: settings.onboardingDismissedAt,
      completedSteps: {
        firstCapture: anyCaptureRows.length > 0 || anyDocumentRows.length > 0,
        firstHighlight: anyHighlightRows.length > 0,
        firstReview: anyReviewRows.length > 0,
        firstExport: hasFirstExportRecorded(spaceRow.settings),
      },
    },
  };
}

/** Atomically merges whitelisted keys into `spaces.settings` without clobbering concurrent updates. */
export async function updateSpaceSettings(
  tx: AlmetiaDb,
  spaceId: string,
  input: SpaceSettingsUpdateInput,
  nowMs: number = Date.now(),
): Promise<SpaceSettings | null> {
  const patch: Record<string, unknown> = {};

  if (input.onboardingDismissed !== undefined) {
    patch.onboardingDismissed = input.onboardingDismissed;
    if (input.onboardingDismissedAt === undefined) {
      patch.onboardingDismissedAt = input.onboardingDismissed
        ? new Date(nowMs).toISOString()
        : null;
    }
  }
  if (input.onboardingDismissedAt !== undefined) {
    patch.onboardingDismissedAt = input.onboardingDismissedAt;
  }
  if (input.dailyRecallLimit !== undefined) {
    patch.dailyRecallLimit = input.dailyRecallLimit;
  }
  if (input.timezone !== undefined) {
    patch.timezone = input.timezone;
  }
  if (input.emailAllowlist !== undefined) {
    patch.emailAllowlist = Array.from(new Set(input.emailAllowlist));
  }

  const rawUpdated = await tx.execute(sql`
    update public.spaces
    set settings = coalesce(settings, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
    where id = ${spaceId}
    returning settings
  `);
  const rows = z.array(UpdatedSettingsRowSchema).parse(Array.from(rawUpdated));
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return parseSpaceSettings(row.settings);
}

/** Stamps `onboardingFirstExportAt` once without disturbing sibling `spaces.settings` keys. */
export async function recordFirstExportOnboardingFlag(
  tx: AlmetiaDb,
  spaceId: string,
  exportedAtIso: string,
): Promise<void> {
  const patch = JSON.stringify({ onboardingFirstExportAt: exportedAtIso });
  await tx.execute(sql`
    update public.spaces
    set settings = coalesce(settings, '{}'::jsonb) || ${patch}::jsonb
    where id = ${spaceId}
      and not (coalesce(settings, '{}'::jsonb) ? 'onboardingFirstExportAt')
  `);
}
