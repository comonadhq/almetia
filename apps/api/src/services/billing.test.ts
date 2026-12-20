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
  BillingCheckoutResultSchema,
  BillingPortalResultSchema,
  BillingStatusSchema,
  SPACE_DELETE_CONFIRMATION,
  SpaceSettingsSchema,
  WeeklyLoopMetricsSchema,
} from "@almetia/schemas";
import { eq, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import { API_SCOPES } from "@almetia/schemas";
import { type FetchLike, sha256Hex } from "../auth/jwks";
import {
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "../webhooks/stripe";
import type {
  StripeBillingClient,
  StripeOpenCheckoutSession,
  StripeSubscriptionSnapshot,
  StripeSubscriptionSummary,
} from "./billing";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const STRIPE_WEBHOOK_SECRET = "whsec_b18_billing_test_secret_1234567890";
const RESEND_WEBHOOK_SECRET = "whsec_YjE4X3Jlc2VuZF90ZXN0X3NlY3JldF8xMjM0NTY=";
const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const USER_TRIAL = "b1811111-1111-4111-8111-111111111101";
const USER_EXPIRED = "b1811111-1111-4111-8111-111111111102";
const USER_EXEMPT = "b1811111-1111-4111-8111-111111111103";
const USER_DELETE = "b1811111-1111-4111-8111-111111111104";
const USER_METRICS = "b1811111-1111-4111-8111-111111111105";
const USER_CHECKOUT_RACE = "b1811111-1111-4111-8111-111111111106";
const USER_INVOICE_CANCELED = "b1811111-1111-4111-8111-111111111107";
const USER_DELETE_RACE = "b1811111-1111-4111-8111-111111111108";
const USER_EARLY_DELETE = "b1811111-1111-4111-8111-111111111109";
const USER_DIRECT_RPC = "b1811111-1111-4111-8111-111111111110";
const USER_SINGLE_CONN = "b1811111-1111-4111-8111-111111111111";
const USER_DB_GATE = "b1811111-1111-4111-8111-111111111112";
const ALL_USERS = [
  USER_TRIAL,
  USER_EXPIRED,
  USER_EXEMPT,
  USER_DELETE,
  USER_METRICS,
  USER_CHECKOUT_RACE,
  USER_INVOICE_CANCELED,
  USER_DELETE_RACE,
  USER_EARLY_DELETE,
  USER_DIRECT_RPC,
  USER_SINGLE_CONN,
  USER_DB_GATE,
];

function createStubStripeClient(opts?: {
  readonly failCancel?: boolean;
  readonly cancelledSubs?: string[];
  readonly expiredSessions?: string[];
  readonly createdCustomers?: string[];
  readonly checkoutCalls?: { customerId: string; priceId: string }[];
  readonly customerSubscriptions?: Map<string, StripeSubscriptionSummary[]>;
  readonly subscriptionsById?: Map<string, StripeSubscriptionSnapshot>;
}): StripeBillingClient {
  let seq = 0;
  const openSessionsByCustomer = new Map<string, StripeOpenCheckoutSession[]>();
  return {
    async createCustomer({ spaceId }) {
      seq += 1;
      const id = `cus_b18_${spaceId.slice(0, 8)}_${String(seq)}`;
      opts?.createdCustomers?.push(id);
      return { id };
    },
    async createCheckoutSession({
      customerId,
      priceId,
      successUrl,
      cancelUrl,
    }) {
      seq += 1;
      const session = {
        id: `cs_test_${String(seq)}`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${String(seq)}`,
      };
      opts?.checkoutCalls?.push({ customerId, priceId });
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
      opts?.expiredSessions?.push(sessionId);
      for (const [custId, list] of openSessionsByCustomer.entries()) {
        openSessionsByCustomer.set(
          custId,
          list.filter((session) => session.id !== sessionId),
        );
      }
    },
    async listCustomerSubscriptions(customerId) {
      return [...(opts?.customerSubscriptions?.get(customerId) ?? [])];
    },
    async retrieveSubscription(subscriptionId) {
      const override = opts?.subscriptionsById?.get(subscriptionId);
      if (override !== undefined) {
        return override;
      }
      return {
        id: subscriptionId,
        status: "active",
        currentPeriodEnd: null,
      };
    },
    async createPortalSession({ customerId }) {
      return {
        url: `https://billing.stripe.com/p/session/${customerId}`,
      };
    },
    async cancelSubscription(subscriptionId) {
      if (opts?.failCancel) {
        throw new Error("Simulated Stripe outage");
      }
      opts?.cancelledSubs?.push(subscriptionId);
      return { cancelled: true };
    },
  };
}

function signResendSvix(rawBody: string, secret: string, nowMs: number) {
  const svixId = `msg_b18_${randomUUID().slice(0, 8)}`;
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

describe("B18 billing lifecycle, entitlement gate, and D16 weekly loop metrics", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: FetchLike;
  const jwts = new Map<string, string>();
  const spaceIds = new Map<string, string>();

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`delete from auth.users where id in ${spaceDb.client(ALL_USERS)}`;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b18-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    for (const [idx, userId] of ALL_USERS.entries()) {
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${userId}, ${`b18-user-${String(idx)}@almetia.test`})
      `;
      const [row] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, userId))
        .limit(1);
      if (row === undefined) {
        throw new Error(`Expected Space for ${userId}`);
      }
      spaceIds.set(userId, row.id);

      const jwt = await new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b18-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(key.privateKey);
      jwts.set(userId, jwt);
    }
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from private.stripe_webhook_events
      where event_id like 'evt_b18_%'
    `;
    await spaceDb.client`delete from auth.users where id in ${spaceDb.client(ALL_USERS)}`;
    await spaceDb.close();
  });

  test("verifies Stripe signatures, transitions trial/pro/past_due/lapsed atomically, ignores stale/deleted events, rejects duplicate checkout 409, and cancels Stripe on space.delete [criterion:B18-STRIPE-1]", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const trialSpaceId = spaceIds.get(USER_TRIAL);
    const trialJwt = jwts.get(USER_TRIAL);
    const deleteSpaceId = spaceIds.get(USER_DELETE);
    const deleteJwt = jwts.get(USER_DELETE);
    if (!trialSpaceId || !trialJwt || !deleteSpaceId || !deleteJwt) {
      throw new Error("Expected seeded test principals");
    }

    const checkoutCalls: { customerId: string; priceId: string }[] = [];
    const cancelledSubs: string[] = [];
    const stripeClient = createStubStripeClient({
      checkoutCalls,
      cancelledSubs,
    });

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient,
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
        nowMs: () => nowMs,
      },
    });

    // 1. Fresh sign-up starts on 14-day cardless trial.
    const initialStatusResp = await app.request("/v1/billing/status", {
      headers: { authorization: `Bearer ${trialJwt}` },
    });
    expect(initialStatusResp.status).toBe(200);
    const initialStatus = BillingStatusSchema.parse(
      await initialStatusResp.json(),
    );
    expect(initialStatus.plan).toBe("trial");
    expect(initialStatus.entitlement).toBe("active");
    expect(initialStatus.trialDaysRemaining).toBeGreaterThanOrEqual(13);
    expect(initialStatus.trialDaysRemaining).toBeLessThanOrEqual(14);
    expect(initialStatus.canUpgrade).toBe(true);
    expect(initialStatus.canManageBilling).toBe(false);

    // 2. Reject open-redirect origins (400) and create valid monthly & annual checkout sessions.
    const badRedirectResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({
        interval: "monthly",
        successUrl: "https://evil.example/steal",
      }),
    });
    expect(badRedirectResp.status).toBe(400);

    const monthlyCheckoutResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({ interval: "monthly" }),
    });
    expect(monthlyCheckoutResp.status).toBe(200);
    const monthlyCheckout = BillingCheckoutResultSchema.parse(
      await monthlyCheckoutResp.json(),
    );
    expect(monthlyCheckout.interval).toBe("monthly");
    expect(checkoutCalls[0]?.priceId).toBe("price_monthly_10usd");

    const annualCheckoutResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({ interval: "annual" }),
    });
    expect(annualCheckoutResp.status).toBe(200);
    expect(checkoutCalls[1]?.priceId).toBe("price_annual_96usd");
    const customerId = checkoutCalls[0]?.customerId;
    if (!customerId) throw new Error("Expected Stripe customerId");

    // 3. Signature verification rejects missing, tampered, and expired headers with 400.
    const sampleBody = JSON.stringify({
      id: "evt_b18_bad_sig",
      type: "checkout.session.completed",
      created: nowSec,
      data: { object: {} },
    });
    expect(
      verifyStripeWebhookSignature(
        sampleBody,
        signStripeWebhookPayload(
          sampleBody,
          STRIPE_WEBHOOK_SECRET,
          nowSec - 600,
        ),
        STRIPE_WEBHOOK_SECRET,
        nowMs,
      ),
    ).toBe(false);

    const badSigResp = await app.request("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${String(nowSec)},v1=${"0".repeat(64)}`,
      },
      body: sampleBody,
    });
    expect(badSigResp.status).toBe(400);

    const sendSignedWebhook = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_WEBHOOK_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    // 4. Signed checkout.session.completed moves trial -> pro atomically and deduplicates replays.
    const checkoutEvent = {
      id: "evt_b18_checkout_1",
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: customerId,
          subscription: "sub_b18_active_1",
          client_reference_id: trialSpaceId,
          metadata: { space_id: trialSpaceId },
        },
      },
    };
    const firstDelivery = await sendSignedWebhook(checkoutEvent);
    expect(firstDelivery.status).toBe(200);
    expect(await firstDelivery.json()).toMatchObject({
      received: true,
      outcome: "applied",
      duplicate: false,
      plan: "pro",
    });

    const dupDelivery = await sendSignedWebhook(checkoutEvent);
    expect(dupDelivery.status).toBe(200);
    expect(await dupDelivery.json()).toMatchObject({
      received: true,
      outcome: "applied",
      duplicate: true,
    });

    // 5. Duplicate checkout while already pro fails 409 CONFLICT.
    const dupCheckoutResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({ interval: "monthly" }),
    });
    expect(dupCheckoutResp.status).toBe(409);

    // 6. Billing portal succeeds once customer exists.
    const portalResp = await app.request("/v1/billing/portal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(portalResp.status).toBe(200);
    const portal = BillingPortalResultSchema.parse(await portalResp.json());
    expect(portal.url).toContain(customerId);

    // 7. past_due stays active during Stripe retries; stale subscription ID & out-of-order events are ignored.
    const pastDueResp = await sendSignedWebhook({
      id: "evt_b18_past_due_1",
      type: "customer.subscription.updated",
      created: nowSec + 10,
      data: {
        object: {
          id: "sub_b18_active_1",
          customer: customerId,
          status: "past_due",
          current_period_end: nowSec + 86_400 * 30,
          metadata: { space_id: trialSpaceId },
        },
      },
    });
    expect(pastDueResp.status).toBe(200);
    expect(await pastDueResp.json()).toMatchObject({
      outcome: "applied",
      plan: "pro",
    });

    const writeDuringPastDue = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${trialJwt}`,
      },
      body: JSON.stringify({ name: "Past Due Still Entitled" }),
    });
    expect(writeDuringPastDue.status).toBe(200);

    const staleSubDelete = await sendSignedWebhook({
      id: "evt_b18_stale_sub_delete",
      type: "customer.subscription.deleted",
      created: nowSec + 20,
      data: {
        object: {
          id: "sub_b18_old_replaced",
          customer: customerId,
          status: "canceled",
        },
      },
    });
    expect(staleSubDelete.status).toBe(200);
    expect(await staleSubDelete.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "pro",
    });

    const outOfOrderOld = await sendSignedWebhook({
      id: "evt_b18_out_of_order_old",
      type: "customer.subscription.updated",
      created: nowSec - 5,
      data: {
        object: {
          id: "sub_b18_active_1",
          customer: customerId,
          status: "unpaid",
          metadata: { space_id: trialSpaceId },
        },
      },
    });
    expect(outOfOrderOld.status).toBe(200);
    expect(await outOfOrderOld.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "pro",
    });

    // 8. Deleted Space webhook returns 200 ignored_deleted_space.
    const deletedSpaceWebhook = await sendSignedWebhook({
      id: "evt_b18_deleted_space",
      type: "customer.subscription.deleted",
      created: nowSec + 25,
      data: {
        object: {
          id: "sub_b18_missing",
          customer: "cus_b18_missing",
          metadata: { space_id: "99999999-9999-4999-8999-999999999999" },
        },
      },
    });
    expect(deletedSpaceWebhook.status).toBe(200);
    expect(await deletedSpaceWebhook.json()).toMatchObject({
      received: true,
      outcome: "ignored_deleted_space",
      spaceId: null,
    });

    // 9. unpaid moves pro -> lapsed, invoice.paid recovers lapsed -> pro, deleted moves pro -> lapsed.
    const unpaidResp = await sendSignedWebhook({
      id: "evt_b18_unpaid_1",
      type: "customer.subscription.updated",
      created: nowSec + 30,
      data: {
        object: {
          id: "sub_b18_active_1",
          customer: customerId,
          status: "unpaid",
          metadata: { space_id: trialSpaceId },
        },
      },
    });
    expect(unpaidResp.status).toBe(200);
    expect(await unpaidResp.json()).toMatchObject({
      outcome: "applied",
      plan: "lapsed",
    });

    const paidRecovery = await sendSignedWebhook({
      id: "evt_b18_invoice_paid_1",
      type: "invoice.paid",
      created: nowSec + 40,
      data: {
        object: {
          customer: customerId,
          subscription: "sub_b18_active_1",
          period_end: nowSec + 86_400 * 30,
        },
      },
    });
    expect(paidRecovery.status).toBe(200);
    expect(await paidRecovery.json()).toMatchObject({
      outcome: "applied",
      plan: "pro",
    });

    const deletedSubResp = await sendSignedWebhook({
      id: "evt_b18_sub_deleted_1",
      type: "customer.subscription.deleted",
      created: nowSec + 50,
      data: {
        object: {
          id: "sub_b18_active_1",
          customer: customerId,
          status: "canceled",
        },
      },
    });
    expect(deletedSubResp.status).toBe(200);
    expect(await deletedSubResp.json()).toMatchObject({
      outcome: "applied",
      plan: "lapsed",
    });

    // 10. space.delete cancels active Stripe plan before deletion and fails closed if Stripe cancel fails.
    await spaceDb.client`
      update public.spaces
      set
        plan = 'pro',
        stripe_customer_id = 'cus_b18_delete_target',
        stripe_subscription_id = 'sub_b18_delete_target',
        stripe_subscription_status = 'active'
      where id = ${deleteSpaceId}
    `;

    const failingCancelApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createStubStripeClient({ failCancel: true }),
      },
    });
    const failedDeleteResp = await failingCancelApp.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deleteJwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(failedDeleteResp.status).toBe(502);

    const stillExists = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, deleteSpaceId));
    expect(stillExists).toHaveLength(1);

    const deleteResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deleteJwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(deleteResp.status).toBe(200);
    expect(await deleteResp.json()).toMatchObject({
      deleted: true,
      spaceId: deleteSpaceId,
      stripeCancelled: true,
    });
    expect(cancelledSubs).toEqual(["sub_b18_delete_target"]);
  });

  test("enforces 402 across tRPC, REST, MCP, PAT, OAuth, returns 200 ignored to Resend, and keeps allowlist and beta/comp/core open [criterion:B18-GATE-1] [control:granted-write-billing]", async () => {
    const nowMs = Date.now();
    const expiredSpaceId = spaceIds.get(USER_EXPIRED);
    const expiredJwt = jwts.get(USER_EXPIRED);
    const exemptSpaceId = spaceIds.get(USER_EXEMPT);
    const exemptJwt = jwts.get(USER_EXEMPT);
    if (!expiredSpaceId || !expiredJwt || !exemptSpaceId || !exemptJwt) {
      throw new Error("Expected seeded spaces");
    }

    // Seed an active PAT and an active OAuth token BEFORE lapsing the Space.
    const patToken = `alm_pat_b18_gate_${randomUUID().replace(/-/g, "")}`;
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${expiredSpaceId}, 'b18-gate-pat', ${sha256Hex(patToken)}, ${[...API_SCOPES]})
    `;
    const [patRow] = await spaceDb.client<{ id: string }[]>`
      select id from private.api_tokens where token_hash = ${sha256Hex(patToken)} limit 1
    `;
    if (patRow === undefined) throw new Error("Expected PAT row");

    let fetchReceivedEmailCalled = false;
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      resendWebhookSecret: RESEND_WEBHOOK_SECRET,
      fetchReceivedEmail: async () => {
        fetchReceivedEmailCalled = true;
        throw new Error("Should never fetch email body for lapsed Space");
      },
      billing: {
        stripeClient: createStubStripeClient(),
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        nowMs: () => nowMs,
      },
    });

    // Register OAuth client and mint a valid OAuth token while Space is still in active trial.
    const regResp = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "B18 OAuth Gate Client",
        redirectUris: ["https://client.example/cb"],
      }),
    });
    expect(regResp.status).toBe(201);
    const { clientId } = z
      .object({ clientId: z.string() })
      .parse(await regResp.json());

    const verifier = "b18-oauth-pkce-verifier-value-that-is-over-43-chars-long";
    const challenge = createHash("sha256")
      .update(verifier, "utf8")
      .digest("base64url");

    const [project] = await spaceDb.client<{ id: string }[]>`
      insert into public.projects (space_id, name) values (${expiredSpaceId}, 'B18 Billing Grant Project') returning id
    `;
    if (project === undefined) throw new Error("Expected grant Project");
    const grantSelection = {
      projectIds: [project.id],
      operations: ["documents:read", "projects:write"],
      scopes: ["documents:read", "projects:read", "projects:write"],
      label: "B18 billing grant",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const authActiveResp = await app.request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({
        clientId,
        redirectUri: "https://client.example/cb",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        ...grantSelection,
      }),
    });
    expect(authActiveResp.status).toBe(201);
    const { code } = z
      .object({ code: z.string() })
      .parse(await authActiveResp.json());

    const tokenResp = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "authorization_code",
        clientId,
        redirectUri: "https://client.example/cb",
        code,
        codeVerifier: verifier,
      }),
    });
    expect(tokenResp.status).toBe(200);
    const { access_token: oauthToken, scope } = z
      .object({ access_token: z.string(), scope: z.string() })
      .parse(await tokenResp.json());
    expect(scope.split(" ")).toEqual(grantSelection.scopes);

    // Expire the DB trial_ends_at while plan stays 'trial'.
    await spaceDb.client`
      update public.spaces
      set plan = 'trial', trial_ends_at = now() - interval '1 hour'
      where id = ${expiredSpaceId}
    `;

    const [expiredSpaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, expiredSpaceId))
      .limit(1);
    if (expiredSpaceRow === undefined)
      throw new Error("Expected expiredSpaceRow");

    // Verify 402 on tRPC, REST, MCP, PAT, OAuth token, and OAuth authorize.
    const trpcWrite = await app.request("/trpc/documents.saveUrl", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({
        json: { url: "https://example.com/lapsed-trpc" },
      }),
    });
    expect(trpcWrite.status).toBe(402);

    const ghostreaderDocId = "11111111-1111-4111-8111-111111111111";
    const restGhostreader = await app.request("/v1/brain/ghostreader", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({
        documentId: ghostreaderDocId,
        prompt: "Summarize my notes",
      }),
    });
    expect(restGhostreader.status).toBe(402);

    const restSyncPush = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b18-lapsed-op-${randomUUID()}`,
            kind: "highlight.standalone.create",
            text: "Should be blocked 402",
            provenance: "verified",
          },
        ],
      }),
    });
    expect(restSyncPush.status).toBe(402);

    const patWrite = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patToken}`,
      },
      body: JSON.stringify({ url: "https://example.com/lapsed-pat" }),
    });
    expect(patWrite.status).toBe(402);

    const oauthWrite = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oauthToken}`,
      },
      body: JSON.stringify({
        projectId: project.id,
        items: [{ kind: "document", documentId: ghostreaderDocId }],
      }),
    });
    expect(oauthWrite.status).toBe(402);

    const mcpGhostreader = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${oauthToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "projects_add_items",
          arguments: {
            projectId: project.id,
            items: [{ kind: "document", documentId: ghostreaderDocId }],
          },
        },
      }),
    });
    expect(mcpGhostreader.status).toBe(200);
    const mcpGhostreaderBody = z
      .object({
        result: z.object({
          isError: z.boolean(),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcpGhostreader.json());
    expect(mcpGhostreaderBody.result.isError).toBe(true);
    expect(
      JSON.parse(mcpGhostreaderBody.result.content[0]?.text ?? "{}"),
    ).toMatchObject({
      error: "payment_required",
      status: 402,
    });

    const oauthAuthorizeLapsed = await app.request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({
        clientId,
        redirectUri: "https://client.example/cb",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        ...grantSelection,
      }),
    });
    expect(oauthAuthorizeLapsed.status).toBe(402);

    // Resend inbound webhook returns 200 ignored without writing Capture Events or calling Resend API.
    const resendPayload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: `email_b18_lapsed_${randomUUID().slice(0, 8)}`,
        from: "newsletter@example.com",
        to: [`${expiredSpaceRow.inboxSlug}@inbox.almetia.com`],
        subject: "Ignored while lapsed",
      },
    });
    const resendResp = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signResendSvix(resendPayload, RESEND_WEBHOOK_SECRET, nowMs),
      },
      body: resendPayload,
    });
    expect(resendResp.status).toBe(200);
    expect(await resendResp.json()).toMatchObject({
      ok: true,
      received: true,
      ignored: true,
      reason: "space_lapsed",
    });
    expect(fetchReceivedEmailCalled).toBe(false);

    const lapsedCaptures = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count
      from public.capture_events
      where space_id = ${expiredSpaceId}
    `;
    expect(Number(lapsedCaptures[0]?.count ?? "1")).toBe(0);

    // Allowlist stays open on lapsed Space: reads, listTokens, sync.pull, export, billing, metrics, revokeToken.
    for (const [method, path, body] of [
      ["GET", "/v1/space/me", undefined],
      ["GET", "/v1/space/tokens", undefined],
      ["GET", "/v1/documents", undefined],
      ["GET", "/v1/sync/pull", undefined],
      ["GET", "/v1/billing/status", undefined],
      ["GET", "/v1/metrics/weekly-loop?windowDays=7", undefined],
      ["POST", "/v1/export", {}],
      ["POST", "/v1/billing/checkout", { interval: "monthly" }],
      ["POST", "/v1/space/tokens/revoke", { tokenId: patRow.id }],
    ] as const) {
      const resp = await app.request(path, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          authorization: `Bearer ${expiredJwt}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(resp.status).toBe(200);
    }

    // beta, comp, and core Spaces stay entitled with trial_ends_at = null.
    for (const plan of ["beta", "comp", "core"] as const) {
      await spaceDb.client`
        update public.spaces
        set plan = ${plan}, trial_ends_at = null
        where id = ${exemptSpaceId}
      `;
      const resp = await app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${exemptJwt}`,
        },
        body: JSON.stringify({ name: `Allowed on ${plan}` }),
      });
      expect(resp.status).toBe(200);
    }
  });

  test("stamps documents.last_read_at on updateProgress and sync.push, merges space.updateSettings concurrently, and derives D16 weeklyLoop accurately [criterion:B18-METRICS-1]", async () => {
    const metricsSpaceId = spaceIds.get(USER_METRICS);
    const metricsJwt = jwts.get(USER_METRICS);
    if (!metricsSpaceId || !metricsJwt) {
      throw new Error("Expected metrics Space");
    }

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // Seed two Documents directly with null last_read_at (no Capture Event yet so we isolate read signal!).
    const [docA] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${metricsSpaceId}, 'web', 'Direct Progress Doc', 'https://metrics.example/a', 'inbox', 'none', 'ready')
      returning id
    `;
    const [docB] = await spaceDb.client<{ id: string }[]>`
      insert into public.documents (space_id, kind, title, canonical_url, reading_status, brain_status, fetch_status)
      values (${metricsSpaceId}, 'web', 'Sync Push Progress Doc', 'https://metrics.example/b', 'inbox', 'none', 'ready')
      returning id
    `;
    if (docA === undefined || docB === undefined) {
      throw new Error("Expected seeded docs");
    }

    // 1. progress = 0 leaves last_read_at null; progress > 0 stamps last_read_at via updateProgress AND sync.push.
    const zeroProgressResp = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({ documentId: docA.id, readingProgress: 0 }),
    });
    expect(zeroProgressResp.status).toBe(200);

    const [docAAfterZero] = await spaceDb.client<
      { last_read_at: Date | null }[]
    >`
      select last_read_at from public.documents where id = ${docA.id}
    `;
    expect(docAAfterZero?.last_read_at).toBeNull();

    const positiveProgressResp = await app.request("/v1/documents/progress", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({ documentId: docA.id, readingProgress: 0.45 }),
    });
    expect(positiveProgressResp.status).toBe(200);

    const syncProgressResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b18-sync-progress-${randomUUID()}`,
            kind: "document.update_progress",
            documentId: docB.id,
            readingProgress: 0.72,
          },
        ],
      }),
    });
    expect(syncProgressResp.status).toBe(200);

    const readRows = await spaceDb.client<
      { id: string; last_read_at: Date | null }[]
    >`
      select id, last_read_at from public.documents
      where id in (${docA.id}, ${docB.id})
    `;
    expect(readRows).toHaveLength(2);
    for (const row of readRows) {
      expect(row.last_read_at).not.toBeNull();
    }

    // 2. Concurrent space.updateSettings calls preserve sibling keys atomically.
    const [dismissResp, limitResp, tzResp] = await Promise.all([
      app.request("/v1/space/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${metricsJwt}`,
        },
        body: JSON.stringify({ onboardingDismissed: true }),
      }),
      app.request("/v1/space/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${metricsJwt}`,
        },
        body: JSON.stringify({ dailyRecallLimit: 30 }),
      }),
      app.request("/v1/space/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${metricsJwt}`,
        },
        body: JSON.stringify({ timezone: "Europe/Berlin" }),
      }),
    ]);
    expect(dismissResp.status).toBe(200);
    expect(limitResp.status).toBe(200);
    expect(tzResp.status).toBe(200);

    const [spaceSettingsRow] = await spaceDb.db
      .select({ settings: spaces.settings })
      .from(spaces)
      .where(eq(spaces.id, metricsSpaceId))
      .limit(1);
    const parsedSettings = SpaceSettingsSchema.parse(
      spaceSettingsRow?.settings,
    );
    expect(parsedSettings.onboardingDismissed).toBe(true);
    expect(parsedSettings.onboardingDismissedAt).not.toBeNull();
    expect(parsedSettings.dailyRecallLimit).toBe(30);
    expect(parsedSettings.timezone).toBe("Europe/Berlin");

    // 3. Weekly loop starts false with only Capture/Read, stays false with Highlight + exposure-only review,
    //    and flips true ONLY when Recall or Reflect occurs in-week.
    const step1LoopResp = await app.request(
      "/v1/metrics/weekly-loop?windowDays=7",
      { headers: { authorization: `Bearer ${metricsJwt}` } },
    );
    expect(step1LoopResp.status).toBe(200);
    const step1Loop = WeeklyLoopMetricsSchema.parse(await step1LoopResp.json());
    expect(step1Loop.documentsReadCount).toBe(2);
    expect(step1Loop.hasCaptureOrRead).toBe(true);
    expect(step1Loop.hasHighlight).toBe(false);
    expect(step1Loop.hasRecallOrReflect).toBe(false);
    expect(step1Loop.loopCompleted).toBe(false);
    expect(step1Loop.onboarding.dismissed).toBe(true);

    const hlResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({
        text: "B18 weekly loop highlight",
        provenance: "verified",
      }),
    });
    expect(hlResp.status).toBe(200);
    const { highlight } = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await hlResp.json());

    // Enrol the highlight so review events record cleanly.
    const enrolResp = await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: highlight.id },
        status: "active",
      }),
    });
    expect(enrolResp.status).toBe(200);

    const reviewedAt = new Date().toISOString();

    // Exposure-only review event does NOT satisfy Recall/Reflect!
    const exposureResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            clientEventId: randomUUID(),
            mode: "exposure",
            subject: { kind: "highlight", highlightId: highlight.id },
            reviewedAt,
            surface: "widget",
          },
        ],
      }),
    });
    expect(exposureResp.status).toBe(200);

    const step2LoopResp = await app.request(
      "/v1/metrics/weekly-loop?windowDays=7",
      { headers: { authorization: `Bearer ${metricsJwt}` } },
    );
    expect(step2LoopResp.status).toBe(200);
    const step2Loop = WeeklyLoopMetricsSchema.parse(await step2LoopResp.json());
    expect(step2Loop.hasCaptureOrRead).toBe(true);
    expect(step2Loop.hasHighlight).toBe(true);
    expect(step2Loop.hasRecallOrReflect).toBe(false);
    expect(step2Loop.loopCompleted).toBe(false);
    expect(step2Loop.onboarding.completedSteps.firstReview).toBe(false);

    // Record a Reflect review event -> loopCompleted flips true!
    const reflectResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({
        events: [
          {
            clientEventId: randomUUID(),
            mode: "reflect",
            subject: { kind: "highlight", highlightId: highlight.id },
            reviewedAt,
          },
        ],
      }),
    });
    expect(reflectResp.status).toBe(200);

    // Run export.create -> onboarding.completedSteps.firstExport flips true!
    const exportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${metricsJwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(exportResp.status).toBe(200);

    const step3LoopResp = await app.request(
      "/v1/metrics/weekly-loop?windowDays=7",
      { headers: { authorization: `Bearer ${metricsJwt}` } },
    );
    expect(step3LoopResp.status).toBe(200);
    const step3Loop = WeeklyLoopMetricsSchema.parse(await step3LoopResp.json());
    expect(step3Loop.hasCaptureOrRead).toBe(true);
    expect(step3Loop.hasHighlight).toBe(true);
    expect(step3Loop.hasRecallOrReflect).toBe(true);
    expect(step3Loop.loopCompleted).toBe(true);
    expect(step3Loop.onboarding.completedSteps).toEqual({
      firstCapture: true,
      firstHighlight: true,
      firstReview: true,
      firstExport: true,
    });
  });

  test("prevents multiple payable Checkout sessions across tabs, expires switched intervals, reconciles duplicate subscriptions, and cancels all customer subscriptions on Space delete", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const raceSpaceId = spaceIds.get(USER_CHECKOUT_RACE);
    const raceJwt = jwts.get(USER_CHECKOUT_RACE);
    if (!raceSpaceId || !raceJwt) {
      throw new Error("Expected seeded race test principal");
    }

    const createdCustomers: string[] = [];
    const checkoutCalls: { customerId: string; priceId: string }[] = [];
    const expiredSessions: string[] = [];
    const cancelledSubs: string[] = [];
    const customerSubscriptions = new Map<
      string,
      StripeSubscriptionSummary[]
    >();
    const stripeClient = createStubStripeClient({
      createdCustomers,
      checkoutCalls,
      expiredSessions,
      cancelledSubs,
      customerSubscriptions,
    });

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient,
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
        nowMs: () => nowMs,
      },
    });

    // Two concurrent tabs requesting monthly serialize to one customer and one open session.
    const [tabOneResp, tabTwoResp] = await Promise.all([
      app.request("/v1/billing/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${raceJwt}`,
        },
        body: JSON.stringify({ interval: "monthly" }),
      }),
      app.request("/v1/billing/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${raceJwt}`,
        },
        body: JSON.stringify({ interval: "monthly" }),
      }),
    ]);

    expect(tabOneResp.status).toBe(200);
    expect(tabTwoResp.status).toBe(200);
    const tabOne = BillingCheckoutResultSchema.parse(await tabOneResp.json());
    const tabTwo = BillingCheckoutResultSchema.parse(await tabTwoResp.json());
    expect(createdCustomers).toHaveLength(1);
    expect(tabOne.sessionId).toBe(tabTwo.sessionId);
    expect(tabOne.url).toBe(tabTwo.url);
    expect(checkoutCalls).toHaveLength(1);

    const customerId = checkoutCalls[0]?.customerId;
    if (!customerId) throw new Error("Expected customerId");

    // Switching interval to annual expires the previous open monthly session first.
    const annualResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${raceJwt}`,
      },
      body: JSON.stringify({ interval: "annual" }),
    });
    expect(annualResp.status).toBe(200);
    const annualSession = BillingCheckoutResultSchema.parse(
      await annualResp.json(),
    );
    expect(annualSession.sessionId).not.toBe(tabOne.sessionId);
    expect(expiredSessions).toEqual([tabOne.sessionId]);
    expect(
      (await stripeClient.listOpenCheckoutSessions(customerId)).map(
        (s) => s.id,
      ),
    ).toEqual([annualSession.sessionId]);

    // If Stripe already has a live subscription (before webhook arrives), checkout fails 409.
    customerSubscriptions.set(customerId, [
      { id: "sub_b18_race_primary", status: "active" },
    ]);
    const liveSubConflictResp = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${raceJwt}`,
      },
      body: JSON.stringify({ interval: "annual" }),
    });
    expect(liveSubConflictResp.status).toBe(409);

    const sendSignedWebhook = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_WEBHOOK_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    const firstComplete = await sendSignedWebhook({
      id: "evt_b18_race_checkout_1",
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: customerId,
          subscription: "sub_b18_race_primary",
          client_reference_id: raceSpaceId,
          metadata: { space_id: raceSpaceId },
        },
      },
    });
    expect(firstComplete.status).toBe(200);

    const duplicateComplete = await sendSignedWebhook({
      id: "evt_b18_race_checkout_dup",
      type: "checkout.session.completed",
      created: nowSec + 5,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: customerId,
          subscription: "sub_b18_race_duplicate",
          client_reference_id: raceSpaceId,
          metadata: { space_id: raceSpaceId },
        },
      },
    });
    expect(duplicateComplete.status).toBe(200);
    expect(await duplicateComplete.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "pro",
    });
    expect(cancelledSubs).toContain("sub_b18_race_duplicate");

    // Deleting the Space expires any open Checkout sessions and cancels all active customer subscriptions.
    customerSubscriptions.set(customerId, [
      { id: "sub_b18_race_primary", status: "active" },
      { id: "sub_b18_race_extra", status: "past_due" },
      { id: "sub_b18_race_already_canceled", status: "canceled" },
    ]);
    const deleteResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${raceJwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(deleteResp.status).toBe(200);
    expect(expiredSessions).toContain(annualSession.sessionId);
    expect(cancelledSubs).toEqual([
      "sub_b18_race_duplicate",
      "sub_b18_race_primary",
      "sub_b18_race_extra",
    ]);
  });

  test("ignores invoice.paid and invoice.payment_failed on canceled subscriptions and verifies live Stripe state", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const canceledSpaceId = spaceIds.get(USER_INVOICE_CANCELED);
    const canceledJwt = jwts.get(USER_INVOICE_CANCELED);
    if (!canceledSpaceId || !canceledJwt) {
      throw new Error("Expected seeded canceled invoice principal");
    }

    const subscriptionsById = new Map<string, StripeSubscriptionSnapshot>();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createStubStripeClient({ subscriptionsById }),
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
        nowMs: () => nowMs,
      },
    });

    const sendSignedWebhook = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_WEBHOOK_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    const activateResp = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_activate",
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: "cus_b18_cancel_inv",
          subscription: "sub_b18_cancel_inv",
          client_reference_id: canceledSpaceId,
          metadata: { space_id: canceledSpaceId },
        },
      },
    });
    expect(activateResp.status).toBe(200);

    // Move Space to unpaid/lapsed while Stripe already reports the subscription canceled.
    const unpaidResp = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_unpaid",
      type: "customer.subscription.updated",
      created: nowSec + 10,
      data: {
        object: {
          id: "sub_b18_cancel_inv",
          customer: "cus_b18_cancel_inv",
          status: "unpaid",
          metadata: { space_id: canceledSpaceId },
        },
      },
    });
    expect(unpaidResp.status).toBe(200);

    subscriptionsById.set("sub_b18_cancel_inv", {
      id: "sub_b18_cancel_inv",
      status: "canceled",
      currentPeriodEnd: null,
    });
    const preDeletePaid = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_paid_before_delete",
      type: "invoice.paid",
      created: nowSec + 15,
      data: {
        object: {
          customer: "cus_b18_cancel_inv",
          subscription: "sub_b18_cancel_inv",
          period_end: nowSec + 86_400 * 30,
        },
      },
    });
    expect(preDeletePaid.status).toBe(200);
    expect(await preDeletePaid.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "lapsed",
    });

    const deleteSubResp = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_deleted",
      type: "customer.subscription.deleted",
      created: nowSec + 20,
      data: {
        object: {
          id: "sub_b18_cancel_inv",
          customer: "cus_b18_cancel_inv",
          status: "canceled",
        },
      },
    });
    expect(deleteSubResp.status).toBe(200);
    expect(await deleteSubResp.json()).toMatchObject({
      outcome: "applied",
      plan: "lapsed",
    });

    const lateInvoicePaid = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_paid_late",
      type: "invoice.paid",
      created: nowSec + 60,
      data: {
        object: {
          customer: "cus_b18_cancel_inv",
          subscription: "sub_b18_cancel_inv",
          period_end: nowSec + 86_400 * 30,
        },
      },
    });
    expect(lateInvoicePaid.status).toBe(200);
    expect(await lateInvoicePaid.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "lapsed",
    });

    const lateInvoiceFailed = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_failed_late",
      type: "invoice.payment_failed",
      created: nowSec + 70,
      data: {
        object: {
          customer: "cus_b18_cancel_inv",
          subscription: "sub_b18_cancel_inv",
        },
      },
    });
    expect(lateInvoiceFailed.status).toBe(200);
    expect(await lateInvoiceFailed.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "lapsed",
    });

    const statusResp = await app.request("/v1/billing/status", {
      headers: { authorization: `Bearer ${canceledJwt}` },
    });
    expect(statusResp.status).toBe(200);
    const status = BillingStatusSchema.parse(await statusResp.json());
    expect(status.plan).toBe("lapsed");
    expect(status.entitlement).toBe("lapsed");
    expect(status.stripeSubscriptionStatus).toBe("canceled");

    // Equal-timestamp active update arriving after deletion cannot revive the canceled subscription.
    const sameSecondRevive = await sendSignedWebhook({
      id: "evt_b18_cancel_inv_same_sec_revive",
      type: "customer.subscription.updated",
      created: nowSec + 20,
      data: {
        object: {
          id: "sub_b18_cancel_inv",
          customer: "cus_b18_cancel_inv",
          status: "active",
          metadata: { space_id: canceledSpaceId },
        },
      },
    });
    expect(sameSecondRevive.status).toBe(200);
    expect(await sameSecondRevive.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "lapsed",
    });

    const postReviveStatusResp = await app.request("/v1/billing/status", {
      headers: { authorization: `Bearer ${canceledJwt}` },
    });
    expect(postReviveStatusResp.status).toBe(200);
    const postReviveStatus = BillingStatusSchema.parse(
      await postReviveStatusResp.json(),
    );
    expect(postReviveStatus.plan).toBe("lapsed");
    expect(postReviveStatus.stripeSubscriptionStatus).toBe("canceled");
  });

  test("reconciles equal-timestamp subscription updates against live Stripe state instead of delivery order", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const tieSpaceId = spaceIds.get(USER_TRIAL);
    const tieJwt = jwts.get(USER_TRIAL);
    if (!tieSpaceId || !tieJwt) {
      throw new Error("Expected seeded principal");
    }

    const tieSubId = `sub_b18_tie_${randomUUID().slice(0, 8)}`;
    const tieCustId = `cus_b18_tie_${randomUUID().slice(0, 8)}`;
    const tieCreatedSec = nowSec + 200;

    await spaceDb.client`
      update public.spaces
      set
        plan = 'pro',
        stripe_customer_id = ${tieCustId},
        stripe_subscription_id = ${tieSubId},
        stripe_subscription_status = 'active'
      where id = ${tieSpaceId}
    `;

    const subscriptionsById = new Map<string, StripeSubscriptionSnapshot>([
      [tieSubId, { id: tieSubId, status: "unpaid", currentPeriodEnd: null }],
    ]);
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createStubStripeClient({ subscriptionsById }),
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
        nowMs: () => nowMs,
      },
    });

    const sendSignedWebhook = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_WEBHOOK_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    // Unpaid update arrives first at tieCreatedSec, followed by a same-second stale active update.
    const unpaidFirst = await sendSignedWebhook({
      id: "evt_b18_tie_unpaid_1",
      type: "customer.subscription.updated",
      created: tieCreatedSec,
      data: {
        object: {
          id: tieSubId,
          customer: tieCustId,
          status: "unpaid",
          metadata: { space_id: tieSpaceId },
        },
      },
    });
    expect(unpaidFirst.status).toBe(200);
    expect(await unpaidFirst.json()).toMatchObject({
      outcome: "applied",
      plan: "lapsed",
    });

    const staleActiveSameSec = await sendSignedWebhook({
      id: "evt_b18_tie_active_2",
      type: "customer.subscription.updated",
      created: tieCreatedSec,
      data: {
        object: {
          id: tieSubId,
          customer: tieCustId,
          status: "active",
          metadata: { space_id: tieSpaceId },
        },
      },
    });
    expect(staleActiveSameSec.status).toBe(200);

    const statusResp = await app.request("/v1/billing/status", {
      headers: { authorization: `Bearer ${tieJwt}` },
    });
    expect(statusResp.status).toBe(200);
    const status = BillingStatusSchema.parse(await statusResp.json());
    expect(status.plan).toBe("lapsed");
    expect(status.stripeSubscriptionStatus).toBe("unpaid");
  });

  test("serializes Space deletion with Checkout creation so no Checkout session escapes cleanup", async () => {
    const deleteRaceSpaceId = spaceIds.get(USER_DELETE_RACE);
    const deleteRaceJwt = jwts.get(USER_DELETE_RACE);
    if (!deleteRaceSpaceId || !deleteRaceJwt) {
      throw new Error("Expected seeded delete-race principal");
    }

    const checkoutCalls: { customerId: string; priceId: string }[] = [];
    const stripeClient = createStubStripeClient({ checkoutCalls });

    let signalAuthDeleteReached: () => void = () => {};
    const authDeleteReached = new Promise<void>((resolve) => {
      signalAuthDeleteReached = resolve;
    });
    let releaseAuthDelete: () => void = () => {};
    const authDeleteGate = new Promise<void>((resolve) => {
      releaseAuthDelete = resolve;
    });

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      spaceDelete: {
        supabaseUrl: "https://auth.local",
        supabaseServiceRoleKey: "srv_b18_delete_race_key",
        fetchFn: async () => {
          signalAuthDeleteReached();
          await authDeleteGate;
          await spaceDb.client`delete from auth.users where id = ${USER_DELETE_RACE}`;
          return new Response(JSON.stringify({ deleted: true }), {
            status: 200,
          });
        },
      },
      billing: {
        stripeClient,
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
      },
    });

    const deletePromise = app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deleteRaceJwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });

    try {
      await authDeleteReached;

      let checkoutCompletedEarly = false;
      const checkoutPromise = Promise.resolve(
        app.request("/v1/billing/checkout", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${deleteRaceJwt}`,
          },
          body: JSON.stringify({ interval: "monthly" }),
        }),
      ).then((resp) => {
        checkoutCompletedEarly = true;
        return resp;
      });

      // Give the event loop a tick; shared advisory lock blocks Checkout until delete finishes.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(checkoutCompletedEarly).toBe(false);

      releaseAuthDelete();

      const [deleteResp, checkoutResp] = await Promise.all([
        deletePromise,
        checkoutPromise,
      ]);
      expect(deleteResp.status).toBe(200);
      expect(checkoutResp.status).toBe(404);
      expect(checkoutCalls).toHaveLength(0);
    } finally {
      releaseAuthDelete();
    }
  });

  test("retains cancellation state when customer.subscription.deleted arrives before subscription creation", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const earlySpaceId = spaceIds.get(USER_EARLY_DELETE);
    const earlyJwt = jwts.get(USER_EARLY_DELETE);
    if (!earlySpaceId || !earlyJwt) {
      throw new Error("Expected seeded early-delete principal");
    }

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createStubStripeClient(),
        priceIdMonthly: "price_monthly_10usd",
        priceIdAnnual: "price_annual_96usd",
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        defaultAppUrl: "http://localhost:3601",
        nowMs: () => nowMs,
      },
    });

    const sendSignedWebhook = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      return app.request("/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeWebhookPayload(
            raw,
            STRIPE_WEBHOOK_SECRET,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    const earlyDelete = await sendSignedWebhook({
      id: "evt_b18_early_del_1",
      type: "customer.subscription.deleted",
      created: nowSec + 10,
      data: {
        object: {
          id: "sub_b18_early_del",
          customer: "cus_b18_early_del",
          status: "canceled",
          metadata: { space_id: earlySpaceId },
        },
      },
    });
    expect(earlyDelete.status).toBe(200);
    expect(await earlyDelete.json()).toMatchObject({
      received: true,
      outcome: "applied",
      plan: "lapsed",
    });

    const delayedCreate = await sendSignedWebhook({
      id: "evt_b18_early_del_delayed_create",
      type: "customer.subscription.created",
      created: nowSec,
      data: {
        object: {
          id: "sub_b18_early_del",
          customer: "cus_b18_early_del",
          status: "active",
          metadata: { space_id: earlySpaceId },
        },
      },
    });
    expect(delayedCreate.status).toBe(200);
    expect(await delayedCreate.json()).toMatchObject({
      received: true,
      outcome: "ignored_stale",
      plan: "lapsed",
    });

    const statusResp = await app.request("/v1/billing/status", {
      headers: { authorization: `Bearer ${earlyJwt}` },
    });
    expect(statusResp.status).toBe(200);
    const status = BillingStatusSchema.parse(await statusResp.json());
    expect(status.plan).toBe("lapsed");
    expect(status.stripeSubscriptionStatus).toBe("canceled");

    // A later brand-new subscription can still activate the Space.
    const resubscribe = await sendSignedWebhook({
      id: "evt_b18_early_del_resub",
      type: "checkout.session.completed",
      created: nowSec + 50,
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          customer: "cus_b18_early_del",
          subscription: "sub_b18_early_del_new",
          metadata: { space_id: earlySpaceId },
        },
      },
    });
    expect(resubscribe.status).toBe(200);
    expect(await resubscribe.json()).toMatchObject({
      received: true,
      outcome: "applied",
      plan: "pro",
    });
  });

  test("blocks direct authenticated public.delete_space_account() when Space has Stripe resources while allowing backend space.delete after cleanup", async () => {
    const directSpaceId = spaceIds.get(USER_DIRECT_RPC);
    const directJwt = jwts.get(USER_DIRECT_RPC);
    if (!directSpaceId || !directJwt) {
      throw new Error("Expected seeded direct-rpc principal");
    }

    await spaceDb.client`
      update public.spaces
      set
        plan = 'pro',
        stripe_customer_id = 'cus_b18_direct_rpc',
        stripe_subscription_id = 'sub_b18_direct_rpc',
        stripe_subscription_status = 'active'
      where id = ${directSpaceId}
    `;

    let deniedCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_DIRECT_RPC, role: "authenticated" },
        (tx) => tx.execute(sql`select * from public.delete_space_account()`),
      );
    } catch (error) {
      let current: unknown = error;
      for (let i = 0; i < 4 && current && typeof current === "object"; i += 1) {
        if ("code" in current && typeof current.code === "string") {
          deniedCode = current.code;
          break;
        }
        current = "cause" in current ? current.cause : null;
      }
    }
    expect(deniedCode).toBe("42501");

    const stillPresent = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, directSpaceId));
    expect(stillPresent).toHaveLength(1);

    const cancelledSubs: string[] = [];
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createStubStripeClient({ cancelledSubs }),
      },
    });
    const deleteResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${directJwt}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(deleteResp.status).toBe(200);
    expect(cancelledSubs).toEqual(["sub_b18_direct_rpc"]);

    const afterDelete = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, directSpaceId));
    expect(afterDelete).toHaveLength(0);
  });

  test("completes Space deletion with Stripe cleanup using a single pooled connection (max: 1)", async () => {
    const singleSpaceId = spaceIds.get(USER_SINGLE_CONN);
    const singleJwt = jwts.get(USER_SINGLE_CONN);
    if (!singleSpaceId || !singleJwt) {
      throw new Error("Expected seeded single-conn principal");
    }

    await spaceDb.client`
      update public.spaces
      set
        plan = 'pro',
        stripe_customer_id = 'cus_b18_single_conn',
        stripe_subscription_id = 'sub_b18_single_conn',
        stripe_subscription_status = 'active'
      where id = ${singleSpaceId}
    `;

    const singleConnDb = bootSpaceDb({ connectionString: DB_URL, max: 1 });
    const cancelledSubs: string[] = [];
    try {
      const app = createApiApp({
        spaceDb: singleConnDb,
        jwks: { jwksUrl: "https://jwks.local/b18", fetchFn: jwksFetch },
        jobTransport: createInMemoryJobTransport(),
        billing: {
          stripeClient: createStubStripeClient({ cancelledSubs }),
        },
      });

      const deleteResult = await Promise.race([
        Promise.resolve(
          app.request("/v1/space", {
            method: "DELETE",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${singleJwt}`,
            },
            body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
          }),
        ),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 1_500),
        ),
      ]);

      expect(deleteResult).not.toBe("timeout");
      if (deleteResult === "timeout") {
        throw new Error("Pool deadlocked under max: 1");
      }
      expect(deleteResult.status).toBe(200);
      expect(cancelledSubs).toEqual(["sub_b18_single_conn"]);
    } finally {
      await singleConnDb.close();
    }
  });

  test("blocks direct authenticated SQL/PostgREST mutations and RPCs on lapsed Spaces while keeping reads open", async () => {
    const dbGateSpaceId = spaceIds.get(USER_DB_GATE);
    if (!dbGateSpaceId) {
      throw new Error("Expected seeded db-gate principal");
    }

    const existingDocId = randomUUID();
    const captureEventId = randomUUID();
    await spaceDb.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status, fetch_status)
      values (${existingDocId}, ${dbGateSpaceId}, 'web', 'Original Entitled Doc', 'inbox', 'none', 'ready')
    `;
    await spaceDb.client`
      insert into public.capture_events (id, space_id, provider, idempotency_key, payload_digest, payload, state)
      values (${captureEventId}, ${dbGateSpaceId}, 'web_clip', 'b18-db-gate-1', 'digest-1', '{}'::jsonb, 'received')
    `;

    // Expire the Space trial so it is lapsed.
    await spaceDb.client`
      update public.spaces
      set plan = 'trial', trial_ends_at = now() - interval '1 hour'
      where id = ${dbGateSpaceId}
    `;

    const extractCode = (error: unknown): string | null => {
      let current: unknown = error;
      for (let i = 0; i < 4 && current && typeof current === "object"; i += 1) {
        if ("code" in current && typeof current.code === "string") {
          return current.code;
        }
        current = "cause" in current ? current.cause : null;
      }
      return null;
    };

    // 1. Direct authenticated SELECT stays open for reads and exports.
    const readableDocs = await withSpaceTransaction(
      spaceDb,
      { userId: USER_DB_GATE, role: "authenticated" },
      (tx) =>
        tx.execute(
          sql`select id, title from public.documents where id = ${existingDocId}::uuid`,
        ),
    );
    expect(Array.from(readableDocs)).toHaveLength(1);

    // 2. Direct authenticated INSERT fails 42501.
    let insertCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_DB_GATE, role: "authenticated" },
        (tx) =>
          tx.execute(sql`
            insert into public.documents (id, space_id, kind, title, reading_status, brain_status, fetch_status)
            values (${randomUUID()}::uuid, ${dbGateSpaceId}::uuid, 'web', 'Bypassed Insert', 'inbox', 'none', 'ready')
          `),
      );
    } catch (error) {
      insertCode = extractCode(error);
    }
    expect(insertCode).toBe("42501");

    // 3. Direct authenticated UPDATE and DELETE match 0 rows and leave data untouched.
    const updatedRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_DB_GATE, role: "authenticated" },
      (tx) =>
        tx.execute(sql`
          update public.documents
          set title = 'Bypassed Edit'
          where id = ${existingDocId}::uuid
          returning id
        `),
    );
    expect(Array.from(updatedRows)).toHaveLength(0);

    const deletedRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_DB_GATE, role: "authenticated" },
      (tx) =>
        tx.execute(sql`
          delete from public.documents
          where id = ${existingDocId}::uuid
          returning id
        `),
    );
    expect(Array.from(deletedRows)).toHaveLength(0);

    const spaceUpdatedRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_DB_GATE, role: "authenticated" },
      (tx) =>
        tx.execute(sql`
          update public.spaces
          set name = 'Bypassed Space Rename'
          where id = ${dbGateSpaceId}::uuid
          returning id
        `),
    );
    expect(Array.from(spaceUpdatedRows)).toHaveLength(0);

    // 4. Direct authenticated mutating SECURITY DEFINER RPCs fail 42501.
    let rotateCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_DB_GATE, role: "authenticated" },
        (tx) => tx.execute(sql`select * from public.rotate_space_inbox_slug()`),
      );
    } catch (error) {
      rotateCode = extractCode(error);
    }
    expect(rotateCode).toBe("42501");

    let discardCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_DB_GATE, role: "authenticated" },
        (tx) =>
          tx.execute(
            sql`select * from public.discard_capture_event(${dbGateSpaceId}::uuid, ${captureEventId}::uuid)`,
          ),
      );
    } catch (error) {
      discardCode = extractCode(error);
    }
    expect(discardCode).toBe("42501");

    // 5. Renewing to pro restores direct authenticated writes cleanly.
    await spaceDb.client`
      update public.spaces
      set plan = 'pro'
      where id = ${dbGateSpaceId}
    `;
    const renewedUpdate = await withSpaceTransaction(
      spaceDb,
      { userId: USER_DB_GATE, role: "authenticated" },
      (tx) =>
        tx.execute(sql`
          update public.documents
          set title = 'Renewed Edit'
          where id = ${existingDocId}::uuid
          returning title
        `),
    );
    expect(Array.from(renewedUpdate)).toHaveLength(1);
  });
});
