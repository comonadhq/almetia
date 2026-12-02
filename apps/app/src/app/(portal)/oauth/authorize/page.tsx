import {
  ApiScopeSchema,
  AuthorizeOAuthClientInputSchema,
} from "@almetia/schemas";
import { OAuthGrantConsent } from "@/components/settings/oauth-grant-consent";

const OAuthRequestSchema = AuthorizeOAuthClientInputSchema.omit({
  expiresAt: true,
  label: true,
  operations: true,
  projectIds: true,
});

export default async function OAuthAuthorizePage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const scope =
    typeof params.scope === "string"
      ? params.scope.split(/\s+/).filter(Boolean)
      : [];
  const scopes = [...new Set(scope)].map((value) =>
    ApiScopeSchema.safeParse(value),
  );
  const request = OAuthRequestSchema.safeParse({
    clientId: params.client_id,
    redirectUri: params.redirect_uri,
    codeChallenge: params.code_challenge,
    codeChallengeMethod: params.code_challenge_method,
    ...(scopes.length === 0
      ? {}
      : { scopes: scopes.map((parsed) => parsed.data) }),
    ...(params.resource === undefined ? {} : { resource: params.resource }),
    ...(params.state === undefined ? {} : { state: params.state }),
  });
  if (params.response_type !== "code" || !request.success) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">Invalid OAuth request</h1>
        <p>Return to your MCP client and reconnect to Almetia.</p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">OAuth consent</h1>
      <OAuthGrantConsent request={request.data} />
    </div>
  );
}
