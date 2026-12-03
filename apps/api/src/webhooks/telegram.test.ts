import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  captureEvents,
  chunks,
  documents,
  highlights,
  projectItems,
  projects,
  type SpaceDb,
  sources,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  computeJobIdempotencyKey,
  createInMemoryJobTransport,
  type JobTransport,
} from "@almetia/jobs";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../app";
import { type FetchLike, sha256Hex } from "../auth/jwks";
import {
  claimTelegramLinkToken,
  createTelegramLinkToken,
  getTelegramStatus,
  unlinkTelegramSpace,
} from "../services/telegram";
import { verifyTelegramWebhookSecret } from "./telegram";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_A = "b2511111-1111-4111-8111-111111111111";
const USER_B = "b2522222-2222-4222-8222-222222222222";
const WEBHOOK_SECRET = "almetia_tg_secret_token_for_tests_2026";
const BOT_USERNAME = "AlmetiaPilotBot";

describe("apps/api Telegram webhook and linking lifecycle (B25/S1)", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let jwtA = "";
  let jwtB = "";
  let patWriteA = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'tg-a@almetia.test'),
        (${USER_B}, 'tg-b@almetia.test')
      on conflict (id) do nothing
    `;
    const rowsA = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A));
    const rowsB = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B));
    spaceAId = rowsA[0]?.id ?? "";
    spaceBId = rowsB[0]?.id ?? "";
    if (!spaceAId || !spaceBId) {
      throw new Error("Expected Telegram test Spaces");
    }

    await spaceDb.client`
      delete from private.telegram_links where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from private.telegram_link_tokens where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.capture_events where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.project_items where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.projects where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.chunks where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.highlights where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.documents where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      delete from public.sources where space_id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;
    await spaceDb.client`
      update public.spaces
         set plan = 'trial',
             trial_ends_at = now() + interval '14 days'
       where id in (${spaceAId}::uuid, ${spaceBId}::uuid)
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "tg-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "tg-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);
    jwtB = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "tg-k1" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);

    patWriteA = "alm_pat_b25_telegram_write_scope_test_token";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceAId}::uuid, 'b25-pat', ${sha256Hex(patWriteA)}, ${["space:read", "space:write"]})
      on conflict (token_hash) do nothing
    `;
  });

  afterAll(async () => {
    await spaceDb.close();
  });

  test("verifyTelegramWebhookSecret uses SHA-256 timingSafeEqual and webhook enforces 503/401 [criterion:B25-LINK-1] [prop:b25-telegram-webhook-gate]", async () => {
    expect(verifyTelegramWebhookSecret(WEBHOOK_SECRET, WEBHOOK_SECRET)).toBe(
      true,
    );
    expect(verifyTelegramWebhookSecret("short", WEBHOOK_SECRET)).toBe(false);
    expect(verifyTelegramWebhookSecret(undefined, WEBHOOK_SECRET)).toBe(false);

    const jobTransport = createInMemoryJobTransport();
    const unconfiguredApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
      telegram: { webhookSecret: "", botUsername: "" },
    });
    const res503 = await unconfiguredApp.request("/webhooks/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(res503.status).toBe(503);

    const configuredApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
      telegram: {
        webhookSecret: WEBHOOK_SECRET,
        botUsername: BOT_USERNAME,
      },
    });
    const res401 = await configuredApp.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "wrong-secret",
      },
      body: JSON.stringify({ update_id: 2 }),
    });
    expect(res401.status).toBe(401);

    const patRes = await configuredApp.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${patWriteA}` },
    });
    expect(patRes.status).toBe(403);
  });

  test("handles 10-minute one-time /start linking, foreign chat rejection, private-chat gating, URL and text capture, #project-alias routing, dedupe, lapsed Space, and unlink [criterion:B25-LINK-1] [criterion:B25-CAPTURE-1]", async () => {
    let clockMs = Date.now();
    const replies: { chatId: number; text: string }[] = [];
    const jobTransport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
      billing: { nowMs: () => clockMs },
      telegram: {
        webhookSecret: WEBHOOK_SECRET,
        botUsername: BOT_USERNAME,
        nowMs: () => clockMs,
        sendReply: async (msg) => {
          replies.push(msg);
        },
      },
    });

    const projectId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const inserted = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: "AI Research",
            emailAlias: "ai-research",
          })
          .returning({ id: projects.id });
        return inserted[0]?.id ?? "";
      },
    );
    expect(projectId).not.toBe("");

    const postWebhook = (payload: Record<string, unknown>) =>
      app.request("/webhooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(payload),
      });

    const groupRes = await postWebhook({
      update_id: 1001,
      message: {
        message_id: 1,
        chat: { id: -100777888, type: "supergroup", title: "Public Group" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        text: "https://example.com/group-ignored",
      },
    });
    expect(groupRes.status).toBe(200);
    expect(await groupRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "non_private_chat",
    });

    const unlinkedRes = await postWebhook({
      update_id: 1002,
      message: {
        message_id: 2,
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        text: "https://example.com/unlinked-ignored",
      },
    });
    expect(unlinkedRes.status).toBe(200);
    expect(await unlinkedRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "unlinked_chat",
    });

    const expiredTokenRes = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(expiredTokenRes.status).toBe(200);
    const expiredTokenJson = (await expiredTokenRes.json()) as {
      deepLinkUrl: string;
    };
    const expiredRawToken = new URL(
      expiredTokenJson.deepLinkUrl,
    ).searchParams.get("start");
    expect(expiredRawToken).toMatch(/^[A-Za-z0-9_-]{32}$/);

    clockMs += 11 * 60_000;
    const expiredClaimRes = await postWebhook({
      update_id: 1003,
      message: {
        message_id: 3,
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: {
          id: 600001,
          is_bot: false,
          username: "ada_reader",
          first_name: "Ada",
        },
        text: `/start ${expiredRawToken ?? ""}`,
      },
    });
    expect(expiredClaimRes.status).toBe(200);
    expect(await expiredClaimRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "expired",
    });

    const tokenARes = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(tokenARes.status).toBe(200);
    const tokenAJson = (await tokenARes.json()) as {
      deepLinkUrl: string;
      botUsername: string;
      expiresAt: string;
    };
    expect(tokenAJson.botUsername).toBe(BOT_USERNAME);
    const rawTokenA = new URL(tokenAJson.deepLinkUrl).searchParams.get("start");
    expect(rawTokenA).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const linkRes = await postWebhook({
      update_id: 1004,
      message: {
        message_id: 4,
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: {
          id: 600001,
          is_bot: false,
          username: "ada_reader",
          first_name: "Ada",
        },
        text: `/start ${rawTokenA ?? ""}`,
      },
    });
    expect(linkRes.status).toBe(200);
    expect(await linkRes.json()).toEqual({
      ok: true,
      action: "linked",
      spaceId: spaceAId,
    });

    const replayTokenRes = await postWebhook({
      update_id: 1005,
      message: {
        message_id: 5,
        chat: { id: 600002, type: "private" },
        from: { id: 600002, is_bot: false, first_name: "Intruder" },
        text: `/start ${rawTokenA ?? ""}`,
      },
    });
    expect(replayTokenRes.status).toBe(200);
    expect(await replayTokenRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "already_used",
    });

    const tokenBRes = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwtB}` },
    });
    expect(tokenBRes.status).toBe(200);
    const rawTokenB = new URL(
      ((await tokenBRes.json()) as { deepLinkUrl: string }).deepLinkUrl,
    ).searchParams.get("start");

    const hijackRes = await postWebhook({
      update_id: 1006,
      message: {
        message_id: 6,
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        text: `/start ${rawTokenB ?? ""}`,
      },
    });
    expect(hijackRes.status).toBe(200);
    expect(await hijackRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "chat_already_linked",
    });

    const statusARes = await app.request("/v1/telegram/status", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(statusARes.status).toBe(200);
    const statusA = (await statusARes.json()) as {
      linked: boolean;
      botConfigured: boolean;
      link: { telegramUsername: string | null } | null;
    };
    expect(statusA.linked).toBe(true);
    expect(statusA.botConfigured).toBe(true);
    expect(statusA.link?.telegramUsername).toBe("ada_reader");

    const urlCapturePayload = {
      update_id: 1007,
      message: {
        message_id: 7,
        date: Math.floor(clockMs / 1000),
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: {
          id: 600001,
          is_bot: false,
          username: "ada_reader",
          first_name: "Ada",
        },
        text: "Read https://example.com/papers/memory?utm_source=tg #ai-research",
      },
    };
    const urlRes = await postWebhook(urlCapturePayload);
    expect(urlRes.status).toBe(200);
    const urlJson = (await urlRes.json()) as {
      action: string;
      documentsCreated: number;
      cacheJobsDispatched: number;
      projectId: string | null;
      resolvedToInbox: boolean;
      documentIds: string[];
    };
    expect(urlJson.action).toBe("captured_urls");
    expect(urlJson.documentsCreated).toBe(1);
    expect(urlJson.cacheJobsDispatched).toBe(1);
    expect(urlJson.projectId).toBe(projectId);
    expect(urlJson.resolvedToInbox).toBe(false);

    const dupUrlRes = await postWebhook(urlCapturePayload);
    expect(dupUrlRes.status).toBe(200);
    const dupUrlJson = (await dupUrlRes.json()) as { deduplicated: boolean };
    expect(dupUrlJson.deduplicated).toBe(true);

    const unknownAliasRes = await postWebhook({
      update_id: 1008,
      message: {
        message_id: 8,
        chat: { id: 600001, type: "private" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        text: "https://example.com/papers/fallback #missing-proj",
      },
    });
    expect(unknownAliasRes.status).toBe(200);
    const unknownAliasJson = (await unknownAliasRes.json()) as {
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(unknownAliasJson.projectId).toBeNull();
    expect(unknownAliasJson.resolvedToInbox).toBe(true);

    const textRes = await postWebhook({
      update_id: 1009,
      message: {
        message_id: 9,
        date: Math.floor(clockMs / 1000),
        chat: { id: 600001, type: "private", username: "ada_reader" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        forward_origin: {
          type: "user",
          sender_user: { first_name: "Alan", last_name: "Kay" },
        },
        text: "Point of view is worth 80 IQ points. #ai-research",
      },
    });
    expect(textRes.status).toBe(200);
    const textJson = (await textRes.json()) as {
      action: string;
      highlightId: string;
      created: boolean;
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(textJson.action).toBe("captured_text");
    expect(textJson.created).toBe(true);
    expect(textJson.projectId).toBe(projectId);
    expect(textJson.resolvedToInbox).toBe(false);

    const tgSources = await spaceDb.db
      .select({ id: sources.id, kind: sources.kind })
      .from(sources)
      .where(and(eq(sources.spaceId, spaceAId), eq(sources.kind, "telegram")));
    expect(tgSources).toHaveLength(1);

    const docs = await spaceDb.db
      .select({
        id: documents.id,
        kind: documents.kind,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
        fetchStatus: documents.fetchStatus,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceAId), isNull(documents.deletedAt)));
    expect(docs).toHaveLength(2);
    for (const d of docs) {
      expect(d.kind).toBe("web");
      expect(d.readingStatus).toBe("inbox");
      expect(d.brainStatus).toBe("none");
      expect(d.fetchStatus).toBe("pending");
    }

    const [hl] = await spaceDb.db
      .select({
        id: highlights.id,
        documentId: highlights.documentId,
        text: highlights.text,
        provenance: highlights.provenance,
        attributedTo: highlights.attributedTo,
      })
      .from(highlights)
      .where(eq(highlights.id, textJson.highlightId));
    expect(hl?.documentId).toBeNull();
    expect(hl?.text).toBe("Point of view is worth 80 IQ points.");
    expect(hl?.provenance).toBe("unverified");
    expect(hl?.attributedTo).toBe("Forwarded from Alan Kay (Telegram)");

    const hlChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(eq(chunks.highlightId, textJson.highlightId));
    expect(hlChunks).toHaveLength(1);

    const projectLinks = await spaceDb.db
      .select({
        documentId: projectItems.documentId,
        highlightId: projectItems.highlightId,
      })
      .from(projectItems)
      .where(eq(projectItems.projectId, projectId));
    expect(projectLinks).toHaveLength(2);

    const queuedCacheJobs = jobTransport.runs.filter(
      (job) => job.taskId === "document.cache_url",
    );
    expect(queuedCacheJobs).toHaveLength(2);

    await spaceDb.client`
      update public.spaces set plan = 'lapsed' where id = ${spaceAId}::uuid
    `;
    try {
      const lapsedWebhookRes = await postWebhook({
        update_id: 1010,
        message: {
          message_id: 10,
          chat: { id: 600001, type: "private" },
          from: { id: 600001, is_bot: false, first_name: "Ada" },
          text: "https://example.com/lapsed-blocked",
        },
      });
      expect(lapsedWebhookRes.status).toBe(200);
      expect(await lapsedWebhookRes.json()).toEqual({
        ok: true,
        ignored: true,
        reason: "space_lapsed",
      });

      const lapsedCreateRes = await app.request("/v1/telegram/link-token", {
        method: "POST",
        headers: { authorization: `Bearer ${jwtA}` },
      });
      expect(lapsedCreateRes.status).toBe(402);

      const lapsedUnlinkRes = await app.request("/v1/telegram/link", {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      });
      expect(lapsedUnlinkRes.status).toBe(200);
      expect(await lapsedUnlinkRes.json()).toEqual({ unlinked: true });
    } finally {
      await spaceDb.client`
        update public.spaces set plan = 'trial', trial_ends_at = now() + interval '14 days' where id = ${spaceAId}::uuid
      `;
    }

    const afterUnlinkRes = await postWebhook({
      update_id: 1011,
      message: {
        message_id: 11,
        chat: { id: 600001, type: "private" },
        from: { id: 600001, is_bot: false, first_name: "Ada" },
        text: "After unlink passage",
      },
    });
    expect(afterUnlinkRes.status).toBe(200);
    expect(await afterUnlinkRes.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "unlinked_chat",
    });

    const tgEvents = await spaceDb.db
      .select({ id: captureEvents.id })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.provider, "telegram"),
        ),
      );
    expect(tgEvents).toHaveLength(3);
    expect(replies.length).toBeGreaterThan(0);
  });

  test("serializes unlinkTelegramSpace with an in-flight token claim so unlinking never leaves a newly committed chat linked", async () => {
    const deps = {
      botUsername: BOT_USERNAME,
      webhookSecret: WEBHOOK_SECRET,
    };
    const created = await createTelegramLinkToken(spaceDb, spaceAId, deps);
    const token = new URL(created.deepLinkUrl).searchParams.get("start");
    expect(token).toBeTruthy();
    if (!token) throw new Error("Missing token");

    let markLocked!: () => void;
    const tokenLocked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let releaseClaim!: () => void;
    const allowClaimCommit = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });

    const inFlightClaimTx = spaceDb.client.begin(async (tx) => {
      const rows = await tx<{ id: string }[]>`
        select id::text as id
          from private.telegram_link_tokens
         where space_id = ${spaceAId}::uuid
           and consumed_at is null
           for update
      `;
      expect(rows).toHaveLength(1);
      const lockedRow = rows[0];
      if (lockedRow === undefined) {
        throw new Error("Missing locked token row");
      }
      markLocked();
      await allowClaimCommit;
      await tx`
        update private.telegram_link_tokens
           set consumed_at = now()
         where id = ${lockedRow.id}::uuid
      `;
      await tx`
        insert into private.telegram_links (
          space_id,
          telegram_chat_id,
          telegram_username,
          telegram_first_name,
          linked_at
        )
        values (
          ${spaceAId}::uuid,
          ${600099}::bigint,
          ${"race_user"},
          ${"Race"},
          now()
        )
        on conflict (space_id) do update
          set telegram_chat_id = excluded.telegram_chat_id
      `;
    });

    await tokenLocked;
    const unlinkPromise = unlinkTelegramSpace(spaceDb, spaceAId, deps);
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseClaim();

    const [, unlinkRes] = await Promise.all([inFlightClaimTx, unlinkPromise]);
    const statusAfterRace = await getTelegramStatus(spaceDb, spaceAId, deps);
    expect(statusAfterRace.linked).toBe(false);
    expect(unlinkRes.unlinked).toBe(true);

    const created2 = await createTelegramLinkToken(spaceDb, spaceAId, deps);
    const token2 = new URL(created2.deepLinkUrl).searchParams.get("start");
    if (!token2) throw new Error("Missing token2");
    await Promise.all([
      claimTelegramLinkToken(
        spaceDb,
        {
          rawToken: token2,
          chatId: 600100,
          username: "race_user_2",
          firstName: "Race2",
        },
        deps,
      ),
      unlinkTelegramSpace(spaceDb, spaceAId, deps),
    ]);
    const statusAfterConcurrent = await getTelegramStatus(
      spaceDb,
      spaceAId,
      deps,
    );
    expect(statusAfterConcurrent.linked).toBe(false);
  });

  test("marks Telegram URL capture failed with 503 on cache-job dispatch outage and recovers automatically on redelivery", async () => {
    let failDispatch = true;
    const dispatchedDocumentIds: string[] = [];
    const flakyTransport: JobTransport = {
      async trigger({ taskId, payload }) {
        if (taskId === "document.cache_url") {
          if (failDispatch) {
            throw new Error("Simulated Trigger.dev outage");
          }
          if (typeof payload.documentId === "string") {
            dispatchedDocumentIds.push(payload.documentId);
          }
        }
        return { runId: `run-${String(dispatchedDocumentIds.length)}` };
      },
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport: flakyTransport,
      telegram: {
        botUsername: BOT_USERNAME,
        webhookSecret: WEBHOOK_SECRET,
        sendReply: async () => {},
      },
    });

    const created = await createTelegramLinkToken(spaceDb, spaceAId, {
      botUsername: BOT_USERNAME,
      webhookSecret: WEBHOOK_SECRET,
    });
    const token = new URL(created.deepLinkUrl).searchParams.get("start");
    if (!token) throw new Error("Missing token");

    const claim = await claimTelegramLinkToken(
      spaceDb,
      {
        rawToken: token,
        chatId: 600201,
        username: "dispatch_retry_user",
        firstName: "Retry",
      },
      {
        botUsername: BOT_USERNAME,
        webhookSecret: WEBHOOK_SECRET,
      },
    );
    expect(claim.kind).toBe("linked");

    const updateBody = {
      update_id: 2050,
      message: {
        message_id: 50,
        chat: { id: 600201, type: "private" },
        from: { id: 600201, is_bot: false, first_name: "Retry" },
        text: "https://example.com/telegram-dispatch-recover-1 https://example.com/telegram-dispatch-recover-2",
      },
    };

    const firstAttempt = await app.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(updateBody),
    });
    expect(firstAttempt.status).toBe(503);

    const [failedEvent] = await spaceDb.db
      .select({
        id: captureEvents.id,
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, "telegram:update:2050"),
        ),
      );
    expect(failedEvent?.state).toBe("failed");
    expect(failedEvent?.errorCode).toBe("dispatch_failed");
    expect(dispatchedDocumentIds).toHaveLength(0);

    failDispatch = false;
    const redelivery = await app.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(updateBody),
    });
    expect(redelivery.status).toBe(200);
    const redeliveryJson = (await redelivery.json()) as {
      ok: boolean;
      action: string;
      cacheJobsDispatched: number;
      documentIds: string[];
    };
    expect(redeliveryJson.ok).toBe(true);
    expect(redeliveryJson.action).toBe("captured_urls");
    expect(redeliveryJson.cacheJobsDispatched).toBe(2);
    expect(redeliveryJson.documentIds).toHaveLength(2);
    expect(dispatchedDocumentIds).toHaveLength(2);

    const [recoveredEvent] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, "telegram:update:2050"),
        ),
      );
    expect(recoveredEvent?.state).toBe("completed");
    expect(recoveredEvent?.resultDocumentId).toBe(
      redeliveryJson.documentIds[0] ?? null,
    );

    const priorFailedUrl = "https://example.com/telegram-prior-failed-doc";
    const [priorFailedDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId: spaceAId,
        kind: "web",
        title: "Prior failed doc",
        canonicalUrl: priorFailedUrl,
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "failed",
        fetchError: "http_error: HTTP 500",
        fetchAttempts: 1,
      })
      .returning({ id: documents.id });
    if (priorFailedDoc === undefined) {
      throw new Error("Missing seeded failed Document");
    }

    const baseKey = computeJobIdempotencyKey("document.cache_url", {
      spaceId: spaceAId,
      documentId: priorFailedDoc.id,
    });
    const observedKeys: string[] = [];
    let failPriorRetry = true;
    const keyCaptureTransport: JobTransport = {
      async trigger({ taskId, idempotencyKey }) {
        if (taskId === "document.cache_url") {
          if (failPriorRetry) {
            throw new Error("Transient dispatch failure");
          }
          observedKeys.push(idempotencyKey);
        }
        return { runId: "run-key-check" };
      },
    };
    const keyApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport: keyCaptureTransport,
      telegram: {
        botUsername: BOT_USERNAME,
        webhookSecret: WEBHOOK_SECRET,
        sendReply: async () => {},
      },
    });
    const priorUpdate = {
      update_id: 2051,
      message: {
        message_id: 51,
        chat: { id: 600201, type: "private" },
        from: { id: 600201, is_bot: false, first_name: "Retry" },
        text: priorFailedUrl,
      },
    };
    const firstRetryOutage = await keyApp.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(priorUpdate),
    });
    expect(firstRetryOutage.status).toBe(503);

    failPriorRetry = false;
    const secondRetryOk = await keyApp.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(priorUpdate),
    });
    expect(secondRetryOk.status).toBe(200);
    expect(observedKeys).toHaveLength(1);
    expect(observedKeys[0]).not.toBe(baseKey);
  });
});
