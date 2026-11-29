import { createHmac, timingSafeEqual } from "node:crypto";
import { parseInboundNewsletter } from "@almetia/connectors";
import type { SpaceDb } from "@almetia/db";
import {
  makeSpaceDbLayer,
  runDomainEffect,
  withSpaceTxEffect,
} from "@almetia/runtime";
import { Effect } from "effect";
import { Hono } from "hono";
import { persistImportBatch } from "../services/ingestion";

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

export function createInboundWebhookApp(
  spaceDb: SpaceDb,
  webhookSecret?: string,
): Hono {
  const app = new Hono();

  app.post("/resend/inbound", async (c) => {
    const secret = webhookSecret ?? process.env.RESEND_WEBHOOK_SECRET;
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
    const signature = c.req.header("x-almetia-webhook-signature");
    if (!verifyWebhookHmac(rawBody, signature, secret)) {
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

    let parsed;
    try {
      parsed = parseInboundNewsletter(jsonBody);
    } catch (err) {
      return c.json(
        {
          error: "bad_request",
          message:
            err instanceof Error ? err.message : "Invalid newsletter payload",
        },
        400,
      );
    }

    if (parsed.inboxSlug === null) {
      return c.json(
        {
          error: "bad_request",
          message: "No Almetia inbox slug found in recipient address",
        },
        400,
      );
    }

    const spaceRows = await spaceDb.client<{ id: string; owner_id: string }[]>`
      select id, owner_id from public.spaces where inbox_slug = ${parsed.inboxSlug} limit 1
    `;
    const targetSpace = spaceRows[0];
    if (targetSpace === undefined) {
      return c.json({ error: "not_found", message: "Inbox not found" }, 404);
    }

    const layer = makeSpaceDbLayer(spaceDb);
    const result = await runDomainEffect(
      withSpaceTxEffect(
        { userId: targetSpace.owner_id, role: "authenticated" },
        (tx) =>
          Effect.promise(() =>
            persistImportBatch(tx, targetSpace.id, parsed.batch),
          ),
      ),
      layer,
    );

    if (!result.ok) {
      return c.json(
        {
          error: "internal_error",
          message: "Failed to persist inbound newsletter",
        },
        500,
      );
    }

    return c.json({ ok: true, inboxSlug: parsed.inboxSlug, ...result.value });
  });

  return app;
}
