import type { SpaceDb } from "@almetia/db";
import type { JobTransport } from "@almetia/jobs";
import { currentRequestContext, logError } from "@almetia/logger";
import { isSpaceEntitled, type LapsedAccessPolicy } from "@almetia/schemas";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import {
  type DoorScopeRequirement,
  formatDoorScopeRequirement,
  principalSatisfiesDoorScope,
  type SpacePrincipal,
} from "../auth/jwks";
import type { BillingDeps } from "../services/billing";
import type { SpaceDeleteDeps } from "../services/export";

export interface RestDoorMeta {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
}

export interface McpDoorMeta {
  readonly tool: string;
  readonly title: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly destructive?: boolean;
}

export type DoorMeta =
  | {
      readonly portalOnly?: false;
      readonly rest: RestDoorMeta;
      readonly mcp: McpDoorMeta;
      readonly scope: DoorScopeRequirement;
      readonly lapsedAccess: LapsedAccessPolicy;
      readonly inputSchema?: z.ZodType;
    }
  | {
      readonly portalOnly: true;
      readonly reason: string;
      readonly lapsedAccess: LapsedAccessPolicy;
    };

export interface TrpcContext {
  readonly spaceDb: SpaceDb;
  readonly jobTransport: JobTransport;
  readonly principal: SpacePrincipal | null;
  readonly authFailureStatus?: 401 | 503;
  readonly authFailureMessage?: string;
  readonly correlationId: string;
  readonly spaceDeleteDeps?: SpaceDeleteDeps | undefined;
  readonly billingDeps?: BillingDeps | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface TargetConflictDetails {
  readonly reason: "target_conflict";
  readonly existingHighlightId: string;
}

export class TargetConflictCause extends Error {
  readonly reason = "target_conflict" as const;
  readonly existingHighlightId: string;

  constructor(existingHighlightId: string, message: string) {
    super(message);
    this.name = "TargetConflictCause";
    this.existingHighlightId = existingHighlightId;
  }
}

export function extractTargetConflict(
  cause: unknown,
): TargetConflictDetails | null {
  if (cause instanceof TargetConflictCause) {
    return {
      reason: cause.reason,
      existingHighlightId: cause.existingHighlightId,
    };
  }
  return null;
}

const t = initTRPC
  .context<TrpcContext>()
  .meta<DoorMeta>()
  .create({
    transformer: superjson,
    errorFormatter({ shape, error, ctx }) {
      const correlationId =
        ctx?.correlationId ??
        currentRequestContext()?.correlationId ??
        "unknown";
      if (error.code === "INTERNAL_SERVER_ERROR") {
        logError("trpc.internal_error", {
          correlationId,
          message: error.message,
        });
        return {
          ...shape,
          message: "Internal server error",
          data: {
            code: shape.data.code,
            httpStatus: 500,
            correlationId,
          },
        };
      }
      const targetConflict = extractTargetConflict(error.cause);
      return {
        ...shape,
        data: {
          code: shape.data.code,
          httpStatus: shape.data.httpStatus,
          correlationId,
          ...(targetConflict !== null
            ? {
                reason: targetConflict.reason,
                existingHighlightId: targetConflict.existingHighlightId,
              }
            : {}),
        },
      };
    },
  });

export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const publicProcedure = t.procedure;

export function scopedProcedure(requiredScope: DoorScopeRequirement) {
  return t.procedure.use(async ({ ctx, meta, next }) => {
    if (ctx.principal === null) {
      if (ctx.authFailureStatus === 503) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message:
            ctx.authFailureMessage ?? "Authentication service unavailable",
        });
      }
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: ctx.authFailureMessage ?? "Unauthorized",
      });
    }
    if (!principalSatisfiesDoorScope(ctx.principal, requiredScope)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Missing required scope: ${formatDoorScopeRequirement(requiredScope)}`,
      });
    }
    const nowMs = (ctx.nowMs ?? Date.now)();
    if (
      meta !== undefined &&
      meta.lapsedAccess === "block" &&
      !isSpaceEntitled(
        { plan: ctx.principal.plan, trialEndsAt: ctx.principal.trialEndsAt },
        nowMs,
      )
    ) {
      throw new TRPCError({
        code: "PAYMENT_REQUIRED",
        message:
          "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to resume writes.",
      });
    }
    return next({
      ctx: {
        ...ctx,
        principal: ctx.principal,
      },
    });
  });
}
