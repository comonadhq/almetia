import { createHash, timingSafeEqual } from "node:crypto";
import { parseTelegramUpdate } from "@almetia/connectors";
import { captureEvents, type SpaceDb, withSpaceTransaction } from "@almetia/db";
import {
  materializeTelegramTextHighlightInTx,
  materializeTelegramUrlsInTx,
  resolveEmailProjectAliasInTx,
  type TelegramCaptureTextPayload,
  type TelegramCaptureUrlsPayload,
} from "@almetia/domain-ingestion";
import { dispatchJobResult, type JobTransport } from "@almetia/jobs";
import { logError } from "@almetia/logger";
import { isSpaceEntitled } from "@almetia/schemas";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { sessionClaimsForPrincipal } from "../auth/jwks";
import { embedBatchTexts } from "../services/brain";
import {
  reclaimFailedCaptureEvent,
  recordCaptureEvent,
  runFencedCaptureMutation,
  transitionCaptureEvent,
} from "../services/captures";
import {
  claimTelegramLinkToken,
  lookupLinkedSpaceByTelegramChat,
  sendTelegramReplyBestEffort,
  type TelegramDeps,
} from "../services/telegram";

export function verifyTelegramWebhookSecret(
  providedHeader: string | undefined,
  expectedSecret: string,
): boolean {
  if (!providedHeader || providedHeader.length === 0) {
    return false;
  }
  const providedDigest = createHash("sha256")
    .update(providedHeader, "utf8")
    .digest();
  const expectedDigest = createHash("sha256")
    .update(expectedSecret, "utf8")
    .digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

async function embedTelegramPassageSafe(
  text: string,
): Promise<readonly number[] | null> {
  try {
    const vectors = await embedBatchTexts([text]);
    const vec = vectors[0];
    return vec !== undefined && vec.length === 1536 ? vec : null;
  } catch (err) {
    logError("webhooks.telegram.embed_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function createTelegramWebhookApp(
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  options?: TelegramDeps,
): Hono {
  const app = new Hono();

  app.post("/telegram", async (c) => {
    const secret = (
      options?.webhookSecret ??
      process.env.TELEGRAM_WEBHOOK_SECRET ??
      ""
    ).trim();
    if (secret.length === 0) {
      return c.json(
        {
          error: "webhook_unconfigured",
          message: "Telegram webhook secret is not configured",
        },
        503,
      );
    }

    const headerSecret = c.req.header("x-telegram-bot-api-secret-token");
    if (!verifyTelegramWebhookSecret(headerSecret, secret)) {
      return c.json(
        { error: "unauthorized", message: "Invalid Telegram webhook secret" },
        401,
      );
    }

    let jsonBody: unknown;
    try {
      jsonBody = await c.req.json();
    } catch {
      return c.json({ error: "bad_request", message: "Malformed JSON" }, 400);
    }

    const action = parseTelegramUpdate(jsonBody);
    const nowMs = (options?.nowMs ?? Date.now)();

    switch (action.kind) {
      case "ignored":
        return c.json({
          ok: true,
          ignored: true,
          reason: action.reason,
        });

      case "help":
        await sendTelegramReplyBestEffort(
          options,
          action.chatId,
          "Link your Almetia Space from Settings -> Telegram Bot, then forward links or passages here.",
        );
        return c.json({
          ok: true,
          ignored: true,
          reason: "help",
        });

      case "link_token": {
        const outcome = await claimTelegramLinkToken(
          spaceDb,
          {
            rawToken: action.token,
            chatId: action.chatId,
            username: action.username,
            firstName: action.firstName,
          },
          options,
        );
        switch (outcome.kind) {
          case "linked":
            await sendTelegramReplyBestEffort(
              options,
              action.chatId,
              "Your Almetia Space is linked. Forward any URL or passage here, or add #project-alias to route into a Project.",
            );
            return c.json({
              ok: true,
              action: "linked",
              spaceId: outcome.spaceId,
            });
          case "chat_already_linked":
            await sendTelegramReplyBestEffort(
              options,
              action.chatId,
              "This Telegram account is already linked to another Almetia Space. Unlink it in Settings first.",
            );
            return c.json({
              ok: true,
              ignored: true,
              reason: outcome.kind,
            });
          case "expired":
          case "already_used":
          case "invalid_token":
            await sendTelegramReplyBestEffort(
              options,
              action.chatId,
              "This link token is invalid or expired. Generate a fresh link in Settings -> Telegram Bot.",
            );
            return c.json({
              ok: true,
              ignored: true,
              reason: outcome.kind,
            });
          case "space_lapsed":
            await sendTelegramReplyBestEffort(
              options,
              action.chatId,
              "Your Almetia Space trial or subscription has lapsed. Renew in Settings -> Billing before linking.",
            );
            return c.json({
              ok: true,
              ignored: true,
              reason: outcome.kind,
            });
          default: {
            const _exhaustive: never = outcome;
            return _exhaustive;
          }
        }
      }

      case "capture_urls":
      case "capture_text": {
        const linked = await lookupLinkedSpaceByTelegramChat(
          spaceDb,
          action.chatId,
        );
        if (linked === null) {
          await sendTelegramReplyBestEffort(
            options,
            action.chatId,
            "This chat is not linked to an Almetia Space. Open Settings -> Telegram Bot to connect.",
          );
          return c.json({
            ok: true,
            ignored: true,
            reason: "unlinked_chat",
          });
        }

        if (
          !isSpaceEntitled(
            { plan: linked.plan, trialEndsAt: linked.trialEndsAt },
            nowMs,
          )
        ) {
          await sendTelegramReplyBestEffort(
            options,
            action.chatId,
            "Your Almetia Space trial or subscription has lapsed. Renew in Settings -> Billing to resume Telegram capture.",
          );
          return c.json({
            ok: true,
            ignored: true,
            reason: "space_lapsed",
          });
        }

        const actor = { userId: linked.ownerId, spaceId: linked.spaceId };
        const idempotencyKey = `telegram:update:${String(action.updateId)}`;
        const capturePayload:
          TelegramCaptureUrlsPayload | TelegramCaptureTextPayload =
          action.kind === "capture_urls"
            ? {
                kind: "telegram_urls",
                updateId: action.updateId,
                chatId: action.chatId,
                messageId: action.messageId,
                urls: [...action.urls],
                projectAlias: action.projectAlias,
                attribution: action.attribution,
                sentAtIso: action.sentAtIso,
              }
            : {
                kind: "telegram_text",
                updateId: action.updateId,
                chatId: action.chatId,
                messageId: action.messageId,
                text: action.text,
                projectAlias: action.projectAlias,
                attribution: action.attribution,
                username: action.username,
                firstName: action.firstName,
                sentAtIso: action.sentAtIso,
              };

        const recorded = await recordCaptureEvent(spaceDb, actor, {
          provider: "telegram",
          idempotencyKey,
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

        let claimedCapture: {
          readonly eventId: string;
          readonly claimToken: string;
        };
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
            return c.json({
              ok: true,
              deduplicated: true,
              captureEventId: recorded.event.id,
            });
          }
        } else {
          return c.json({
            ok: true,
            deduplicated: true,
            captureEventId: recorded.event.id,
          });
        }

        if (capturePayload.kind === "telegram_urls") {
          try {
            const materializedResult = await withSpaceTransaction(
              spaceDb,
              sessionClaimsForPrincipal(actor),
              async (tx) => {
                const locked = await tx
                  .select({
                    id: captureEvents.id,
                    retryCount: captureEvents.retryCount,
                  })
                  .from(captureEvents)
                  .where(
                    and(
                      eq(captureEvents.spaceId, linked.spaceId),
                      eq(captureEvents.id, claimedCapture.eventId),
                      eq(captureEvents.state, "processing"),
                      eq(captureEvents.claimToken, claimedCapture.claimToken),
                    ),
                  )
                  .limit(1);
                const activeEvent = locked[0];
                if (activeEvent === undefined) {
                  return null;
                }
                const aliasRes = await resolveEmailProjectAliasInTx(
                  tx,
                  linked.spaceId,
                  capturePayload.projectAlias,
                );
                const materialized = await materializeTelegramUrlsInTx(tx, {
                  spaceId: linked.spaceId,
                  payload: capturePayload,
                  activeProjectId: aliasRes.activeProjectId,
                });
                return {
                  ...materialized,
                  retryCount: activeEvent.retryCount,
                  projectId: aliasRes.activeProjectId,
                  resolvedToInbox: aliasRes.resolvedToInbox,
                };
              },
            );
            if (materializedResult === null) {
              return c.json(
                {
                  error: "conflict",
                  message: "Capture Event lease lost before completion",
                  captureEventId: claimedCapture.eventId,
                },
                409,
              );
            }

            const retriedIds = new Set(materializedResult.retriedDocumentIds);
            let cacheJobsDispatched = 0;
            const failedDocumentIds: string[] = [];
            for (const documentId of materializedResult.cacheUrlDocumentIds) {
              const needsRetryNonce =
                retriedIds.has(documentId) || materializedResult.retryCount > 0;
              const dispatched = await dispatchJobResult(
                jobTransport,
                "document.cache_url",
                { spaceId: linked.spaceId, documentId },
                needsRetryNonce
                  ? { retryNonce: `tg-retry:${claimedCapture.claimToken}` }
                  : undefined,
              );
              if (dispatched.ok) {
                cacheJobsDispatched += 1;
              } else {
                failedDocumentIds.push(documentId);
                logError("webhooks.telegram.dispatch_cache_url_failed", {
                  spaceId: linked.spaceId,
                  documentId,
                });
              }
            }

            if (failedDocumentIds.length > 0) {
              await transitionCaptureEvent(spaceDb, actor, {
                kind: "fail",
                eventId: claimedCapture.eventId,
                claimToken: claimedCapture.claimToken,
                errorCode: "dispatch_failed",
                errorMessage: `Failed to enqueue document.cache_url for ${String(failedDocumentIds.length)} Document(s)`,
                resolvedToInbox: materializedResult.resolvedToInbox,
              });
              return c.json(
                {
                  error: "dispatch_failed",
                  message: "Failed to enqueue Telegram URL cache job",
                  captureEventId: claimedCapture.eventId,
                  failedDocumentIds,
                },
                503,
              );
            }

            const completed = await transitionCaptureEvent(spaceDb, actor, {
              kind: "complete",
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
              resultDocumentId: materializedResult.firstDocumentId,
              resolvedToInbox: materializedResult.resolvedToInbox,
              resultSummary: {
                sourceId: materializedResult.sourceId,
                documentsCreated: materializedResult.documentsCreated,
                documentsMatched: materializedResult.documentsMatched,
                documentIds: materializedResult.documentIds,
                projectId: materializedResult.projectId,
              },
            });
            if (completed.kind === "fenced_out") {
              return c.json(
                {
                  error: "conflict",
                  message: "Capture Event lease lost before completion",
                  captureEventId: claimedCapture.eventId,
                },
                409,
              );
            }

            await sendTelegramReplyBestEffort(
              options,
              action.chatId,
              materializedResult.projectId !== null
                ? `Saved ${String(materializedResult.documentIds.length)} link(s) to your Project.`
                : `Saved ${String(materializedResult.documentIds.length)} link(s) to Inbox.`,
            );

            return c.json({
              ok: true,
              action: "captured_urls",
              captureEventId: claimedCapture.eventId,
              sourceId: materializedResult.sourceId,
              documentsCreated: materializedResult.documentsCreated,
              documentsMatched: materializedResult.documentsMatched,
              documentIds: materializedResult.documentIds,
              cacheJobsDispatched,
              projectId: materializedResult.projectId,
              resolvedToInbox: materializedResult.resolvedToInbox,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logError("webhooks.telegram.urls_failed", {
              spaceId: linked.spaceId,
              captureEventId: claimedCapture.eventId,
              error: message,
            });
            await transitionCaptureEvent(spaceDb, actor, {
              kind: "fail",
              eventId: claimedCapture.eventId,
              claimToken: claimedCapture.claimToken,
              errorCode: "telegram_capture_failed",
              errorMessage: message,
            });
            return c.json(
              {
                error: "internal_error",
                message: "Failed to persist Telegram URL capture",
                captureEventId: claimedCapture.eventId,
              },
              500,
            );
          }
        }

        const embedding = await embedTelegramPassageSafe(capturePayload.text);
        try {
          const persisted = await runFencedCaptureMutation(spaceDb, actor, {
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            mutate: async (tx) => {
              const aliasRes = await resolveEmailProjectAliasInTx(
                tx,
                linked.spaceId,
                capturePayload.projectAlias,
              );
              const materialized = await materializeTelegramTextHighlightInTx(
                tx,
                {
                  spaceId: linked.spaceId,
                  payload: capturePayload,
                  activeProjectId: aliasRes.activeProjectId,
                  embedding,
                },
              );
              return {
                complete: true,
                value: {
                  ...materialized,
                  projectId: aliasRes.activeProjectId,
                  resolvedToInbox: aliasRes.resolvedToInbox,
                },
                resultHighlightId: materialized.highlightId,
                resolvedToInbox: aliasRes.resolvedToInbox,
                resultSummary: {
                  highlightId: materialized.highlightId,
                  created: materialized.created,
                  projectId: aliasRes.activeProjectId,
                },
              };
            },
          });
          if (persisted.kind !== "completed") {
            return c.json(
              {
                error: "conflict",
                message: "Capture Event lease lost before completion",
                captureEventId: claimedCapture.eventId,
              },
              409,
            );
          }

          await sendTelegramReplyBestEffort(
            options,
            action.chatId,
            persisted.value.projectId !== null
              ? "Saved passage as a Standalone Highlight in your Project."
              : "Saved passage as a Standalone Highlight.",
          );

          return c.json({
            ok: true,
            action: "captured_text",
            captureEventId: claimedCapture.eventId,
            highlightId: persisted.value.highlightId,
            created: persisted.value.created,
            projectId: persisted.value.projectId,
            resolvedToInbox: persisted.value.resolvedToInbox,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError("webhooks.telegram.text_failed", {
            spaceId: linked.spaceId,
            captureEventId: claimedCapture.eventId,
            error: message,
          });
          await transitionCaptureEvent(spaceDb, actor, {
            kind: "fail",
            eventId: claimedCapture.eventId,
            claimToken: claimedCapture.claimToken,
            errorCode: "telegram_capture_failed",
            errorMessage: message,
          });
          return c.json(
            {
              error: "internal_error",
              message: "Failed to persist Telegram text capture",
              captureEventId: claimedCapture.eventId,
            },
            500,
          );
        }
      }

      default: {
        const _exhaustive: never = action;
        return _exhaustive;
      }
    }
  });

  return app;
}
