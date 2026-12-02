import type { SpaceDb } from "@almetia/db";
import type { JobTransport } from "@almetia/jobs";
import { currentRequestContext, logError } from "@almetia/logger";
import { StreamableHTTPTransport } from "@hono/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { TRPCError } from "@trpc/server";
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
} from "../auth/jwks";
import type { BillingDeps } from "../services/billing";
import type { SpaceDeleteDeps } from "../services/export";
import { agentGrantAllows } from "../services/grants";
import { createCallerFactory, extractTargetConflict } from "../trpc/init";
import type { AppRouter } from "../trpc/router";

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

export function createMcpApp(
  router: AppRouter,
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  resolver: PrincipalResolver,
  spaceDeleteDeps?: SpaceDeleteDeps,
  billingDeps?: BillingDeps,
  issuerBaseUrl = "http://localhost:3602",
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
        instructions:
          "Almetia MCP server. Tools are scope-filtered for the active Space. Start with projects_list or documents_list.",
      },
    );

    const caller = createCaller({
      spaceDb,
      jobTransport,
      principal: auth.principal,
      correlationId,
      spaceDeleteDeps,
      billingDeps,
      oauthResource: `${issuerBaseUrl}/mcp`,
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

      const inputShape =
        door.inputSchema instanceof z.ZodObject
          ? (door.inputSchema.shape as Record<string, z.ZodType>)
          : {};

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
        (args) => invokeScopedMcpTool(caller, door, args, correlationId),
      );
    }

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
