import { OAuthScopeSchema } from "@almetia/schemas";
import { OAuthGrantConsent } from "@/components/settings/oauth-grant-consent";
import { OAuthGrantRequestSchema } from "@/lib/api";
import { readSupabasePublicEnv } from "@/lib/supabase/env";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export default async function OAuthAuthorizePage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const scope = OAuthScopeSchema.optional().safeParse(params.scope);
  const request = OAuthGrantRequestSchema.safeParse({
    clientId: params.client_id,
    redirectUri: params.redirect_uri,
    codeChallenge: params.code_challenge,
    codeChallengeMethod: params.code_challenge_method,
    ...scope.data,
    ...(params.resource === undefined ? {} : { resource: params.resource }),
    ...(params.state === undefined ? {} : { state: params.state }),
  });
  if (params.response_type !== "code" || !scope.success || !request.success) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">Invalid OAuth request</h1>
        <p>Return to your MCP client and reconnect to Almetia.</p>
      </div>
    );
  }

  let email: string | null = null;
  if (readSupabasePublicEnv() !== null) {
    const supabase = await createServerSupabaseClient();
    const { data } = await supabase.auth.getUser();
    email = data.user?.email ?? null;
  }
  return (
    <div className="mx-auto w-full max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">OAuth consent</h1>
      <OAuthGrantConsent request={request.data} email={email} />
    </div>
  );
}
