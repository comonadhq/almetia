import type { LapsedAccessPolicy } from "@almetia/schemas";
import { z } from "zod";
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

function unwrapZodDefault(field: z.ZodType): z.ZodType {
  let current: z.ZodType = field;
  while (current instanceof z.ZodDefault) {
    const inner = current.unwrap();
    if (!(inner instanceof z.ZodType)) break;
    current = inner;
  }
  return current;
}

export function doorObjectSchema(schema: z.ZodType | undefined): z.ZodType {
  if (schema === undefined) {
    return z.strictObject({});
  }
  if (schema instanceof z.ZodUnion) {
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
