import { createHmac, timingSafeEqual } from "node:crypto";
import {
  extractInboxSlugFromRecipients,
  type InboundNewsletterPayload,
  parseInboundNewsletter,
} from "@almetia/connectors";
import type { SpaceDb } from "@almetia/db";
import { logError } from "@almetia/logger";
import {
  isSpaceEntitled,
  type SpacePlan,
  SpacePlanSchema,
} from "@almetia/schemas";
import { Hono } from "hono";
import { z } from "zod";
import {
  reclaimFailedCaptureEvent,
  recordCaptureEvent,
  runFencedCaptureMutation,
  transitionCaptureEvent,
} from "../services/captures";
import { persistImportBatch } from "../services/ingestion";

const SVIX_MAX_SKEW_SECONDS = 300;
const RESEND_RECEIVING_BASE_URL = "https://api.resend.com/emails/receiving";

export interface SvixHeaders {
  readonly id: string | undefined;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

const ResendEventEnvelopeSchema = z.object({
  type: z.string().min(1),
  created_at: z.string().optional(),
  data: z.unknown(),
});

const RecipientsFieldSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)),
]);

const ResendEmailReceivedDataSchema = z.object({
  email_id: z.string().min(1),
  from: z.string().min(1),
  to: RecipientsFieldSchema,
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  received_for: z.array(z.string()).optional(),
  subject: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  message_id: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
});

export const ResendReceivedEmailSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1).optional(),
  to: RecipientsFieldSchema.optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  received_for: z.array(z.string()).optional(),
  subject: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  message_id: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
});
export type ResendReceivedEmail = z.infer<typeof ResendReceivedEmailSchema>;

export type FetchReceivedEmailFn = (
  emailId: string,
) => Promise<ResendReceivedEmail>;

export interface InboundWebhookOptions {
  readonly webhookSecret?: string | undefined;
  readonly resendApiKey?: string | undefined;
  readonly fetchReceivedEmail?: FetchReceivedEmailFn | undefined;
  readonly nowMs?: (() => number) | undefined;
}

interface SpaceOwnerRow {
  readonly id: string;
  readonly owner_id: string;
  readonly plan: SpacePlan;
  readonly trial_ends_at: Date | null;
}

function toNullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

export function verifyWebhookHmac(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return false;
  }
  const expectedHex = createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("hex");
  const candidate = signatureHeader.trim().replace(/^sha256=/i, "");
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifySvixSignature(
  rawBody: string,
  headers: SvixHeaders,
  secret: string,
  nowMs = Date.now(),
): boolean {
  const svixId = headers.id?.trim();
  const svixTimestamp = headers.timestamp?.trim();
  const svixSignature = headers.signature?.trim();
  if (!svixId || !svixTimestamp || !svixSignature) {
    return false;
  }
  if (!/^\d+$/.test(svixTimestamp)) {
    return false;
  }
  const timestampSec = Number.parseInt(svixTimestamp, 10);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > SVIX_MAX_SKEW_SECONDS) {
    return false;
  }

  const keyMaterial = secret.trim().replace(/^whsec_/, "");
  const keyBytes = Buffer.from(keyMaterial, "base64");
  if (keyBytes.length === 0) {
    return false;
  }

  const expected = createHmac("sha256", keyBytes)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`, "utf8")
    .digest("base64");
  const expectedBuf = Buffer.from(expected, "utf8");

  for (const token of svixSignature.split(/\s+/)) {
    if (!token.startsWith("v1,")) continue;
    const candidateBuf = Buffer.from(token.slice(3), "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(expectedBuf, candidateBuf)
    ) {
      return true;
    }
  }
  return false;
}

function collectRecipients(parts: {
  readonly to?: string | readonly string[] | undefined;
  readonly cc?: readonly string[] | undefined;
  readonly bcc?: readonly string[] | undefined;
  readonly received_for?: readonly string[] | undefined;
}): string[] {
  const out: string[] = [];
  if (typeof parts.to === "string") out.push(parts.to);
  else if (parts.to) out.push(...parts.to);
  if (parts.cc) out.push(...parts.cc);
  if (parts.bcc) out.push(...parts.bcc);
  if (parts.received_for) out.push(...parts.received_for);
  return out;
}

async function fetchResendReceivedEmail(
  emailId: string,
  apiKey: string,
): Promise<ResendReceivedEmail> {
  const response = await fetch(
    `${RESEND_RECEIVING_BASE_URL}/${encodeURIComponent(emailId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `Resend Receiving API returned HTTP ${String(response.status)}`,
    );
  }
  const body: unknown = await response.json();
  return ResendReceivedEmailSchema.parse(body);
}

async function lookupSpaceBySlug(
  spaceDb: SpaceDb,
  inboxSlug: string,
): Promise<SpaceOwnerRow | null> {
  const spaceRows = await spaceDb.client<
    {
      id: string;
      owner_id: string;
      plan: string;
      trial_ends_at: Date | string | null;
    }[]
  >`
    select id, owner_id, plan, trial_ends_at
    from public.spaces
    where inbox_slug = ${inboxSlug}
    limit 1
  `;
  const row = spaceRows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    owner_id: row.owner_id,
    plan: SpacePlanSchema.parse(row.plan),
    trial_ends_at: toNullableDate(row.trial_ends_at),
  };
}

export function createInboundWebhookApp(
  spaceDb: SpaceDb,
  options: InboundWebhookOptions = {},
): Hono {
  const app = new Hono();

  app.post("/resend/inbound", async (c) => {
    const secret = options.webhookSecret ?? process.env.RESEND_WEBHOOK_SECRET;
    if (!secret || secret.trim().length === 0) {
      return c.json(
        {
          error: "webhook_unconfigured",
          message: "Inbound webhook secret is not configured",
        },
        503,
      );
    }

    const rawBody = await c.req.text();
    const svixHeaders: SvixHeaders = {
      id: c.req.header("svix-id"),
      timestamp: c.req.header("svix-timestamp"),
      signature: c.req.header("svix-signature"),
    };
    const hasSvixHeader = Boolean(
      svixHeaders.id || svixHeaders.timestamp || svixHeaders.signature,
    );
    const isVerified = hasSvixHeader
      ? verifySvixSignature(
          rawBody,
          svixHeaders,
          secret,
          (options.nowMs ?? Date.now)(),
        )
      : verifyWebhookHmac(
          rawBody,
          c.req.header("x-almetia-webhook-signature"),
          secret,
        );

    if (!isVerified) {
      return c.json(
        { error: "unauthorized", message: "Invalid webhook signature" },
        401,
      );
    }

    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "bad_request", message: "Malformed JSON" }, 400);
    }

    let newsletterInput: unknown = jsonBody;
    let targetSpace: SpaceOwnerRow | null = null;
    let explicitCaptureKey: string | undefined =
      svixHeaders.id?.trim() || undefined;
    let resendCapturePayload: Record<string, unknown> | null = null;
    let claimedCapture: {
      readonly eventId: string;
      readonly claimToken: string;
    } | null = null;

    const envelope = ResendEventEnvelopeSchema.safeParse(jsonBody);
    if (envelope.success) {
      if (envelope.data.type !== "email.received") {
        return c.json({
          ok: true,
          ignored: true,
          eventType: envelope.data.type,
        });
      }

      const receivedEvent = ResendEmailReceivedDataSchema.safeParse(
        envelope.data.data,
      );
      if (!receivedEvent.success) {
        return c.json(
          { error: "bad_request", message: "Invalid email.received payload" },
          400,
        );
      }

      const eventData = receivedEvent.data;
      explicitCaptureKey =
        eventData.email_id.trim() ||
        eventData.message_id?.trim() ||
        explicitCaptureKey;
      const initialRecipients = collectRecipients(eventData);
      let recipients = [...initialRecipients];
      let inboxSlug = extractInboxSlugFromRecipients(recipients);
      const hasInlineBody = Boolean(
        eventData.html?.trim() || eventData.text?.trim(),
      );
      resendCapturePayload = {
        kind: "email",
        emailId: eventData.email_id,
        from: eventData.from,
        to: initialRecipients,
        subject: eventData.subject ?? null,
        messageId: eventData.message_id ?? null,
        receivedAt: eventData.created_at ?? null,
        ...(hasInlineBody
          ? {
              html: eventData.html ?? null,
              text: eventData.text ?? null,
            }
          : {}),
      };

      if (inboxSlug !== null) {
        targetSpace = await lookupSpaceBySlug(spaceDb, inboxSlug);
        if (targetSpace === null) {
          return c.json(
            { error: "not_found", message: "Inbox not found" },
            404,
          );
        }
        if (
          !isSpaceEntitled(
            { plan: targetSpace.plan, trialEndsAt: targetSpace.trial_ends_at },
            (options.nowMs ?? Date.now)(),
          )
        ) {
          return c.json(
            {
              ok: true,
              received: true,
              ignored: true,
              reason: "space_lapsed",
            },
            200,
          );
        }
        const actor = {
          userId: targetSpace.owner_id,
          spaceId: targetSpace.id,
        };
        const recorded = await recordCaptureEvent(spaceDb, actor, {
          provider: "email",
          idempotencyKey: explicitCaptureKey ?? `resend:${eventData.email_id}`,
          payload: resendCapturePayload,
        });
        if (recorded.kind === "payload_conflict") {
          return c.json(
            {
              error: "conflict",
              message: recorded.message,
              captureEventId: recorded.event.id,
            },
            409,
          );
        }
        if (recorded.kind === "project_not_found") {
          return c.json({ error: "not_found", message: recorded.message }, 404);
        }
        if (recorded.kind === "claimed") {
          claimedCapture = {
            eventId: recorded.event.id,
            claimToken: recorded.claimToken,
          };
        } else if (recorded.event.state === "failed") {
          const reclaimed = await reclaimFailedCaptureEvent(
            spaceDb,
            actor,
            recorded.event.id,
          );
          if (reclaimed.kind === "claimed") {
            claimedCapture = {
              eventId: reclaimed.event.id,
              claimToken: reclaimed.claimToken,
            };
          } else {
            return c.json(
              {
                error: "conflict",
                message: "Capture Event cannot be reclaimed for delivery",
                captureEventId: recorded.event.id,
              },
              409,
            );
          }
        } else {
          return c.json({
            ok: true,
            inboxSlug,
            captureEventId: recorded.event.id,
            deduplicated: true,
          });
        }
      }

      let fetched: ResendReceivedEmail | null = null;

      if (inboxSlug === null || !hasInlineBody) {
        const apiKey = options.resendApiKey ?? process.env.RESEND_API_KEY;
        const fetcher =
          options.fetchReceivedEmail ??
          (apiKey && apiKey.trim().length > 0
            ? (emailId: string) => fetchResendReceivedEmail(emailId, apiKey)
            : null);

        if (fetcher === null) {
          if (targetSpace !== null && claimedCapture !== null) {
            await transitionCaptureEvent(
              spaceDb,
              { userId: targetSpace.owner_id, spaceId: targetSpace.id },
              {
                kind: "fail",
                eventId: claimedCapture.eventId,
                claimToken: claimedCapture.claimToken,
                errorCode: "webhook_unconfigured",
                errorMessage:
                  "Resend API key is not configured for inbound retrieval",
              },
            );
          }
          return c.json(
            {
              error: "webhook_unconfigured",
              message: "Resend API key is not configured for inbound retrieval",
            },
            503,
          );
        }

        try {
          fetched = await fetcher(eventData.email_id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError("webhooks.resend_receive_fetch_failed", {
            emailId: eventData.email_id,
            error: message,
          });
          if (targetSpace !== null && claimedCapture !== null) {
            await transitionCaptureEvent(
              spaceDb,
              { userId: targetSpace.owner_id, spaceId: targetSpace.id },
              {
                kind: "fail",
                eventId: claimedCapture.eventId,
                claimToken: claimedCapture.claimToken,
                errorCode: "resend_fetch_failed",
                errorMessage: message,
              },
            );
          }
          return c.json(
            {
              error: "upstream_error",
              message: "Failed to retrieve inbound email body from Resend",
            },
            502,
          );
        }

        if (inboxSlug === null) {
          recipients = [...recipients, ...collectRecipients(fetched)];
          inboxSlug = extractInboxSlugFromRecipients(recipients);
        }
      }

      const subject =
        fetched?.subject?.trim() ||
        eventData.subject?.trim() ||
        "(Untitled newsletter)";
      const payload: InboundNewsletterPayload = {
        from: fetched?.from ?? eventData.from,
        to: recipients.length > 0 ? recipients : eventData.to,
        subject,
        html: fetched?.html ?? eventData.html ?? null,
        text: fetched?.text ?? eventData.text ?? null,
        messageId: fetched?.message_id ?? eventData.message_id ?? null,
        receivedAt: fetched?.created_at ?? eventData.created_at ?? null,
      };
      newsletterInput = payload;
    }

    let parsed;
    try {
      parsed = parseInboundNewsletter(newsletterInput);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Invalid newsletter payload";
      if (targetSpace !== null && claimedCapture !== null) {
        await transitionCaptureEvent(
          spaceDb,
          { userId: targetSpace.owner_id, spaceId: targetSpace.id },
          {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "invalid_newsletter",
            errorMessage: message,
          },
        );
      }
      return c.json({ error: "bad_request", message }, 400);
    }

    if (parsed.inboxSlug === null) {
      if (targetSpace !== null && claimedCapture !== null) {
        await transitionCaptureEvent(
          spaceDb,
          { userId: targetSpace.owner_id, spaceId: targetSpace.id },
          {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "missing_inbox_slug",
            errorMessage: "No Almetia inbox slug found in recipient address",
          },
        );
      }
      return c.json(
        {
          error: "bad_request",
          message: "No Almetia inbox slug found in recipient address",
        },
        400,
      );
    }

    if (targetSpace === null) {
      targetSpace = await lookupSpaceBySlug(spaceDb, parsed.inboxSlug);
    }
    if (targetSpace === null) {
      return c.json({ error: "not_found", message: "Inbox not found" }, 404);
    }
    if (
      !isSpaceEntitled(
        { plan: targetSpace.plan, trialEndsAt: targetSpace.trial_ends_at },
        (options.nowMs ?? Date.now)(),
      )
    ) {
      return c.json(
        {
          ok: true,
          received: true,
          ignored: true,
          reason: "space_lapsed",
        },
        200,
      );
    }

    const spaceId = targetSpace.id;
    const ownerId = targetSpace.owner_id;
    const actor = { userId: ownerId, spaceId };
    let captureEventId = claimedCapture?.eventId ?? "";

    if (claimedCapture === null) {
      const capturePayload: Record<string, unknown> = resendCapturePayload ?? {
        kind: "email",
        inboxSlug: parsed.inboxSlug,
        newsletter:
          typeof newsletterInput === "object" && newsletterInput !== null
            ? newsletterInput
            : { raw: newsletterInput },
      };
      const recorded = await recordCaptureEvent(spaceDb, actor, {
        provider: "email",
        idempotencyKey: explicitCaptureKey ?? "",
        payload: capturePayload,
      });
      if (recorded.kind === "payload_conflict") {
        return c.json(
          {
            error: "conflict",
            message: recorded.message,
            captureEventId: recorded.event.id,
          },
          409,
        );
      }
      if (recorded.kind === "project_not_found") {
        return c.json({ error: "not_found", message: recorded.message }, 404);
      }
      captureEventId = recorded.event.id;
      if (recorded.kind === "claimed") {
        claimedCapture = {
          eventId: recorded.event.id,
          claimToken: recorded.claimToken,
        };
      } else if (recorded.event.state === "failed") {
        const reclaimed = await reclaimFailedCaptureEvent(
          spaceDb,
          actor,
          recorded.event.id,
        );
        if (reclaimed.kind === "claimed") {
          claimedCapture = {
            eventId: reclaimed.event.id,
            claimToken: reclaimed.claimToken,
          };
        } else {
          return c.json(
            {
              error: "conflict",
              message: "Capture Event cannot be reclaimed for delivery",
              captureEventId: recorded.event.id,
            },
            409,
          );
        }
      } else {
        return c.json({
          ok: true,
          inboxSlug: parsed.inboxSlug,
          captureEventId: recorded.event.id,
          deduplicated: true,
        });
      }
    }

    let fenced: Awaited<
      ReturnType<
        typeof runFencedCaptureMutation<
          Awaited<ReturnType<typeof persistImportBatch>>
        >
      >
    >;
    try {
      fenced = await runFencedCaptureMutation(spaceDb, actor, {
        eventId: claimedCapture.eventId,
        claimToken: claimedCapture.claimToken,
        mutate: async (tx) => {
          let firstDocumentId: string | null = null;
          const persisted = await persistImportBatch(
            tx,
            spaceId,
            parsed.batch,
            {
              onFirstDocumentId: (docId) => {
                firstDocumentId = docId;
              },
            },
          );
          return {
            complete: true,
            value: persisted,
            resultDocumentId: firstDocumentId,
          };
        },
      });
    } catch {
      await transitionCaptureEvent(spaceDb, actor, {
        kind: "fail",
        eventId: claimedCapture.eventId,
        claimToken: claimedCapture.claimToken,
        errorCode: "inbound_persist_failed",
        errorMessage: "Failed to persist inbound newsletter",
      });
      return c.json(
        {
          error: "internal_error",
          message: "Failed to persist inbound newsletter",
        },
        500,
      );
    }

    if (fenced.kind === "fenced_out") {
      return c.json(
        {
          error: "conflict",
          message: "Capture Event claim is no longer active",
          captureEventId,
        },
        409,
      );
    }

    return c.json({
      ok: true,
      inboxSlug: parsed.inboxSlug,
      captureEventId,
      ...fenced.value,
    });
  });

  return app;
}
