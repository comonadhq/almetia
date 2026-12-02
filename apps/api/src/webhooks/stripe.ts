import { createHmac, timingSafeEqual } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import { logError } from "@almetia/logger";
import { Hono } from "hono";
import {
  applyStripeWebhook,
  type BillingDeps,
  StripeWebhookEventSchema,
} from "../services/billing";

export const STRIPE_WEBHOOK_MAX_SKEW_SECONDS = 300;

export interface StripeWebhookOptions {
  readonly webhookSecret?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly billing?: BillingDeps | undefined;
}

/** Signs a raw Stripe webhook payload using Stripe's `t=...,v1=...` HMAC-SHA256 header format. */
export function signStripeWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1_000),
): string {
  const signature = createHmac("sha256", secret)
    .update(`${String(timestampSec)}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${String(timestampSec)},v1=${signature}`;
}

/** Verifies a Stripe `Stripe-Signature` header using constant-time HMAC-SHA256 comparison and a 5-minute replay window. */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return false;
  }
  const trimmedSecret = secret.trim();
  if (trimmedSecret.length === 0) {
    return false;
  }

  let timestampStr: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key === "t" && timestampStr === null) {
      timestampStr = value;
    } else if (key === "v1" && value.length > 0) {
      v1Signatures.push(value.toLowerCase());
    }
  }

  if (
    timestampStr === null ||
    !/^\d+$/.test(timestampStr) ||
    v1Signatures.length === 0
  ) {
    return false;
  }

  const timestampSec = Number.parseInt(timestampStr, 10);
  const nowSec = Math.floor(nowMs / 1_000);
  if (Math.abs(nowSec - timestampSec) > STRIPE_WEBHOOK_MAX_SKEW_SECONDS) {
    return false;
  }

  const expectedHex = createHmac("sha256", trimmedSecret)
    .update(`${timestampStr}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  for (const candidate of v1Signatures) {
    if (!/^[0-9a-f]+$/.test(candidate)) continue;
    const candidateBuf = Buffer.from(candidate, "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(expectedBuf, candidateBuf)
    ) {
      return true;
    }
  }

  return false;
}

export function createStripeWebhookApp(
  spaceDb: SpaceDb,
  options: StripeWebhookOptions = {},
): Hono {
  const app = new Hono();

  app.post("/stripe", async (c) => {
    const secret = (
      options.webhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET
    )?.trim();
    if (!secret) {
      return c.json(
        {
          error: "webhook_unconfigured",
          message: "Stripe webhook secret is not configured",
        },
        503,
      );
    }

    const rawBody = await c.req.text();
    const isValid = verifyStripeWebhookSignature(
      rawBody,
      c.req.header("stripe-signature"),
      secret,
      (options.nowMs ?? Date.now)(),
    );
    if (!isValid) {
      return c.json(
        {
          error: "invalid_signature",
          message: "Invalid Stripe webhook signature",
        },
        400,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "bad_request", message: "Malformed JSON" }, 400);
    }

    const parsedEvent = StripeWebhookEventSchema.safeParse(rawJson);
    if (!parsedEvent.success) {
      return c.json(
        { error: "bad_request", message: "Invalid Stripe event envelope" },
        400,
      );
    }

    try {
      const result = await applyStripeWebhook(
        spaceDb,
        parsedEvent.data,
        options.billing,
      );
      return c.json({ received: true, ...result }, 200);
    } catch (error) {
      logError("webhooks.stripe_processing_failed", {
        eventId: parsedEvent.data.id,
        eventType: parsedEvent.data.type,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(
        {
          error: "internal_error",
          message: "Stripe webhook processing failed",
        },
        500,
      );
    }
  });

  return app;
}
