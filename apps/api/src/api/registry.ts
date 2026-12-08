import type { LapsedAccessPolicy } from "@almetia/schemas";
import type { z } from "zod";
import type { DoorScopeRequirement } from "../auth/jwks";
import type { DoorMeta, McpDoorMeta, RestDoorMeta } from "../trpc/init";
import type { AppRouter } from "../trpc/router";

export interface ExposedDoorDescriptor {
  readonly path: string;
  readonly type: "query" | "mutation";
  readonly rest: RestDoorMeta;
  readonly mcp: McpDoorMeta;
  readonly scope: DoorScopeRequirement;
  readonly lapsedAccess: LapsedAccessPolicy;
  readonly agentPolicy: DoorMeta["agentPolicy"];
  readonly inputSchema?: z.ZodType;
}

export interface PortalOnlyDescriptor {
  readonly path: string;
  readonly type: "query" | "mutation";
  readonly reason: string;
  readonly lapsedAccess: LapsedAccessPolicy;
  readonly agentPolicy: DoorMeta["agentPolicy"];
}

export interface DoorInventory {
  readonly exposed: readonly ExposedDoorDescriptor[];
  readonly portalOnly: readonly PortalOnlyDescriptor[];
  readonly unannotated: readonly string[];
}

interface RawProcedure {
  readonly _def?: {
    readonly type?: string;
    readonly meta?: DoorMeta;
  };
}

export type DoorCallerFn = (input?: unknown) => Promise<unknown>;

export function resolveDoorCaller(
  root: object,
  dotPath: string,
): DoorCallerFn | null {
  let cursor: unknown = root;
  for (const segment of dotPath.split(".")) {
    if (
      cursor === null ||
      (typeof cursor !== "object" && typeof cursor !== "function")
    ) {
      return null;
    }
    cursor = Reflect.get(cursor, segment);
  }
  return typeof cursor === "function" ? (cursor as DoorCallerFn) : null;
}

export function inspectDoorInventory(router: AppRouter): DoorInventory {
  const exposed: ExposedDoorDescriptor[] = [];
  const portalOnly: PortalOnlyDescriptor[] = [];
  const unannotated: string[] = [];

  const procedures = router._def.procedures as Record<string, RawProcedure>;
  for (const [path, proc] of Object.entries(procedures)) {
    const def = proc._def;
    const meta = def?.meta;
    if (meta === undefined) {
      unannotated.push(path);
      continue;
    }
    const type = def?.type === "mutation" ? "mutation" : "query";
    if (meta.portalOnly === true) {
      portalOnly.push({
        path,
        type,
        reason: meta.reason,
        lapsedAccess: meta.lapsedAccess,
        agentPolicy: meta.agentPolicy,
      });
      continue;
    }
    exposed.push({
      path,
      type,
      rest: meta.rest,
      mcp: meta.mcp,
      scope: meta.scope,
      lapsedAccess: meta.lapsedAccess,
      agentPolicy: meta.agentPolicy,
      ...(meta.inputSchema !== undefined
        ? { inputSchema: meta.inputSchema }
        : {}),
    });
  }

  return { exposed, portalOnly, unannotated };
}
