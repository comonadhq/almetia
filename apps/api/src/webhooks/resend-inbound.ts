import { createHmac, timingSafeEqual } from "node:crypto";
import {
  detectAttachmentFormat,
  extractInboxSlugFromRecipients,
  type InboundNewsletterPayload,
  matchesEmailAllowlist,
  parseInboundNewsletter,
} from "@almetia/connectors";
import type { SpaceDb } from "@almetia/db";
import {
  attachDocumentsToProjectInTx,
  buildEmailImportBatchWithAttachments,
  type DownloadAttachmentBytesFn,
  type FetchEmailAttachmentsFn,
  fetchResendEmailAttachments,
  finalizePersistedSnapshotMedia,
  linkStagedEmbeddedMedia,
  parseResendEmailAttachmentList,
  type PersistedSnapshotMediaTarget,
  type RehostStorageClient,
  type ResendEmailAttachmentMeta,
  resolveEmailProjectAliasInTx,
  RetryableAttachmentDownloadError,
  type StagedEmbeddedMediaBatch,
  stageEmbeddedMediaForBatch,
} from "@almetia/domain-ingestion";
import { dispatchJobResult, type JobTransport } from "@almetia/jobs";
import { logError } from "@almetia/logger";
import {
  isSpaceEntitled,
  parseSpaceSettings,
  type SpacePlan,
  SpacePlanSchema,
  type SpaceSettings,
} from "@almetia/schemas";
import { Hono } from "hono";
import { z } from "zod";
import {
  discardClaimedSpaceCaptureEvent,
  discardSpaceCaptureEvent,
  linkCaptureEventResultInTx,
  reclaimFailedCaptureEvent,
  recordCaptureEvent,
  runFencedCaptureMutation,
  transitionCaptureEvent,
} from "../services/captures";
import { persistImportBatch } from "../services/ingestion";

export type {
  DownloadAttachmentBytesFn,
  FetchEmailAttachmentsFn,
  ResendEmailAttachmentMeta,
};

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
  attachments: z.array(z.unknown()).optional(),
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
  attachments: z.array(z.unknown()).optional(),
});
export type ResendReceivedEmail = z.infer<typeof ResendReceivedEmailSchema>;

export type FetchReceivedEmailFn = (
  emailId: string,
) => Promise<ResendReceivedEmail>;

export interface InboundWebhookOptions {
  readonly webhookSecret?: string | undefined;
  readonly resendApiKey?: string | undefined;
  readonly fetchReceivedEmail?: FetchReceivedEmailFn | undefined;
  readonly fetchEmailAttachments?: FetchEmailAttachmentsFn | undefined;
  readonly downloadAttachmentBytes?: DownloadAttachmentBytesFn | undefined;
  readonly jobTransport?: JobTransport | undefined;
  readonly mediaStorage?: RehostStorageClient | null | undefined;
  readonly nowMs?: (() => number) | undefined;
}

interface SpaceOwnerRow {
  readonly id: string;
  readonly owner_id: string;
  readonly plan: SpacePlan;
  readonly trial_ends_at: Date | null;
  readonly settings: SpaceSettings;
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
      settings: unknown;
    }[]
  >`
    select id, owner_id, plan, trial_ends_at, settings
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
    settings: parseSpaceSettings(row.settings),
  };
}

type BlockedEmailOutcome =
  | {
      readonly status: 200;
      readonly body: Record<string, unknown>;
    }
  | {
      readonly status: 404 | 409;
      readonly body: Record<string, unknown>;
    };

async function recordAndDiscardBlockedEmail(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  input: {
    readonly inboxSlug: string;
    readonly idempotencyKey: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<BlockedEmailOutcome> {
  const recorded = await recordCaptureEvent(spaceDb, actor, {
    provider: "email",
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
  });
  if (recorded.kind === "payload_conflict") {
    return {
      status: 409,
      body: {
        error: "conflict",
        message: recorded.message,
        captureEventId: recorded.event.id,
      },
    };
  }
  if (recorded.kind === "project_not_found") {
    return {
      status: 404,
      body: { error: "not_found", message: recorded.message },
    };
  }
  if (recorded.kind === "claimed" || recorded.event.state === "failed") {
    await discardSpaceCaptureEvent(spaceDb, actor, recorded.event.id);
    return {
      status: 200,
      body: {
        ok: true,
        ignored: true,
        reason: "sender_not_allowed",
        captureEventId: recorded.event.id,
      },
    };
  }
  if (recorded.event.state === "discarded") {
    return {
      status: 200,
      body: {
        ok: true,
        ignored: true,
        reason: "sender_not_allowed",
        captureEventId: recorded.event.id,
        deduplicated: true,
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      inboxSlug: input.inboxSlug,
      captureEventId: recorded.event.id,
      deduplicated: true,
    },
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
    let resolvedInboxSlug: string | null = null;
    let explicitCaptureKey: string | undefined =
      svixHeaders.id?.trim() || undefined;
    let resendCapturePayload: Record<string, unknown> | null = null;
    let resendEmailId: string | null = null;
    let resendRawAttachments: readonly unknown[] | undefined;
    let directAttachments: readonly ResendEmailAttachmentMeta[] = [];
    let senderHeaderForAllowlist: string | null = null;
    let claimedCapture: {
      readonly eventId: string;
      readonly claimToken: string;
      readonly idempotencyKey: string;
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
      resendEmailId = eventData.email_id;
      resendRawAttachments = eventData.attachments;
      senderHeaderForAllowlist = eventData.from;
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
        ...(eventData.attachments !== undefined
          ? { attachments: eventData.attachments }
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
        if (
          !matchesEmailAllowlist(
            eventData.from,
            targetSpace.settings.emailAllowlist,
          )
        ) {
          const blocked = await recordAndDiscardBlockedEmail(spaceDb, actor, {
            inboxSlug,
            idempotencyKey:
              explicitCaptureKey ?? `resend:${eventData.email_id}`,
            payload: resendCapturePayload,
          });
          return c.json(blocked.body, blocked.status);
        }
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
            idempotencyKey: recorded.event.idempotencyKey,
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
              idempotencyKey: reclaimed.event.idempotencyKey,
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

        const fetchedRecipients = collectRecipients(fetched);
        if (fetchedRecipients.length > 0) {
          recipients = [...recipients, ...fetchedRecipients];
        }
        if (inboxSlug === null) {
          inboxSlug = extractInboxSlugFromRecipients(recipients);
        }
        if (fetched.attachments !== undefined) {
          resendRawAttachments = fetched.attachments;
        }
      }

      const effectiveFrom = fetched?.from ?? eventData.from;
      senderHeaderForAllowlist = effectiveFrom;

      if (
        targetSpace !== null &&
        claimedCapture !== null &&
        !matchesEmailAllowlist(
          effectiveFrom,
          targetSpace.settings.emailAllowlist,
        )
      ) {
        const discarded = await discardClaimedSpaceCaptureEvent(
          spaceDb,
          { userId: targetSpace.owner_id, spaceId: targetSpace.id },
          claimedCapture.eventId,
          claimedCapture.claimToken,
        );
        if (discarded.kind !== "ok") {
          return c.json(
            {
              error: "conflict",
              message: discarded.message,
              captureEventId: claimedCapture.eventId,
            },
            409,
          );
        }
        return c.json({
          ok: true,
          ignored: true,
          reason: "sender_not_allowed",
          captureEventId: claimedCapture.eventId,
        });
      }

      const subject =
        fetched?.subject?.trim() ||
        eventData.subject?.trim() ||
        "(Untitled newsletter)";
      const payload: InboundNewsletterPayload = {
        from: effectiveFrom,
        to: recipients.length > 0 ? recipients : eventData.to,
        subject,
        html: fetched?.html ?? eventData.html ?? null,
        text: fetched?.text ?? eventData.text ?? null,
        messageId: fetched?.message_id ?? eventData.message_id ?? null,
        receivedAt: fetched?.created_at ?? eventData.created_at ?? null,
      };
      resolvedInboxSlug = inboxSlug;
      newsletterInput = payload;
    } else if (
      typeof jsonBody === "object" &&
      jsonBody !== null &&
      !Array.isArray(jsonBody)
    ) {
      const rawFrom = Reflect.get(jsonBody, "from");
      if (typeof rawFrom === "string") {
        senderHeaderForAllowlist = rawFrom;
      }
      if ("attachments" in jsonBody) {
        directAttachments = parseResendEmailAttachmentList(
          Reflect.get(jsonBody, "attachments"),
        );
        const strippedEntries = Object.entries(jsonBody).filter(
          ([key]) => key !== "attachments",
        );
        newsletterInput = Object.fromEntries(strippedEntries);
      }
    }

    let parsed;
    try {
      parsed = parseInboundNewsletter(
        newsletterInput,
        resolvedInboxSlug !== null
          ? { allowedInboxSlugs: new Set([resolvedInboxSlug]) }
          : undefined,
      );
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

    const effectiveSender =
      senderHeaderForAllowlist ??
      (typeof newsletterInput === "object" &&
      newsletterInput !== null &&
      typeof Reflect.get(newsletterInput, "from") === "string"
        ? String(Reflect.get(newsletterInput, "from"))
        : "");

    if (
      claimedCapture === null &&
      !matchesEmailAllowlist(
        effectiveSender,
        targetSpace.settings.emailAllowlist,
      )
    ) {
      const capturePayload: Record<string, unknown> = resendCapturePayload ?? {
        kind: "email",
        inboxSlug: parsed.inboxSlug,
        newsletter:
          typeof newsletterInput === "object" && newsletterInput !== null
            ? newsletterInput
            : { raw: newsletterInput },
      };
      const blocked = await recordAndDiscardBlockedEmail(spaceDb, actor, {
        inboxSlug: parsed.inboxSlug,
        idempotencyKey: explicitCaptureKey ?? "",
        payload: capturePayload,
      });
      return c.json(blocked.body, blocked.status);
    }

    if (claimedCapture === null) {
      const capturePayload: Record<string, unknown> = resendCapturePayload ?? {
        kind: "email",
        inboxSlug: parsed.inboxSlug,
        newsletter:
          typeof newsletterInput === "object" && newsletterInput !== null
            ? newsletterInput
            : { raw: newsletterInput },
        ...(directAttachments.length > 0
          ? { attachments: directAttachments }
          : {}),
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
          idempotencyKey: recorded.event.idempotencyKey,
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
            idempotencyKey: reclaimed.event.idempotencyKey,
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

    let resolvedAttachments: readonly ResendEmailAttachmentMeta[] =
      directAttachments;
    if (resendEmailId !== null) {
      const rawInline =
        resendRawAttachments !== undefined
          ? parseResendEmailAttachmentList(resendRawAttachments)
          : [];
      const explicitlyEmpty =
        resendRawAttachments !== undefined && resendRawAttachments.length === 0;
      const hasCidRefs =
        parsed.rawHtml !== undefined &&
        parsed.rawHtml !== null &&
        /cid:/i.test(parsed.rawHtml);
      const inlineNeedsFetch = rawInline.some(
        (item) =>
          (detectAttachmentFormat(item.filename, item.content_type) !== null ||
            (hasCidRefs &&
              (item.content_id != null ||
                item.content_type?.toLowerCase().startsWith("image/") ===
                  true))) &&
          item.download_url == null &&
          item.content == null,
      );
      const shouldFetchAttachments =
        !explicitlyEmpty &&
        (inlineNeedsFetch ||
          (rawInline.length === 0 && resendRawAttachments === undefined));
      resolvedAttachments = rawInline;

      if (shouldFetchAttachments) {
        const apiKey =
          options.fetchReceivedEmail !== undefined
            ? undefined
            : (options.resendApiKey ?? process.env.RESEND_API_KEY);
        const attachmentsFetcher =
          options.fetchEmailAttachments ??
          (apiKey && apiKey.trim().length > 0
            ? (emailId: string) => fetchResendEmailAttachments(emailId, apiKey)
            : null);

        if (attachmentsFetcher !== null) {
          try {
            const fetchedList = await attachmentsFetcher(resendEmailId);
            if (fetchedList.length > 0) {
              resolvedAttachments = fetchedList;
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logError("webhooks.resend_attachments_fetch_failed", {
              emailId: resendEmailId,
              error: message,
            });
            await transitionCaptureEvent(spaceDb, actor, {
              kind: "fail",
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
              errorCode: "resend_attachments_fetch_failed",
              errorMessage: message,
            });
            return c.json(
              {
                error: "upstream_error",
                message:
                  "Failed to retrieve inbound email attachments from Resend",
                captureEventId,
              },
              502,
            );
          }
        }
      }
    }

    let built: Awaited<ReturnType<typeof buildEmailImportBatchWithAttachments>>;
    try {
      built = await buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsed,
        emailKey: claimedCapture.idempotencyKey,
        attachments: resolvedAttachments,
        downloadBytes: options.downloadAttachmentBytes,
      });
    } catch (err) {
      if (err instanceof RetryableAttachmentDownloadError) {
        logError("webhooks.resend_attachment_download_failed", {
          emailId: resendEmailId,
          filename: err.filename,
          error: err.message,
        });
        await transitionCaptureEvent(spaceDb, actor, {
          kind: "fail",
          eventId: claimedCapture.eventId,
          claimToken: claimedCapture.claimToken,
          errorCode: "attachment_download_failed",
          errorMessage: err.message,
        });
        return c.json(
          {
            error: "upstream_error",
            message: err.message,
            captureEventId,
          },
          502,
        );
      }
      throw err;
    }

    type InboundPersistOutcome = Awaited<
      ReturnType<typeof persistImportBatch>
    > & {
      readonly attachmentsExtracted: number;
      readonly attachmentsSkipped: number;
      readonly projectId: string | null;
      readonly resolvedToInbox: boolean;
      readonly firstDocumentId: string | null;
      readonly resultSummary: Readonly<Record<string, unknown>>;
    };

    const allEmbeddedAssets = built.batch.documents.flatMap(
      (doc) => doc.embeddedMedia ?? [],
    );
    let stagedEmbeddedMedia: StagedEmbeddedMediaBatch | undefined;
    if (allEmbeddedAssets.length > 0) {
      const stagedOutcome = await stageEmbeddedMediaForBatch(spaceDb, {
        spaceId,
        assets: allEmbeddedAssets,
        ...(options.mediaStorage !== undefined
          ? { storage: options.mediaStorage }
          : {}),
      });
      switch (stagedOutcome.kind) {
        case "ok":
          stagedEmbeddedMedia = stagedOutcome.staged;
          break;
        case "space_deleted":
          return c.json(
            {
              error: "not_found",
              message: "Space is no longer active",
              captureEventId,
            },
            404,
          );
        case "space_not_entitled":
          await transitionCaptureEvent(spaceDb, actor, {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "space_not_entitled",
            errorMessage: "Space plan does not allow media storage",
          });
          return c.json(
            {
              error: "payment_required",
              message: "Space plan does not allow media storage",
              captureEventId,
            },
            402,
          );
        case "storage_error":
          await transitionCaptureEvent(spaceDb, actor, {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "media_storage_upload_failed",
            errorMessage: stagedOutcome.message,
          });
          return c.json(
            {
              error: "upstream_error",
              message: stagedOutcome.message,
              captureEventId,
            },
            502,
          );
        default: {
          const exhaustive: never = stagedOutcome;
          return exhaustive;
        }
      }
    }

    const needsPostCommitMediaLink =
      (stagedEmbeddedMedia?.uploadedCount ?? 0) > 0;
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];

    let fenced: Awaited<
      ReturnType<typeof runFencedCaptureMutation<InboundPersistOutcome>>
    >;
    try {
      fenced = await runFencedCaptureMutation(spaceDb, actor, {
        eventId: claimedCapture.eventId,
        claimToken: claimedCapture.claimToken,
        mutate: async (tx) => {
          const aliasResolution = await resolveEmailProjectAliasInTx(
            tx,
            spaceId,
            parsed.projectAlias,
          );
          let firstDocumentId: string | null = null;
          const activeDocumentIds: string[] = [];
          const persisted = await persistImportBatch(tx, spaceId, built.batch, {
            onFirstDocumentId: (docId) => {
              firstDocumentId = docId;
            },
            onDocumentId: (docId, isDeleted) => {
              if (!isDeleted) {
                activeDocumentIds.push(docId);
              }
            },
            onSnapshotCreated: (target) => {
              createdSnapshots.push(target);
            },
            ...(stagedEmbeddedMedia !== undefined
              ? { stagedEmbeddedMedia }
              : {}),
          });
          await attachDocumentsToProjectInTx(
            tx,
            spaceId,
            aliasResolution.activeProjectId,
            activeDocumentIds,
          );
          const resultSummary = {
            ...persisted,
            attachmentsExtracted: built.attachmentsExtracted,
            attachmentsSkipped: built.attachmentsSkipped,
            projectId: aliasResolution.activeProjectId,
          };
          const summaryValue: InboundPersistOutcome = {
            ...persisted,
            attachmentsExtracted: built.attachmentsExtracted,
            attachmentsSkipped: built.attachmentsSkipped,
            projectId: aliasResolution.activeProjectId,
            resolvedToInbox: aliasResolution.resolvedToInbox,
            firstDocumentId,
            resultSummary,
          };
          if (needsPostCommitMediaLink) {
            const linked = await linkCaptureEventResultInTx(tx, spaceId, {
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
              resultDocumentId: firstDocumentId,
              resolvedToInbox: aliasResolution.resolvedToInbox,
            });
            if (linked.kind === "fenced_out") {
              throw new Error("capture_fenced_out");
            }
            return {
              complete: false,
              value: summaryValue,
            };
          }
          return {
            complete: true,
            value: summaryValue,
            resultDocumentId: firstDocumentId,
            resultSummary,
            resolvedToInbox: aliasResolution.resolvedToInbox,
          };
        },
      });
    } catch (err) {
      if (err instanceof Error && err.message === "capture_fenced_out") {
        return c.json(
          {
            error: "conflict",
            message: "Capture Event claim is no longer active",
            captureEventId,
          },
          409,
        );
      }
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

    if (needsPostCommitMediaLink) {
      const stagedLinks = createdSnapshots
        .filter((snap) => (snap.stagedMediaIds?.length ?? 0) > 0)
        .map((snap) => ({
          documentId: snap.documentId,
          snapshotId: snap.snapshotId,
          mediaIds: snap.stagedMediaIds ?? [],
        }));
      if (stagedLinks.length > 0) {
        let linkOutcome: Awaited<ReturnType<typeof linkStagedEmbeddedMedia>>;
        try {
          linkOutcome = await linkStagedEmbeddedMedia(spaceDb, {
            spaceId,
            links: stagedLinks,
            captureFence: {
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError("webhooks.resend_media_link_failed", {
            spaceId,
            captureEventId,
            error: message,
          });
          await transitionCaptureEvent(spaceDb, actor, {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "media_storage_link_failed",
            errorMessage: message,
          });
          return c.json(
            {
              error: "upstream_error",
              message: "Failed to link staged embedded media",
              captureEventId,
            },
            502,
          );
        }
        switch (linkOutcome.kind) {
          case "ok":
            break;
          case "fenced_out":
            return c.json(
              {
                error: "conflict",
                message: "Capture Event claim is no longer active",
                captureEventId,
              },
              409,
            );
          case "space_deleted":
            return c.json(
              {
                error: "not_found",
                message: "Space is no longer active",
                captureEventId,
              },
              404,
            );
          case "space_not_entitled":
            await transitionCaptureEvent(spaceDb, actor, {
              kind: "fail",
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
              errorCode: "space_not_entitled",
              errorMessage: "Space plan does not allow media storage",
            });
            return c.json(
              {
                error: "payment_required",
                message: "Space plan does not allow media storage",
                captureEventId,
              },
              402,
            );
          default: {
            const exhaustive: never = linkOutcome;
            return exhaustive;
          }
        }
      }

      const completed = await transitionCaptureEvent(spaceDb, actor, {
        kind: "complete",
        eventId: claimedCapture.eventId,
        claimToken: claimedCapture.claimToken,
        resultDocumentId: fenced.value.firstDocumentId,
        resultSummary: fenced.value.resultSummary,
        resolvedToInbox: fenced.value.resolvedToInbox,
      });
      if (completed.kind === "fenced_out") {
        return c.json(
          {
            error: "conflict",
            message: "Capture Event claim is no longer active",
            captureEventId,
          },
          409,
        );
      }
    }

    const externalMediaSnapshots = createdSnapshots.filter(
      (snap) => snap.hasExternalMedia,
    );
    if (externalMediaSnapshots.length > 0) {
      const transport = options.jobTransport;
      try {
        await finalizePersistedSnapshotMedia(spaceDb, {
          spaceId,
          snapshots: externalMediaSnapshots,
          ...(options.mediaStorage !== undefined
            ? { storage: options.mediaStorage }
            : {}),
          ...(transport !== undefined
            ? {
                dispatchRehost: async (rehostPayload) => {
                  const dispatched = await dispatchJobResult(
                    transport,
                    "document.rehost_media",
                    rehostPayload,
                    { retryNonce: rehostPayload.claimToken },
                  );
                  return dispatched.ok;
                },
              }
            : {}),
        });
      } catch (err) {
        logError("webhooks.resend_media_finalize_failed", {
          spaceId,
          captureEventId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const {
      firstDocumentId: _firstDocId,
      resultSummary: _summary,
      ...responsePayload
    } = fenced.value;
    return c.json({
      ok: true,
      inboxSlug: parsed.inboxSlug,
      captureEventId,
      ...responsePayload,
    });
  });

  return app;
}
