import type { SpaceDb } from "@almetia/db";
import type { AiService } from "@almetia/domain-ai";
import type { JobTransport } from "@almetia/jobs";
import { currentRequestContext, logError } from "@almetia/logger";
import { ExtensionTokenExchangeInputSchema } from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import type { Layer } from "effect";
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  doorObjectSchema,
  inspectDoorInventory,
  resolveDoorCaller,
} from "../api/registry";
import type { PrincipalResolver } from "../auth/jwks";
import type { BillingDeps } from "../services/billing";
import type { DigestDeps } from "../services/digests";
import type { SpaceDeleteDeps } from "../services/export";
import {
  type ExtensionAuthDeps,
  exchangeExtensionCode,
} from "../services/extension-auth";
import type { FeedFetcherFn } from "../services/feeds";
import type { MediaStorageDeps } from "../services/media";
import type { TelegramDeps } from "../services/telegram";
import { createCallerFactory, extractTargetConflict } from "../trpc/init";
import type { AppRouter } from "../trpc/router";

const MAX_EXTENSION_TOKEN_BODY_BYTES = 16 * 1024;
const MAX_PAGE_CAPTURE_RAW_BODY_BYTES = 12 * 1024 * 1024;

async function readRequestTextWithByteLimit(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly status: 413 }
> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, status: 413 };
    }
  }
  const body = request.body;
  if (body === null) {
    return { ok: true, text: "" };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = Buffer.concat(chunks, totalBytes);
  return { ok: true, text: combined.toString("utf8") };
}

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

function stripJsonSchemaMeta(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$schema") continue;
    cleaned[key] = entry;
  }
  return cleaned;
}

function buildOpenApiOperationInput(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  inputSchema: z.ZodType | undefined,
  examples:
    | Readonly<
        Record<
          string,
          {
            readonly summary: string;
            readonly value: Readonly<Record<string, unknown>>;
          }
        >
      >
    | undefined,
): Record<string, unknown> {
  if (inputSchema === undefined) {
    return examples !== undefined
      ? { "x-almetia-examples": structuredClone(examples) }
      : {};
  }
  const query = method === "GET" || method === "DELETE";
  const schema = query ? doorObjectSchema(inputSchema) : inputSchema;
  const jsonSchema = stripJsonSchemaMeta(
    z.toJSONSchema(schema, {
      io: "input",
      unrepresentable: "any",
    }),
  );
  const exampleEntries = examples !== undefined ? Object.values(examples) : [];
  if (query) {
    const fields = queryFields(schema);
    const rawProps = Reflect.get(jsonSchema, "properties");
    const rawRequired = Reflect.get(jsonSchema, "required");
    const requiredSet = new Set(
      Array.isArray(rawRequired)
        ? rawRequired.filter((item): item is string => typeof item === "string")
        : [],
    );
    const parameters: Record<string, unknown>[] = [];
    if (rawProps !== null && typeof rawProps === "object") {
      for (const [name, propSchema] of Object.entries(rawProps)) {
        if (propSchema === null || typeof propSchema !== "object") continue;
        const kind = fields.get(name);
        const firstExample = exampleEntries.find((entry) =>
          Object.hasOwn(entry.value, name),
        )?.value[name];
        parameters.push({
          name,
          in: "query",
          required: requiredSet.has(name),
          ...(kind === "array" ? { style: "form", explode: true } : {}),
          ...(kind === "json"
            ? { content: { "application/json": { schema: propSchema } } }
            : { schema: propSchema }),
          ...(firstExample !== undefined
            ? { example: structuredClone(firstExample) }
            : {}),
        });
      }
    }
    return {
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(examples !== undefined
        ? { "x-almetia-examples": structuredClone(examples) }
        : {}),
    };
  }
  return {
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: jsonSchema,
          ...(examples !== undefined
            ? { examples: structuredClone(examples) }
            : {}),
        },
      },
    },
    ...(examples !== undefined
      ? { "x-almetia-examples": structuredClone(examples) }
      : {}),
  };
}

export function buildOpenApiDocument(
  router: AppRouter,
): Record<string, unknown> {
  const { exposed } = inspectDoorInventory(router);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const door of exposed) {
    const method = door.rest.method.toLowerCase();
    const existing = paths[door.rest.path] ?? {};
    const operationInput = buildOpenApiOperationInput(
      door.rest.method,
      door.inputSchema,
      door.rest.examples,
    );
    existing[method] = {
      operationId: door.mcp.tool,
      summary: door.mcp.title,
      description: door.mcp.description,
      "x-almetia-scope": door.scope,
      "x-almetia-lapsed-access": door.lapsedAccess,
      ...operationInput,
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

function queryFields(schema: z.ZodType) {
  const fields = new Map<string, "array" | "json">();
  if (!(schema instanceof z.ZodObject)) return fields;
  for (const [name, field] of Object.entries(schema.shape)) {
    let current: unknown = field;
    while (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodDefault ||
      current instanceof z.ZodNullable
    ) {
      current = current.unwrap();
    }
    if (current instanceof z.ZodArray) fields.set(name, "array");
    if (
      current instanceof z.ZodObject ||
      current instanceof z.ZodDiscriminatedUnion
    ) {
      fields.set(name, "json");
    }
  }
  return fields;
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
  extensionAuthDeps?: ExtensionAuthDeps,
  portalBaseUrl = "http://localhost:3601",
  aiLayer?: Layer.Layer<AiService>,
): Hono {
  const restApp = new Hono();
  const createCaller = createCallerFactory(router);
  const { exposed } = inspectDoorInventory(router);

  restApp.get("/openapi.json", (c) => c.json(buildOpenApiDocument(router)));

  restApp.post("/extension/token", async (c) => {
    const correlationId = currentRequestContext()?.correlationId ?? "unknown";
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");

    const bodyRead = await readRequestTextWithByteLimit(
      c.req.raw,
      MAX_EXTENSION_TOKEN_BODY_BYTES,
    );
    if (!bodyRead.ok) {
      return c.json(
        {
          error: "payload_too_large",
          message: "Token exchange payload exceeds maximum size",
          correlationId,
        },
        413,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(bodyRead.text);
    } catch {
      return c.json(
        {
          error: "invalid_request",
          message: "Malformed JSON body",
          correlationId,
        },
        400,
      );
    }

    const parsed = ExtensionTokenExchangeInputSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          message: "Invalid extension token exchange request",
          correlationId,
        },
        400,
      );
    }

    const outcome = await exchangeExtensionCode(
      spaceDb,
      parsed.data,
      extensionAuthDeps,
    );
    switch (outcome.kind) {
      case "ok":
        return c.json(outcome.value, 200);
      case "invalid_grant":
        return c.json(
          {
            error: "invalid_grant",
            message: "Invalid or expired extension authorization code",
            correlationId,
          },
          400,
        );
      case "payment_required":
        return c.json(
          {
            error: "payment_required",
            message:
              "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to resume writes.",
            correlationId,
          },
          402,
        );
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  });

  for (const door of exposed) {
    const fields =
      door.rest.method === "GET" || door.rest.method === "DELETE"
        ? queryFields(doorObjectSchema(door.inputSchema))
        : new Map<string, never>();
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
        for (const [key, kind] of fields) {
          const value = query[key];
          if (value === undefined) continue;
          if (kind === "json") {
            try {
              parsedQuery[key] = JSON.parse(value);
            } catch {
              return c.json(
                {
                  error: "bad_request",
                  message: "Malformed query parameter",
                  correlationId,
                },
                400,
              );
            }
          } else {
            parsedQuery[key] = (c.req.queries(key) ?? [])
              .flatMap((entry) => entry.split(","))
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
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
        let rawText: string;
        if (door.rest.path === "/captures/page") {
          const bodyRead = await readRequestTextWithByteLimit(
            c.req.raw,
            MAX_PAGE_CAPTURE_RAW_BODY_BYTES,
          );
          if (!bodyRead.ok) {
            return c.json(
              {
                error: "payload_too_large",
                message: "Page capture request body exceeds maximum size",
                correlationId,
              },
              413,
            );
          }
          rawText = bodyRead.text;
        } else {
          rawText = await c.req.text();
        }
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
        extensionAuthDeps,
        oauthResource: `${issuerBaseUrl}/mcp`,
        portalBaseUrl,
        aiLayer,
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
