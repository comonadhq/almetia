import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import {
  type BillingCheckoutInput,
  type BillingPortalInput,
  type BillingStatus,
  computeSpaceBillingStatus,
  evaluateWeeklyLoop,
  isSpaceEntitled,
  parseSpaceSettings,
  type SpaceBillingSnapshot,
  type SpacePlan,
  type SpaceSettings,
  type SpaceSettingsUpdateInput,
  type WeeklyLoopCounts,
  type WeeklyLoopInput,
  type WeeklyLoopMetrics,
} from "@almetia/schemas";
import {
  type ApplyStripeWebhookResult,
  applyStripeWebhook,
  type BillingDeps,
  cancelStripePlan,
  createCheckoutSession,
  createPortalSession,
  getSpaceBillingStatus,
  type ParsedStripeWebhookEvent,
} from "../../../apps/api/src/services/billing";
import {
  getWeeklyLoopMetrics,
  updateSpaceSettings,
} from "../../../apps/api/src/services/metrics";
import { verifyStripeWebhookSignature } from "../../../apps/api/src/webhooks/stripe";

export type B18SpaceBillingSnapshot = SpaceBillingSnapshot;
export type B18BillingStatus = BillingStatus;
export type B18ParsedStripeWebhookEvent = ParsedStripeWebhookEvent;
export type B18ApplyStripeWebhookResult = ApplyStripeWebhookResult;
export type B18WeeklyLoopMetrics = WeeklyLoopMetrics;
export type B18SpaceSettings = SpaceSettings;

export const isSpaceEntitledWitness: (
  billing: { readonly plan: SpacePlan; readonly trialEndsAt: Date | null },
  nowMs: number,
) => boolean = isSpaceEntitled;

export const computeSpaceBillingStatusWitness: (
  billing: SpaceBillingSnapshot,
  nowMs: number,
) => BillingStatus = computeSpaceBillingStatus;

export const evaluateWeeklyLoopWitness: (
  counts: WeeklyLoopCounts,
) => ReturnType<typeof evaluateWeeklyLoop> = evaluateWeeklyLoop;

export const parseSpaceSettingsWitness: (raw: unknown) => SpaceSettings =
  parseSpaceSettings;

export const verifyStripeWebhookSignatureWitness: (
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowMs?: number,
) => boolean = verifyStripeWebhookSignature;

export const applyStripeWebhookWitness: (
  spaceDb: SpaceDb,
  event: ParsedStripeWebhookEvent,
) => Promise<ApplyStripeWebhookResult> = applyStripeWebhook;

export const getSpaceBillingStatusWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  nowMs?: number,
) => Promise<BillingStatus | null> = getSpaceBillingStatus;

export const createCheckoutSessionWitness: (
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: BillingCheckoutInput,
  deps?: BillingDeps,
) => ReturnType<typeof createCheckoutSession> = createCheckoutSession;

export const createPortalSessionWitness: (
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: BillingPortalInput,
  deps?: BillingDeps,
) => ReturnType<typeof createPortalSession> = createPortalSession;

export const cancelStripePlanWitness: (
  spaceDb: SpaceDb,
  input: { readonly spaceId: string; readonly userId: string },
  deps?: BillingDeps,
) => ReturnType<typeof cancelStripePlan> = cancelStripePlan;

export const getWeeklyLoopMetricsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: WeeklyLoopInput,
  nowMs?: number,
) => Promise<WeeklyLoopMetrics | null> = getWeeklyLoopMetrics;

export const updateSpaceSettingsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: SpaceSettingsUpdateInput,
  nowMs?: number,
) => Promise<SpaceSettings | null> = updateSpaceSettings;
