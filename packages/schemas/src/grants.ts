import { z } from "zod";
import { ProjectIdSchema } from "./projects";

export const ApiScopeSchema = z.enum([
  "space:read",
  "space:write",
  "documents:read",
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

export const AgentGrantPreviewInputSchema = z.strictObject({
  projectIds: z.array(ProjectIdSchema).max(50),
  operations: z.array(ApiScopeSchema).max(API_SCOPES.length),
});
export type AgentGrantPreviewInput = z.infer<
  typeof AgentGrantPreviewInputSchema
>;

export const AgentGrantChoiceSchema = AgentGrantPreviewInputSchema.extend({
  projectIds: AgentGrantPreviewInputSchema.shape.projectIds.min(1),
  operations: AgentGrantPreviewInputSchema.shape.operations.min(1),
  label: z.string().trim().min(1).max(120),
  expiresAt: AgentGrantExpirySchema,
});

export const AgentGrantCreateInputSchema = AgentGrantChoiceSchema.extend({
  credential: GrantCredentialSchema,
});
export type AgentGrantCreateInput = z.infer<typeof AgentGrantCreateInputSchema>;

export const AgentGrantUpdateInputSchema = z.strictObject({
  id: AgentGrantIdSchema,
  label: AgentGrantChoiceSchema.shape.label.optional(),
  expiresAt: AgentGrantExpirySchema.optional(),
});
export type AgentGrantUpdateInput = z.infer<typeof AgentGrantUpdateInputSchema>;

export const AgentGrantIdInputSchema = z.strictObject({
  id: AgentGrantIdSchema,
});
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
  grant: { readonly expiresAt: Date; readonly revokedAt: Date | null },
  now: Date,
): GrantStatus {
  if (grant.revokedAt !== null) return "revoked";
  return grant.expiresAt <= now ? "expired" : "active";
}

const READ_OPERATIONS: Partial<Record<ApiScope, ApiScope>> = {
  "space:write": "space:read",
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

export const AuthorizeOAuthClientInputSchema = AgentGrantChoiceSchema.extend({
  ...InspectOAuthClientInputSchema.shape,
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  codeChallengeMethod: z.literal("S256"),
  scopes: z.array(ApiScopeSchema).max(API_SCOPES.length).optional(),
  resource: z.url().optional(),
  state: z.string().max(2048).optional(),
});
export type AuthorizeOAuthClientInput = z.infer<
  typeof AuthorizeOAuthClientInputSchema
>;
