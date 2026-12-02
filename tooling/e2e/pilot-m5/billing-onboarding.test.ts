import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  parseSpaceSettings,
  SPACE_DELETE_CONFIRMATION,
  WeeklyLoopMetricsSchema,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { eq, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../../../apps/api/src/app";
import { type FetchLike } from "../../../apps/api/src/auth/jwks";
import type {
  StripeBillingClient,
  StripeOpenCheckoutSession,
} from "../../../apps/api/src/services/billing";
import { signStripeWebhookPayload } from "../../../apps/api/src/webhooks/stripe";
import { runBackupRestoreDrill } from "../../backup-restore-drill";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const STRIPE_SECRET = "whsec_b18_e2e_stripe_secret_9876543210";
const RESEND_SECRET = "whsec_YjE4X2UyZV9yZXNlbmRfc2VjcmV0Xzk4NzY1NA==";
const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function createTestStripeClient(cancelled: string[]): StripeBillingClient {
  let seq = 0;
  const openSessionsByCustomer = new Map<string, StripeOpenCheckoutSession[]>();
  return {
    async createCustomer({ spaceId }) {
      seq += 1;
      return { id: `cus_e2e_${spaceId.slice(0, 8)}_${String(seq)}` };
    },
    async createCheckoutSession({
      customerId,
      priceId,
      successUrl,
      cancelUrl,
    }) {
      seq += 1;
      const session = {
        id: `cs_e2e_${String(seq)}`,
        url: `https://checkout.stripe.com/c/pay/${priceId}_${String(seq)}`,
      };
      const existing = openSessionsByCustomer.get(customerId) ?? [];
      existing.push({
        id: session.id,
        url: session.url,
        priceId,
        successUrl,
        cancelUrl,
      });
      openSessionsByCustomer.set(customerId, existing);
      return session;
    },
    async listOpenCheckoutSessions(customerId) {
      return [...(openSessionsByCustomer.get(customerId) ?? [])];
    },
    async expireCheckoutSession(sessionId) {
      for (const [custId, list] of openSessionsByCustomer.entries()) {
        openSessionsByCustomer.set(
          custId,
          list.filter((session) => session.id !== sessionId),
        );
      }
    },
    async listCustomerSubscriptions() {
      return [];
    },
    async retrieveSubscription(subscriptionId) {
      return {
        id: subscriptionId,
        status: "active",
        currentPeriodEnd: null,
      };
    },
    async createPortalSession({ customerId }) {
      return { url: `https://billing.stripe.com/p/session/${customerId}` };
    },
    async cancelSubscription(subscriptionId) {
      cancelled.push(subscriptionId);
      return { cancelled: true };
    },
  };
}

function signResend(rawBody: string, secret: string, nowMs: number) {
  const svixId = `msg_e2e_${randomUUID().slice(0, 8)}`;
  const svixTimestamp = String(Math.floor(nowMs / 1_000));
  const keyBytes = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", keyBytes)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`, "utf8")
    .digest("base64");
  return {
    "svix-id": svixId,
    "svix-timestamp": svixTimestamp,
    "svix-signature": `v1,${sig}`,
  };
}

describe("B18/S1 pilot billing, entitlement gate, weekly loop, and backup drill E2E", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: FetchLike;
  let signJwt: (userId: string) => Promise<string>;
  const createdUsers: string[] = [];
  const createdEventPrefix = `evt_b18_e2e_${randomUUID().slice(0, 8)}`;

  async function seedUser(): Promise<{
    readonly userId: string;
    readonly spaceId: string;
    readonly jwt: string;
    readonly inboxSlug: string;
  }> {
    const userId = randomUUID();
    createdUsers.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}, ${`b18-e2e-${userId.slice(0, 8)}@almetia.test`})
    `;
    const [row] = await spaceDb.db
      .select({ id: spaces.id, inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.ownerId, userId))
      .limit(1);
    if (row === undefined) {
      throw new Error(`Expected Space for ${userId}`);
    }
    return {
      userId,
      spaceId: row.id,
      jwt: await signJwt(userId),
      inboxSlug: row.inboxSlug,
    };
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b18-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    signJwt = (userId: string) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b18-e2e-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from private.stripe_webhook_events
      where event_id like ${`${createdEventPrefix}%`}
    `;
    if (createdUsers.length > 0) {
      await spaceDb.client`
        delete from auth.users where id in ${spaceDb.client(createdUsers)}
      `;
    }
    await spaceDb.close();
  });

  test("proves 14-day trial default, 42501 billing column protection, and webhook event_id uniqueness [criterion:B18-SQL-1] [control:b18-sql-trial-billing]", async () => {
    const user = await seedUser();
    const [spaceRow] = await spaceDb.db
      .select({
        plan: spaces.plan,
        trialEndsAt: spaces.trialEndsAt,
      })
      .from(spaces)
      .where(eq(spaces.id, user.spaceId))
      .limit(1);

    expect(spaceRow?.plan).toBe("trial");
    expect(spaceRow?.trialEndsAt).not.toBeNull();
    const diffDays =
      ((spaceRow?.trialEndsAt?.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(diffDays).toBeGreaterThan(13.5);
    expect(diffDays).toBeLessThanOrEqual(14.1);

    let deniedCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: user.userId, role: "authenticated" },
        (tx) =>
          tx.execute(
            sql`update public.spaces set plan = 'pro' where id = ${user.spaceId}`,
          ),
      );
    } catch (error) {
      const candidate =
        typeof error === "object" && error !== null && "cause" in error
          ? error.cause
          : error;
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        "code" in candidate &&
        typeof candidate.code === "string"
      ) {
        deniedCode = candidate.code;
      }
    }
    expect(deniedCode).toBe("42501");

    const uniqueEventId = `${createdEventPrefix}_sql_uniq`;
    await spaceDb.client`
      insert into private.stripe_webhook_events (event_id, event_type, space_id, stripe_created_at, outcome)
      values (${uniqueEventId}, 'checkout.session.completed', ${user.spaceId}, now(), 'applied')
    `;
    let dupCode: string | null = null;
    try {
      await spaceDb.client`
        insert into private.stripe_webhook_events (event_id, event_type, space_id, stripe_created_at, outcome)
        values (${uniqueEventId}, 'checkout.session.completed', ${user.spaceId}, now(), 'applied')
      `;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
      ) {
        dupCode = error.code;
      }
    }
    expect(dupCode).toBe("23505");
  });

  test("proves Stripe webhooks, stale/deleted guards, duplicate 409 checkout, and space.delete Stripe cancel [criterion:B18-STRIPE-1] [prop:b18-stripe-webhooks] [control:b18-stripe-webhooks]", async () => {
    const user = await seedUser();
    const cancelled: string[] = [];
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createTestStripeClient(cancelled),
        priceIdMonthly: "price_e2e_monthly",
        priceIdAnnual: "price_e2e_annual",
        webhookSecret: STRIPE_SECRET,
        nowMs: () => nowMs,
      },
    });

    const checkoutResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({ interval: "annual" }),
    });
    expect(checkoutResp.status).toBe(200);

    const [afterCheckoutSpace] = await spaceDb.db
      .select({ stripeCustomerId: spaces.stripeCustomerId })
      .from(spaces)
      .where(eq(spaces.id, user.spaceId));
    const customerId = afterCheckoutSpace?.stripeCustomerId ?? "";
    expect(customerId.startsWith("cus_e2e_")).toBe(true);

    const postSigned = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    const badSig = await app.request("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${String(nowSec)},v1=${"a".repeat(64)}`,
      },
      body: JSON.stringify({
        id: `${createdEventPrefix}_badsig`,
        type: "checkout.session.completed",
        created: nowSec,
        data: { object: {} },
      }),
    });
    expect(badSig.status).toBe(400);

    const completed = await postSigned({
      id: `${createdEventPrefix}_checkout`,
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: customerId,
          subscription: "sub_e2e_main",
          metadata: { space_id: user.spaceId },
        },
      },
    });
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({
      outcome: "applied",
      plan: "pro",
    });

    const dupCheckout = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({ interval: "monthly" }),
    });
    expect(dupCheckout.status).toBe(409);

    const pastDue = await postSigned({
      id: `${createdEventPrefix}_past_due`,
      type: "customer.subscription.updated",
      created: nowSec + 5,
      data: {
        object: {
          id: "sub_e2e_main",
          customer: customerId,
          status: "past_due",
        },
      },
    });
    expect(pastDue.status).toBe(200);
    expect(await pastDue.json()).toMatchObject({
      outcome: "applied",
      plan: "pro",
    });

    const staleDelete = await postSigned({
      id: `${createdEventPrefix}_stale_sub`,
      type: "customer.subscription.deleted",
      created: nowSec + 10,
      data: {
        object: {
          id: "sub_e2e_stale_previous",
          customer: customerId,
          status: "canceled",
        },
      },
    });
    expect(staleDelete.status).toBe(200);
    expect(await staleDelete.json()).toMatchObject({
      outcome: "ignored_stale",
      plan: "pro",
    });

    const deletedSpaceEvent = await postSigned({
      id: `${createdEventPrefix}_deleted_space`,
      type: "customer.subscription.deleted",
      created: nowSec + 15,
      data: {
        object: {
          id: "sub_e2e_ghost",
          customer: "cus_e2e_ghost",
          metadata: { space_id: randomUUID() },
        },
      },
    });
    expect(deletedSpaceEvent.status).toBe(200);
    expect(await deletedSpaceEvent.json()).toMatchObject({
      outcome: "ignored_deleted_space",
      spaceId: null,
    });

    const delResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(delResp.status).toBe(200);
    expect(await delResp.json()).toMatchObject({
      deleted: true,
      stripeCancelled: true,
    });
    expect(cancelled).toEqual(["sub_e2e_main"]);
  });

  test("proves 402 gate across 3 doors and OAuth, sqlite-sync 402 retention, Resend 200 ignored, and allowlist open [criterion:B18-GATE-1] [prop:b18-entitlement-gate] [control:b18-entitlement-gate]", async () => {
    const user = await seedUser();
    const nowMs = Date.now();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      resendWebhookSecret: RESEND_SECRET,
      billing: {
        stripeClient: createTestStripeClient([]),
        priceIdMonthly: "price_e2e_monthly",
        priceIdAnnual: "price_e2e_annual",
        webhookSecret: STRIPE_SECRET,
        nowMs: () => nowMs,
      },
    });

    await spaceDb.client`
      update public.spaces
      set plan = 'trial', trial_ends_at = now() - interval '2 hours'
      where id = ${user.spaceId}
    `;

    const regResp = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "B18 E2E OAuth",
        redirectUris: ["https://oauth.example/cb"],
      }),
    });
    const { clientId } = z
      .object({ clientId: z.string() })
      .parse(await regResp.json());
    const verifier = "e2e-oauth-verifier-string-longer-than-43-characters-ok";
    const challenge = createHash("sha256")
      .update(verifier, "utf8")
      .digest("base64url");

    const auth402 = await app.request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({
        clientId,
        redirectUri: "https://oauth.example/cb",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scopes: ["space:read"],
      }),
    });
    expect(auth402.status).toBe(402);

    const mcp402 = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${user.jwt}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "documents_save_url",
          arguments: { url: "https://example.com/blocked-mcp" },
        },
      }),
    });
    expect(mcp402.status).toBe(200);
    const mcpParsed = z
      .object({
        result: z.object({
          isError: z.boolean(),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcp402.json());
    expect(mcpParsed.result.isError).toBe(true);
    expect(JSON.parse(mcpParsed.result.content[0]?.text ?? "{}")).toMatchObject(
      { error: "payment_required", status: 402 },
    );

    // sqlite-sync keeps 402 op queued and flushes after upgrade to pro.
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(user.spaceId);
    store.enqueueOutbox(
      `e2e-402-${randomUUID()}`,
      "highlight.standalone.create",
      {
        text: "Queued offline during lapsed trial",
        provenance: "verified",
      },
    );

    const appFetch: SyncFetch = (input, init) => {
      const path = new URL(input).pathname + new URL(input).search;
      return Promise.resolve(app.request(path, init));
    };

    const blockedFlush = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: user.jwt,
      nowIso: new Date(nowMs).toISOString(),
      fetchFn: appFetch,
    });
    expect(blockedFlush).toEqual({
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 1,
      requiresSignIn: false,
    });
    expect(store.listOutbox({ status: "queued" })).toHaveLength(1);

    // Resend returns 200 ignored while lapsed.
    const resendBody = JSON.stringify({
      type: "email.received",
      data: {
        email_id: `email_e2e_${randomUUID().slice(0, 8)}`,
        from: "author@example.com",
        to: [`${user.inboxSlug}@inbox.almetia.com`],
        subject: "Ignored lapsed newsletter",
      },
    });
    const resendResp = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signResend(resendBody, RESEND_SECRET, nowMs),
      },
      body: resendBody,
    });
    expect(resendResp.status).toBe(200);
    expect(await resendResp.json()).toMatchObject({
      ignored: true,
      reason: "space_lapsed",
    });

    // Allowlist stays open while lapsed.
    expect(
      (
        await app.request("/v1/billing/status", {
          headers: { authorization: `Bearer ${user.jwt}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/v1/export", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${user.jwt}`,
          },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);

    // Renew to pro -> queued sqlite-sync op flushes cleanly.
    await spaceDb.client`
      update public.spaces set plan = 'pro' where id = ${user.spaceId}
    `;
    const resumedFlush = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: user.jwt,
      nowIso: new Date(nowMs + 120_000).toISOString(),
      fetchFn: appFetch,
    });
    expect(resumedFlush).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    store.close();
  });

  test("proves last_read_at stamping, atomic space.updateSettings, and D16 weeklyLoop [criterion:B18-METRICS-1] [prop:b18-weekly-loop-metrics] [control:b18-weekly-loop-metrics]", async () => {
    const user = await seedUser();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const [doc] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${user.spaceId}, 'web', 'Weekly Loop Doc', 'https://loop.example/1', 'inbox', 'none', 'ready')
      returning id
    `;
    if (doc === undefined) throw new Error("Expected seeded document");

    const pushProgress = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `e2e-read-${randomUUID()}`,
            kind: "document.update_progress",
            documentId: doc.id,
            readingProgress: 0.5,
          },
        ],
      }),
    });
    expect(pushProgress.status).toBe(200);

    const [setA, setB] = await Promise.all([
      app.request("/v1/space/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${user.jwt}`,
        },
        body: JSON.stringify({ onboardingDismissed: true }),
      }),
      app.request("/v1/space/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${user.jwt}`,
        },
        body: JSON.stringify({ dailyRecallLimit: 25 }),
      }),
    ]);
    expect(setA.status).toBe(200);
    expect(setB.status).toBe(200);

    const [row] = await spaceDb.db
      .select({ settings: spaces.settings })
      .from(spaces)
      .where(eq(spaces.id, user.spaceId));
    expect(parseSpaceSettings(row?.settings)).toMatchObject({
      onboardingDismissed: true,
      dailyRecallLimit: 25,
    });

    const hlResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({
        text: "D16 highlight",
        provenance: "verified",
      }),
    });
    const { highlight } = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await hlResp.json());

    await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: highlight.id },
        status: "active",
      }),
    });

    const beforeReview = WeeklyLoopMetricsSchema.parse(
      await (
        await app.request("/v1/metrics/weekly-loop?windowDays=7", {
          headers: { authorization: `Bearer ${user.jwt}` },
        })
      ).json(),
    );
    expect(beforeReview.loopCompleted).toBe(false);

    await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${user.jwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            clientEventId: randomUUID(),
            mode: "reflect",
            subject: { kind: "highlight", highlightId: highlight.id },
            reviewedAt: new Date().toISOString(),
          },
        ],
      }),
    });

    const afterReview = WeeklyLoopMetricsSchema.parse(
      await (
        await app.request("/v1/metrics/weekly-loop?windowDays=7", {
          headers: { authorization: `Bearer ${user.jwt}` },
        })
      ).json(),
    );
    expect(afterReview.loopCompleted).toBe(true);
    expect(afterReview.documentsReadCount).toBe(1);
    expect(afterReview.highlightCount).toBe(1);
    expect(afterReview.recallOrReflectCount).toBe(1);
  });

  test("proves local pg_dump and pg_restore drill with byte-equal counts and FORCE RLS [criterion:B18-UX-BACKUP-1] [control:b18-backup-drill]", async () => {
    const summary = await runBackupRestoreDrill(DB_URL);
    expect(summary.dumpBytes).toBeGreaterThan(0);
    expect(summary.verifiedTables.length).toBe(17);
    expect(summary.forcedRlsTablesChecked).toBe(14);
    expect(summary.authenticatedAccessVerified).toBe(true);
    for (const table of summary.verifiedTables) {
      expect(table.rowCount).toBeGreaterThan(0);
      expect(table.sha256).toHaveLength(64);
    }
  }, 30_000);
});
