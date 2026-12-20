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
  doorObjectSchema,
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

function mcpDoorAvailable(
  door: ExposedDoorDescriptor,
  principal: SpacePrincipal,
) {
  if (
    !principalSatisfiesDoorScope(principal, door.scope) ||
    !agentGrantAllows(principal, door.agentPolicy)
  )
    return false;
  if (door.mcp.destructive || door.mcp.access === "hidden") return false;
  if (door.mcp.access === "session") return principal.kind === "jwt";
  return (
    door.agentPolicy.access === "granted" ||
    door.mcp.readOnly ||
    door.mcp.access === "personal"
  );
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

    const doors = exposed.filter((door) =>
      mcpDoorAvailable(door, auth.principal),
    );
    const tools = new Set(doors.map((door) => door.mcp.tool));
    const startingPoints = [
      "library_search",
      "projects_list",
      "review_daily",
      "documents_list",
    ].filter((name) => tools.has(name));
    const server = new McpServer(
      { name: "almetia", version: "0.1.0" },
      {
        capabilities: { prompts: {} },
        instructions: [
          "Almetia shows only the tools and prompts available to this connection.",
          ...(startingPoints.length
            ? [`Start with ${startingPoints.join(", ")}.`]
            : []),
          "Use the owner app for deletion, access changes and approvals.",
        ].join(" "),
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

    for (const door of doors) {
      const schema = doorObjectSchema(door.mcp.inputSchema ?? door.inputSchema);
      const capture =
        auth.principal.grantId !== undefined &&
        door.agentPolicy.access === "granted" &&
        door.agentPolicy.operation === "capture:write" &&
        door.agentPolicy.projectTarget === "input_project_id";
      const needsProject =
        capture && auth.principal.grantScopeKind !== "entire_library";
      const inputShape =
        needsProject && schema instanceof z.ZodObject
          ? schema.required({ projectId: true })
          : schema;
      const destination = needsProject
        ? " Supply projectId for a shared Project."
        : " Omit projectId for an unfiled save. Unfiled links go to Inbox.";

      server.registerTool(
        door.mcp.tool,
        {
          title: door.mcp.title,
          description: door.mcp.description + (capture ? destination : ""),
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
