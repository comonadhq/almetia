import type { SpaceDb } from "@almetia/db";
import type { AiService } from "@almetia/domain-ai";
import type { JobTransport } from "@almetia/jobs";
import { currentRequestContext, logError } from "@almetia/logger";
import {
  type ApiScope,
  McpPromptNameSchema,
  SpacedRetrievalGameArgsSchema,
  SpacedRetrievalGameArgsShape,
  StudyPodcastBriefArgsSchema,
  StudyPodcastBriefArgsShape,
} from "@almetia/schemas";
import { StreamableHTTPTransport } from "@hono/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  GetPromptRequestSchema,
  type GetPromptResult,
  ListPromptsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { TRPCError } from "@trpc/server";
import type { Layer } from "effect";
import { Hono } from "hono";
import { z } from "zod";
import {
  type ExposedDoorDescriptor,
  inspectDoorInventory,
  resolveDoorCaller,
} from "../api/registry";
import {
  type PrincipalResolver,
  principalSatisfiesDoorScope,
  type SpacePrincipal,
} from "../auth/jwks";
import type { BillingDeps } from "../services/billing";
import type { DigestDeps } from "../services/digests";
import type { SpaceDeleteDeps } from "../services/export";
import type { FeedFetcherFn } from "../services/feeds";
import { agentGrantAllows } from "../services/grants";
import type { MediaStorageDeps } from "../services/media";
import type { TelegramDeps } from "../services/telegram";
import { createCallerFactory, extractTargetConflict } from "../trpc/init";
import type { AppRouter } from "../trpc/router";
import { buildRecipePrompt, eligibleMcpRecipePrompts } from "./prompts";

const StructuredRecordSchema = z.record(z.string(), z.unknown());

function toStructuredContent(
  serializedJson: string,
): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(serializedJson);
  const checked = StructuredRecordSchema.safeParse(parsed);
  return checked.success ? checked.data : undefined;
}

export async function invokeScopedMcpTool(
  caller: object,
  door: ExposedDoorDescriptor,
  args: unknown,
  correlationId: string,
) {
  const fn = resolveDoorCaller(caller, door.path);
  if (fn === null) {
    throw new McpError(
      ErrorCode.InternalError,
      `Internal server error (correlationId: ${correlationId})`,
    );
  }
  try {
    const output = await fn(args);
    const text = JSON.stringify(output);
    const structuredContent = toStructuredContent(text);
    return {
      content: [{ type: "text" as const, text }],
      ...(structuredContent !== undefined ? { structuredContent } : {}),
    };
  } catch (err) {
    if (err instanceof McpError) {
      throw err;
    }
    if (err instanceof TRPCError) {
      if (err.code === "BAD_REQUEST") {
        throw new McpError(ErrorCode.InvalidParams, err.message);
      }
      if (err.code === "PAYMENT_REQUIRED") {
        const payload = {
          error: "payment_required",
          status: 402,
          message: err.message,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
          isError: true,
        };
      }
      if (
        err.code === "FORBIDDEN" ||
        err.code === "NOT_FOUND" ||
        err.code === "PRECONDITION_FAILED" ||
        err.code === "CONFLICT" ||
        err.code === "BAD_GATEWAY" ||
        err.code === "SERVICE_UNAVAILABLE"
      ) {
        const targetConflict = extractTargetConflict(err.cause);
        if (targetConflict !== null) {
          const payload = {
            error: "conflict",
            status: 409,
            reason: targetConflict.reason,
            existingHighlightId: targetConflict.existingHighlightId,
            message: err.message,
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: true,
          };
        }
        return {
          content: [{ type: "text" as const, text: err.message }],
          isError: true,
        };
      }
      logError("mcp.internal_error", {
        correlationId,
        tool: door.mcp.tool,
        error: err.message,
      });
      throw new McpError(
        ErrorCode.InternalError,
        `Internal server error (correlationId: ${correlationId})`,
      );
    }
    logError("mcp.unhandled_defect", {
      correlationId,
      tool: door.mcp.tool,
      error: err instanceof Error ? err.message : "unknown",
    });
    throw new McpError(
      ErrorCode.InternalError,
      `Internal server error (correlationId: ${correlationId})`,
    );
  }
}

export function effectiveMcpScopes(
  principal: Pick<SpacePrincipal, "scopes" | "grantId" | "grantOperations">,
): readonly ApiScope[] {
  if (principal.grantId === undefined) {
    return principal.scopes;
  }
  const granted = new Set(principal.grantOperations ?? []);
  return principal.scopes.filter((scope) => granted.has(scope));
}

function throwInvalidPromptArgs(promptName: string, error: z.ZodError): never {
  const issue = error.issues[0];
  const path = issue?.path.join(".");
  const detail =
    issue !== undefined
      ? path && path.length > 0
        ? `${issue.message} at ${path}`
        : issue.message
      : "Invalid prompt arguments";
  throw new McpError(
    ErrorCode.InvalidParams,
    `Invalid arguments for prompt ${promptName}: ${detail}`,
  );
}

export function serveMcpPrompt(
  promptName: string,
  rawArguments: Record<string, string | undefined> | undefined,
  scopes: readonly ApiScope[],
): GetPromptResult {
  const nameParsed = McpPromptNameSchema.safeParse(promptName);
  if (!nameParsed.success) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Prompt ${promptName} not found`,
    );
  }
  const eligible = eligibleMcpRecipePrompts(scopes);
  const spec = eligible.find((entry) => entry.name === nameParsed.data);
  if (spec === undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Prompt ${promptName} not found`,
    );
  }
  const input = rawArguments ?? {};
  switch (spec.name) {
    case "almetia_spaced_retrieval_game": {
      const parsed = SpacedRetrievalGameArgsSchema.safeParse(input);
      if (!parsed.success) {
        throwInvalidPromptArgs(promptName, parsed.error);
      }
      if (
        parsed.data.projectId !== undefined &&
        !scopes.includes("projects:read")
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid arguments for prompt ${promptName}: Passing projectId requires the projects:read scope`,
        );
      }
      const rendered = buildRecipePrompt(
        { name: "almetia_spaced_retrieval_game", args: parsed.data },
        scopes,
      );
      return {
        description: rendered.description,
        messages: [...rendered.messages],
      };
    }
    case "almetia_study_podcast_brief": {
      const parsed = StudyPodcastBriefArgsSchema.safeParse(input);
      if (!parsed.success) {
        throwInvalidPromptArgs(promptName, parsed.error);
      }
      const rendered = buildRecipePrompt(
        { name: "almetia_study_podcast_brief", args: parsed.data },
        scopes,
      );
      return {
        description: rendered.description,
        messages: [...rendered.messages],
      };
    }
    default: {
      const unreachable: never = spec.name;
      return unreachable;
    }
  }
}

function unwrapZodDefault(field: z.ZodType): z.ZodType {
  let current: z.ZodType = field;
  while (current instanceof z.ZodDefault) {
    const inner = current.unwrap();
    if (!(inner instanceof z.ZodType)) break;
    current = inner;
  }
  return current;
}

function buildMcpInputSchema(
  schema: z.ZodType | undefined,
): Record<string, z.ZodType> | z.ZodType {
  if (schema === undefined) {
    return {};
  }
  if (schema instanceof z.ZodObject) {
    return schema.shape;
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const objectOptions: z.ZodObject[] = [];
    for (const option of schema.options) {
      if (option instanceof z.ZodObject) {
        objectOptions.push(option);
      }
    }
    if (
      objectOptions.length === schema.options.length &&
      objectOptions.length > 0
    ) {
      const keySchemas = new Map<string, z.ZodType[]>();
      for (const option of objectOptions) {
        for (const [key, fieldSchema] of Object.entries(option.shape)) {
          if (!(fieldSchema instanceof z.ZodType)) continue;
          const list = keySchemas.get(key) ?? [];
          list.push(fieldSchema);
          keySchemas.set(key, list);
        }
      }
      const mergedShape: Record<string, z.ZodType> = {};
      for (const [key, list] of keySchemas) {
        const presentInAll = list.length === objectOptions.length;
        const normalized = presentInAll
          ? list
          : list.map((entry) => unwrapZodDefault(entry));
        const distinct = normalized.filter(
          (item, idx) => normalized.indexOf(item) === idx,
        );
        const [first, second, ...rest] = distinct;
        if (first === undefined) continue;
        const combined: z.ZodType =
          second === undefined ? first : z.union([first, second, ...rest]);
        mergedShape[key] = presentInAll ? combined : combined.optional();
      }
      return z.strictObject(mergedShape).superRefine((value, ctx) => {
        const parsed = schema.safeParse(value);
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            ctx.addIssue({
              code: "custom",
              message: issue.message,
              path: issue.path,
            });
          }
        }
      });
    }
  }
  return schema;
}

export function createMcpApp(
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
  portalBaseUrl = "http://localhost:3601",
  aiLayer?: Layer.Layer<AiService>,
): Hono {
  const mcpApp = new Hono();
  const createCaller = createCallerFactory(router);
  const { exposed } = inspectDoorInventory(router);

  mcpApp.all("/", async (c) => {
    const correlationId = currentRequestContext()?.correlationId ?? "unknown";
    const auth = await resolver.resolvePrincipal(c.req.header("authorization"));
    if (!auth.ok) {
      if (auth.failure.status === 401) {
        c.header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${issuerBaseUrl}/.well-known/oauth-protected-resource"`,
        );
      }
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: auth.failure.status === 503 ? -32003 : -32001,
            message: auth.failure.message,
            data: { correlationId },
          },
        },
        auth.failure.status,
      );
    }

    const server = new McpServer(
      { name: "almetia", version: "0.1.0" },
      {
        capabilities: { prompts: {} },
        instructions:
          "Almetia MCP server. Tools and interactive recipe prompts are scope-filtered for the active Space or Agent Grant. Start with projects_list, review_daily, or documents_list.",
      },
    );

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
      portalBaseUrl,
      aiLayer,
      nowMs: billingDeps?.nowMs,
    });

    for (const door of exposed) {
      if (door.path.startsWith("grants.") && auth.principal.kind !== "jwt")
        continue;
      if (
        !principalSatisfiesDoorScope(auth.principal, door.scope) ||
        !agentGrantAllows(auth.principal, door.agentPolicy)
      ) {
        continue;
      }

      const inputShape = buildMcpInputSchema(door.inputSchema);

      server.registerTool(
        door.mcp.tool,
        {
          title: door.mcp.title,
          description: door.mcp.description,
          inputSchema: inputShape,
          annotations: {
            readOnlyHint: door.mcp.readOnly,
            destructiveHint: door.mcp.destructive ?? false,
            idempotentHint: door.mcp.idempotent ?? door.mcp.readOnly,
          },
        },
        (args: unknown) =>
          invokeScopedMcpTool(caller, door, args, correlationId),
      );
    }

    const promptScopes = effectiveMcpScopes(auth.principal);
    const eligiblePrompts = eligibleMcpRecipePrompts(promptScopes);
    for (const spec of eligiblePrompts) {
      switch (spec.name) {
        case "almetia_spaced_retrieval_game":
          server.registerPrompt(
            spec.name,
            {
              title: spec.title,
              description: spec.description,
              argsSchema: SpacedRetrievalGameArgsShape,
            },
            (args) => {
              const rendered = buildRecipePrompt(
                { name: "almetia_spaced_retrieval_game", args },
                promptScopes,
              );
              return {
                description: rendered.description,
                messages: [...rendered.messages],
              };
            },
          );
          break;
        case "almetia_study_podcast_brief":
          server.registerPrompt(
            spec.name,
            {
              title: spec.title,
              description: spec.description,
              argsSchema: StudyPodcastBriefArgsShape,
            },
            (args) => {
              const rendered = buildRecipePrompt(
                { name: "almetia_study_podcast_brief", args },
                promptScopes,
              );
              return {
                description: rendered.description,
                messages: [...rendered.messages],
              };
            },
          );
          break;
        default: {
          const unreachable: never = spec.name;
          throw new Error(`Unhandled MCP prompt: ${String(unreachable)}`);
        }
      }
    }
    if (eligiblePrompts.length === 0) {
      server.server.setRequestHandler(ListPromptsRequestSchema, () => ({
        prompts: [],
      }));
    }
    server.server.setRequestHandler(GetPromptRequestSchema, (request) =>
      serveMcpPrompt(
        request.params.name,
        request.params.arguments,
        promptScopes,
      ),
    );

    const transport = new StreamableHTTPTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c);
    } finally {
      await server.close();
    }
  });

  return mcpApp;
}
