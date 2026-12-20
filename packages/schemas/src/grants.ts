import { z } from "zod";
import { ProjectIdSchema } from "./projects";

export const ApiScopeSchema = z.enum([
  "space:read",
  "space:write",
  "documents:read",
  "documents:archive",
  "documents:write",
  "highlights:read",
  "highlights:write",
  "recall:read",
  "recall:write",
  "brain:read",
  "brain:write",
  "projects:read",
  "projects:write",
  "capture:read",
  "capture:write",
  "source:read",
]);
export const API_SCOPES = ApiScopeSchema.options;
export type ApiScope = z.infer<typeof ApiScopeSchema>;

export const AGENT_ACTIONS = [
  {
    group: "search",
    operation: "documents:read",
    description: "Find and cite Documents by title and author.",
  },
  {
    group: "search",
    operation: "highlights:read",
    description: "Find and cite Highlights.",
  },
  {
    group: "search",
    operation: "brain:read",
    description: "Find and cite Evergreen Notes and related Highlights.",
  },
  {
    group: "search",
    operation: "projects:read",
    description: "Read Projects and filter search results by Project.",
  },
  {
    group: "source",
    operation: "source:read",
    description:
      "Read source text, Snapshots and linked media with the matching read permission.",
  },
  {
    group: "capture",
    operation: "capture:read",
    description: "Check the status of saved material.",
  },
  {
    group: "capture",
    operation: "capture:write",
    description: "Save links, Standalone Highlights and Evergreen Notes.",
  },
  {
    group: "edit",
    operation: "highlights:write",
    description: "Edit Highlight notes, colors and favorites.",
  },
  {
    group: "edit",
    operation: "brain:write",
    description: "Edit Evergreen Notes.",
  },
  {
    group: "membership",
    operation: "projects:write",
    description: "Add material to Projects or remove it from Projects.",
  },
  {
    group: "archive",
    operation: "documents:archive",
    description: "Move Documents to Archive.",
  },
  {
    group: "practice",
    operation: "recall:read",
    description: "Read Recall Cards and Learning Enrolments.",
  },
  {
    group: "practice",
    operation: "recall:write",
    description: "Record grades for answers the app observes.",
  },
] as const satisfies readonly {
  group: string;
  operation: Exclude<ApiScope, `space:${string}` | "documents:write">;
  description: string;
}[];

export const AGENT_FULL_OPERATIONS = Object.freeze(
  AGENT_ACTIONS.map(({ operation }) => operation).sort(),
);
export const AGENT_READ_ONLY_OPERATIONS = Object.freeze(
  AGENT_ACTIONS.filter(({ group }) => group === "search")
    .map(({ operation }) => operation)
    .sort(),
);
export const AgentOperationSchema = z.enum(AGENT_FULL_OPERATIONS);
export type AgentOperation = z.infer<typeof AgentOperationSchema>;

export const AgentGrantIdSchema = z.uuid().brand<"AgentGrantId">();
export type AgentGrantId = z.infer<typeof AgentGrantIdSchema>;

export const GrantCredentialSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pat"), apiTokenId: z.uuid() }),
  z.strictObject({
    kind: z.literal("oauth_client"),
    clientId: z.string().min(1).max(200),
  }),
]);
export type GrantCredential = z.infer<typeof GrantCredentialSchema>;

const DAY_MS = 86_400_000;
export const AgentGrantExpirySchema = z.iso
  .datetime({ offset: true })
  .refine((value) => {
    const remaining = Date.parse(value) - Date.now();
    return remaining > 0 && remaining <= 365 * DAY_MS;
  }, "Expiry must be in the next 365 days");

const ProjectIdsSchema = z
  .array(ProjectIdSchema)
  .max(50)
  .refine(
    (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
    "Select each Project only once",
  );
const GrantFields = {
  label: z.string().trim().min(1).max(120),
  expiresAt: AgentGrantExpirySchema,
};
const OperationsSchema = z
  .array(AgentOperationSchema)
  .max(AGENT_FULL_OPERATIONS.length);
const LibraryPreviewSchema = z.strictObject({
  scopeKind: z.literal("entire_library"),
  operations: OperationsSchema,
});
const SelectedProjectsPreviewSchema = z.strictObject({
  scopeKind: z.literal("selected_projects").default("selected_projects"),
  projectIds: ProjectIdsSchema,
  operations: OperationsSchema,
});
export const AgentConsentPreviewSchema = z.discriminatedUnion("scopeKind", [
  LibraryPreviewSchema,
  SelectedProjectsPreviewSchema,
]);
export type AgentConsentPreview = z.infer<typeof AgentConsentPreviewSchema>;

const ConsentFields = { ...GrantFields, operations: OperationsSchema.min(1) };
const LibraryChoiceSchema = LibraryPreviewSchema.extend(ConsentFields);
const SelectedProjectsChoiceSchema = SelectedProjectsPreviewSchema.extend({
  ...ConsentFields,
  projectIds: ProjectIdsSchema.min(1),
});
export const AgentConsentChoiceSchema = z.discriminatedUnion("scopeKind", [
  LibraryChoiceSchema,
  SelectedProjectsChoiceSchema,
]);
export type AgentConsentChoice = z.infer<typeof AgentConsentChoiceSchema>;

const PreviewKeySchema = z.string().min(1).max(128);
export const OAuthScopeSchema = z
  .string()
  .trim()
  .min(1)
  .transform((value) => [...new Set(value.split(/\s+/))])
  .pipe(z.array(z.union([AgentOperationSchema, z.literal("offline_access")])))
  .transform((values) => {
    const scopes = values.filter((scope) => scope !== "offline_access");
    return {
      ...(scopes.length > 0 ? { scopes } : {}),
      ...(values.includes("offline_access") ? { offlineAccess: true } : {}),
    };
  });

const RequestedScopesSchema = OperationsSchema.min(1).optional();
export const GrantScopeKindSchema = z.enum([
  LibraryPreviewSchema.shape.scopeKind.value,
  SelectedProjectsPreviewSchema.shape.scopeKind.unwrap().value,
]);
export type GrantScopeKind = z.infer<typeof GrantScopeKindSchema>;

export const AgentGrantPreviewInputSchema =
  SelectedProjectsPreviewSchema.extend({
    scopeKind: GrantScopeKindSchema.default("selected_projects"),
    projectIds: ProjectIdsSchema.optional(),
    credential: GrantCredentialSchema.optional(),
    scopes: RequestedScopesSchema,
    offlineAccess: z.boolean().optional(),
    expiresAt: AgentGrantExpirySchema.optional(),
    replaceId: AgentGrantIdSchema.optional(),
  }).refine(({ scopeKind, projectIds }) => {
    return scopeKind === "entire_library"
      ? projectIds === undefined
      : projectIds !== undefined;
  }, "Only a Project selection takes a Project list");
export type AgentGrantPreviewInput = z.input<
  typeof AgentGrantPreviewInputSchema
>;

function consentSubmission<const Fields extends z.ZodRawShape>(fields: Fields) {
  return z.discriminatedUnion("scopeKind", [
    LibraryChoiceSchema.extend(fields),
    SelectedProjectsChoiceSchema.extend({
      ...fields,
      scopeKind: SelectedProjectsChoiceSchema.shape.scopeKind
        .unwrap()
        .optional(),
    }),
  ]);
}

export const AgentGrantCreateInputSchema = consentSubmission({
  credential: GrantCredentialSchema,
  previewKey: PreviewKeySchema.optional(),
});
export type AgentGrantCreateInput = z.input<typeof AgentGrantCreateInputSchema>;

export const AgentGrantIdInputSchema = z.strictObject({
  id: AgentGrantIdSchema,
});

export const AgentGrantUpdateInputSchema = z.union([
  AgentGrantIdInputSchema.extend({
    label: GrantFields.label.optional(),
    expiresAt: AgentGrantExpirySchema.optional(),
  }),
  consentSubmission({ id: AgentGrantIdSchema, previewKey: PreviewKeySchema }),
]);
export type AgentGrantUpdateInput = z.infer<typeof AgentGrantUpdateInputSchema>;

export const AgentGrantEventsInputSchema = AgentGrantIdInputSchema.extend({
  limit: z.number().int().min(1).max(100).default(50),
});
export type AgentGrantEventsInput = z.infer<typeof AgentGrantEventsInputSchema>;

export type GrantStatus = "active" | "expired" | "revoked";
export type GrantCallOutcome = "allowed" | "denied";

export type SessionBinding =
  | { readonly kind: "owner"; readonly userId: string }
  | {
      readonly kind: "agent";
      readonly userId: string;
      readonly grantId: AgentGrantId;
    };

export type DbSessionRole = "authenticated" | "almetia_agent";

export interface RequestClaimsBinding {
  readonly userId: string;
  readonly role: DbSessionRole;
  readonly grantId?: AgentGrantId;
  readonly claimsJson: string;
}

export function grantStatus(
  grant: { readonly expiresAt: Date | null; readonly revokedAt: Date | null },
  now: Date,
): GrantStatus {
  if (grant.revokedAt !== null) return "revoked";
  return grant.expiresAt !== null && grant.expiresAt <= now
    ? "expired"
    : "active";
}

const READ_OPERATIONS: Partial<Record<ApiScope, ApiScope>> = {
  "space:write": "space:read",
  "documents:archive": "documents:read",
  "documents:write": "documents:read",
  "highlights:write": "highlights:read",
  "brain:write": "brain:read",
  "recall:write": "recall:read",
  "projects:write": "projects:read",
  "capture:write": "capture:read",
};

export function closeGrantOperations(
  operations: readonly ApiScope[],
): ApiScope[] {
  const closed = new Set(operations);
  for (const operation of operations) {
    const read = READ_OPERATIONS[operation];
    if (read !== undefined) closed.add(read);
  }
  return [...closed].sort();
}

function canReadText(operations: readonly ApiScope[]): boolean {
  return (
    operations.includes("documents:read") || operations.includes("brain:read")
  );
}

export function hasAgentActionTarget(
  operation: AgentOperation,
  selected: readonly ApiScope[],
  scopeKind: GrantScopeKind,
): boolean {
  if (operation === "source:read")
    return (
      canReadText(selected) ||
      (scopeKind === "selected_projects" && selected.includes("projects:read"))
    );
  if (operation === "projects:write")
    return (
      selected.includes("documents:read") ||
      selected.includes("highlights:read") ||
      selected.includes("brain:read")
    );
  return true;
}

export function liveGrantOperations(
  granted: readonly ApiScope[],
  scopes: readonly ApiScope[],
  scopeKind: GrantScopeKind,
): AgentOperation[] {
  const credential = closeGrantOperations(scopes);
  const available = granted.filter((operation) =>
    credential.includes(operation),
  );
  return AGENT_FULL_OPERATIONS.filter(
    (operation) =>
      available.includes(operation) &&
      (READ_OPERATIONS[operation] === undefined ||
        available.includes(READ_OPERATIONS[operation])) &&
      hasAgentActionTarget(operation, available, scopeKind),
  );
}

export interface GrantFacts {
  readonly scopeKind: GrantScopeKind;
  readonly operations: readonly ApiScope[];
  readonly credentialScopes: readonly ApiScope[];
  readonly requestedScopes?: readonly ApiScope[] | undefined;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly now: Date;
}

export interface GrantDecision {
  readonly status: GrantStatus;
  readonly operations: readonly AgentOperation[];
  readonly preset: "read_only" | "full" | "custom";
  readonly snapshotsShared: boolean;
  readonly documentChunksShared: boolean;
}

export function decideConsent(facts: GrantFacts): GrantDecision {
  const status = grantStatus(facts, facts.now);
  const selected = closeGrantOperations(facts.operations);
  const credential = closeGrantOperations(facts.credentialScopes);
  const requested = closeGrantOperations(
    facts.requestedScopes ?? AGENT_READ_ONLY_OPERATIONS,
  );
  const operations =
    status === "active"
      ? liveGrantOperations(
          selected,
          credential.filter((operation) => requested.includes(operation)),
          facts.scopeKind,
        )
      : [];
  const documentChunksShared =
    operations.includes("source:read") && canReadText(operations);
  const snapshotsShared =
    documentChunksShared && operations.includes("documents:read");
  const matchesPreset = (preset: readonly AgentOperation[]) =>
    operations.length === selected.length &&
    operations.length === preset.length &&
    preset.every((operation) => operations.includes(operation));
  let preset: GrantDecision["preset"] = "custom";
  if (matchesPreset(AGENT_FULL_OPERATIONS)) preset = "full";
  else if (matchesPreset(AGENT_READ_ONLY_OPERATIONS)) preset = "read_only";
  return { status, operations, preset, snapshotsShared, documentChunksShared };
}

export function toRequestClaims(binding: SessionBinding): RequestClaimsBinding {
  const { userId } = binding;
  if (binding.kind === "agent") {
    const role = "almetia_agent";
    return {
      userId,
      role,
      grantId: binding.grantId,
      claimsJson: JSON.stringify({
        sub: userId,
        role,
        grant_id: binding.grantId,
      }),
    };
  }
  const role = "authenticated";
  return { userId, role, claimsJson: JSON.stringify({ sub: userId, role }) };
}

export const bindAgentSession = toRequestClaims;

export const OAuthRedirectUriSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.hash === "" &&
    url.username === "" &&
    url.password === "" &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
}, "Use an HTTPS or loopback redirect URI without a fragment");

export const InspectOAuthClientInputSchema = z.strictObject({
  clientId: z.string().min(1).max(200),
  redirectUri: OAuthRedirectUriSchema,
});
export type InspectOAuthClientInput = z.infer<
  typeof InspectOAuthClientInputSchema
>;

export const OAuthGrantRequestSchema = InspectOAuthClientInputSchema.extend({
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  codeChallengeMethod: z.literal("S256"),
  scopes: RequestedScopesSchema,
  offlineAccess: z.boolean().optional(),
  resource: z.url().optional(),
  state: z.string().max(2048).optional(),
});
export type OAuthGrantRequest = z.infer<typeof OAuthGrantRequestSchema>;
export const AuthorizeOAuthClientInputSchema = consentSubmission({
  ...OAuthGrantRequestSchema.shape,
  previewKey: PreviewKeySchema.optional(),
});
export type AuthorizeOAuthClientInput = z.infer<
  typeof AuthorizeOAuthClientInputSchema
>;
