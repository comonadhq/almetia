import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  digestDeliveries,
  documents,
  highlights,
  learningEnrolments,
  recallCards,
  reviewEvents,
  type SpaceDb,
  spaces,
  users,
} from "@almetia/db";
import { computeDigestExposureEventId } from "@almetia/domain-recall";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import { and, eq } from "drizzle-orm";
import {
  DigestDeliveryRetryableError,
  type DigestRecoveryScheduleInput,
  executeDailyDigest,
  executeScheduledDigests,
  runDailyDigestTaskAttempt,
  runScheduledDigestsTaskAttempt,
  ScheduledDigestsDispatchError,
  type TaskSendDigestEmailInput,
  type TaskSendDigestTelegramInput,
} from "./digests";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_MAIN = "d2710001-1111-4111-8111-111111111111";
const USER_LAPSED = "d2710002-2222-4222-8222-222222222222";
const USER_NO_EMAIL = "d2710003-3333-4333-8333-333333333333";

describe("B27 recall.daily_digest task and hourly schedule [criterion:B27-DELIVERY-1] [prop:b27-digest-idempotent]", () => {
  let spaceDb: SpaceDb;
  let mainSpaceId: string;
  let lapsedSpaceId: string;
  let noEmailSpaceId: string;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });

    for (const userId of [USER_MAIN, USER_LAPSED, USER_NO_EMAIL]) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.client`
      insert into auth.users (id, email) values
        (${USER_MAIN}::uuid, 'b27-task-main@almetia.test'),
        (${USER_LAPSED}::uuid, 'b27-task-lapsed@almetia.test'),
        (${USER_NO_EMAIL}::uuid, 'b27-task-noemail@almetia.test')
    `;

    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    mainSpaceId = spaceRows.find((r) => r.ownerId === USER_MAIN)?.id ?? "";
    lapsedSpaceId = spaceRows.find((r) => r.ownerId === USER_LAPSED)?.id ?? "";
    noEmailSpaceId =
      spaceRows.find((r) => r.ownerId === USER_NO_EMAIL)?.id ?? "";
    expect(mainSpaceId.length).toBeGreaterThan(0);
    expect(lapsedSpaceId.length).toBeGreaterThan(0);
    expect(noEmailSpaceId.length).toBeGreaterThan(0);

    await spaceDb.db
      .update(spaces)
      .set({ plan: "lapsed" })
      .where(eq(spaces.id, lapsedSpaceId));
    await spaceDb.db
      .update(users)
      .set({ email: null })
      .where(eq(users.id, USER_NO_EMAIL));
  });

  afterAll(async () => {
    for (const userId of [USER_MAIN, USER_LAPSED, USER_NO_EMAIL]) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.close();
  });

  test("enforces two-phase idempotency, retries 5xx failures without double-sending, logs exposure with surface=digest, and preserves FSRS", async () => {
    const docId = randomUUID();
    const hlId = randomUUID();
    const cardId = randomUUID();
    const initialDueAt = new Date("2026-12-10T08:00:00.000Z");

    await spaceDb.db.insert(documents).values({
      id: docId,
      spaceId: mainSpaceId,
      kind: "web",
      title: "Spaced Repetition Foundations",
      author: "P. Wozniak",
      readingStatus: "later",
      brainStatus: "evergreen",
      fetchStatus: "ready",
    });
    await spaceDb.db.insert(highlights).values({
      id: hlId,
      spaceId: mainSpaceId,
      documentId: docId,
      text: "Spacing intervals compound long-term memory durability.",
      contentHash: `hash-${hlId}`,
    });
    await spaceDb.db.insert(learningEnrolments).values({
      spaceId: mainSpaceId,
      highlightId: hlId,
      status: "active",
    });
    await spaceDb.db.insert(recallCards).values({
      id: cardId,
      spaceId: mainSpaceId,
      highlightId: hlId,
      mode: "qa",
      front: "Why does spacing work?",
      back: "It strengthens retrieval routes over expanding delays.",
      dueAt: initialDueAt,
      stability: 12.5,
      difficulty: 4.5,
      reps: 3,
      lapses: 0,
      state: 2,
    });
    await spaceDb.client`
      insert into private.telegram_links (space_id, telegram_chat_id, telegram_username, telegram_first_name)
      values (${mainSpaceId}::uuid, 7700112233, 'b27_task_tg', 'TaskReader')
    `;
    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          digest: {
            enabled: true,
            cadence: "daily",
            localSendHour: 8,
            weeklyDay: 4,
            timezone: "America/New_York",
            maxItems: 5,
            projectId: null,
            channels: { email: true, telegram: true },
          },
        },
      })
      .where(eq(spaces.id, mainSpaceId));

    const sentEmails: TaskSendDigestEmailInput[] = [];
    const sentTelegrams: TaskSendDigestTelegramInput[] = [];
    let failEmailOnce = true;

    const nowMs = () => Date.parse("2026-12-03T13:05:00.000Z");

    const run1 = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          if (failEmailOnce) {
            failEmailOnce = false;
            throw new Error("Resend returned HTTP 503");
          }
          sentEmails.push(input);
          return { messageId: `re_prod_${String(sentEmails.length)}` };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: `tg_prod_${String(sentTelegrams.length)}` };
        },
      },
    );

    expect(run1.status).toBe("processed");
    expect(run1.digestDate).toBe("2026-12-03");
    expect(run1.channels).toEqual([
      {
        channel: "email",
        status: "failed",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "Resend returned HTTP 503",
        retryable: true,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
      {
        channel: "telegram",
        status: "sent",
        providerMessageId: "tg_prod_1",
        exposureEventsRecorded: 1,
        reason: null,
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
    ]);
    expect(sentEmails).toHaveLength(0);
    expect(sentTelegrams).toHaveLength(1);

    const run2 = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: `re_prod_${String(sentEmails.length)}` };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: `tg_prod_${String(sentTelegrams.length)}` };
        },
      },
    );

    expect(run2.status).toBe("processed");
    expect(run2.channels).toEqual([
      {
        channel: "email",
        status: "sent",
        providerMessageId: "re_prod_1",
        exposureEventsRecorded: 1,
        reason: null,
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
      {
        channel: "telegram",
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "already_sent",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
    ]);
    expect(sentEmails).toHaveLength(1);
    expect(sentTelegrams).toHaveLength(1);

    const run3 = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs,
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "should_not_send" };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: "should_not_send" };
        },
      },
    );
    expect(run3.channels.every((ch) => ch.reason === "already_sent")).toBe(
      true,
    );
    expect(sentEmails).toHaveLength(1);
    expect(sentTelegrams).toHaveLength(1);

    const deliveries = await spaceDb.db
      .select({
        channel: digestDeliveries.channel,
        status: digestDeliveries.status,
        providerMessageId: digestDeliveries.providerMessageId,
      })
      .from(digestDeliveries)
      .where(
        and(
          eq(digestDeliveries.spaceId, mainSpaceId),
          eq(digestDeliveries.digestDate, "2026-12-03"),
        ),
      );
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d) => d.status === "sent")).toBe(true);

    const events = await spaceDb.db
      .select({
        mode: reviewEvents.mode,
        surface: reviewEvents.surface,
        highlightId: reviewEvents.highlightId,
        cardId: reviewEvents.cardId,
        rating: reviewEvents.rating,
      })
      .from(reviewEvents)
      .where(eq(reviewEvents.spaceId, mainSpaceId));
    expect(events).toHaveLength(2);
    expect(
      events.every(
        (ev) =>
          ev.mode === "exposure" &&
          ev.surface === "digest" &&
          ev.highlightId === hlId &&
          ev.cardId === null &&
          ev.rating === null,
      ),
    ).toBe(true);

    const [cardAfter] = await spaceDb.db
      .select({
        dueAt: recallCards.dueAt,
        stability: recallCards.stability,
        difficulty: recallCards.difficulty,
        reps: recallCards.reps,
        lapses: recallCards.lapses,
        state: recallCards.state,
      })
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(cardAfter).toEqual({
      dueAt: initialDueAt,
      stability: 12.5,
      difficulty: 4.5,
      reps: 3,
      lapses: 0,
      state: 2,
    });
  });

  test("skips lapsed Spaces, disabled prefs, empty candidate sets, null emails, and dispatches scheduled IDs-only jobs", async () => {
    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          digest: {
            enabled: true,
            cadence: "daily",
            localSendHour: 8,
            timezone: "America/New_York",
            channels: { email: true, telegram: false },
          },
        },
      })
      .where(eq(spaces.id, lapsedSpaceId));

    const lapsedRes = await executeDailyDigest(
      { spaceId: lapsedSpaceId },
      { spaceDb },
    );
    expect(lapsedRes.status).toBe("skipped");
    expect(lapsedRes.reason).toBe("space_lapsed");

    const disabledRes = await executeDailyDigest(
      { spaceId: noEmailSpaceId },
      { spaceDb },
    );
    expect(disabledRes.status).toBe("skipped");
    expect(disabledRes.reason).toBe("disabled");

    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          digest: {
            enabled: true,
            cadence: "daily",
            localSendHour: 8,
            timezone: "UTC",
            channels: { email: true, telegram: false },
          },
        },
      })
      .where(eq(spaces.id, noEmailSpaceId));

    const emptyRes = await executeDailyDigest(
      { spaceId: noEmailSpaceId },
      { spaceDb },
    );
    expect(emptyRes.status).toBe("skipped");
    expect(emptyRes.reason).toBe("empty_digest");

    const noEmailHlId = randomUUID();
    await spaceDb.db.insert(highlights).values({
      id: noEmailHlId,
      spaceId: noEmailSpaceId,
      text: "Highlight for null-email Space.",
      provenance: "unverified",
      contentHash: `hash-${noEmailHlId}`,
    });
    await spaceDb.db.insert(learningEnrolments).values({
      spaceId: noEmailSpaceId,
      highlightId: noEmailHlId,
      status: "active",
    });

    const missingEmailRes = await executeDailyDigest(
      { spaceId: noEmailSpaceId },
      { spaceDb },
    );
    expect(missingEmailRes.status).toBe("processed");
    expect(missingEmailRes.channels).toEqual([
      {
        channel: "email",
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "missing_email",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
    ]);

    const transport = createInMemoryJobTransport();
    const dueRun = await executeScheduledDigests({
      spaceDb,
      jobTransport: transport,
      spaceId: mainSpaceId,
      nowMs: () => Date.parse("2026-12-03T13:05:00.000Z"),
    });
    expect(dueRun).toEqual({
      scannedSpaces: 1,
      dispatchedJobs: 1,
      failedDispatches: 0,
      failedSpaceIds: [],
      skippedLapsed: 0,
      skippedNotDue: 0,
    });
    expect(transport.runs[0]?.taskId).toBe("recall.daily_digest");
    expect(transport.runs[0]?.payload).toEqual({ spaceId: mainSpaceId });

    const notDueRun = await executeScheduledDigests({
      spaceDb,
      jobTransport: createInMemoryJobTransport(),
      spaceId: mainSpaceId,
      nowMs: () => Date.parse("2026-12-03T15:05:00.000Z"),
    });
    expect(notDueRun.dispatchedJobs).toBe(0);
    expect(notDueRun.skippedNotDue).toBe(1);

    const lapsedSchedule = await executeScheduledDigests({
      spaceDb,
      jobTransport: createInMemoryJobTransport(),
      spaceId: lapsedSpaceId,
      nowMs: () => Date.parse("2026-12-03T13:05:00.000Z"),
    });
    expect(lapsedSchedule.dispatchedJobs).toBe(0);
    expect(lapsedSchedule.skippedLapsed).toBe(1);
  });

  test("propagates retryable channel failures from task attempt while keeping permanent failures non-throwing", async () => {
    const sentEmails: TaskSendDigestEmailInput[] = [];
    const sentTelegrams: TaskSendDigestTelegramInput[] = [];
    let failEmailTransient = true;

    const retryNowMs = () => Date.parse("2026-12-04T13:05:00.000Z");

    let caughtError: unknown = null;
    try {
      await runDailyDigestTaskAttempt(
        { spaceId: mainSpaceId },
        {
          spaceDb,
          nowMs: retryNowMs,
          sendEmail: async (input) => {
            if (failEmailTransient) {
              failEmailTransient = false;
              throw new Error("Resend returned HTTP 503");
            }
            sentEmails.push(input);
            return { messageId: "re_retry_1" };
          },
          sendTelegram: async (input) => {
            sentTelegrams.push(input);
            return { messageId: "tg_retry_1" };
          },
        },
      );
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(DigestDeliveryRetryableError);
    if (caughtError instanceof DigestDeliveryRetryableError) {
      expect(caughtError.failedChannels).toEqual(["email"]);
      expect(caughtError.result.channels).toEqual([
        {
          channel: "email",
          status: "failed",
          providerMessageId: null,
          exposureEventsRecorded: 0,
          reason: "Resend returned HTTP 503",
          retryable: true,
          reclaimAfterIso: null,
          inFlightDeliveryId: null,
        },
        {
          channel: "telegram",
          status: "sent",
          providerMessageId: "tg_retry_1",
          exposureEventsRecorded: 1,
          reason: null,
          retryable: false,
          reclaimAfterIso: null,
          inFlightDeliveryId: null,
        },
      ]);
    }
    expect(sentEmails).toHaveLength(0);
    expect(sentTelegrams).toHaveLength(1);

    const recovered = await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs: retryNowMs,
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "re_retry_1" };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: "tg_retry_duplicate" };
        },
      },
    );
    expect(recovered.channels).toEqual([
      {
        channel: "email",
        status: "sent",
        providerMessageId: "re_retry_1",
        exposureEventsRecorded: 1,
        reason: null,
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
      {
        channel: "telegram",
        status: "skipped",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "already_sent",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
    ]);
    expect(sentEmails).toHaveLength(1);
    expect(sentTelegrams).toHaveLength(1);

    const permanentFailure = await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs: () => Date.parse("2026-12-05T13:05:00.000Z"),
        sendEmail: async () => {
          throw new Error("Resend returned HTTP 403");
        },
        sendTelegram: async () => {
          throw new Error("telegram_not_configured");
        },
      },
    );
    expect(permanentFailure.channels).toEqual([
      {
        channel: "email",
        status: "failed",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "Resend returned HTTP 403",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
      {
        channel: "telegram",
        status: "failed",
        providerMessageId: null,
        exposureEventsRecorded: 0,
        reason: "telegram_not_configured",
        retryable: false,
        reclaimAfterIso: null,
        inFlightDeliveryId: null,
      },
    ]);
  });

  test("records Telegram item_count and exposure events only for items rendered within 4096 characters", async () => {
    const bulkDocId = randomUUID();
    const longExcerpt =
      "Spaced retrieval across expanding intervals strengthens durable recall without passive rereading bias. ".repeat(
        4,
      );
    await spaceDb.db.insert(documents).values({
      id: bulkDocId,
      spaceId: mainSpaceId,
      kind: "web",
      title:
        "Comprehensive Long-Form Guide to Spaced Retrieval Practice and Memory Consolidation",
      author: "Memory Research Group",
      readingStatus: "later",
      brainStatus: "evergreen",
      fetchStatus: "ready",
    });

    for (let i = 0; i < 15; i++) {
      const id = randomUUID();
      await spaceDb.db.insert(highlights).values({
        id,
        spaceId: mainSpaceId,
        documentId: bulkDocId,
        text: `Item ${String(i + 1).padStart(2, "0")}: ${longExcerpt}`,
        contentHash: `hash-trunc-${id}`,
      });
      await spaceDb.db.insert(learningEnrolments).values({
        spaceId: mainSpaceId,
        highlightId: id,
        status: "active",
      });
    }

    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          digest: {
            enabled: true,
            cadence: "daily",
            localSendHour: 8,
            weeklyDay: 4,
            timezone: "America/New_York",
            maxItems: 15,
            projectId: null,
            channels: { email: true, telegram: true },
          },
        },
      })
      .where(eq(spaces.id, mainSpaceId));

    const sentTelegramTexts: string[] = [];
    const truncDate = "2026-12-06";
    const truncRun = await executeDailyDigest(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        digestDateOverride: truncDate,
        nowMs: () => Date.parse("2026-12-06T13:05:00.000Z"),
        sendEmail: async () => ({ messageId: "re_trunc_1" }),
        sendTelegram: async (input) => {
          sentTelegramTexts.push(input.text);
          return { messageId: "tg_trunc_1" };
        },
      },
    );

    const emailOutcome = truncRun.channels.find((ch) => ch.channel === "email");
    const tgOutcome = truncRun.channels.find((ch) => ch.channel === "telegram");
    expect(emailOutcome?.status).toBe("sent");
    expect(tgOutcome?.status).toBe("sent");
    expect(emailOutcome?.exposureEventsRecorded).toBe(15);
    expect(tgOutcome?.exposureEventsRecorded).toBeGreaterThan(0);
    expect(tgOutcome?.exposureEventsRecorded).toBeLessThan(15);
    expect(sentTelegramTexts[0]).toContain("more in Almetia.");

    const deliveryRows = await spaceDb.db
      .select({
        channel: digestDeliveries.channel,
        itemCount: digestDeliveries.itemCount,
      })
      .from(digestDeliveries)
      .where(
        and(
          eq(digestDeliveries.spaceId, mainSpaceId),
          eq(digestDeliveries.digestDate, truncDate),
        ),
      );
    const emailDelivery = deliveryRows.find((r) => r.channel === "email");
    const tgDelivery = deliveryRows.find((r) => r.channel === "telegram");
    expect(emailDelivery?.itemCount).toBe(15);
    expect(tgDelivery?.itemCount).toBe(tgOutcome?.exposureEventsRecorded);

    const dayExposures = await spaceDb.db
      .select({
        highlightId: reviewEvents.highlightId,
        clientEventId: reviewEvents.clientEventId,
      })
      .from(reviewEvents)
      .where(
        and(
          eq(reviewEvents.spaceId, mainSpaceId),
          eq(reviewEvents.reviewedAt, new Date("2026-12-06T13:05:00.000Z")),
        ),
      );
    expect(dayExposures).toHaveLength(
      15 + (tgOutcome?.exposureEventsRecorded ?? 0),
    );

    const allSpaceHighlights = await spaceDb.db
      .select({ id: highlights.id, text: highlights.text })
      .from(highlights)
      .where(eq(highlights.spaceId, mainSpaceId));

    const telegramText = sentTelegramTexts[0] ?? "";
    const recordedEventIds = new Set(dayExposures.map((r) => r.clientEventId));
    let renderedCount = 0;
    let omittedCount = 0;
    for (const hl of allSpaceHighlights) {
      const marker = hl.text.slice(0, 40);
      const tgEventId = computeDigestExposureEventId(
        mainSpaceId,
        truncDate,
        "telegram",
        `highlight:${hl.id}`,
      );
      if (telegramText.includes(marker)) {
        renderedCount += 1;
        expect(recordedEventIds.has(tgEventId)).toBe(true);
      } else {
        omittedCount += 1;
        expect(recordedEventIds.has(tgEventId)).toBe(false);
      }
    }
    expect(renderedCount).toBe(tgOutcome?.exposureEventsRecorded ?? -1);
    expect(omittedCount).toBeGreaterThan(0);
  });

  test("scans remaining due Spaces and propagates scheduler dispatch failures for retry", async () => {
    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          digest: {
            enabled: true,
            cadence: "daily",
            localSendHour: 13,
            timezone: "UTC",
            channels: { email: true, telegram: false },
          },
        },
      })
      .where(eq(spaces.id, noEmailSpaceId));

    const attempt1Dispatched = new Map<string, string>();
    const flakyTransport: JobTransport = {
      async trigger({ payload, idempotencyKey }) {
        const spaceId = payload.spaceId ?? "";
        if (spaceId === mainSpaceId) {
          throw new Error("Trigger.dev returned HTTP 503");
        }
        attempt1Dispatched.set(spaceId, idempotencyKey);
        return { runId: `run_1_${spaceId}` };
      },
    };

    const dueNowMs = () => Date.parse("2026-12-03T13:05:00.000Z");
    let caught: unknown = null;
    try {
      await runScheduledDigestsTaskAttempt({
        spaceDb,
        jobTransport: flakyTransport,
        nowMs: dueNowMs,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScheduledDigestsDispatchError);
    if (caught instanceof ScheduledDigestsDispatchError) {
      expect(caught.result.failedDispatches).toBe(1);
      expect(caught.result.failedSpaceIds).toEqual([mainSpaceId]);
      expect(caught.result.dispatchedJobs).toBeGreaterThanOrEqual(1);
    }
    expect(attempt1Dispatched.has(noEmailSpaceId)).toBe(true);

    const healthyTransport = createInMemoryJobTransport();
    const retryResult = await runScheduledDigestsTaskAttempt({
      spaceDb,
      jobTransport: healthyTransport,
      nowMs: dueNowMs,
    });
    expect(retryResult.failedDispatches).toBe(0);
    expect(retryResult.failedSpaceIds).toEqual([]);
    const retriedMain = healthyTransport.runs.find(
      (r) => r.payload.spaceId === mainSpaceId,
    );
    const retriedNoEmail = healthyTransport.runs.find(
      (r) => r.payload.spaceId === noEmailSpaceId,
    );
    expect(retriedMain).toBeDefined();
    expect(retriedNoEmail?.idempotencyKey).toBe(
      attempt1Dispatched.get(noEmailSpaceId),
    );
  });

  test("schedules delayed recovery for in_flight slots and sweeps stale sending rows from the hourly scheduler", async () => {
    const abandonedId = randomUUID();
    const abandonedDate = "2026-12-07";
    const abandonedAt = new Date("2026-12-07T13:05:00.000Z");

    await spaceDb.db.insert(digestDeliveries).values({
      id: abandonedId,
      spaceId: mainSpaceId,
      digestDate: abandonedDate,
      channel: "email",
      status: "sending",
      itemCount: 1,
      createdAt: abandonedAt,
      updatedAt: abandonedAt,
    });

    const scheduledRecoveries: DigestRecoveryScheduleInput[] = [];
    const sentEmails: TaskSendDigestEmailInput[] = [];
    const sentTelegrams: TaskSendDigestTelegramInput[] = [];

    const immediateRetry = await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs: () => Date.parse("2026-12-07T13:05:05.000Z"),
        scheduleRecovery: async (input) => {
          scheduledRecoveries.push(input);
        },
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "re_abandoned_1" };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: "tg_abandoned_1" };
        },
      },
    );

    const emailInFlight = immediateRetry.channels.find(
      (ch) => ch.channel === "email",
    );
    const tgSent = immediateRetry.channels.find(
      (ch) => ch.channel === "telegram",
    );
    expect(emailInFlight?.status).toBe("skipped");
    expect(emailInFlight?.reason).toBe("in_flight");
    expect(emailInFlight?.reclaimAfterIso).not.toBeNull();
    expect(tgSent?.status).toBe("sent");
    expect(sentEmails).toHaveLength(0);
    expect(sentTelegrams).toHaveLength(1);
    expect(scheduledRecoveries).toHaveLength(1);
    const recovery = scheduledRecoveries[0];
    expect(recovery?.spaceId).toBe(mainSpaceId);
    expect(recovery?.digestDate).toBe(abandonedDate);
    expect(recovery?.delayUntil.getTime()).toBeGreaterThan(
      abandonedAt.getTime() + 15 * 60 * 1000,
    );

    const offHourTransport = createInMemoryJobTransport();
    const hourlyReclaimScan = await executeScheduledDigests({
      spaceDb,
      jobTransport: offHourTransport,
      spaceId: mainSpaceId,
      nowMs: () => Date.parse("2026-12-07T14:00:00.000Z"),
    });
    expect(hourlyReclaimScan.dispatchedJobs).toBe(1);
    expect(hourlyReclaimScan.skippedNotDue).toBe(0);
    expect(offHourTransport.runs[0]?.payload).toEqual({
      spaceId: mainSpaceId,
      deliveryId: abandonedId,
    });

    const delayedRun = await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs: () => recovery?.delayUntil.getTime() ?? Date.now(),
        scheduleRecovery: async (input) => {
          scheduledRecoveries.push(input);
        },
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "re_abandoned_recovered" };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: "tg_should_not_resend" };
        },
      },
    );

    expect(
      delayedRun.channels.find((ch) => ch.channel === "email")?.status,
    ).toBe("sent");
    expect(
      delayedRun.channels.find((ch) => ch.channel === "telegram")?.reason,
    ).toBe("already_sent");
    expect(sentEmails).toHaveLength(1);
    expect(sentTelegrams).toHaveLength(1);
    expect(scheduledRecoveries).toHaveLength(1);
  });

  test("preserves original deliveryId and digestDate across local midnight for delayed recovery and hourly sweeps", async () => {
    const preMidnightDate = "2026-12-08";
    const abandonedEmailId = randomUUID();
    const abandonedAt = new Date("2026-12-09T04:55:00.000Z");

    await spaceDb.db.insert(digestDeliveries).values({
      id: abandonedEmailId,
      spaceId: mainSpaceId,
      digestDate: preMidnightDate,
      channel: "email",
      status: "sending",
      itemCount: 1,
      createdAt: abandonedAt,
      updatedAt: abandonedAt,
    });

    const scheduledRecoveries: DigestRecoveryScheduleInput[] = [];
    const sentEmails: TaskSendDigestEmailInput[] = [];

    await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId },
      {
        spaceDb,
        nowMs: () => Date.parse("2026-12-09T04:55:05.000Z"),
        scheduleRecovery: async (input) => {
          scheduledRecoveries.push(input);
        },
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "re_should_not_send_yet" };
        },
        sendTelegram: async () => ({ messageId: "tg_pre_midnight" }),
      },
    );

    expect(scheduledRecoveries).toHaveLength(1);
    const recovery = scheduledRecoveries[0];
    expect(recovery?.deliveryId).toBe(abandonedEmailId);
    expect(recovery?.digestDate).toBe(preMidnightDate);

    const recoveredAcrossMidnight = await runDailyDigestTaskAttempt(
      { spaceId: mainSpaceId, deliveryId: recovery?.deliveryId },
      {
        spaceDb,
        nowMs: () => recovery?.delayUntil.getTime() ?? Date.now(),
        scheduleRecovery: async (input) => {
          scheduledRecoveries.push(input);
        },
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: "re_cross_midnight" };
        },
        sendTelegram: async () => {
          throw new Error("Telegram should not run during email slot recovery");
        },
      },
    );

    expect(recoveredAcrossMidnight.digestDate).toBe(preMidnightDate);
    expect(recoveredAcrossMidnight.channels).toHaveLength(1);
    expect(recoveredAcrossMidnight.channels[0]?.channel).toBe("email");
    expect(recoveredAcrossMidnight.channels[0]?.status).toBe("sent");
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toContain(preMidnightDate);

    const nextDayRows = await spaceDb.db
      .select({ id: digestDeliveries.id })
      .from(digestDeliveries)
      .where(
        and(
          eq(digestDeliveries.spaceId, mainSpaceId),
          eq(digestDeliveries.digestDate, "2026-12-09"),
        ),
      );
    expect(nextDayRows).toHaveLength(0);

    const sweepAbandonedId = randomUUID();
    const sweepAbandonedAt = new Date("2026-12-10T04:55:00.000Z");
    await spaceDb.db.insert(digestDeliveries).values({
      id: sweepAbandonedId,
      spaceId: mainSpaceId,
      digestDate: "2026-12-09",
      channel: "email",
      status: "sending",
      itemCount: 1,
      createdAt: sweepAbandonedAt,
      updatedAt: sweepAbandonedAt,
    });

    const sweepTransport = createInMemoryJobTransport();
    const crossMidnightSweep = await executeScheduledDigests({
      spaceDb,
      jobTransport: sweepTransport,
      spaceId: mainSpaceId,
      nowMs: () => Date.parse("2026-12-10T06:00:00.000Z"),
    });
    expect(crossMidnightSweep.dispatchedJobs).toBe(1);
    expect(sweepTransport.runs[0]?.payload).toEqual({
      spaceId: mainSpaceId,
      deliveryId: sweepAbandonedId,
    });
  });
});
