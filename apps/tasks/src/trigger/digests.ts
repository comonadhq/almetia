import {
  type AlmetiaDb,
  bootSpaceDb,
  digestDeliveries,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  reviewEvents,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  buildDigestPlan,
  computeDigestExposureEventId,
  type DigestCandidate,
  isDigestDueAt,
  resolveLocalScheduleSlot,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "@almetia/domain-recall";
import {
  computeJobIdempotencyKey,
  dispatchJob,
  JOB_SCHEMAS,
  type JobTransport,
  selectTransport,
} from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import {
  type DigestChannel,
  DigestChannelSchema,
  fromSubjectColumns,
  isSpaceEntitled,
  type ItemSubject,
  parseSpaceSettings,
  resolveProjectHighlights,
  SpacePlanSchema,
} from "@almetia/schemas";
import { schedules, schemaTask, tasks } from "@trigger.dev/sdk/v3";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { z } from "zod";
import { almetiaDbQueue } from "./documents";

const DEFAULT_RESEND_FROM = "Almetia <digest@mail.almetia.com>";
const SEND_TIMEOUT_MS = 10_000;
export const STALE_SENDING_TIMEOUT_MS = 15 * 60 * 1000;
const RECLAIM_SAFETY_BUFFER_MS = 5_000;
const NON_RETRYABLE_DIGEST_ERRORS = new Set([
  "resend_not_configured",
  "telegram_not_configured",
]);
const HTTP_STATUS_PATTERN = /\bHTTP\s+(\d{3})\b/i;

export interface TaskSendDigestEmailInput {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly idempotencyKey: string;
}

export interface TaskSendDigestEmailResult {
  readonly messageId: string;
}

export type TaskSendDigestEmailFn = (
  input: TaskSendDigestEmailInput,
) => Promise<TaskSendDigestEmailResult>;

export interface TaskSendDigestTelegramInput {
  readonly chatId: number;
  readonly text: string;
}

export interface TaskSendDigestTelegramResult {
  readonly messageId: string;
}

export type TaskSendDigestTelegramFn = (
  input: TaskSendDigestTelegramInput,
) => Promise<TaskSendDigestTelegramResult>;

export interface DailyDigestPayload {
  readonly spaceId: string;
  readonly deliveryId?: string | undefined;
}

export interface DigestRecoveryScheduleInput {
  readonly spaceId: string;
  readonly deliveryId: string;
  readonly digestDate: string;
  readonly delayUntil: Date;
  readonly idempotencyKey: string;
}

export type ScheduleDigestRecoveryFn = (
  input: DigestRecoveryScheduleInput,
) => Promise<void>;

export interface DailyDigestDeps {
  readonly spaceDb: SpaceDb;
  readonly resendApiKey?: string | undefined;
  readonly resendFromEmail?: string | undefined;
  readonly telegramBotToken?: string | undefined;
  readonly appBaseUrl?: string | undefined;
  readonly sendEmail?: TaskSendDigestEmailFn | undefined;
  readonly sendTelegram?: TaskSendDigestTelegramFn | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly digestDateOverride?: string | undefined;
  readonly staleSendingTimeoutMs?: number | undefined;
  readonly scheduleRecovery?: ScheduleDigestRecoveryFn | undefined;
}

export interface DigestChannelDeliveryOutcome {
  readonly channel: DigestChannel;
  readonly status: "sent" | "skipped" | "failed";
  readonly providerMessageId: string | null;
  readonly exposureEventsRecorded: number;
  readonly reason: string | null;
  readonly retryable: boolean;
  readonly reclaimAfterIso: string | null;
  readonly inFlightDeliveryId: string | null;
}

export interface DailyDigestRunResult {
  readonly spaceId: string;
  readonly digestDate: string | null;
  readonly status: "processed" | "skipped";
  readonly reason: string | null;
  readonly itemCount: number;
  readonly channels: readonly DigestChannelDeliveryOutcome[];
}

export function isRetryableDigestError(errorMessage: string): boolean {
  if (NON_RETRYABLE_DIGEST_ERRORS.has(errorMessage)) {
    return false;
  }
  const statusMatch = HTTP_STATUS_PATTERN.exec(errorMessage);
  if (statusMatch !== null) {
    const status = Number.parseInt(statusMatch[1] ?? "", 10);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return false;
    }
  }
  return true;
}

export class DigestDeliveryRetryableError extends Error {
  readonly result: DailyDigestRunResult;
  readonly failedChannels: readonly DigestChannel[];

  constructor(result: DailyDigestRunResult) {
    const retryableChannels = result.channels.filter(
      (ch) => ch.status === "failed" && ch.retryable,
    );
    const detail = retryableChannels
      .map((ch) => `${ch.channel}: ${ch.reason ?? "send_failed"}`)
      .join("; ");
    super(
      `Retryable digest delivery failure for Space ${result.spaceId} (${detail})`,
    );
    this.name = "DigestDeliveryRetryableError";
    this.result = result;
    this.failedChannels = retryableChannels.map((ch) => ch.channel);
  }
}

const ResendResponseSchema = z.object({
  id: z.string().min(1),
});

const TelegramSendResponseSchema = z.object({
  ok: z.boolean(),
  result: z
    .object({
      message_id: z.union([z.number(), z.string()]),
    })
    .optional(),
});

const ClaimedSlotRowSchema = z.object({
  id: z.uuid(),
  updated_at: z.string().min(1),
});

async function defaultSendDigestEmail(
  input: TaskSendDigestEmailInput,
  apiKey: string,
  fromEmail?: string,
): Promise<TaskSendDigestEmailResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify({
        from:
          fromEmail !== undefined && fromEmail.trim().length > 0
            ? fromEmail.trim()
            : DEFAULT_RESEND_FROM,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Resend returned HTTP ${String(response.status)}`);
    }
    const raw: unknown = await response.json();
    const parsed = ResendResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error("Invalid Resend email send response");
    }
    return { messageId: parsed.data.id };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultSendDigestTelegram(
  input: TaskSendDigestTelegramInput,
  botToken: string,
): Promise<TaskSendDigestTelegramResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: input.chatId,
          text: input.text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`Telegram returned HTTP ${String(response.status)}`);
    }
    const raw: unknown = await response.json();
    const parsed = TelegramSendResponseSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error("Invalid Telegram sendMessage response");
    }
    return {
      messageId: String(parsed.data.result?.message_id ?? "telegram_ok"),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function loadDigestCandidatesForSpace(
  tx: AlmetiaDb,
  spaceId: string,
  targetProjectId: string | null,
): Promise<readonly DigestCandidate[]> {
  const enrolmentRows = await tx
    .select({
      highlightId: learningEnrolments.highlightId,
      noteId: learningEnrolments.noteId,
    })
    .from(learningEnrolments)
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        eq(learningEnrolments.status, "active"),
        isNull(learningEnrolments.deletedAt),
      ),
    );

  const enrolledHighlightIds = new Set<string>();
  const enrolledNoteIds = new Set<string>();
  for (const row of enrolmentRows) {
    if (row.highlightId !== null && row.noteId === null) {
      enrolledHighlightIds.add(row.highlightId);
    } else if (row.noteId !== null && row.highlightId === null) {
      enrolledNoteIds.add(row.noteId);
    }
  }
  if (enrolledHighlightIds.size === 0 && enrolledNoteIds.size === 0) {
    return [];
  }

  const projectRows = await tx
    .select({
      id: projects.id,
      learningPaused: projects.learningPaused,
    })
    .from(projects)
    .where(and(eq(projects.spaceId, spaceId), isNull(projects.deletedAt)));

  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  if (targetProjectId !== null) {
    const targetProject = projectById.get(targetProjectId);
    if (targetProject === undefined || targetProject.learningPaused) {
      return [];
    }
  }

  const allProjectItems = await tx
    .select({
      projectId: projectItems.projectId,
      documentId: projectItems.documentId,
      highlightId: projectItems.highlightId,
      noteId: projectItems.noteId,
    })
    .from(projectItems)
    .where(
      and(eq(projectItems.spaceId, spaceId), isNull(projectItems.deletedAt)),
    );

  const highlightRows =
    enrolledHighlightIds.size > 0
      ? await tx
          .select({
            id: highlights.id,
            documentId: highlights.documentId,
            text: highlights.text,
            note: highlights.note,
            attributedWork: highlights.attributedWork,
            attributedTo: highlights.attributedTo,
            isFavorite: highlights.isFavorite,
            createdAt: highlights.createdAt,
            documentTitle: documents.title,
            documentAuthor: documents.author,
            documentReadingStatus: documents.readingStatus,
            documentBrainStatus: documents.brainStatus,
            documentDeletedAt: documents.deletedAt,
          })
          .from(highlights)
          .leftJoin(
            documents,
            and(
              eq(documents.spaceId, highlights.spaceId),
              eq(documents.id, highlights.documentId),
            ),
          )
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              inArray(highlights.id, [...enrolledHighlightIds]),
              isNull(highlights.deletedAt),
            ),
          )
      : [];

  const liveHighlights = highlightRows.filter(
    (hl) =>
      hl.documentId === null ||
      (hl.documentTitle !== null && hl.documentDeletedAt === null),
  );

  const noteRows =
    enrolledNoteIds.size > 0
      ? await tx
          .select({
            id: notes.id,
            title: notes.title,
            bodyMarkdown: notes.bodyMarkdown,
            createdAt: notes.createdAt,
          })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              inArray(notes.id, [...enrolledNoteIds]),
              isNull(notes.deletedAt),
            ),
          )
      : [];

  const itemsByProject = new Map<string, ItemSubject[]>();
  for (const item of allProjectItems) {
    if (!projectById.has(item.projectId)) continue;
    const parsed = fromSubjectColumns({
      documentId: item.documentId,
      highlightId: item.highlightId,
      noteId: item.noteId,
    });
    if (!parsed.ok) continue;
    const list = itemsByProject.get(item.projectId) ?? [];
    list.push(parsed.value);
    itemsByProject.set(item.projectId, list);
  }

  const highlightRefs = liveHighlights.map((hl) => ({
    id: hl.id,
    documentId: hl.documentId,
  }));
  const projectIdsBySubject = new Map<string, Set<string>>();
  const pauseCountsBySubject = new Map<
    string,
    { paused: number; active: number }
  >();

  for (const project of projectRows) {
    const rawItems = itemsByProject.get(project.id) ?? [];
    const subjectSet = new Set<string>();
    const resolvedHighlights = resolveProjectHighlights({
      items: rawItems,
      highlights: highlightRefs,
    });
    for (const hl of resolvedHighlights) {
      subjectSet.add(`highlight:${hl.highlightId}`);
    }
    for (const item of rawItems) {
      if (item.kind === "note") {
        subjectSet.add(`note:${item.noteId}`);
      }
    }
    for (const key of subjectSet) {
      const set = projectIdsBySubject.get(key) ?? new Set<string>();
      set.add(project.id);
      projectIdsBySubject.set(key, set);

      const counts = pauseCountsBySubject.get(key) ?? { paused: 0, active: 0 };
      if (project.learningPaused) {
        counts.paused += 1;
      } else {
        counts.active += 1;
      }
      pauseCountsBySubject.set(key, counts);
    }
  }

  const eventRows = await tx
    .select({
      mode: reviewEvents.mode,
      highlightId: reviewEvents.highlightId,
      noteId: reviewEvents.noteId,
      reviewedAt: reviewEvents.reviewedAt,
    })
    .from(reviewEvents)
    .where(
      and(
        eq(reviewEvents.spaceId, spaceId),
        inArray(reviewEvents.mode, ["rediscover", "recall"]),
      ),
    );

  const lastSeenByKey = new Map<string, Date>();
  for (const row of eventRows) {
    const key =
      row.highlightId !== null && row.noteId === null
        ? `highlight:${row.highlightId}`
        : row.noteId !== null && row.highlightId === null
          ? `note:${row.noteId}`
          : null;
    if (key === null) continue;
    const prev = lastSeenByKey.get(key);
    if (prev === undefined || row.reviewedAt.getTime() > prev.getTime()) {
      lastSeenByKey.set(key, row.reviewedAt);
    }
  }

  const candidates: DigestCandidate[] = [];
  for (const hl of liveHighlights) {
    const key = `highlight:${hl.id}`;
    const counts = pauseCountsBySubject.get(key);
    const pausedByProject =
      counts !== undefined && counts.paused > 0 && counts.active === 0;
    candidates.push({
      subjectKey: key,
      kind: "highlight",
      id: hl.id,
      enrolled: true,
      pausedByProject,
      projectIds: [...(projectIdsBySubject.get(key) ?? [])],
      documentReadingStatus: hl.documentReadingStatus,
      documentBrainStatus: hl.documentBrainStatus,
      isFavorite: hl.isFavorite,
      lastSeenAt: lastSeenByKey.get(key) ?? null,
      createdAt: hl.createdAt,
      title: hl.documentTitle ?? hl.attributedWork ?? hl.attributedTo ?? null,
      author: hl.documentAuthor ?? hl.attributedTo ?? null,
      text: hl.text,
      note: hl.note,
      documentId: hl.documentId,
    });
  }

  for (const nt of noteRows) {
    const key = `note:${nt.id}`;
    const counts = pauseCountsBySubject.get(key);
    const pausedByProject =
      counts !== undefined && counts.paused > 0 && counts.active === 0;
    candidates.push({
      subjectKey: key,
      kind: "note",
      id: nt.id,
      enrolled: true,
      pausedByProject,
      projectIds: [...(projectIdsBySubject.get(key) ?? [])],
      documentReadingStatus: null,
      documentBrainStatus: null,
      isFavorite: false,
      lastSeenAt: lastSeenByKey.get(key) ?? null,
      createdAt: nt.createdAt,
      title: nt.title,
      author: null,
      text: nt.bodyMarkdown,
      note: null,
      documentId: null,
    });
  }

  return candidates;
}

/** Runs one Space's two-phase idempotent study digest across enabled channels. */
export async function executeDailyDigest(
  payload: DailyDigestPayload,
  deps: DailyDigestDeps,
): Promise<DailyDigestRunResult> {
  const nowValue = (deps.nowMs ?? Date.now)();
  const now = new Date(nowValue);
  const staleTimeoutMs = deps.staleSendingTimeoutMs ?? STALE_SENDING_TIMEOUT_MS;
  const staleSendingCutoffIso = new Date(
    nowValue - staleTimeoutMs,
  ).toISOString();

  const spaceRows = await deps.spaceDb.client<
    {
      readonly space_id: string;
      readonly owner_id: string;
      readonly plan: string;
      readonly trial_ends_at: Date | string | null;
      readonly settings: unknown;
      readonly owner_email: string | null;
      readonly telegram_chat_id: string | number | null;
    }[]
  >`
    select
      s.id as space_id,
      s.owner_id,
      s.plan,
      s.trial_ends_at,
      s.settings,
      u.email as owner_email,
      tl.telegram_chat_id
    from public.spaces s
    join public.users u on u.id = s.owner_id
    left join private.telegram_links tl on tl.space_id = s.id
    where s.id = ${payload.spaceId}::uuid
    limit 1
  `;

  const spaceRow = spaceRows[0];
  if (spaceRow === undefined) {
    return {
      spaceId: payload.spaceId,
      digestDate: null,
      status: "skipped",
      reason: "space_not_found",
      itemCount: 0,
      channels: [],
    };
  }

  const planName = SpacePlanSchema.parse(spaceRow.plan);
  const trialEndsAt =
    spaceRow.trial_ends_at === null
      ? null
      : spaceRow.trial_ends_at instanceof Date
        ? spaceRow.trial_ends_at
        : new Date(String(spaceRow.trial_ends_at));
  if (!isSpaceEntitled({ plan: planName, trialEndsAt }, nowValue)) {
    return {
      spaceId: payload.spaceId,
      digestDate: null,
      status: "skipped",
      reason: "space_lapsed",
      itemCount: 0,
      channels: [],
    };
  }

  const preferences = parseSpaceSettings(spaceRow.settings).digest;
  if (!preferences.enabled) {
    return {
      spaceId: payload.spaceId,
      digestDate: null,
      status: "skipped",
      reason: "disabled",
      itemCount: 0,
      channels: [],
    };
  }

  const targetChannels: DigestChannel[] = [];
  if (preferences.channels.email) targetChannels.push("email");
  if (preferences.channels.telegram) targetChannels.push("telegram");
  if (targetChannels.length === 0) {
    return {
      spaceId: payload.spaceId,
      digestDate: null,
      status: "skipped",
      reason: "no_channels_enabled",
      itemCount: 0,
      channels: [],
    };
  }

  let digestDate =
    deps.digestDateOverride ??
    resolveLocalScheduleSlot(now, preferences.timezone).digestDate;
  let effectiveChannels: readonly DigestChannel[] = targetChannels;

  if (payload.deliveryId !== undefined) {
    const targetDeliveryId = payload.deliveryId;
    const slotRow = await withSpaceTransaction(
      deps.spaceDb,
      { userId: spaceRow.owner_id, role: "authenticated" },
      async (tx) => {
        const rows = await tx
          .select({
            digestDate: digestDeliveries.digestDate,
            channel: digestDeliveries.channel,
          })
          .from(digestDeliveries)
          .where(
            and(
              eq(digestDeliveries.spaceId, payload.spaceId),
              eq(digestDeliveries.id, targetDeliveryId),
            ),
          )
          .limit(1);
        return rows[0];
      },
    );
    if (slotRow === undefined) {
      return {
        spaceId: payload.spaceId,
        digestDate: null,
        status: "skipped",
        reason: "delivery_not_found",
        itemCount: 0,
        channels: [],
      };
    }
    const slotChannel = DigestChannelSchema.parse(slotRow.channel);
    if (!targetChannels.includes(slotChannel)) {
      return {
        spaceId: payload.spaceId,
        digestDate: slotRow.digestDate,
        status: "skipped",
        reason: "channel_disabled",
        itemCount: 0,
        channels: [],
      };
    }
    digestDate = slotRow.digestDate;
    effectiveChannels = [slotChannel];
  }

  const digestPlan = await withSpaceTransaction(
    deps.spaceDb,
    { userId: spaceRow.owner_id, role: "authenticated" },
    async (tx) => {
      const candidates = await loadDigestCandidatesForSpace(
        tx,
        payload.spaceId,
        preferences.projectId,
      );
      return buildDigestPlan({
        preferences,
        candidates,
        digestDate,
        now,
        ...(deps.appBaseUrl !== undefined
          ? { appBaseUrl: deps.appBaseUrl }
          : {}),
      });
    },
  );

  if (digestPlan.items.length === 0) {
    return {
      spaceId: payload.spaceId,
      digestDate,
      status: "skipped",
      reason: "empty_digest",
      itemCount: 0,
      channels: [],
    };
  }

  const ownerEmail = spaceRow.owner_email?.trim() ?? "";
  const telegramChatId =
    spaceRow.telegram_chat_id !== null
      ? Number(spaceRow.telegram_chat_id)
      : Number.NaN;

  const channelOutcomes: DigestChannelDeliveryOutcome[] = [];

  for (const channel of effectiveChannels) {
    const channelItems =
      channel === "telegram" ? digestPlan.telegramItems : digestPlan.items;
    if (channelItems.length === 0) {
      channelOutcomes.push({
        channel,
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "empty_digest",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      });
      continue;
    }
    if (channel === "email" && ownerEmail.length === 0) {
      channelOutcomes.push({
        channel,
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "missing_email",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      });
      continue;
    }
    if (
      channel === "telegram" &&
      (!Number.isSafeInteger(telegramChatId) || telegramChatId <= 0)
    ) {
      channelOutcomes.push({
        channel,
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "telegram_not_linked",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      });
      continue;
    }

    const claimResult = await withSpaceTransaction(
      deps.spaceDb,
      { userId: spaceRow.owner_id, role: "authenticated" },
      async (tx) => {
        const claimedRaw = await tx.execute(sql`
          insert into public.digest_deliveries (
            space_id,
            digest_date,
            channel,
            status,
            item_count
          )
          values (
            ${payload.spaceId}::uuid,
            ${digestDate},
            ${channel},
            'sending',
            ${channelItems.length}
          )
          on conflict (space_id, digest_date, channel) do update
            set status = 'sending',
                item_count = excluded.item_count,
                error_message = null
            where public.digest_deliveries.status = 'failed'
               or (
                 public.digest_deliveries.status = 'sending'
                 and public.digest_deliveries.updated_at < ${staleSendingCutoffIso}::timestamptz
               )
          returning id::text as id, updated_at::text as updated_at
        `);
        const claimedRows = z
          .array(ClaimedSlotRowSchema)
          .parse(Array.from(claimedRaw));
        const claimed = claimedRows[0];
        if (claimed !== undefined) {
          return { kind: "claimed" as const, ...claimed };
        }
        const existing = await tx
          .select({
            id: digestDeliveries.id,
            status: digestDeliveries.status,
            updatedAt: digestDeliveries.updatedAt,
          })
          .from(digestDeliveries)
          .where(
            and(
              eq(digestDeliveries.spaceId, payload.spaceId),
              eq(digestDeliveries.digestDate, digestDate),
              eq(digestDeliveries.channel, channel),
            ),
          )
          .limit(1);
        if (existing[0]?.status === "sent") {
          return {
            kind: "skipped" as const,
            reason: "already_sent" as const,
            reclaimAfterIso: null,
            inFlightDeliveryId: null,
          };
        }
        const existingUpdatedMs = existing[0]?.updatedAt.getTime() ?? nowValue;
        const reclaimAtMs = Math.max(
          nowValue + RECLAIM_SAFETY_BUFFER_MS,
          existingUpdatedMs + staleTimeoutMs + RECLAIM_SAFETY_BUFFER_MS,
        );
        return {
          kind: "skipped" as const,
          reason: "in_flight" as const,
          reclaimAfterIso: new Date(reclaimAtMs).toISOString(),
          inFlightDeliveryId: existing[0]?.id ?? null,
        };
      },
    );

    if (claimResult.kind === "skipped") {
      channelOutcomes.push({
        channel,
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: claimResult.reason,
        retryable: false,
        reclaimAfterIso: claimResult.reclaimAfterIso,
        inFlightDeliveryId: claimResult.inFlightDeliveryId,
      });
      continue;
    }

    let sendResult:
      | { readonly ok: true; readonly messageId: string }
      | { readonly ok: false; readonly errorMessage: string };

    if (channel === "email") {
      try {
        const sendFn: TaskSendDigestEmailFn =
          deps.sendEmail ??
          ((input) => {
            const apiKey = (
              deps.resendApiKey ??
              process.env.RESEND_API_KEY ??
              ""
            ).trim();
            if (apiKey.length === 0) {
              throw new Error("resend_not_configured");
            }
            return defaultSendDigestEmail(
              input,
              apiKey,
              deps.resendFromEmail ?? process.env.RESEND_FROM_EMAIL,
            );
          });
        const sent = await sendFn({
          to: ownerEmail,
          subject: digestPlan.subject,
          html: digestPlan.html,
          text: digestPlan.plainText,
          idempotencyKey: `digest:${payload.spaceId}:${digestDate}:email`,
        });
        sendResult = { ok: true, messageId: sent.messageId };
      } catch (err) {
        sendResult = {
          ok: false,
          errorMessage:
            err instanceof Error ? err.message.slice(0, 500) : "send_failed",
        };
      }
    } else {
      try {
        const sendFn: TaskSendDigestTelegramFn =
          deps.sendTelegram ??
          ((input) => {
            const botToken = (
              deps.telegramBotToken ??
              process.env.TELEGRAM_BOT_TOKEN ??
              ""
            ).trim();
            if (botToken.length === 0) {
              throw new Error("telegram_not_configured");
            }
            return defaultSendDigestTelegram(input, botToken);
          });
        const sent = await sendFn({
          chatId: telegramChatId,
          text: digestPlan.telegramText,
        });
        sendResult = { ok: true, messageId: sent.messageId };
      } catch (err) {
        sendResult = {
          ok: false,
          errorMessage:
            err instanceof Error ? err.message.slice(0, 500) : "send_failed",
        };
      }
    }

    if (!sendResult.ok) {
      await withSpaceTransaction(
        deps.spaceDb,
        { userId: spaceRow.owner_id, role: "authenticated" },
        async (tx) => {
          await tx.execute(sql`
            update public.digest_deliveries
            set status = 'failed',
                error_message = ${sendResult.errorMessage}
            where id = ${claimResult.id}::uuid
              and space_id = ${payload.spaceId}::uuid
              and status = 'sending'
              and updated_at = ${claimResult.updated_at}::timestamptz
          `);
        },
      );
      const retryable = isRetryableDigestError(sendResult.errorMessage);
      logError("task.recall.daily_digest.channel_failed", {
        spaceId: payload.spaceId,
        digestDate,
        channel,
        retryable,
        error: sendResult.errorMessage,
      });
      channelOutcomes.push({
        channel,
        status: "failed",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: sendResult.errorMessage,
        retryable,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      });
      continue;
    }

    const messageId = sendResult.messageId;
    const settledOutcome = await withSpaceTransaction(
      deps.spaceDb,
      { userId: spaceRow.owner_id, role: "authenticated" },
      async (tx) => {
        const settled = await tx.execute(sql`
          update public.digest_deliveries
          set status = 'sent',
              sent_at = ${now.toISOString()}::timestamptz,
              provider_message_id = ${messageId},
              error_message = null
          where id = ${claimResult.id}::uuid
            and space_id = ${payload.spaceId}::uuid
            and status = 'sending'
            and updated_at = ${claimResult.updated_at}::timestamptz
          returning id::text as id
        `);
        if (Array.from(settled).length === 0) {
          return { committed: false as const, recordedCount: 0 };
        }
        const rows = channelItems.map((item) => ({
          spaceId: payload.spaceId,
          clientEventId: computeDigestExposureEventId(
            payload.spaceId,
            digestDate,
            channel,
            item.subjectKey,
          ),
          mode: "exposure" as const,
          surface: "digest" as const,
          highlightId: item.kind === "highlight" ? item.id : null,
          noteId: item.kind === "note" ? item.id : null,
          cardId: null,
          rating: null,
          reviewedAt: now,
          clientReviewedAt: now,
        }));
        if (rows.length > 0) {
          await tx
            .insert(reviewEvents)
            .values(rows)
            .onConflictDoNothing({
              target: [reviewEvents.spaceId, reviewEvents.clientEventId],
            });
        }
        return { committed: true as const, recordedCount: rows.length };
      },
    );

    if (!settledOutcome.committed) {
      channelOutcomes.push({
        channel,
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "stale_claim",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      });
      continue;
    }

    channelOutcomes.push({
      channel,
      status: "sent",
      providerMessageId: messageId,
      exposureEventsRecorded: settledOutcome.recordedCount,
      reason: null,
      retryable: false,
      reclaimAfterIso: null,
      inFlightDeliveryId: null,
    });
  }

  return {
    spaceId: payload.spaceId,
    digestDate,
    status: "processed",
    reason: null,
    itemCount: digestPlan.items.length,
    channels: channelOutcomes,
  };
}

/** Runs one task attempt, schedules delayed recovery for in_flight slots, and propagates retryable failures. */
export async function runDailyDigestTaskAttempt(
  payload: DailyDigestPayload,
  deps: DailyDigestDeps,
): Promise<DailyDigestRunResult> {
  const result = await executeDailyDigest(payload, deps);
  const inFlightChannels = result.channels.filter(
    (ch) =>
      ch.status === "skipped" &&
      ch.reason === "in_flight" &&
      ch.reclaimAfterIso !== null &&
      ch.inFlightDeliveryId !== null,
  );
  if (
    inFlightChannels.length > 0 &&
    result.digestDate !== null &&
    deps.scheduleRecovery !== undefined
  ) {
    for (const ch of inFlightChannels) {
      if (ch.inFlightDeliveryId === null || ch.reclaimAfterIso === null) {
        continue;
      }
      const parsedMs = Date.parse(ch.reclaimAfterIso);
      const delayUntil = new Date(
        Number.isFinite(parsedMs)
          ? parsedMs
          : (deps.nowMs ?? Date.now)() +
              (deps.staleSendingTimeoutMs ?? STALE_SENDING_TIMEOUT_MS) +
              RECLAIM_SAFETY_BUFFER_MS,
      );
      const idempotencyKey = computeJobIdempotencyKey(
        "recall.daily_digest",
        { spaceId: payload.spaceId, deliveryId: ch.inFlightDeliveryId },
        `${result.digestDate}:reclaim:${delayUntil.toISOString()}`,
      );
      await deps.scheduleRecovery({
        spaceId: payload.spaceId,
        deliveryId: ch.inFlightDeliveryId,
        digestDate: result.digestDate,
        delayUntil,
        idempotencyKey,
      });
    }
  }
  if (result.channels.some((ch) => ch.status === "failed" && ch.retryable)) {
    throw new DigestDeliveryRetryableError(result);
  }
  return result;
}

export interface ScheduledDigestsDeps {
  readonly spaceDb: SpaceDb;
  readonly jobTransport: JobTransport;
  readonly spaceId?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly staleSendingTimeoutMs?: number | undefined;
}

export interface ScheduledDigestsResult {
  readonly scannedSpaces: number;
  readonly dispatchedJobs: number;
  readonly failedDispatches: number;
  readonly failedSpaceIds: readonly string[];
  readonly skippedLapsed: number;
  readonly skippedNotDue: number;
}

export class ScheduledDigestsDispatchError extends Error {
  readonly result: ScheduledDigestsResult;

  constructor(result: ScheduledDigestsResult) {
    super(
      `Failed to dispatch scheduled digest jobs for ${String(result.failedDispatches)} Space(s): ${result.failedSpaceIds.join(", ")}`,
    );
    this.name = "ScheduledDigestsDispatchError";
    this.result = result;
  }
}

/** Dispatches IDs-only `recall.daily_digest` jobs for entitled Spaces due in the current local hour. */
export async function executeScheduledDigests(
  deps: ScheduledDigestsDeps,
): Promise<ScheduledDigestsResult> {
  const nowValue = (deps.nowMs ?? Date.now)();
  const now = new Date(nowValue);
  const staleTimeoutMs = deps.staleSendingTimeoutMs ?? STALE_SENDING_TIMEOUT_MS;
  const staleSendingCutoffIso = new Date(
    nowValue - staleTimeoutMs,
  ).toISOString();

  const rows =
    deps.spaceId !== undefined
      ? await deps.spaceDb.client<
          {
            readonly space_id: string;
            readonly plan: string;
            readonly trial_ends_at: Date | string | null;
            readonly settings: unknown;
          }[]
        >`
          select
            s.id as space_id,
            s.plan,
            s.trial_ends_at,
            s.settings
          from public.spaces s
          where s.id = ${deps.spaceId}::uuid
            and (s.settings->'digest'->>'enabled') = 'true'
          order by s.created_at asc
        `
      : await deps.spaceDb.client<
          {
            readonly space_id: string;
            readonly plan: string;
            readonly trial_ends_at: Date | string | null;
            readonly settings: unknown;
          }[]
        >`
          select
            s.id as space_id,
            s.plan,
            s.trial_ends_at,
            s.settings
          from public.spaces s
          where (s.settings->'digest'->>'enabled') = 'true'
          order by s.created_at asc
        `;

  const staleRows =
    deps.spaceId !== undefined
      ? await deps.spaceDb.client<
          {
            readonly delivery_id: string;
            readonly space_id: string;
            readonly digest_date: string;
            readonly channel: string;
          }[]
        >`
          select
            id::text as delivery_id,
            space_id::text as space_id,
            digest_date,
            channel
          from public.digest_deliveries
          where space_id = ${deps.spaceId}::uuid
            and status = 'sending'
            and updated_at < ${staleSendingCutoffIso}::timestamptz
          order by updated_at asc
        `
      : await deps.spaceDb.client<
          {
            readonly delivery_id: string;
            readonly space_id: string;
            readonly digest_date: string;
            readonly channel: string;
          }[]
        >`
          select
            id::text as delivery_id,
            space_id::text as space_id,
            digest_date,
            channel
          from public.digest_deliveries
          where status = 'sending'
            and updated_at < ${staleSendingCutoffIso}::timestamptz
          order by updated_at asc
        `;

  const staleBySpace = new Map<
    string,
    {
      readonly deliveryId: string;
      readonly digestDate: string;
      readonly channel: string;
    }[]
  >();
  for (const stale of staleRows) {
    const list = staleBySpace.get(stale.space_id) ?? [];
    list.push({
      deliveryId: stale.delivery_id,
      digestDate: stale.digest_date,
      channel: stale.channel,
    });
    staleBySpace.set(stale.space_id, list);
  }

  let dispatchedJobs = 0;
  let failedDispatches = 0;
  const failedSpaceIdSet = new Set<string>();
  let skippedLapsed = 0;
  let skippedNotDue = 0;

  for (const row of rows) {
    const plan = SpacePlanSchema.parse(row.plan);
    const trialEndsAt =
      row.trial_ends_at === null
        ? null
        : row.trial_ends_at instanceof Date
          ? row.trial_ends_at
          : new Date(String(row.trial_ends_at));
    if (!isSpaceEntitled({ plan, trialEndsAt }, nowValue)) {
      skippedLapsed += 1;
      continue;
    }

    const preferences = parseSpaceSettings(row.settings).digest;
    const dueSlot = isDigestDueAt(preferences, now);
    const eligibleStaleSlots = (staleBySpace.get(row.space_id) ?? []).filter(
      (stale) =>
        ((stale.channel === "email" && preferences.channels.email) ||
          (stale.channel === "telegram" && preferences.channels.telegram)) &&
        !(dueSlot.due && stale.digestDate === dueSlot.digestDate),
    );
    if (!dueSlot.due && eligibleStaleSlots.length === 0) {
      skippedNotDue += 1;
      continue;
    }

    if (dueSlot.due) {
      const exit = await Effect.runPromiseExit(
        dispatchJob(
          deps.jobTransport,
          "recall.daily_digest",
          { spaceId: row.space_id },
          {
            retryNonce: `${dueSlot.digestDate}:h${String(dueSlot.localHour)}`,
          },
        ),
      );
      if (Exit.isSuccess(exit)) {
        dispatchedJobs += 1;
      } else {
        failedDispatches += 1;
        failedSpaceIdSet.add(row.space_id);
        logError("task.recall.daily_digest_schedule.dispatch_failed", {
          spaceId: row.space_id,
        });
      }
    }

    for (const stale of eligibleStaleSlots) {
      const exit = await Effect.runPromiseExit(
        dispatchJob(
          deps.jobTransport,
          "recall.daily_digest",
          { spaceId: row.space_id, deliveryId: stale.deliveryId },
          {
            retryNonce: `reclaim:${stale.deliveryId}:h${String(dueSlot.localHour)}`,
          },
        ),
      );
      if (Exit.isSuccess(exit)) {
        dispatchedJobs += 1;
      } else {
        failedDispatches += 1;
        failedSpaceIdSet.add(row.space_id);
        logError("task.recall.daily_digest_schedule.dispatch_failed", {
          spaceId: row.space_id,
          deliveryId: stale.deliveryId,
        });
      }
    }
  }

  return {
    scannedSpaces: rows.length,
    dispatchedJobs,
    failedDispatches,
    failedSpaceIds: [...failedSpaceIdSet],
    skippedLapsed,
    skippedNotDue,
  };
}

/** Runs one hourly scheduler attempt and throws if any due Space dispatch fails. */
export async function runScheduledDigestsTaskAttempt(
  deps: ScheduledDigestsDeps,
): Promise<ScheduledDigestsResult> {
  const result = await executeScheduledDigests(deps);
  if (result.failedDispatches > 0) {
    throw new ScheduledDigestsDispatchError(result);
  }
  return result;
}

export const recallDailyDigestTask = schemaTask({
  id: "recall.daily_digest",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["recall.daily_digest"],
  run: async (payload) => {
    logInfo("task.recall.daily_digest.started", {
      spaceId: payload.spaceId,
    });
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required for recall.daily_digest task");
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const result = await runDailyDigestTaskAttempt(payload, {
        spaceDb,
        appBaseUrl: process.env.ALMETIA_APP_URL,
        scheduleRecovery: async ({
          spaceId,
          deliveryId,
          delayUntil,
          idempotencyKey,
        }) => {
          await tasks.trigger(
            "recall.daily_digest",
            { spaceId, deliveryId },
            {
              delay: delayUntil,
              idempotencyKey,
              queue: almetiaDbQueue.name,
            },
          );
        },
      });
      logInfo("task.recall.daily_digest.done", {
        spaceId: payload.spaceId,
        status: result.status,
        reason: result.reason,
        itemCount: result.itemCount,
      });
      return result;
    } finally {
      await spaceDb.close();
    }
  },
});

export const recallDailyDigestScheduleTask = schedules.task({
  id: "recall.daily_digest_schedule",
  cron: "0 * * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for recall.daily_digest_schedule task",
      );
    }
    const transportSelection = selectTransport(process.env);
    if (!transportSelection.ok) {
      throw new Error(transportSelection.message);
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const result = await runScheduledDigestsTaskAttempt({
        spaceDb,
        jobTransport: transportSelection.transport,
      });
      logInfo("task.recall.daily_digest_schedule.done", {
        scannedSpaces: result.scannedSpaces,
        dispatchedJobs: result.dispatchedJobs,
        failedDispatches: result.failedDispatches,
        skippedLapsed: result.skippedLapsed,
        skippedNotDue: result.skippedNotDue,
      });
      return result;
    } finally {
      await spaceDb.close();
    }
  },
});
