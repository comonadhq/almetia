import { describe, expect, test } from "bun:test";
import {
  AGENT_FULL_OPERATIONS,
  AGENT_READ_ONLY_OPERATIONS,
  type AgentConsentChoice,
  AgentConsentChoiceSchema,
  type AgentConsentPreview,
  AgentConsentPreviewSchema,
  type AgentGrantCreateInput,
  AgentGrantCreateInputSchema,
  AgentGrantIdSchema,
  AgentGrantPreviewInputSchema,
  AgentGrantUpdateInputSchema,
  type AgentOperation,
  API_SCOPES,
  type ApiScope,
  ApiScopeSchema,
  AuthorizeOAuthClientInputSchema,
  bindAgentSession,
  closeGrantOperations,
  decideConsent,
  grantStatus,
  ProjectIdSchema,
} from "./index";

const id = "6e3d8de8-479c-4830-afdc-1cfeeebc4a31";
const choice = {
  label: "Research",
  operations: ["documents:read"],
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
} satisfies Pick<AgentConsentChoice, "label" | "operations" | "expiresAt">;
const live = {
  scopeKind: "entire_library" as const,
  now: new Date("2026-12-20T23:59:59.999Z"),
  expiresAt: new Date("2026-12-21T00:00:00.000Z"),
  revokedAt: null,
};
const fullAccess = {
  ...live,
  operations: AGENT_FULL_OPERATIONS,
  credentialScopes: API_SCOPES,
  requestedScopes: API_SCOPES,
};

describe("Agent Grants", () => {
  test("only an explicit library choice grants access without Projects", () => {
    const library = {
      ...choice,
      scopeKind: "entire_library",
    } satisfies AgentConsentChoice;
    expect(AgentConsentChoiceSchema.parse(library)).toEqual(library);
    for (const invalid of [
      choice,
      { ...choice, scopeKind: "selected_projects" },
      { ...choice, scopeKind: "unknown", projectIds: [id] },
      { ...library, projectIds: [] },
      { ...library, projectIds: [id] },
      { ...library, operations: [] },
      { ...library, expiresAt: new Date(0).toISOString() },
      {
        ...library,
        expiresAt: new Date(Date.now() + 366 * 86_400_000).toISOString(),
      },
    ]) {
      expect(AgentConsentChoiceSchema.safeParse(invalid).success).toBe(false);
    }
    const creation = {
      ...library,
      credential: { kind: "pat", apiTokenId: id },
    } satisfies AgentGrantCreateInput;
    expect(AgentGrantCreateInputSchema.parse(creation)).toEqual(creation);
  });

  test("legacy and explicit selections require 1 to 50 distinct Projects", () => {
    const ids = Array.from({ length: 51 }, (_, n) =>
      ProjectIdSchema.parse(
        `6e3d8de8-479c-4830-afdc-${String(n).padStart(12, "0")}`,
      ),
    );
    for (const scope of [{}, { scopeKind: "selected_projects" }]) {
      const input = { ...choice, ...scope };
      for (const projectIds of [ids.slice(0, 1), ids.slice(0, 50)]) {
        expect(
          AgentConsentChoiceSchema.parse({ ...input, projectIds }),
        ).toEqual({
          ...choice,
          scopeKind: "selected_projects",
          projectIds,
        });
      }
      for (const projectIds of [[], ids, [id, id.toUpperCase()], ["invalid"]]) {
        expect(
          AgentConsentChoiceSchema.safeParse({ ...input, projectIds }).success,
        ).toBe(false);
      }
    }
  });

  test("an empty Project preview stays selected and cannot become a grant", () => {
    const preview = { operations: [], projectIds: [] };
    const selected = {
      ...preview,
      scopeKind: "selected_projects",
    } satisfies AgentConsentPreview;
    for (const input of [preview, selected]) {
      expect(AgentConsentPreviewSchema.parse(input)).toEqual(selected);
    }
    const library = {
      scopeKind: "entire_library",
      operations: [],
    } satisfies AgentConsentPreview;
    expect(AgentConsentPreviewSchema.parse(library)).toEqual(library);
    for (const input of [
      { ...library, projectIds: [] },
      { ...preview, projectIds: [id, id] },
      { operations: [] },
    ]) {
      expect(AgentConsentPreviewSchema.safeParse(input).success).toBe(false);
    }
  });

  test("the portal accepts both scopes, keeps legacy Projects and separates replacement from a patch", () => {
    const input = {
      ...choice,
      credential: { kind: "pat", apiTokenId: id },
      projectIds: [ProjectIdSchema.parse(id)],
    } satisfies AgentGrantCreateInput;
    expect(AgentGrantCreateInputSchema.parse(input)).toEqual(input);
    const legacy = {
      projectIds: input.projectIds,
      operations: input.operations,
    };
    expect(AgentGrantPreviewInputSchema.parse(legacy)).toEqual({
      ...legacy,
      scopeKind: "selected_projects",
    });
    const previewKey = "p".repeat(64);
    const library = {
      scopeKind: "entire_library",
      operations: ["documents:archive"],
    } satisfies AgentConsentPreview;
    const edit = {
      ...choice,
      ...library,
      id: AgentGrantIdSchema.parse(id),
      previewKey,
    };
    expect(AgentGrantUpdateInputSchema.parse(edit)).toEqual(edit);
    expect(AgentGrantUpdateInputSchema.parse({ id, label: "New" })).toEqual({
      id: edit.id,
      label: "New",
    });
    expect(
      AgentGrantUpdateInputSchema.safeParse({ ...edit, previewKey: undefined })
        .success,
    ).toBe(false);
    const oauth = {
      ...choice,
      ...library,
      previewKey,
      clientId: "client",
      redirectUri: "https://example.org/callback",
      codeChallengeMethod: "S256" as const,
      codeChallenge: "A".repeat(43),
      scopes: ["documents:archive"] satisfies AgentOperation[],
    };
    expect(AuthorizeOAuthClientInputSchema.parse(oauth)).toEqual(oauth);
    const preview = {
      ...library,
      credential: input.credential,
      expiresAt: edit.expiresAt,
      replaceId: edit.id,
    };
    expect(AgentGrantPreviewInputSchema.parse(preview)).toEqual(preview);
    for (const [schema, value] of [
      [AgentGrantPreviewInputSchema, preview],
      [AgentGrantUpdateInputSchema, edit],
      [AuthorizeOAuthClientInputSchema, oauth],
      [
        AgentGrantCreateInputSchema,
        { ...choice, ...library, credential: input.credential },
      ],
    ] as const) {
      expect(schema.safeParse({ ...value, projectIds: [] }).success).toBe(
        false,
      );
      expect(
        schema.safeParse({ ...value, operations: ["space:write"] }).success,
      ).toBe(false);
    }
    for (const invalid of [
      { ...input, projectIds: [id, id.toUpperCase()] },
      { ...input, projectIds: [] },
    ]) {
      expect(AgentGrantCreateInputSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
  });

  test("closes write scopes and leaves source access explicit", () => {
    expect(ApiScopeSchema.parse("documents:archive")).toBe("documents:archive");
    expect(closeGrantOperations(["documents:archive"])).toEqual([
      "documents:archive",
      "documents:read",
    ]);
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

  test("a read limit removes archive and source access but keeps the implied Document read", () => {
    expect(
      decideConsent({
        ...live,
        operations: ["documents:archive", "source:read"],
        credentialScopes: ["documents:read"],
        requestedScopes: ["documents:archive", "source:read"],
      }),
    ).toEqual({
      status: "active",
      operations: ["documents:read"],
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: false,
    });
  });

  test("Read only finds and cites material. Full adds only the supported changes", () => {
    const readOnly = [
      "brain:read",
      "documents:read",
      "highlights:read",
      "projects:read",
    ] satisfies AgentOperation[];
    const full = [
      "brain:read",
      "brain:write",
      "capture:read",
      "capture:write",
      "documents:archive",
      "documents:read",
      "highlights:read",
      "highlights:write",
      "projects:read",
      "projects:write",
      "recall:read",
      "recall:write",
      "source:read",
    ] satisfies AgentOperation[];
    expect(
      decideConsent({ ...fullAccess, operations: AGENT_READ_ONLY_OPERATIONS }),
    ).toEqual({
      status: "active",
      operations: readOnly,
      preset: "read_only",
      snapshotsShared: false,
      documentChunksShared: false,
    });
    expect(decideConsent(fullAccess)).toEqual({
      status: "active",
      operations: full,
      preset: "full",
      snapshotsShared: true,
      documentChunksShared: true,
    });
    const library = {
      ...choice,
      scopeKind: "entire_library",
      operations: full,
    } satisfies AgentConsentChoice;
    expect(AgentConsentChoiceSchema.parse(library)).toEqual(library);
    for (const excluded of [
      "space:read",
      "space:write",
      "documents:write",
      "documents:delete",
    ]) {
      expect(
        AgentConsentChoiceSchema.safeParse({
          ...library,
          operations: [excluded],
        }).success,
      ).toBe(false);
    }
  });

  test("an omitted request caps consent at Read only and an empty request grants nothing", () => {
    expect(
      decideConsent({
        ...live,
        operations: AGENT_FULL_OPERATIONS,
        credentialScopes: API_SCOPES,
      }),
    ).toEqual({
      status: "active",
      operations: AGENT_READ_ONLY_OPERATIONS,
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: false,
    });
    expect(
      decideConsent({ ...fullAccess, requestedScopes: [] }).operations,
    ).toEqual([]);
  });

  test("expiry and revocation remove every effective action at the first invalid instant", () => {
    const expired = {
      status: "expired",
      operations: [],
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: false,
    } as const;
    expect(decideConsent(fullAccess).status).toBe("active");
    expect(decideConsent({ ...fullAccess, now: live.expiresAt })).toEqual(
      expired,
    );
    expect(decideConsent({ ...fullAccess, revokedAt: live.now })).toEqual({
      ...expired,
      status: "revoked",
    });
  });

  test("[control:project-media] Project media access shares no source text and never expands to the library", () => {
    const operations = [
      "projects:read",
      "source:read",
    ] satisfies AgentOperation[];
    const request = { ...fullAccess, operations };
    expect(
      decideConsent({ ...request, scopeKind: "selected_projects" }),
    ).toEqual({
      status: "active",
      operations,
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: false,
    });
    expect(decideConsent(request).operations).toEqual(["projects:read"]);
    expect(
      decideConsent({
        ...request,
        scopeKind: "selected_projects",
        credentialScopes: ["source:read"],
      }).operations,
    ).toEqual([]);
  });

  test("source text needs a matching read after both limits apply", () => {
    const request = {
      ...fullAccess,
      requestedScopes: [
        "brain:write",
        "highlights:read",
        "source:read",
      ] satisfies ApiScope[],
    };
    expect(
      decideConsent({
        ...request,
        credentialScopes: ["brain:read", "source:read"],
      }),
    ).toEqual({
      status: "active",
      operations: ["brain:read", "source:read"],
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: true,
    });
    expect(
      decideConsent({
        ...request,
        credentialScopes: ["highlights:read", "documents:read", "source:read"],
      }),
    ).toEqual({
      status: "active",
      operations: ["highlights:read"],
      preset: "custom",
      snapshotsShared: false,
      documentChunksShared: false,
    });
  });

  test("neither limit can restore an excluded write from its implied read", () => {
    for (const operation of AGENT_FULL_OPERATIONS) {
      if (operation.endsWith(":read")) continue;
      const limit = AGENT_FULL_OPERATIONS.filter(
        (allowed) => allowed !== operation,
      );
      const decision = decideConsent({ ...fullAccess, requestedScopes: limit });
      expect(decision.operations).toEqual(limit);
      expect(decision.preset).toBe("custom");
      expect(decideConsent({ ...fullAccess, credentialScopes: limit })).toEqual(
        decision,
      );
    }
  });

  test("[control:consent-parity] implied reads and source masks survive repeated and regrouped intersections", () => {
    const limits = [
      [],
      ["documents:archive", "source:read"],
      ["documents:read", "documents:read"],
      ["highlights:write", "brain:write"],
      ["highlights:read", "source:read"],
      ["capture:write", "projects:read"],
      ["recall:write", "projects:write"],
      ["brain:read", "source:read", "recall:read"],
      AGENT_READ_ONLY_OPERATIONS,
      AGENT_FULL_OPERATIONS,
    ] satisfies (readonly ApiScope[])[];
    const intersect = (
      operations: readonly ApiScope[],
      credentialScopes: readonly ApiScope[],
      requestedScopes: readonly ApiScope[] = AGENT_FULL_OPERATIONS,
    ) =>
      decideConsent({ ...live, operations, credentialScopes, requestedScopes })
        .operations;

    for (const selection of limits) {
      const normalized = intersect(selection, AGENT_FULL_OPERATIONS);
      expect(intersect(AGENT_FULL_OPERATIONS, selection)).toEqual(normalized);
      expect(intersect(normalized, normalized)).toEqual(normalized);
      for (const credential of limits) {
        const permitted = intersect(selection, credential);
        for (const request of limits) {
          const facts = {
            ...live,
            operations: selection,
            credentialScopes: credential,
            requestedScopes: request,
          };
          const decision = decideConsent(facts);
          expect(
            decideConsent({
              ...facts,
              credentialScopes: request,
              requestedScopes: credential,
            }),
          ).toEqual(decision);
          expect(decision.operations).toEqual(intersect(permitted, request));
          expect(decision.operations).toEqual(
            intersect(selection, intersect(credential, request)),
          );
          expect(
            decision.operations.every((operation) =>
              permitted.includes(operation),
            ),
          ).toBe(true);
        }
      }
    }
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
