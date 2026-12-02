import { z } from "zod";

export const SpacePlanSchema = z.enum([
  "beta",
  "trial",
  "core",
  "pro",
  "comp",
  "lapsed",
]);
export type SpacePlan = z.infer<typeof SpacePlanSchema>;

export const BILLING_MONTHLY_PRICE_USD = 10 as const;
export const BILLING_ANNUAL_PRICE_USD = 96 as const;
export const TRIAL_DURATION_DAYS = 14 as const;

export const BillingIntervalSchema = z.enum(["monthly", "annual"]);
export type BillingInterval = z.infer<typeof BillingIntervalSchema>;

export const StripeSubscriptionStatusSchema = z.enum([
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "paused",
]);
export type StripeSubscriptionStatus = z.infer<
  typeof StripeSubscriptionStatusSchema
>;

export const LapsedAccessPolicySchema = z.enum(["allow", "block"]);
export type LapsedAccessPolicy = z.infer<typeof LapsedAccessPolicySchema>;

export const SpaceEntitlementStatusSchema = z.enum(["active", "lapsed"]);
export type SpaceEntitlementStatus = z.infer<
  typeof SpaceEntitlementStatusSchema
>;

export const BillingCheckoutInputSchema = z.strictObject({
  interval: BillingIntervalSchema,
  successUrl: z.url().optional(),
  cancelUrl: z.url().optional(),
});
export type BillingCheckoutInput = z.infer<typeof BillingCheckoutInputSchema>;

export const BillingCheckoutResultSchema = z.strictObject({
  sessionId: z.string().min(1),
  url: z.url(),
  interval: BillingIntervalSchema,
});
export type BillingCheckoutResult = z.infer<typeof BillingCheckoutResultSchema>;

export const BillingPortalInputSchema = z.strictObject({
  returnUrl: z.url().optional(),
});
export type BillingPortalInput = z.infer<typeof BillingPortalInputSchema>;

export const BillingPortalResultSchema = z.strictObject({
  url: z.url(),
});
export type BillingPortalResult = z.infer<typeof BillingPortalResultSchema>;

const IsoDatetimeSchema = z.iso.datetime({ offset: true });

export const BillingStatusSchema = z.strictObject({
  plan: SpacePlanSchema,
  entitlement: SpaceEntitlementStatusSchema,
  trialEndsAt: IsoDatetimeSchema.nullable(),
  trialDaysRemaining: z.number().int().nonnegative(),
  currentPeriodEnd: IsoDatetimeSchema.nullable(),
  stripeSubscriptionStatus: StripeSubscriptionStatusSchema.nullable(),
  hasStripeCustomer: z.boolean(),
  hasActiveSubscription: z.boolean(),
  canUpgrade: z.boolean(),
  canManageBilling: z.boolean(),
  pricing: z.strictObject({
    monthlyUsd: z.literal(BILLING_MONTHLY_PRICE_USD),
    annualUsd: z.literal(BILLING_ANNUAL_PRICE_USD),
  }),
});
export type BillingStatus = z.infer<typeof BillingStatusSchema>;

export interface SpaceBillingSnapshot {
  readonly plan: SpacePlan;
  readonly trialEndsAt: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly stripeSubscriptionStatus: StripeSubscriptionStatus | null;
}

export function isSpaceEntitled(
  billing: { readonly plan: SpacePlan; readonly trialEndsAt: Date | null },
  nowMs: number,
): boolean {
  switch (billing.plan) {
    case "beta":
    case "comp":
    case "core":
    case "pro":
      return true;
    case "trial":
      return (
        billing.trialEndsAt !== null && billing.trialEndsAt.getTime() > nowMs
      );
    case "lapsed":
      return false;
    default: {
      const exhaustive: never = billing.plan;
      return exhaustive;
    }
  }
}

export function computeTrialDaysRemaining(
  trialEndsAt: Date | null,
  nowMs: number,
): number {
  if (trialEndsAt === null) return 0;
  const remainingMs = trialEndsAt.getTime() - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 86_400_000);
}

export function computeSpaceBillingStatus(
  billing: SpaceBillingSnapshot,
  nowMs: number,
): BillingStatus {
  const entitled = isSpaceEntitled(billing, nowMs);
  const trialDaysRemaining =
    billing.plan === "trial"
      ? computeTrialDaysRemaining(billing.trialEndsAt, nowMs)
      : 0;
  const hasStripeCustomer = billing.stripeCustomerId !== null;
  const hasActiveSubscription =
    billing.stripeSubscriptionId !== null &&
    (billing.plan === "pro" || billing.plan === "core");

  return {
    plan: billing.plan,
    entitlement: entitled ? "active" : "lapsed",
    trialEndsAt: billing.trialEndsAt?.toISOString() ?? null,
    trialDaysRemaining,
    currentPeriodEnd: billing.currentPeriodEnd?.toISOString() ?? null,
    stripeSubscriptionStatus: billing.stripeSubscriptionStatus,
    hasStripeCustomer,
    hasActiveSubscription,
    canUpgrade: billing.plan === "trial" || billing.plan === "lapsed",
    canManageBilling: hasStripeCustomer,
    pricing: {
      monthlyUsd: BILLING_MONTHLY_PRICE_USD,
      annualUsd: BILLING_ANNUAL_PRICE_USD,
    },
  };
}
