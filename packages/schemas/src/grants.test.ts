import { describe, expect, test } from "bun:test";
import {
  AgentGrantCreateInputSchema,
  AgentGrantIdSchema,
  ApiScopeSchema,
  bindAgentSession,
  closeGrantOperations,
  grantStatus,
} from "./grants";

const id = "6e3d8de8-479c-4830-afdc-1cfeeebc4a31";

describe("Agent Grants", () => {
  test("closes write scopes and leaves source access explicit", () => {
    expect(ApiScopeSchema.options).toHaveLength(15);
    expect(
      closeGrantOperations([
        "projects:write",
        "projects:write",
        "capture:write",
      ]),
    ).toEqual([
      "capture:read",
      "capture:write",
      "projects:read",
      "projects:write",
    ]);
    expect(closeGrantOperations(["documents:write"])).not.toContain(
      "source:read",
    );
  });

  test("requires a future expiry no more than 365 days away", () => {
    const input = {
      credential: { kind: "pat", apiTokenId: id },
      label: "Research",
      operations: ["documents:read"],
      projectIds: [id],
    };
    expect(AgentGrantCreateInputSchema.safeParse(input).success).toBe(false);
    const at = (days: number) =>
      new Date(Date.now() + days * 86_400_000).toISOString();
    expect(
      AgentGrantCreateInputSchema.safeParse({ ...input, expiresAt: at(90) })
        .success,
    ).toBe(true);
    expect(
      AgentGrantCreateInputSchema.safeParse({ ...input, expiresAt: at(366) })
        .success,
    ).toBe(false);
    expect(
      AgentGrantCreateInputSchema.safeParse({ ...input, expiresAt: at(-1) })
        .success,
    ).toBe(false);
  });

  test("binds the agent role and grant claim, and evaluates expiry and revocation", () => {
    const claims = bindAgentSession({
      kind: "agent",
      userId: id,
      grantId: AgentGrantIdSchema.parse(id),
    });
    expect(claims.role).toBe("almetia_agent");
    expect(JSON.parse(claims.claimsJson)).toEqual({
      sub: id,
      role: "almetia_agent",
      grant_id: id,
    });
    const now = new Date();
    expect(grantStatus({ expiresAt: now, revokedAt: null }, now)).toBe(
      "expired",
    );
    expect(grantStatus({ expiresAt: now, revokedAt: now }, now)).toBe(
      "revoked",
    );
  });
});
