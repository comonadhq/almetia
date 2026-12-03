import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiApp } from "../../../apps/api/src/app";
import type { FetchLike } from "../../../apps/api/src/auth/jwks";
import { claimTelegramLinkToken } from "../../../apps/api/src/services/telegram";
import { verifyTelegramWebhookSecret } from "../../../apps/api/src/webhooks/telegram";
import { parseTelegramUpdate } from "../../../packages/connectors/src/index";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  highlights,
  projectItems,
  projects,
  type SpaceDb,
  sources,
  spaces,
  withSpaceTransaction,
} from "../../../packages/db/src/index";
import { createInMemoryJobTransport } from "../../../packages/jobs/src/dispatch";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_1 = "e2500001-1111-4111-8111-111111111111";
const USER_2 = "e2500002-2222-4222-8222-222222222222";
const WEBHOOK_SECRET = "pilot_m7_telegram_secret_token_v1";
const BOT_USERNAME = "AlmetiaM7Bot";

describe("M7 B25 Telegram Bot E2E [criterion:B25-LINK-1] [criterion:B25-CAPTURE-1]", () => {
  let spaceDb: SpaceDb;
  let space1Id = "";
  let space2Id = "";
  let jwt1 = "";
  let jwt2 = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_1}, 'm7-tg-1@almetia.test'),
        (${USER_2}, 'm7-tg-2@almetia.test')
      on conflict (id) do nothing
    `;
    const r1 = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    const r2 = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_2));
    space1Id = r1[0]?.id ?? "";
    space2Id = r2[0]?.id ?? "";
    if (!space1Id || !space2Id) {
      throw new Error("Expected M7 Telegram E2E Spaces");
    }

    await spaceDb.client`
      delete from private.telegram_links where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from private.telegram_link_tokens where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.capture_events where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.project_items where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.projects where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.chunks where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.highlights where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.documents where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      delete from public.sources where space_id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;
    await spaceDb.client`
      update public.spaces
         set plan = 'trial',
             trial_ends_at = now() + interval '14 days'
       where id in (${space1Id}::uuid, ${space2Id}::uuid)
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m7-tg-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt1 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m7-tg-k1" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);
    jwt2 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m7-tg-k1" })
      .setSubject(USER_2)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.close();
  });

  test("[criterion:B25-SQL-1] [control:b25-sql-telegram] denies direct authenticated, almetia_agent, and anon access to private.telegram_links and private.telegram_link_tokens", async () => {
    for (const role of ["authenticated", "almetia_agent", "anon"] as const) {
      let deniedCode: string | null = null;
      try {
        await spaceDb.client.begin(async (tx) => {
          await tx`select set_config('role', ${role}, true)`;
          await tx`select count(*) from private.telegram_links`;
        });
      } catch (err) {
        deniedCode =
          typeof err === "object" && err !== null
            ? String(Reflect.get(err, "code") ?? "")
            : null;
      }
      expect(deniedCode).toBe("42501");

      let tokenDeniedCode: string | null = null;
      try {
        await spaceDb.client.begin(async (tx) => {
          await tx`select set_config('role', ${role}, true)`;
          await tx`select count(*) from private.telegram_link_tokens`;
        });
      } catch (err) {
        tokenDeniedCode =
          typeof err === "object" && err !== null
            ? String(Reflect.get(err, "code") ?? "")
            : null;
      }
      expect(tokenDeniedCode).toBe("42501");
    }
  });

  test("[criterion:B25-LINK-1] [criterion:B25-CAPTURE-1] [prop:b25-telegram-link-auth] [prop:b25-telegram-idempotent] [prop:b25-telegram-capture-routing] [prop:b25-telegram-webhook-gate] [control:b25-telegram-link-auth] [control:b25-telegram-capture] executes full Telegram deep-link bind, secret rejection, private-chat filter, URL and text capture, #project-alias routing, dedupe, lapsed-Space 200, and unlink", async () => {
    expect(verifyTelegramWebhookSecret(WEBHOOK_SECRET, WEBHOOK_SECRET)).toBe(
      true,
    );
    expect(verifyTelegramWebhookSecret("wrong", WEBHOOK_SECRET)).toBe(false);
    expect(
      parseTelegramUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: -100, type: "supergroup" },
          text: "https://example.com/nope",
        },
      }).kind,
    ).toBe("ignored");
    const bogusClaim = await claimTelegramLinkToken(spaceDb, {
      rawToken: "nonexistent-token-0123456789abcdef",
      chatId: 799999,
      username: null,
      firstName: null,
    });
    expect(bogusClaim.kind).toBe("invalid_token");

    let clockMs = Date.now();
    const jobTransport = createInMemoryJobTransport();

    const unconfigured = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
      telegram: { webhookSecret: "", botUsername: "" },
    });
    const res503 = await unconfigured.request("/webhooks/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(res503.status).toBe(503);

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
      billing: { nowMs: () => clockMs },
      telegram: {
        webhookSecret: WEBHOOK_SECRET,
        botUsername: BOT_USERNAME,
        nowMs: () => clockMs,
        sendReply: async () => {},
      },
    });

    const badSecretRes = await app.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "invalid-secret",
      },
      body: JSON.stringify({ update_id: 2 }),
    });
    expect(badSecretRes.status).toBe(401);

    const projectId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_1, role: "authenticated" },
      async (tx) => {
        const inserted = await tx
          .insert(projects)
          .values({
            spaceId: space1Id,
            name: "Systems Notes",
            emailAlias: "systems",
          })
          .returning({ id: projects.id });
        return inserted[0]?.id ?? "";
      },
    );

    const tokenRes = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as { deepLinkUrl: string };
    const startToken = new URL(tokenJson.deepLinkUrl).searchParams.get("start");
    expect(startToken).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const postTg = (body: Record<string, unknown>) =>
      app.request("/webhooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(body),
      });

    const linkRes = await postTg({
      update_id: 5001,
      message: {
        message_id: 1,
        chat: { id: 700001, type: "private", username: "m7_reader" },
        from: {
          id: 700001,
          is_bot: false,
          username: "m7_reader",
          first_name: "Grace",
        },
        text: `/start ${startToken ?? ""}`,
      },
    });
    expect(linkRes.status).toBe(200);
    expect(await linkRes.json()).toEqual({
      ok: true,
      action: "linked",
      spaceId: space1Id,
    });

    const token2Res = await app.request("/v1/telegram/link-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt2}` },
    });
    const startToken2 = new URL(
      ((await token2Res.json()) as { deepLinkUrl: string }).deepLinkUrl,
    ).searchParams.get("start");
    const foreignBind = await postTg({
      update_id: 5002,
      message: {
        message_id: 2,
        chat: { id: 700001, type: "private" },
        from: { id: 700001, is_bot: false, first_name: "Grace" },
        text: `/start ${startToken2 ?? ""}`,
      },
    });
    expect(foreignBind.status).toBe(200);
    expect(await foreignBind.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "chat_already_linked",
    });

    const groupDrop = await postTg({
      update_id: 5003,
      message: {
        message_id: 3,
        chat: { id: -100555666, type: "group", title: "Random Group" },
        from: { id: 700001, is_bot: false },
        text: "https://example.com/group-drop",
      },
    });
    expect(groupDrop.status).toBe(200);
    expect(await groupDrop.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "non_private_chat",
    });

    const urlUpdate = {
      update_id: 5004,
      message: {
        message_id: 4,
        date: Math.floor(clockMs / 1000),
        chat: { id: 700001, type: "private", username: "m7_reader" },
        from: { id: 700001, is_bot: false, first_name: "Grace" },
        text: "Great paper: https://example.com/e2e/compilers #systems",
      },
    };
    const urlRes = await postTg(urlUpdate);
    expect(urlRes.status).toBe(200);
    const urlJson = (await urlRes.json()) as {
      documentsCreated: number;
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(urlJson.documentsCreated).toBe(1);
    expect(urlJson.projectId).toBe(projectId);
    expect(urlJson.resolvedToInbox).toBe(false);

    const dupUrlRes = await postTg(urlUpdate);
    expect(dupUrlRes.status).toBe(200);
    expect(
      ((await dupUrlRes.json()) as { deduplicated: boolean }).deduplicated,
    ).toBe(true);

    const textRes = await postTg({
      update_id: 5005,
      message: {
        message_id: 5,
        date: Math.floor(clockMs / 1000),
        chat: { id: 700001, type: "private", username: "m7_reader" },
        from: { id: 700001, is_bot: false, first_name: "Grace" },
        forward_origin: {
          type: "channel",
          chat: { id: -100999888, type: "channel", title: "Compilers Club" },
        },
        text: "A ship in port is safe, but that is not what ships are built for. #systems",
      },
    });
    expect(textRes.status).toBe(200);
    const textJson = (await textRes.json()) as {
      highlightId: string;
      projectId: string | null;
    };
    expect(textJson.projectId).toBe(projectId);

    const [sourceRow] = await spaceDb.db
      .select({ kind: sources.kind })
      .from(sources)
      .where(and(eq(sources.spaceId, space1Id), eq(sources.kind, "telegram")));
    expect(sourceRow?.kind).toBe("telegram");

    const spaceDocs = await spaceDb.db
      .select({
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, space1Id), isNull(documents.deletedAt)));
    expect(spaceDocs).toHaveLength(1);
    expect(spaceDocs[0]).toEqual({
      readingStatus: "inbox",
      brainStatus: "none",
    });

    const [hlRow] = await spaceDb.db
      .select({
        provenance: highlights.provenance,
        attributedTo: highlights.attributedTo,
      })
      .from(highlights)
      .where(eq(highlights.id, textJson.highlightId));
    expect(hlRow?.provenance).toBe("unverified");
    expect(hlRow?.attributedTo).toBe(
      "Forwarded from Compilers Club (Telegram)",
    );

    const memberships = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, projectId));
    expect(memberships).toHaveLength(2);

    const space2Docs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.spaceId, space2Id));
    expect(space2Docs).toHaveLength(0);

    await spaceDb.client`
      update public.spaces set plan = 'lapsed' where id = ${space1Id}::uuid
    `;
    try {
      const lapsedForward = await postTg({
        update_id: 5006,
        message: {
          message_id: 6,
          chat: { id: 700001, type: "private" },
          from: { id: 700001, is_bot: false },
          text: "https://example.com/lapsed-ignored",
        },
      });
      expect(lapsedForward.status).toBe(200);
      expect(await lapsedForward.json()).toEqual({
        ok: true,
        ignored: true,
        reason: "space_lapsed",
      });

      const unlinkWhileLapsed = await app.request("/v1/telegram/link", {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwt1}` },
      });
      expect(unlinkWhileLapsed.status).toBe(200);
      expect(await unlinkWhileLapsed.json()).toEqual({ unlinked: true });
    } finally {
      await spaceDb.client`
        update public.spaces set plan = 'trial', trial_ends_at = now() + interval '14 days' where id = ${space1Id}::uuid
      `;
    }

    const captureCount = await spaceDb.db
      .select({ id: captureEvents.id })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, space1Id),
          eq(captureEvents.provider, "telegram"),
        ),
      );
    expect(captureCount).toHaveLength(2);
    expect(
      jobTransport.runs.filter((r) => r.taskId === "document.cache_url"),
    ).toHaveLength(1);
    clockMs += 1_000;
  });

  test("[criterion:B25-UI-1] [control:b25-portal-telegram-ui] Portal Telegram Bot card uses @almetia/ui over /trpc with 0 raw controls and 0 /v1 calls", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const cardSrc = readFileSync(
      resolve(
        repoRoot,
        "apps/app/src/components/settings/telegram-bot-card.tsx",
      ),
      "utf8",
    );
    expect(cardSrc).toContain('from "@almetia/ui"');
    expect(cardSrc).not.toMatch(/<(?:button|input|select|textarea)\b/);
    expect(cardSrc).not.toContain("/v1/");
  });
});
