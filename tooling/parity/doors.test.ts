import { describe, expect, test } from "bun:test";
import { inspectDoorInventory } from "../../apps/api/src/api/registry";
import { buildOpenApiDocument } from "../../apps/api/src/rest/router";
import { appRouter } from "../../apps/api/src/trpc/router";

const ALLOWED_LAPSED_MUTATIONS = new Set([
  "billing.createCheckoutSession",
  "billing.createPortalSession",
  "export.create",
  "grants.revoke",
  "space.delete",
  "space.revokeToken",
  "telegram.unlink",
]);

describe("parity:doors [control:parity-doors]", () => {
  const inventory = inspectDoorInventory(appRouter);

  test("every tRPC procedure carries .meta (0 unannotated procedures)", () => {
    expect(inventory.unannotated).toEqual([]);
    expect(inventory.exposed.length).toBeGreaterThan(0);
  });

  test("every procedure declares how an Agent Grant may access it", () => {
    for (const door of [...inventory.exposed, ...inventory.portalOnly]) {
      expect(door.agentPolicy?.access).toMatch(/^(owner_only|granted)$/);
      if (door.agentPolicy.access === "granted") {
        expect([
          "rls",
          "input_project_id",
          "input_destination_project_id",
        ]).toContain(door.agentPolicy.projectTarget);
        if (typeof door.agentPolicy.operation !== "string") {
          expect(door.agentPolicy.projectTarget).toBe("rls");
          expect(
            door.agentPolicy.operation.anyOf.length,
          ).toBeGreaterThanOrEqual(2);
          for (const scope of door.agentPolicy.operation.anyOf) {
            expect(scope.trim().length).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  test("every exposed procedure declares valid REST path, snake_case MCP tool, matching readOnlyHint, and explicit lapsedAccess policy", () => {
    const restKeys = new Set<string>();
    const mcpNames = new Set<string>();

    for (const door of inventory.exposed) {
      expect(door.rest.path.startsWith("/")).toBe(true);
      expect(door.mcp.tool).toMatch(/^[a-z]+(_[a-z]+)+$/);
      expect(door.mcp.title.trim().length).toBeGreaterThan(0);
      expect(door.mcp.readOnly).toBe(door.type === "query");
      expect(["allow", "block"]).toContain(door.lapsedAccess);

      if (door.type === "query") {
        expect(door.lapsedAccess).toBe("allow");
      } else if (ALLOWED_LAPSED_MUTATIONS.has(door.path)) {
        expect(door.lapsedAccess).toBe("allow");
      } else {
        expect(door.lapsedAccess).toBe("block");
      }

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

    const byPath = new Map(inventory.exposed.map((door) => [door.path, door]));
    expect(byPath.get("brain.ghostreader")?.lapsedAccess).toBe("block");
    expect(byPath.get("sync.push")?.lapsedAccess).toBe("block");
    expect(byPath.get("sync.pull")?.lapsedAccess).toBe("allow");
    expect(byPath.get("space.listTokens")?.lapsedAccess).toBe("allow");
    expect(byPath.get("export.create")?.lapsedAccess).toBe("allow");
    expect(byPath.get("space.delete")?.lapsedAccess).toBe("allow");
    expect(byPath.get("billing.status")?.lapsedAccess).toBe("allow");
    expect(byPath.get("billing.createCheckoutSession")?.lapsedAccess).toBe(
      "allow",
    );
    expect(byPath.get("billing.createPortalSession")?.lapsedAccess).toBe(
      "allow",
    );
    expect(byPath.get("metrics.weeklyLoop")?.lapsedAccess).toBe("allow");
    expect(byPath.get("documents.saveUrl")?.agentPolicy).toEqual({
      access: "granted",
      operation: "capture:write",
      projectTarget: "input_project_id",
    });
    expect(byPath.get("highlights.createStandalone")?.agentPolicy).toEqual({
      access: "granted",
      operation: "capture:write",
      projectTarget: "input_project_id",
    });
    expect(byPath.get("notes.create")?.agentPolicy).toEqual({
      access: "granted",
      operation: "capture:write",
      projectTarget: "input_project_id",
    });
    expect(byPath.get("highlights.create")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("review.recordEvents")?.agentPolicy).toEqual({
      access: "granted",
      operation: "recall:write",
      projectTarget: "rls",
    });
    expect(byPath.get("recall.submitReview")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("review.listPendingAgentReviews")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("review.listPendingAgentReviews")?.lapsedAccess).toBe(
      "allow",
    );
    expect(byPath.get("review.resolvePendingAgentReview")?.agentPolicy).toEqual(
      {
        access: "owner_only",
      },
    );
    expect(byPath.get("review.resolvePendingAgentReview")?.lapsedAccess).toBe(
      "block",
    );
    expect(byPath.get("telegram.status")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("telegram.status")?.lapsedAccess).toBe("allow");
    expect(byPath.get("telegram.createLinkToken")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("telegram.createLinkToken")?.lapsedAccess).toBe("block");
    expect(byPath.get("telegram.unlink")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("telegram.unlink")?.lapsedAccess).toBe("allow");
    expect(byPath.get("media.createUpload")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("media.createUpload")?.lapsedAccess).toBe("block");
    expect(byPath.get("media.createUpload")?.rest).toEqual({
      method: "POST",
      path: "/media/uploads",
    });
    expect(byPath.get("media.finalize")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("media.finalize")?.lapsedAccess).toBe("block");
    expect(byPath.get("media.finalize")?.rest).toEqual({
      method: "POST",
      path: "/media/finalize",
    });
    expect(byPath.get("media.resolve")?.agentPolicy).toEqual({
      access: "granted",
      operation: "source:read",
      projectTarget: "rls",
    });
    expect(byPath.get("media.resolve")?.lapsedAccess).toBe("allow");
    expect(byPath.get("media.resolve")?.mcp.readOnly).toBe(true);
    expect(byPath.get("media.resolve")?.rest).toEqual({
      method: "POST",
      path: "/media/resolve",
    });
    expect(byPath.get("captures.page")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("captures.page")?.lapsedAccess).toBe("block");
    expect(byPath.get("captures.page")?.mcp.tool).toBe("captures_page");
    expect(byPath.get("captures.page")?.rest).toEqual({
      method: "POST",
      path: "/captures/page",
    });
    expect(byPath.get("captures.image")?.agentPolicy).toEqual({
      access: "owner_only",
    });
    expect(byPath.get("captures.image")?.lapsedAccess).toBe("block");
    expect(byPath.get("captures.image")?.mcp.tool).toBe("captures_image");
    expect(byPath.get("captures.image")?.rest).toEqual({
      method: "POST",
      path: "/captures/image",
    });
    expect(byPath.get("library.search")?.agentPolicy).toEqual({
      access: "granted",
      operation: {
        anyOf: ["documents:read", "highlights:read", "brain:read"],
      },
      projectTarget: "rls",
    });
    expect(byPath.get("library.search")?.scope).toEqual({
      anyOf: ["documents:read", "highlights:read", "brain:read"],
    });
    expect(byPath.get("library.search")?.lapsedAccess).toBe("allow");
    expect(byPath.get("library.search")?.mcp.tool).toBe("library_search");
    expect(byPath.get("library.search")?.mcp.readOnly).toBe(true);
    expect(byPath.get("library.search")?.rest).toMatchObject({
      method: "GET",
      path: "/library/search",
    });
  });

  test("OpenAPI 3.1 emits query parameters and examples for GET /library/search", () => {
    const openapi = buildOpenApiDocument(appRouter);
    const paths = Reflect.get(openapi, "paths");
    expect(typeof paths).toBe("object");
    const searchPath =
      paths !== null && typeof paths === "object"
        ? Reflect.get(paths, "/library/search")
        : undefined;
    const getOp =
      searchPath !== null && typeof searchPath === "object"
        ? Reflect.get(searchPath, "get")
        : undefined;
    expect(getOp).toBeDefined();
    const params =
      getOp !== null && typeof getOp === "object"
        ? Reflect.get(getOp, "parameters")
        : undefined;
    expect(Array.isArray(params)).toBe(true);
    const paramNames = Array.isArray(params)
      ? params.map((p) =>
          p !== null && typeof p === "object" ? Reflect.get(p, "name") : null,
        )
      : [];
    expect(paramNames).toEqual(
      expect.arrayContaining([
        "query",
        "mode",
        "types",
        "projectIds",
        "readingStatuses",
        "brainStatuses",
        "highlightOrigin",
        "highlightProvenance",
        "limit",
        "cursor",
      ]),
    );
    const examples =
      getOp !== null && typeof getOp === "object"
        ? Reflect.get(getOp, "x-almetia-examples")
        : undefined;
    expect(examples).toMatchObject({
      wholeScope: expect.objectContaining({
        value: expect.objectContaining({ query: expect.any(String) }),
      }),
      oneProject: expect.objectContaining({
        value: expect.objectContaining({
          query: expect.any(String),
          projectIds: expect.any(Array),
        }),
      }),
    });
    const rebuiltDoc = buildOpenApiDocument(appRouter);
    const rebuiltPaths = Reflect.get(rebuiltDoc, "paths");
    const rebuiltSearchPath =
      rebuiltPaths !== null && typeof rebuiltPaths === "object"
        ? Reflect.get(rebuiltPaths, "/library/search")
        : undefined;
    const rebuiltGetOp =
      rebuiltSearchPath !== null && typeof rebuiltSearchPath === "object"
        ? Reflect.get(rebuiltSearchPath, "get")
        : undefined;
    const rebuiltExamples =
      rebuiltGetOp !== null && typeof rebuiltGetOp === "object"
        ? Reflect.get(rebuiltGetOp, "x-almetia-examples")
        : undefined;
    const rebuiltWholeScope =
      rebuiltExamples !== null && typeof rebuiltExamples === "object"
        ? Reflect.get(rebuiltExamples, "wholeScope")
        : undefined;
    const rebuiltWholeScopeValue =
      rebuiltWholeScope !== null && typeof rebuiltWholeScope === "object"
        ? Reflect.get(rebuiltWholeScope, "value")
        : undefined;
    expect(
      rebuiltWholeScopeValue !== null &&
        typeof rebuiltWholeScopeValue === "object"
        ? Reflect.get(rebuiltWholeScopeValue, "query")
        : undefined,
    ).toBeTypeOf("string");
  });

  test("every portalOnly procedure declares non-empty reason, owner_only policy, and valid lapsedAccess [criterion:B09-PARITY-1]", () => {
    for (const door of inventory.portalOnly) {
      expect(door.reason.trim().length).toBeGreaterThan(0);
      expect(door.agentPolicy).toEqual({ access: "owner_only" });
      expect(["allow", "block"]).toContain(door.lapsedAccess);
      if (door.type === "query") {
        expect(door.lapsedAccess).toBe("allow");
      } else if (ALLOWED_LAPSED_MUTATIONS.has(door.path)) {
        expect(door.lapsedAccess).toBe("allow");
      } else {
        expect(door.lapsedAccess).toBe("block");
      }
    }

    const portalByPath = new Map(
      inventory.portalOnly.map((door) => [door.path, door]),
    );
    expect(portalByPath.get("extension.inspect")).toMatchObject({
      type: "query",
      agentPolicy: { access: "owner_only" },
      lapsedAccess: "allow",
    });
    expect(portalByPath.get("extension.authorize")).toMatchObject({
      type: "mutation",
      agentPolicy: { access: "owner_only" },
      lapsedAccess: "block",
    });
  });
});
