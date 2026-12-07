import { TRPCError } from "@trpc/server";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { inspectDoorInventory, resolveDoorCaller } from "../api/registry";
import type { PrincipalResolver } from "../auth/jwks";
import type { SpaceDb } from "@almetia/db";
import type { JobTransport } from "@almetia/jobs";
import { currentRequestContext, logError } from "@almetia/logger";
import type { BillingDeps } from "../services/billing";
import type { DigestDeps } from "../services/digests";
import type { SpaceDeleteDeps } from "../services/export";
import type { FeedFetcherFn } from "../services/feeds";
import type { MediaStorageDeps } from "../services/media";
import type { TelegramDeps } from "../services/telegram";
import { createCallerFactory, extractTargetConflict } from "../trpc/init";
import type { AppRouter } from "../trpc/router";

function httpStatusForTrpc(
  code: TRPCError["code"],
): 400 | 401 | 402 | 403 | 404 | 409 | 429 | 500 | 502 | 503 {
  switch (code) {
    case "BAD_REQUEST":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "PAYMENT_REQUIRED":
      return 402;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "TOO_MANY_REQUESTS":
      return 429;
    case "BAD_GATEWAY":
      return 502;
    case "SERVICE_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

export function buildOpenApiDocument(
  router: AppRouter,
): Record<string, unknown> {
  const { exposed } = inspectDoorInventory(router);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const door of exposed) {
    const method = door.rest.method.toLowerCase();
    const existing = paths[door.rest.path] ?? {};
    existing[method] = {
      operationId: door.mcp.tool,
      summary: door.mcp.title,
      description: door.mcp.description,
      "x-almetia-scope": door.scope,
      "x-almetia-lapsed-access": door.lapsedAccess,
      responses: {
        "200": { description: "Success" },
        "400": { description: "Validation error" },
        "401": { description: "Unauthorized" },
        "402": { description: "Payment required (lapsed trial or plan)" },
        "403": { description: "Forbidden" },
        "429": { description: "Rate limited" },
        "500": { description: "Internal server error" },
      },
    };
    paths[door.rest.path] = existing;
  }

  return {
    openapi: "3.1.0",
    info: { title: "Almetia API", version: "0.1.0" },
    paths,
  };
}

function isArrayZodField(schema: unknown): boolean {
  let current: unknown = schema;
  for (let depth = 0; depth < 6; depth += 1) {
    if (current instanceof z.ZodArray) {
      return true;
    }
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodDefault ||
      current instanceof z.ZodNullable
    ) {
      current = current.unwrap();
      continue;
    }
    break;
  }
  return false;
}

export function createRestApp(
  router: AppRouter,
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  resolver: PrincipalResolver,
  spaceDeleteDeps?: SpaceDeleteDeps,
  billingDeps?: BillingDeps,
  issuerBaseUrl = "http://localhost:3602",
  feedFetcher?: FeedFetcherFn,
  telegramDeps?: TelegramDeps,
  digestDeps?: DigestDeps,
  mediaDeps?: MediaStorageDeps,
): Hono {
  const restApp = new Hono();
  const createCaller = createCallerFactory(router);
  const { exposed } = inspectDoorInventory(router);

  restApp.get("/openapi.json", (c) => c.json(buildOpenApiDocument(router)));

  for (const door of exposed) {
    const handler = async (c: Context) => {
      const correlationId = currentRequestContext()?.correlationId ?? "unknown";
      const auth = await resolver.resolvePrincipal(
        c.req.header("authorization"),
      );
      if (!auth.ok) {
        return c.json(
          {
            error: auth.failure.kind,
            message: auth.failure.message,
            correlationId,
          },
          auth.failure.status,
        );
      }

      let rawInput: unknown = undefined;
      if (door.rest.method === "GET" || door.rest.method === "DELETE") {
        const query = c.req.query();
        const parsedQuery: Record<string, unknown> = { ...query };
        if (door.inputSchema instanceof z.ZodObject) {
          const shape = door.inputSchema.shape as Record<string, z.ZodType>;
          for (const [key, fieldSchema] of Object.entries(shape)) {
            if (!Object.hasOwn(query, key) || !isArrayZodField(fieldSchema)) {
              continue;
            }
            const values = c.req.queries(key) ?? [];
            parsedQuery[key] = values
              .flatMap((value) => value.split(","))
              .map((value) => value.trim())
              .filter((value) => value.length > 0);
          }
        }
        if (door.rest.method === "DELETE") {
          const rawText = await c.req.text();
          if (rawText.trim().length > 0) {
            let parsedBody: unknown;
            try {
              parsedBody = JSON.parse(rawText);
            } catch {
              return c.json(
                {
                  error: "bad_request",
                  message: "Malformed JSON body",
                  correlationId,
                },
                400,
              );
            }
            rawInput =
              typeof parsedBody === "object" &&
              parsedBody !== null &&
              !Array.isArray(parsedBody)
                ? { ...parsedQuery, ...parsedBody }
                : parsedBody;
          } else {
            rawInput = Object.keys(parsedQuery).length > 0 ? parsedQuery : {};
          }
        } else {
          rawInput = Object.keys(parsedQuery).length > 0 ? parsedQuery : {};
        }
      } else {
        const rawText = await c.req.text();
        if (rawText.trim().length === 0) {
          rawInput = {};
        } else {
          try {
            rawInput = JSON.parse(rawText);
          } catch {
            return c.json(
              {
                error: "bad_request",
                message: "Malformed JSON body",
                correlationId,
              },
              400,
            );
          }
        }
      }

      const caller = createCaller({
        spaceDb,
        jobTransport,
        principal: auth.principal,
        correlationId,
        spaceDeleteDeps,
        billingDeps,
        digestDeps,
        feedFetcher,
        telegramDeps,
        mediaDeps,
        oauthResource: `${issuerBaseUrl}/mcp`,
        nowMs: billingDeps?.nowMs,
      });
      const fn = resolveDoorCaller(caller, door.path);
      if (fn === null) {
        return c.json(
          {
            error: "internal_error",
            message: "Internal server error",
            correlationId,
          },
          500,
        );
      }

      try {
        const data = await fn(rawInput);
        return c.json(data, 200);
      } catch (err) {
        if (err instanceof TRPCError) {
          const status = httpStatusForTrpc(err.code);
          const safeMessage =
            status === 500 ? "Internal server error" : err.message;
          if (status === 500) {
            logError("rest.internal_error", {
              correlationId,
              path: door.path,
              error: err.message,
            });
          }
          const targetConflict = extractTargetConflict(err.cause);
          return c.json(
            {
              error: err.code.toLowerCase(),
              message: safeMessage,
              correlationId,
              ...(targetConflict !== null
                ? {
                    reason: targetConflict.reason,
                    existingHighlightId: targetConflict.existingHighlightId,
                  }
                : {}),
            },
            status,
          );
        }
        logError("rest.unhandled_defect", {
          correlationId,
          path: door.path,
          error: err instanceof Error ? err.message : "unknown",
        });
        return c.json(
          {
            error: "internal_error",
            message: "Internal server error",
            correlationId,
          },
          500,
        );
      }
    };

    switch (door.rest.method) {
      case "GET":
        restApp.get(door.rest.path, handler);
        break;
      case "POST":
        restApp.post(door.rest.path, handler);
        break;
      case "PATCH":
        restApp.patch(door.rest.path, handler);
        break;
      case "DELETE":
        restApp.delete(door.rest.path, handler);
        break;
    }
  }

  return restApp;
}
