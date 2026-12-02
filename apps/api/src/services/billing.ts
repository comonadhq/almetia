import { type AlmetiaDb, type SpaceDb, spaces, users } from "@almetia/db";
import {
  type BillingCheckoutInput,
  type BillingCheckoutResult,
  type BillingPortalInput,
  type BillingPortalResult,
  type BillingStatus,
  computeSpaceBillingStatus,
  type SpacePlan,
  SpacePlanSchema,
  type StripeSubscriptionStatus,
  StripeSubscriptionStatusSchema,
} from "@almetia/schemas";
import { eq, sql } from "drizzle-orm";
import Stripe from "stripe";
import { z } from "zod";
import type { CancelStripeSubscriptionResult } from "./export";

export interface StripeOpenCheckoutSession {
  readonly id: string;
  readonly url: string | null;
  readonly priceId: string | null;
  readonly successUrl: string | null;
  readonly cancelUrl: string | null;
}

export interface StripeSubscriptionSummary {
  readonly id: string;
  readonly status: StripeSubscriptionStatus;
}

export interface StripeSubscriptionSnapshot {
  readonly id: string;
  readonly status: StripeSubscriptionStatus;
  readonly currentPeriodEnd: Date | null;
}

export interface StripeBillingClient {
  readonly createCustomer: (input: {
    readonly spaceId: string;
    readonly email: string | null;
  }) => Promise<{ readonly id: string }>;
  readonly createCheckoutSession: (input: {
    readonly customerId: string;
    readonly priceId: string;
    readonly spaceId: string;
    readonly successUrl: string;
    readonly cancelUrl: string;
  }) => Promise<{ readonly id: string; readonly url: string }>;
  readonly listOpenCheckoutSessions: (
    customerId: string,
  ) => Promise<readonly StripeOpenCheckoutSession[]>;
  readonly expireCheckoutSession: (sessionId: string) => Promise<void>;
  readonly listCustomerSubscriptions: (
    customerId: string,
  ) => Promise<readonly StripeSubscriptionSummary[]>;
  readonly retrieveSubscription: (
    subscriptionId: string,
  ) => Promise<StripeSubscriptionSnapshot | null>;
  readonly createPortalSession: (input: {
    readonly customerId: string;
    readonly returnUrl: string;
  }) => Promise<{ readonly url: string }>;
  readonly cancelSubscription: (
    subscriptionId: string,
  ) => Promise<{ readonly cancelled: boolean }>;
}

export interface BillingDeps {
  readonly stripeClient?: StripeBillingClient | undefined;
  readonly stripeSecretKey?: string | undefined;
  readonly priceIdMonthly?: string | undefined;
  readonly priceIdAnnual?: string | undefined;
  readonly defaultAppUrl?: string | undefined;
  readonly allowedRedirectOrigins?: readonly string[] | undefined;
  readonly webhookSecret?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export type BillingSessionOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "unavailable"; readonly message: string }
  | { readonly kind: "upstream_error"; readonly message: string };

export const StripeWebhookEventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  created: z.number().int().nonnegative(),
  data: z.object({
    object: z.record(z.string(), z.unknown()),
  }),
});
export type ParsedStripeWebhookEvent = z.infer<typeof StripeWebhookEventSchema>;

export const StripeWebhookOutcomeSchema = z.enum([
  "applied",
  "ignored_stale",
  "ignored_deleted_space",
  "ignored_unhandled",
]);
export type StripeWebhookOutcome = z.infer<typeof StripeWebhookOutcomeSchema>;

export interface ApplyStripeWebhookResult {
  readonly eventId: string;
  readonly eventType: string;
  readonly outcome: StripeWebhookOutcome;
  readonly duplicate: boolean;
  readonly spaceId: string | null;
  readonly plan: SpacePlan | null;
}

export const SPACE_BILLING_LOCK_NAMESPACE = "almetia:billing:checkout";

const DEFAULT_APP_URL = "http://localhost:3601";
const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3601",
  "http://127.0.0.1:3601",
  "https://app.almetia.com",
] as const;

const UuidSchema = z.uuid();

const SpaceBillingRowSchema = z.object({
  id: z.uuid(),
  owner_id: z.uuid(),
  plan: SpacePlanSchema,
  trial_ends_at: z.union([z.date(), z.string()]).nullable(),
  stripe_customer_id: z.string().nullable(),
  stripe_subscription_id: z.string().nullable(),
  stripe_subscription_status: StripeSubscriptionStatusSchema.nullable(),
  current_period_end: z.union([z.date(), z.string()]).nullable(),
});

const ExistingWebhookRowSchema = z.object({
  outcome: StripeWebhookOutcomeSchema,
  space_id: z.uuid().nullable(),
});

const StripeIdRefSchema = z.union([
  z.string().min(1),
  z.object({ id: z.string().min(1) }),
]);

function toNullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

function isStripeResourceMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "resource_missing") return true;
  if ("statusCode" in error && error.statusCode === 404) return true;
  return false;
}

/** Wraps the official Stripe SDK behind `StripeBillingClient`. */
export function createStripeBillingClient(
  secretKey: string,
): StripeBillingClient {
  const stripe = new Stripe(secretKey);

  return {
    async createCustomer({ spaceId, email }) {
      const customer = await stripe.customers.create({
        ...(email !== null ? { email } : {}),
        metadata: { space_id: spaceId },
      });
      return { id: customer.id };
    },

    async createCheckoutSession({
      customerId,
      priceId,
      spaceId,
      successUrl,
      cancelUrl,
    }) {
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        client_reference_id: spaceId,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata: { space_id: spaceId, price_id: priceId },
        subscription_data: {
          metadata: { space_id: spaceId },
        },
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      if (session.url === null || session.url.length === 0) {
        throw new Error("Stripe Checkout session missing redirect URL");
      }
      return { id: session.id, url: session.url };
    },

    async listOpenCheckoutSessions(customerId) {
      const sessions = await stripe.checkout.sessions.list({
        customer: customerId,
        status: "open",
        limit: 100,
      });
      return sessions.data.map((session) => ({
        id: session.id,
        url: session.url,
        priceId: session.metadata?.price_id ?? null,
        successUrl: session.success_url,
        cancelUrl: session.cancel_url,
      }));
    },

    async expireCheckoutSession(sessionId) {
      try {
        await stripe.checkout.sessions.expire(sessionId);
      } catch (error) {
        if (isStripeResourceMissingError(error)) {
          return;
        }
        throw error;
      }
    },

    async listCustomerSubscriptions(customerId) {
      const subscriptions = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
      });
      const out: StripeSubscriptionSummary[] = [];
      for (const subscription of subscriptions.data) {
        const parsedStatus = StripeSubscriptionStatusSchema.safeParse(
          subscription.status,
        );
        if (parsedStatus.success) {
          out.push({ id: subscription.id, status: parsedStatus.data });
        }
      }
      return out;
    },

    async retrieveSubscription(subscriptionId) {
      try {
        const subscription =
          await stripe.subscriptions.retrieve(subscriptionId);
        const parsedStatus = StripeSubscriptionStatusSchema.safeParse(
          subscription.status,
        );
        if (!parsedStatus.success) {
          return null;
        }
        const itemPeriodEnd = subscription.items.data[0]?.current_period_end;
        return {
          id: subscription.id,
          status: parsedStatus.data,
          currentPeriodEnd: extractUnixSecondsDate(itemPeriodEnd),
        };
      } catch (error) {
        if (isStripeResourceMissingError(error)) {
          return null;
        }
        throw error;
      }
    },

    async createPortalSession({ customerId, returnUrl }) {
      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
      return { url: session.url };
    },

    async cancelSubscription(subscriptionId) {
      try {
        const result = await stripe.subscriptions.cancel(subscriptionId);
        return { cancelled: result.status === "canceled" };
      } catch (error) {
        if (isStripeResourceMissingError(error)) {
          return { cancelled: false };
        }
        throw error;
      }
    },
  };
}

function resolveStripeClient(deps?: BillingDeps): StripeBillingClient | null {
  if (deps?.stripeClient !== undefined) {
    return deps.stripeClient;
  }
  const secretKey = (
    deps?.stripeSecretKey ?? process.env.STRIPE_SECRET_KEY
  )?.trim();
  if (!secretKey) {
    return null;
  }
  return createStripeBillingClient(secretKey);
}

function resolveDefaultAppUrl(deps?: BillingDeps): string {
  const raw = (
    deps?.defaultAppUrl ??
    process.env.ALMETIA_APP_URL ??
    DEFAULT_APP_URL
  ).trim();
  return raw.replace(/\/+$/, "");
}

function resolveAllowedOrigins(deps?: BillingDeps): Set<string> {
  const origins = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  try {
    origins.add(new URL(resolveDefaultAppUrl(deps)).origin);
  } catch {
    // Fallback to default allowed origins if app URL is malformed.
  }
  if (deps?.allowedRedirectOrigins !== undefined) {
    for (const candidate of deps.allowedRedirectOrigins) {
      try {
        origins.add(new URL(candidate).origin);
      } catch {
        // Ignore unparseable configured origin entries.
      }
    }
  }
  return origins;
}

function validateRedirectUrl(
  candidate: string,
  allowedOrigins: ReadonlySet<string>,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!allowedOrigins.has(parsed.origin)) {
    return null;
  }
  return parsed.toString();
}

function isEntitledStripeSubscriptionStatus(
  status: StripeSubscriptionStatus | null,
): boolean {
  return status === "active" || status === "trialing" || status === "past_due";
}

function isCancellableStripeSubscriptionStatus(
  status: StripeSubscriptionStatus | null,
): boolean {
  return (
    status !== null && status !== "canceled" && status !== "incomplete_expired"
  );
}

function isTerminalSubscriptionStatus(
  status: StripeSubscriptionStatus | null,
): boolean {
  return status === "canceled" || status === "incomplete_expired";
}

function isTerminalOrPausedSubscriptionStatus(
  status: StripeSubscriptionStatus | null,
): boolean {
  return isTerminalSubscriptionStatus(status) || status === "paused";
}

function mapSubscriptionStatusToPlan(
  subStatus: StripeSubscriptionStatus,
  currentPlan: SpacePlan,
): SpacePlan {
  switch (subStatus) {
    case "active":
    case "trialing":
      return "pro";
    case "past_due":
      return currentPlan === "beta" ||
        currentPlan === "comp" ||
        currentPlan === "core"
        ? currentPlan
        : "pro";
    case "unpaid":
    case "canceled":
    case "incomplete_expired":
    case "paused":
      return "lapsed";
    case "incomplete":
      return currentPlan;
    default: {
      const exhaustive: never = subStatus;
      return exhaustive;
    }
  }
}

function hasActivePaidSubscription(row: {
  readonly plan: SpacePlan;
  readonly stripe_subscription_id: string | null;
  readonly stripe_subscription_status: StripeSubscriptionStatus | null;
}): boolean {
  if (
    row.plan === "pro" ||
    row.plan === "core" ||
    row.plan === "beta" ||
    row.plan === "comp"
  ) {
    return true;
  }
  return (
    row.stripe_subscription_id !== null &&
    isEntitledStripeSubscriptionStatus(row.stripe_subscription_status)
  );
}

/** Reads and computes the caller's Space billing status inside an RLS transaction. */
export async function getSpaceBillingStatus(
  tx: AlmetiaDb,
  spaceId: string,
  nowMs: number = Date.now(),
): Promise<BillingStatus | null> {
  const rows = await tx
    .select({
      plan: spaces.plan,
      trialEndsAt: spaces.trialEndsAt,
      currentPeriodEnd: spaces.currentPeriodEnd,
      stripeCustomerId: spaces.stripeCustomerId,
      stripeSubscriptionId: spaces.stripeSubscriptionId,
      stripeSubscriptionStatus: spaces.stripeSubscriptionStatus,
    })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);

  const row = rows[0];
  if (row === undefined) {
    return null;
  }

  return computeSpaceBillingStatus(
    {
      plan: SpacePlanSchema.parse(row.plan),
      trialEndsAt: row.trialEndsAt,
      currentPeriodEnd: row.currentPeriodEnd,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      stripeSubscriptionStatus: StripeSubscriptionStatusSchema.nullable().parse(
        row.stripeSubscriptionStatus,
      ),
    },
    nowMs,
  );
}

/** Creates or reuses a single Stripe Checkout session for a `trial` or `lapsed` Space. */
export async function createCheckoutSession(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: BillingCheckoutInput,
  deps?: BillingDeps,
): Promise<BillingSessionOutcome<BillingCheckoutResult>> {
  return spaceDb.db.transaction(async (tx) => {
    await tx.execute(sql`
      select pg_advisory_xact_lock(
        hashtext(${SPACE_BILLING_LOCK_NAMESPACE}),
        hashtext(${actor.spaceId})
      )
    `);

    const rawSpaces = await tx.execute(sql`
      select
        id,
        owner_id,
        plan,
        trial_ends_at,
        stripe_customer_id,
        stripe_subscription_id,
        stripe_subscription_status,
        current_period_end
      from public.spaces
      where id = ${actor.spaceId}
      limit 1
    `);
    const spaceRows = z
      .array(SpaceBillingRowSchema)
      .parse(Array.from(rawSpaces));
    const spaceRow = spaceRows[0];
    if (spaceRow === undefined) {
      return { kind: "not_found", message: "Space not found" };
    }

    if (hasActivePaidSubscription(spaceRow)) {
      return {
        kind: "conflict",
        message:
          "Space already has an active plan. Manage billing from the customer portal.",
      };
    }

    const allowedOrigins = resolveAllowedOrigins(deps);
    const appBaseUrl = resolveDefaultAppUrl(deps);
    const successUrl = validateRedirectUrl(
      input.successUrl ?? `${appBaseUrl}/settings?billing=success`,
      allowedOrigins,
    );
    const cancelUrl = validateRedirectUrl(
      input.cancelUrl ?? `${appBaseUrl}/settings?billing=canceled`,
      allowedOrigins,
    );
    if (successUrl === null || cancelUrl === null) {
      return {
        kind: "bad_request",
        message: "Redirect URL origin is not allowed",
      };
    }

    const priceId = (
      input.interval === "monthly"
        ? (deps?.priceIdMonthly ?? process.env.STRIPE_PRICE_ID_MONTHLY)
        : (deps?.priceIdAnnual ?? process.env.STRIPE_PRICE_ID_ANNUAL)
    )?.trim();
    const stripeClient = resolveStripeClient(deps);
    if (stripeClient === null || !priceId) {
      return {
        kind: "unavailable",
        message: "Stripe billing is not configured",
      };
    }

    let customerId = spaceRow.stripe_customer_id;
    if (customerId === null) {
      const userRows = await tx
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, actor.userId))
        .limit(1);
      const email = userRows[0]?.email ?? null;
      try {
        const created = await stripeClient.createCustomer({
          spaceId: actor.spaceId,
          email,
        });
        const updated = await tx.execute(sql`
          update public.spaces
          set stripe_customer_id = coalesce(stripe_customer_id, ${created.id})
          where id = ${actor.spaceId}
          returning stripe_customer_id
        `);
        const persisted = z
          .array(z.object({ stripe_customer_id: z.string().min(1) }))
          .parse(Array.from(updated));
        customerId = persisted[0]?.stripe_customer_id ?? created.id;
      } catch {
        return {
          kind: "upstream_error",
          message: "Stripe customer creation failed",
        };
      }
    }

    try {
      const customerSubscriptions =
        await stripeClient.listCustomerSubscriptions(customerId);
      if (
        customerSubscriptions.some((sub) =>
          isEntitledStripeSubscriptionStatus(sub.status),
        )
      ) {
        return {
          kind: "conflict",
          message:
            "Space already has an active plan. Manage billing from the customer portal.",
        };
      }

      const openSessions =
        await stripeClient.listOpenCheckoutSessions(customerId);
      const reusableSession = openSessions.find(
        (session) =>
          session.url !== null &&
          session.url.length > 0 &&
          session.priceId === priceId &&
          session.successUrl === successUrl &&
          session.cancelUrl === cancelUrl,
      );

      for (const openSession of openSessions) {
        if (openSession.id === reusableSession?.id) {
          continue;
        }
        try {
          await stripeClient.expireCheckoutSession(openSession.id);
        } catch {
          const refreshedSubscriptions =
            await stripeClient.listCustomerSubscriptions(customerId);
          if (
            refreshedSubscriptions.some((sub) =>
              isEntitledStripeSubscriptionStatus(sub.status),
            )
          ) {
            return {
              kind: "conflict",
              message:
                "Space already has an active plan. Manage billing from the customer portal.",
            };
          }
          return {
            kind: "upstream_error",
            message: "Stripe checkout session expiration failed",
          };
        }
      }

      if (reusableSession !== undefined && reusableSession.url !== null) {
        return {
          kind: "ok",
          value: {
            sessionId: reusableSession.id,
            url: reusableSession.url,
            interval: input.interval,
          },
        };
      }

      const session = await stripeClient.createCheckoutSession({
        customerId,
        priceId,
        spaceId: actor.spaceId,
        successUrl,
        cancelUrl,
      });
      return {
        kind: "ok",
        value: {
          sessionId: session.id,
          url: session.url,
          interval: input.interval,
        },
      };
    } catch {
      return {
        kind: "upstream_error",
        message: "Stripe checkout session creation failed",
      };
    }
  });
}

/** Creates a Stripe Billing Portal session for a Space with an existing Stripe customer. */
export async function createPortalSession(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: BillingPortalInput,
  deps?: BillingDeps,
): Promise<BillingSessionOutcome<BillingPortalResult>> {
  const allowedOrigins = resolveAllowedOrigins(deps);
  const appBaseUrl = resolveDefaultAppUrl(deps);
  const returnUrl = validateRedirectUrl(
    input.returnUrl ?? `${appBaseUrl}/settings`,
    allowedOrigins,
  );
  if (returnUrl === null) {
    return {
      kind: "bad_request",
      message: "Return URL origin is not allowed",
    };
  }

  const rawSpaces = await spaceDb.db.execute(sql`
    select stripe_customer_id
    from public.spaces
    where id = ${actor.spaceId}
    limit 1
  `);
  const spaceRows = z
    .array(z.object({ stripe_customer_id: z.string().nullable() }))
    .parse(Array.from(rawSpaces));
  const spaceRow = spaceRows[0];
  if (spaceRow === undefined) {
    return { kind: "not_found", message: "Space not found" };
  }
  if (spaceRow.stripe_customer_id === null) {
    return {
      kind: "bad_request",
      message: "No Stripe billing account exists for this Space yet",
    };
  }

  const stripeClient = resolveStripeClient(deps);
  if (stripeClient === null) {
    return {
      kind: "unavailable",
      message: "Stripe billing is not configured",
    };
  }

  try {
    const session = await stripeClient.createPortalSession({
      customerId: spaceRow.stripe_customer_id,
      returnUrl,
    });
    return { kind: "ok", value: { url: session.url } };
  } catch {
    return {
      kind: "upstream_error",
      message: "Stripe billing portal session creation failed",
    };
  }
}

/** Cancels a Space's active Stripe subscriptions and open Checkout sessions before account deletion. */
export async function cancelStripePlan(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly userId: string;
    readonly tx?: AlmetiaDb | undefined;
  },
  deps?: BillingDeps,
): Promise<CancelStripeSubscriptionResult> {
  const executor = input.tx ?? spaceDb.db;
  const rawSpaces = await executor.execute(sql`
    select stripe_customer_id, stripe_subscription_id, stripe_subscription_status
    from public.spaces
    where id = ${input.spaceId}
    limit 1
  `);
  const rows = z
    .array(
      z.object({
        stripe_customer_id: z.string().nullable(),
        stripe_subscription_id: z.string().nullable(),
        stripe_subscription_status: StripeSubscriptionStatusSchema.nullable(),
      }),
    )
    .parse(Array.from(rawSpaces));
  const row = rows[0];
  const hasStoredCancellableSub =
    row !== undefined &&
    row.stripe_subscription_id !== null &&
    row.stripe_subscription_status !== "canceled" &&
    row.stripe_subscription_status !== "incomplete_expired";
  if (
    row === undefined ||
    (!hasStoredCancellableSub && row.stripe_customer_id === null)
  ) {
    return { ok: true, cancelled: false };
  }

  const stripeClient = resolveStripeClient(deps);
  if (stripeClient === null) {
    return {
      ok: false,
      status: 503,
      message:
        "Stripe billing client is not configured to cancel the active subscription",
    };
  }

  try {
    const subscriptionIds = new Set<string>();
    if (hasStoredCancellableSub && row.stripe_subscription_id !== null) {
      subscriptionIds.add(row.stripe_subscription_id);
    }

    if (row.stripe_customer_id !== null) {
      const openSessions = await stripeClient.listOpenCheckoutSessions(
        row.stripe_customer_id,
      );
      for (const openSession of openSessions) {
        await stripeClient.expireCheckoutSession(openSession.id);
      }

      const customerSubs = await stripeClient.listCustomerSubscriptions(
        row.stripe_customer_id,
      );
      for (const sub of customerSubs) {
        if (isCancellableStripeSubscriptionStatus(sub.status)) {
          subscriptionIds.add(sub.id);
        }
      }
    }

    let cancelledAny = false;
    for (const subscriptionId of subscriptionIds) {
      const result = await stripeClient.cancelSubscription(subscriptionId);
      if (result.cancelled) {
        cancelledAny = true;
      }
    }
    return { ok: true, cancelled: cancelledAny };
  } catch {
    return {
      ok: false,
      status: 502,
      message: "Stripe subscription cancellation failed",
    };
  }
}

function extractStripeId(value: unknown): string | null {
  const parsed = StripeIdRefSchema.safeParse(value);
  if (!parsed.success) return null;
  return typeof parsed.data === "string" ? parsed.data : parsed.data.id;
}

function extractUnixSecondsDate(value: unknown): Date | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(Math.trunc(value) * 1_000);
}

function extractMetadataSpaceId(obj: Record<string, unknown>): string | null {
  const metadata = obj.metadata;
  if (
    typeof metadata === "object" &&
    metadata !== null &&
    "space_id" in metadata
  ) {
    const parsed = UuidSchema.safeParse(metadata.space_id);
    if (parsed.success) return parsed.data;
  }
  const clientRef = UuidSchema.safeParse(obj.client_reference_id);
  if (clientRef.success) return clientRef.data;
  const parent = obj.parent;
  if (
    typeof parent === "object" &&
    parent !== null &&
    "subscription_details" in parent
  ) {
    const subDetails = parent.subscription_details;
    if (
      typeof subDetails === "object" &&
      subDetails !== null &&
      "metadata" in subDetails
    ) {
      const subMeta = subDetails.metadata;
      if (
        typeof subMeta === "object" &&
        subMeta !== null &&
        "space_id" in subMeta
      ) {
        const parsed = UuidSchema.safeParse(subMeta.space_id);
        if (parsed.success) return parsed.data;
      }
    }
  }
  return null;
}

function extractSubscriptionIdFromEvent(
  eventType: string,
  obj: Record<string, unknown>,
): string | null {
  if (eventType.startsWith("customer.subscription.")) {
    return extractStripeId(obj.id);
  }
  const direct = extractStripeId(obj.subscription);
  if (direct !== null) return direct;
  const parent = obj.parent;
  if (
    typeof parent === "object" &&
    parent !== null &&
    "subscription_details" in parent
  ) {
    const subDetails = parent.subscription_details;
    if (
      typeof subDetails === "object" &&
      subDetails !== null &&
      "subscription" in subDetails
    ) {
      return extractStripeId(subDetails.subscription);
    }
  }
  return null;
}

function extractPeriodEndFromEvent(
  eventType: string,
  obj: Record<string, unknown>,
): Date | null {
  const direct = extractUnixSecondsDate(obj.current_period_end);
  if (direct !== null) return direct;

  if (eventType.startsWith("customer.subscription.")) {
    const items = obj.items;
    if (
      typeof items === "object" &&
      items !== null &&
      "data" in items &&
      Array.isArray(items.data)
    ) {
      const firstItem: unknown = items.data[0];
      if (
        typeof firstItem === "object" &&
        firstItem !== null &&
        "current_period_end" in firstItem
      ) {
        const itemEnd = extractUnixSecondsDate(firstItem.current_period_end);
        if (itemEnd !== null) return itemEnd;
      }
    }
  }

  if (eventType.startsWith("invoice.")) {
    const lines = obj.lines;
    if (
      typeof lines === "object" &&
      lines !== null &&
      "data" in lines &&
      Array.isArray(lines.data)
    ) {
      const firstLine: unknown = lines.data[0];
      if (
        typeof firstLine === "object" &&
        firstLine !== null &&
        "period" in firstLine
      ) {
        const period = firstLine.period;
        if (typeof period === "object" && period !== null && "end" in period) {
          return extractUnixSecondsDate(period.end);
        }
      }
    }
    return extractUnixSecondsDate(obj.period_end);
  }

  return null;
}

const SUPPORTED_WEBHOOK_TYPES = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
  "invoice.paid",
]);

function isReplaceableSubscriptionState(
  plan: SpacePlan,
  status: StripeSubscriptionStatus | null,
): boolean {
  return (
    plan === "trial" ||
    plan === "lapsed" ||
    status === null ||
    status === "canceled" ||
    status === "unpaid" ||
    status === "incomplete_expired"
  );
}

/** Applies a verified Stripe webhook event atomically with deduplication and stale-event guards. */
export async function applyStripeWebhook(
  spaceDb: SpaceDb,
  event: ParsedStripeWebhookEvent,
  deps?: BillingDeps,
): Promise<ApplyStripeWebhookResult> {
  const eventCreatedAtIso = new Date(event.created * 1_000).toISOString();
  const stripeClient = resolveStripeClient(deps);

  return spaceDb.db.transaction(async (tx) => {
    const insertedRaw = await tx.execute(sql`
      insert into private.stripe_webhook_events (
        event_id,
        event_type,
        stripe_created_at,
        outcome
      )
      values (
        ${event.id},
        ${event.type},
        ${eventCreatedAtIso}::timestamptz,
        'ignored_unhandled'
      )
      on conflict (event_id) do nothing
      returning event_id
    `);
    const inserted = Array.from(insertedRaw);

    if (inserted.length === 0) {
      const existingRaw = await tx.execute(sql`
        select outcome, space_id
        from private.stripe_webhook_events
        where event_id = ${event.id}
        limit 1
      `);
      const existing = z
        .array(ExistingWebhookRowSchema)
        .parse(Array.from(existingRaw))[0];
      return {
        eventId: event.id,
        eventType: event.type,
        outcome: existing?.outcome ?? "ignored_unhandled",
        duplicate: true,
        spaceId: existing?.space_id ?? null,
        plan: null,
      };
    }

    if (!SUPPORTED_WEBHOOK_TYPES.has(event.type)) {
      return {
        eventId: event.id,
        eventType: event.type,
        outcome: "ignored_unhandled",
        duplicate: false,
        spaceId: null,
        plan: null,
      };
    }

    const obj = event.data.object;
    const metadataSpaceId = extractMetadataSpaceId(obj);
    const customerId = extractStripeId(obj.customer);
    const subscriptionId = extractSubscriptionIdFromEvent(event.type, obj);
    const periodEnd = extractPeriodEndFromEvent(event.type, obj);

    const lockSpaceById = async (id: string) => {
      const raw = await tx.execute(sql`
        select
          id,
          owner_id,
          plan,
          trial_ends_at,
          stripe_customer_id,
          stripe_subscription_id,
          stripe_subscription_status,
          current_period_end
        from public.spaces
        where id = ${id}
        for update
      `);
      return z.array(SpaceBillingRowSchema).parse(Array.from(raw))[0] ?? null;
    };

    const lockSpaceBySubscription = async (subId: string) => {
      const raw = await tx.execute(sql`
        select
          id,
          owner_id,
          plan,
          trial_ends_at,
          stripe_customer_id,
          stripe_subscription_id,
          stripe_subscription_status,
          current_period_end
        from public.spaces
        where stripe_subscription_id = ${subId}
        for update
      `);
      return z.array(SpaceBillingRowSchema).parse(Array.from(raw))[0] ?? null;
    };

    const lockSpaceByCustomer = async (custId: string) => {
      const raw = await tx.execute(sql`
        select
          id,
          owner_id,
          plan,
          trial_ends_at,
          stripe_customer_id,
          stripe_subscription_id,
          stripe_subscription_status,
          current_period_end
        from public.spaces
        where stripe_customer_id = ${custId}
        for update
      `);
      return z.array(SpaceBillingRowSchema).parse(Array.from(raw))[0] ?? null;
    };

    let targetSpace: z.infer<typeof SpaceBillingRowSchema> | null = null;
    if (metadataSpaceId !== null) {
      targetSpace = await lockSpaceById(metadataSpaceId);
    } else if (subscriptionId !== null) {
      targetSpace = await lockSpaceBySubscription(subscriptionId);
      if (targetSpace === null && customerId !== null) {
        targetSpace = await lockSpaceByCustomer(customerId);
      }
    } else if (customerId !== null) {
      targetSpace = await lockSpaceByCustomer(customerId);
    }

    const finalizeEvent = async (
      outcome: StripeWebhookOutcome,
      spaceId: string | null,
      plan: SpacePlan | null,
    ): Promise<ApplyStripeWebhookResult> => {
      await tx.execute(sql`
        update private.stripe_webhook_events
        set space_id = ${spaceId}, outcome = ${outcome}
        where event_id = ${event.id}
      `);
      return {
        eventId: event.id,
        eventType: event.type,
        outcome,
        duplicate: false,
        spaceId,
        plan,
      };
    };

    if (targetSpace === null) {
      return finalizeEvent("ignored_deleted_space", null, null);
    }

    const cancelDuplicateSubscriptionIfNeeded = async (): Promise<void> => {
      if (
        stripeClient === null ||
        subscriptionId === null ||
        targetSpace.stripe_subscription_id === null ||
        targetSpace.stripe_subscription_id === subscriptionId ||
        isReplaceableSubscriptionState(
          targetSpace.plan,
          targetSpace.stripe_subscription_status,
        )
      ) {
        return;
      }
      if (event.type === "checkout.session.completed") {
        await stripeClient.cancelSubscription(subscriptionId);
        return;
      }
      if (event.type === "customer.subscription.created") {
        const parsedStatus = StripeSubscriptionStatusSchema.safeParse(
          obj.status,
        );
        if (
          parsedStatus.success &&
          isCancellableStripeSubscriptionStatus(parsedStatus.data)
        ) {
          await stripeClient.cancelSubscription(subscriptionId);
        }
      }
    };

    if (
      targetSpace.stripe_customer_id !== null &&
      customerId !== null &&
      targetSpace.stripe_customer_id !== customerId &&
      !isReplaceableSubscriptionState(
        targetSpace.plan,
        targetSpace.stripe_subscription_status,
      )
    ) {
      await cancelDuplicateSubscriptionIfNeeded();
      return finalizeEvent("ignored_stale", targetSpace.id, targetSpace.plan);
    }

    const latestAppliedRaw = await tx.execute(sql`
      select max(stripe_created_at) as latest_applied_at
      from private.stripe_webhook_events
      where space_id = ${targetSpace.id}
        and outcome = 'applied'
        and event_id <> ${event.id}
    `);
    const latestAppliedRow = z
      .array(
        z.object({
          latest_applied_at: z.union([z.date(), z.string()]).nullable(),
        }),
      )
      .parse(Array.from(latestAppliedRaw))[0];
    const latestAppliedDate = toNullableDate(
      latestAppliedRow?.latest_applied_at ?? null,
    );
    const eventCreatedMs = event.created * 1_000;
    if (
      latestAppliedDate !== null &&
      latestAppliedDate.getTime() > eventCreatedMs
    ) {
      await cancelDuplicateSubscriptionIfNeeded();
      return finalizeEvent("ignored_stale", targetSpace.id, targetSpace.plan);
    }
    const hasEqualTimestampEvent =
      latestAppliedDate !== null &&
      latestAppliedDate.getTime() === eventCreatedMs;

    let nextPlan: SpacePlan = targetSpace.plan;
    let nextCustomerId: string | null =
      customerId ?? targetSpace.stripe_customer_id;
    let nextSubscriptionId: string | null = targetSpace.stripe_subscription_id;
    let nextSubscriptionStatus: StripeSubscriptionStatus | null =
      targetSpace.stripe_subscription_status;
    let nextPeriodEnd: Date | null =
      periodEnd ?? toNullableDate(targetSpace.current_period_end);

    switch (event.type) {
      case "checkout.session.completed": {
        if (obj.mode !== undefined && obj.mode !== "subscription") {
          return finalizeEvent(
            "ignored_unhandled",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (obj.payment_status === "unpaid") {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        const effectiveCheckoutSubId =
          subscriptionId ?? targetSpace.stripe_subscription_id;
        if (
          targetSpace.stripe_subscription_id !== null &&
          effectiveCheckoutSubId === targetSpace.stripe_subscription_id &&
          isTerminalSubscriptionStatus(targetSpace.stripe_subscription_status)
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (
          targetSpace.stripe_subscription_id !== null &&
          subscriptionId !== null &&
          targetSpace.stripe_subscription_id !== subscriptionId &&
          !isReplaceableSubscriptionState(
            targetSpace.plan,
            targetSpace.stripe_subscription_status,
          )
        ) {
          await cancelDuplicateSubscriptionIfNeeded();
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        nextPlan = "pro";
        nextSubscriptionId = effectiveCheckoutSubId;
        nextSubscriptionStatus = "active";
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const parsedStatus = StripeSubscriptionStatusSchema.safeParse(
          obj.status,
        );
        if (!parsedStatus.success) {
          return finalizeEvent(
            "ignored_unhandled",
            targetSpace.id,
            targetSpace.plan,
          );
        }

        if (
          targetSpace.stripe_subscription_id !== null &&
          subscriptionId !== null &&
          targetSpace.stripe_subscription_id !== subscriptionId
        ) {
          if (
            event.type === "customer.subscription.updated" ||
            !isReplaceableSubscriptionState(
              targetSpace.plan,
              targetSpace.stripe_subscription_status,
            )
          ) {
            await cancelDuplicateSubscriptionIfNeeded();
            return finalizeEvent(
              "ignored_stale",
              targetSpace.id,
              targetSpace.plan,
            );
          }
        }

        if (
          event.type === "customer.subscription.updated" &&
          targetSpace.stripe_subscription_id === null &&
          (targetSpace.plan === "beta" || targetSpace.plan === "comp")
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }

        const effectiveSubId =
          subscriptionId ?? targetSpace.stripe_subscription_id;
        if (
          targetSpace.stripe_subscription_id !== null &&
          effectiveSubId === targetSpace.stripe_subscription_id &&
          isTerminalSubscriptionStatus(targetSpace.stripe_subscription_status)
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }

        nextSubscriptionId = effectiveSubId;
        const subStatus = parsedStatus.data;
        nextSubscriptionStatus = subStatus;
        nextPlan = mapSubscriptionStatusToPlan(subStatus, targetSpace.plan);
        break;
      }

      case "customer.subscription.deleted": {
        if (subscriptionId === null) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (
          targetSpace.stripe_subscription_id !== null &&
          targetSpace.stripe_subscription_id !== subscriptionId &&
          !isReplaceableSubscriptionState(
            targetSpace.plan,
            targetSpace.stripe_subscription_status,
          )
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (
          targetSpace.stripe_subscription_id === null &&
          (targetSpace.plan === "beta" ||
            targetSpace.plan === "comp" ||
            targetSpace.plan === "core")
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        nextSubscriptionId = subscriptionId;
        nextPlan = "lapsed";
        nextSubscriptionStatus = "canceled";
        break;
      }

      case "invoice.payment_failed": {
        if (
          targetSpace.stripe_subscription_id === null ||
          (subscriptionId !== null &&
            targetSpace.stripe_subscription_id !== subscriptionId) ||
          isTerminalOrPausedSubscriptionStatus(
            targetSpace.stripe_subscription_status,
          )
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        nextSubscriptionStatus = "past_due";
        break;
      }

      case "invoice.paid": {
        if (
          subscriptionId !== null &&
          targetSpace.stripe_subscription_id !== null &&
          targetSpace.stripe_subscription_id !== subscriptionId
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        const effectiveSubscriptionId =
          subscriptionId ?? targetSpace.stripe_subscription_id;
        if (effectiveSubscriptionId === null) {
          return finalizeEvent(
            "ignored_unhandled",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (
          targetSpace.stripe_subscription_id === effectiveSubscriptionId &&
          isTerminalOrPausedSubscriptionStatus(
            targetSpace.stripe_subscription_status,
          )
        ) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        if (stripeClient !== null) {
          const liveSub = await stripeClient.retrieveSubscription(
            effectiveSubscriptionId,
          );
          if (
            liveSub === null ||
            (liveSub.status !== "active" && liveSub.status !== "trialing")
          ) {
            return finalizeEvent(
              "ignored_stale",
              targetSpace.id,
              targetSpace.plan,
            );
          }
          nextPlan = "pro";
          nextSubscriptionId = effectiveSubscriptionId;
          nextSubscriptionStatus = liveSub.status;
          nextPeriodEnd =
            periodEnd ??
            liveSub.currentPeriodEnd ??
            toNullableDate(targetSpace.current_period_end);
          break;
        }
        if (targetSpace.plan === "lapsed") {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        nextPlan = "pro";
        nextSubscriptionId = effectiveSubscriptionId;
        nextSubscriptionStatus = "active";
        break;
      }

      default:
        return finalizeEvent(
          "ignored_unhandled",
          targetSpace.id,
          targetSpace.plan,
        );
    }

    if (
      hasEqualTimestampEvent &&
      event.type !== "customer.subscription.deleted" &&
      event.type !== "invoice.paid" &&
      nextSubscriptionId !== null
    ) {
      if (stripeClient !== null) {
        const liveSub =
          await stripeClient.retrieveSubscription(nextSubscriptionId);
        if (liveSub === null) {
          return finalizeEvent(
            "ignored_stale",
            targetSpace.id,
            targetSpace.plan,
          );
        }
        nextSubscriptionStatus = liveSub.status;
        nextPlan = mapSubscriptionStatusToPlan(
          liveSub.status,
          targetSpace.plan,
        );
        nextPeriodEnd = liveSub.currentPeriodEnd ?? nextPeriodEnd;
      } else if (targetSpace.plan === "lapsed" && nextPlan === "pro") {
        return finalizeEvent("ignored_stale", targetSpace.id, targetSpace.plan);
      }
    }

    const nextPeriodEndIso = nextPeriodEnd?.toISOString() ?? null;
    await tx.execute(sql`
      update public.spaces
      set
        plan = ${nextPlan},
        stripe_customer_id = ${nextCustomerId},
        stripe_subscription_id = ${nextSubscriptionId},
        stripe_subscription_status = ${nextSubscriptionStatus},
        current_period_end = ${nextPeriodEndIso}::timestamptz
      where id = ${targetSpace.id}
    `);

    return finalizeEvent("applied", targetSpace.id, nextPlan);
  });
}
