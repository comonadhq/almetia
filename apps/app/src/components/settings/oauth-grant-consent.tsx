"use client";

import type { GrantCredential } from "@almetia/schemas";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import { useEffect, useState } from "react";
import {
  authorizeOAuthClient,
  createApiClient,
  fetchSpaceMe,
  inspectOAuthClient,
  type OAuthGrantRequest,
  type ReviewedGrant,
} from "@/lib/api";
import { GrantChoiceForm } from "./agent-grant-form";

type Verification =
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly name: string;
      readonly library: string;
      readonly credential: GrantCredential;
    };

export function OAuthGrantConsent({
  request,
  email,
  onRedirect = (url) => window.location.assign(url),
}: {
  readonly request: OAuthGrantRequest;
  readonly email?: string | null;
  readonly onRedirect?: (url: string) => void;
}) {
  const { clientId, redirectUri } = request;
  const [checked, setChecked] = useState<{
    readonly clientId: string;
    readonly redirectUri: string;
    readonly result: Verification;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const client = createApiClient();
    void Promise.all([
      inspectOAuthClient(client, { clientId, redirectUri }),
      fetchSpaceMe(client),
    ]).then(
      ([identity, space]) => {
        if (!cancelled)
          setChecked({
            clientId,
            redirectUri,
            result: {
              kind: "ready",
              name: identity.name,
              credential: { kind: "oauth_client", clientId },
              library: space.name?.trim() || "Personal library",
            },
          });
      },
      (cause: unknown) => {
        if (!cancelled)
          setChecked({
            clientId,
            redirectUri,
            result: {
              kind: "error",
              message:
                cause instanceof Error
                  ? cause.message
                  : "Could not verify the connection.",
            },
          });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [clientId, redirectUri]);

  function deny() {
    const callback = new URL(redirectUri);
    callback.searchParams.set("error", "access_denied");
    if (request.state !== undefined)
      callback.searchParams.set("state", request.state);
    onRedirect(callback.toString());
  }

  async function approve(choice: ReviewedGrant) {
    const response = await authorizeOAuthClient(createApiClient(), {
      ...request,
      ...choice,
    });
    onRedirect(response.redirectUrl);
  }

  const verified =
    checked?.clientId === clientId && checked.redirectUri === redirectUri
      ? checked.result
      : null;
  if (verified === null) return <p role="status">Verifying the connection…</p>;
  if (verified.kind === "error")
    return (
      <p role="alert" className="text-sm text-destructive">
        {verified.message}
      </p>
    );

  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <CardTitle level={2}>Authorize an MCP client</CardTitle>
        <CardDescription>
          <bdi className="font-semibold text-foreground">{verified.name}</bdi>{" "}
          wants access to your Almetia library.
        </CardDescription>
        <dl className="mt-2 grid gap-3 rounded-material-base bg-background p-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted-foreground">Signed-in library</dt>
            <dd>
              <bdi>{verified.library}</bdi>
              {email ? (
                <span className="block text-muted-foreground">{email}</span>
              ) : null}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Return to</dt>
            <dd>
              <bdi dir="ltr">{new URL(redirectUri).host}</bdi>
            </dd>
          </div>
        </dl>
      </CardHeader>
      <CardContent>
        <GrantChoiceForm
          key={JSON.stringify(request)}
          credential={verified.credential}
          scopes={request.scopes}
          label={verified.name}
          submitLabel={`Allow ${verified.name}`}
          onSubmit={approve}
          onCancel={deny}
        />
      </CardContent>
    </Card>
  );
}
