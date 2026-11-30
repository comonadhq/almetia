import { describe, expect, test } from "bun:test";
import { inspectDoorInventory } from "../../apps/api/src/api/registry";
import { appRouter } from "../../apps/api/src/trpc/router";

describe("parity:doors [control:parity-doors]", () => {
  const inventory = inspectDoorInventory(appRouter);

  test("every tRPC procedure carries .meta (0 unannotated procedures)", () => {
    expect(inventory.unannotated).toEqual([]);
    expect(inventory.exposed.length).toBeGreaterThan(0);
  });

  test("every exposed procedure declares valid REST path, snake_case MCP tool, and matching readOnlyHint", () => {
    const restKeys = new Set<string>();
    const mcpNames = new Set<string>();

    for (const door of inventory.exposed) {
      expect(door.rest.path.startsWith("/")).toBe(true);
      expect(door.mcp.tool).toMatch(/^[a-z]+(_[a-z]+)+$/);
      expect(door.mcp.title.trim().length).toBeGreaterThan(0);
      expect(door.mcp.readOnly).toBe(door.type === "query");

      const restKey = `${door.rest.method} ${door.rest.path}`;
      expect(restKeys.has(restKey)).toBe(false);
      restKeys.add(restKey);

      expect(mcpNames.has(door.mcp.tool)).toBe(false);
      mcpNames.add(door.mcp.tool);

      if (typeof door.scope === "string") {
        expect(door.scope.trim().length).toBeGreaterThan(0);
      } else {
        expect(door.scope.anyOf.length).toBeGreaterThan(0);
      }
    }
  });
});
