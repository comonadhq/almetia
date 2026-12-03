import {
  type AlmetiaDb,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  reviewEvents,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  buildDigestPlan,
  type DigestCandidate,
  type DigestDeliveryPlan,
  renderDigestTelegram,
  resolveLocalScheduleSlot,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "@almetia/domain-recall";
import { logError } from "@almetia/logger";
import {
  type DigestPreviewInput,
  type DigestPreviewResult,
  type DigestSendTestInput,
  type DigestSendTestResult,
  fromSubjectColumns,
  type ItemSubject,
  parseSpaceSettings,
  resolveProjectHighlights,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";

const DEFAULT_RESEND_FROM = "Almetia <digest@mail.almetia.com>";
const SEND_TIMEOUT_MS = 10_000;

export interface SendDigestEmailInput {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly idempotencyKey?: string;
}

export interface SendDigestEmailResult {
  readonly messageId: string;
}

export type SendDigestEmailFn = (
  input: SendDigestEmailInput,
) => Promise<SendDigestEmailResult>;

export interface SendDigestTelegramInput {
  readonly chatId: number;
  readonly text: string;
}

export interface SendDigestTelegramResult {
  readonly messageId: string;
}

export type SendDigestTelegramFn = (
  input: SendDigestTelegramInput,
) => Promise<SendDigestTelegramResult>;

export interface DigestDeps {
  readonly resendApiKey?: string | undefined;
  readonly resendFromEmail?: string | undefined;
  readonly telegramBotToken?: string | undefined;
  readonly appBaseUrl?: string | undefined;
  readonly sendEmail?: SendDigestEmailFn | undefined;
  readonly sendTelegram?: SendDigestTelegramFn | undefined;
  readonly nowMs?: (() => number) | undefined;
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

export async function sendDigestEmailViaResend(
  input: SendDigestEmailInput,
  options: {
    readonly apiKey: string;
    readonly fromEmail?: string | undefined;
    readonly fetchFn?: typeof fetch | undefined;
  },
): Promise<SendDigestEmailResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
        ...(input.idempotencyKey !== undefined
          ? { "Idempotency-Key": input.idempotencyKey }
          : {}),
      },
      body: JSON.stringify({
        from:
          options.fromEmail !== undefined && options.fromEmail.trim().length > 0
            ? options.fromEmail.trim()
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

export async function sendDigestTelegramViaBotApi(
  input: SendDigestTelegramInput,
  options: {
    readonly botToken: string;
    readonly fetchFn?: typeof fetch | undefined;
  },
): Promise<SendDigestTelegramResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetchFn(
      `https://api.telegram.org/bot${encodeURIComponent(options.botToken)}/sendMessage`,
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

export async function loadSpaceDigestCandidates(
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

async function computeSpaceDigestPlan(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: {
    readonly date?: string | undefined;
    readonly maxItems?: number | undefined;
    readonly projectId?: string | null | undefined;
  },
  deps?: DigestDeps,
): Promise<DigestDeliveryPlan> {
  const now = new Date((deps?.nowMs ?? Date.now)());
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const spaceRows = await tx
        .select({ settings: spaces.settings })
        .from(spaces)
        .where(eq(spaces.id, principal.spaceId))
        .limit(1);
      const spaceRow = spaceRows[0];
      if (spaceRow === undefined) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Space not found" });
      }
      const preferences = parseSpaceSettings(spaceRow.settings).digest;
      const digestDate =
        input.date ??
        resolveLocalScheduleSlot(now, preferences.timezone).digestDate;
      const effectiveProjectId =
        input.projectId !== undefined ? input.projectId : preferences.projectId;
      const candidates = await loadSpaceDigestCandidates(
        tx,
        principal.spaceId,
        effectiveProjectId,
      );
      return buildDigestPlan({
        preferences,
        candidates,
        digestDate,
        now,
        ...(deps?.appBaseUrl !== undefined
          ? { appBaseUrl: deps.appBaseUrl }
          : {}),
        ...(input.maxItems !== undefined
          ? { maxItemsOverride: input.maxItems }
          : {}),
        ...(input.projectId !== undefined
          ? { projectIdOverride: input.projectId }
          : {}),
      });
    },
  );
}

/** Previews a Space's Study Digest without mutating delivery slots or review events. */
export async function previewSpaceDigest(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: DigestPreviewInput,
  deps?: DigestDeps,
): Promise<DigestPreviewResult> {
  const plan = await computeSpaceDigestPlan(spaceDb, principal, input, deps);
  return {
    digestDate: plan.digestDate,
    cadence: plan.cadence,
    timezone: plan.timezone,
    projectId: plan.projectId,
    subject: plan.subject,
    items: [...plan.items],
    html: plan.html,
    plainText: plan.plainText,
    telegramText: plan.telegramText,
  };
}

/** Sends an isolated test digest without claiming production delivery slots or logging exposure. */
export async function sendTestSpaceDigest(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: DigestSendTestInput,
  deps?: DigestDeps,
): Promise<DigestSendTestResult> {
  const plan = await computeSpaceDigestPlan(spaceDb, principal, input, deps);
  if (plan.items.length === 0) {
    return {
      status: "skipped",
      channel: input.channel,
      digestDate: plan.digestDate,
      itemCount: 0,
      providerMessageId: null,
      reason: "empty_digest",
    };
  }

  if (input.channel === "email") {
    const userRows = await spaceDb.client<{ readonly email: string | null }[]>`
      select email from public.users where id = ${principal.userId}::uuid limit 1
    `;
    const ownerEmail = userRows[0]?.email?.trim() ?? "";
    if (ownerEmail.length === 0) {
      return {
        status: "skipped",
        channel: "email",
        digestDate: plan.digestDate,
        itemCount: plan.items.length,
        providerMessageId: null,
        reason: "missing_email",
      };
    }

    const sendEmail: SendDigestEmailFn =
      deps?.sendEmail ??
      ((payload) => {
        const apiKey = (
          deps?.resendApiKey ??
          process.env.RESEND_API_KEY ??
          ""
        ).trim();
        if (apiKey.length === 0) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Outbound digest email is not configured on this server",
          });
        }
        return sendDigestEmailViaResend(payload, {
          apiKey,
          fromEmail: deps?.resendFromEmail ?? process.env.RESEND_FROM_EMAIL,
        });
      });

    try {
      const sent = await sendEmail({
        to: ownerEmail,
        subject: `[Test] ${plan.subject}`,
        html: plan.html,
        text: plan.plainText,
      });
      return {
        status: "sent",
        channel: "email",
        digestDate: plan.digestDate,
        itemCount: plan.items.length,
        providerMessageId: sent.messageId,
        reason: null,
      };
    } catch (err) {
      if (err instanceof TRPCError) throw err;
      logError("digests.send_test.email_failed", {
        spaceId: principal.spaceId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new TRPCError({
        code: "BAD_GATEWAY",
        message: "Failed to deliver test email digest",
      });
    }
  }

  const renderedTestTelegram = renderDigestTelegram({
    digestDate: plan.digestDate,
    cadence: plan.cadence,
    items: plan.items,
    baseUrl: deps?.appBaseUrl,
    headingPrefix: "[Test] ",
  });
  if (renderedTestTelegram.includedItems.length === 0) {
    return {
      status: "skipped",
      channel: "telegram",
      digestDate: plan.digestDate,
      itemCount: 0,
      providerMessageId: null,
      reason: "empty_digest",
    };
  }

  const linkRows = await spaceDb.client<
    { readonly telegram_chat_id: string | number }[]
  >`
    select telegram_chat_id
    from private.telegram_links
    where space_id = ${principal.spaceId}::uuid
    limit 1
  `;
  const rawChatId = linkRows[0]?.telegram_chat_id;
  const chatId = rawChatId !== undefined ? Number(rawChatId) : Number.NaN;
  if (!Number.isSafeInteger(chatId) || chatId <= 0) {
    return {
      status: "skipped",
      channel: "telegram",
      digestDate: plan.digestDate,
      itemCount: renderedTestTelegram.includedItems.length,
      providerMessageId: null,
      reason: "telegram_not_linked",
    };
  }

  const sendTelegram: SendDigestTelegramFn =
    deps?.sendTelegram ??
    ((payload) => {
      const botToken = (
        deps?.telegramBotToken ??
        process.env.TELEGRAM_BOT_TOKEN ??
        ""
      ).trim();
      if (botToken.length === 0) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Telegram bot token is not configured on this server",
        });
      }
      return sendDigestTelegramViaBotApi(payload, { botToken });
    });

  try {
    const sent = await sendTelegram({
      chatId,
      text: renderedTestTelegram.text,
    });
    return {
      status: "sent",
      channel: "telegram",
      digestDate: plan.digestDate,
      itemCount: renderedTestTelegram.includedItems.length,
      providerMessageId: sent.messageId,
      reason: null,
    };
  } catch (err) {
    if (err instanceof TRPCError) throw err;
    logError("digests.send_test.telegram_failed", {
      spaceId: principal.spaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: "Failed to deliver test Telegram digest",
    });
  }
}
