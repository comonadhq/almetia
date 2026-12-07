"use client";

import {
  API_SCOPES,
  type AuthorizeOAuthClientInput,
  closeGrantOperations,
} from "@almetia/schemas";
import {
  Button,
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
  inspectOAuthClient,
  listProjects,
} from "@/lib/api";
import { type GrantChoice, GrantChoiceForm } from "./agent-grant-form";

export type OAuthGrantRequest = Omit<
  AuthorizeOAuthClientInput,
  keyof GrantChoice
>;

export function OAuthGrantConsent({
  request,
  onRedirect = (url) => window.location.assign(url),
}: {
  readonly request: OAuthGrantRequest;
  readonly onRedirect?: (url: string) => void;
}) {
  const { clientId, redirectUri } = request;
  const [result, setResult] = useState<{
    readonly name: string;
    readonly projects: Awaited<ReturnType<typeof listProjects>>["projects"];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const client = createApiClient();
    void Promise.all([
      inspectOAuthClient(client, { clientId, redirectUri }),
      listProjects(client, { limit: 100 }),
    ]).then(
      ([identity, projects]) => {
        if (!cancelled)
          setResult({ name: identity.name, projects: projects.projects });
      },
      (cause: unknown) => {
        if (!cancelled)
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not verify the OAuth client.",
          );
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

  async function approve(choice: GrantChoice) {
    const response = await authorizeOAuthClient(createApiClient(), {
      ...request,
      ...choice,
    });
    onRedirect(response.redirectUrl);
  }

  return (
    <Card className="w-full max-w-3xl">
      <CardHeader>
        <CardTitle level={2}>Authorize an MCP client</CardTitle>
        <CardDescription>
          Choose what this client can access in your Space.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : result === null ? (
          <p>Verifying the OAuth client…</p>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="font-semibold">{result.name}</p>
              <p className="break-all text-sm text-muted-foreground">
                {new URL(redirectUri).host}
              </p>
            </div>
            <GrantChoiceForm
              projects={result.projects}
              initialLabel={result.name}
              allowedOperations={
                request.scopes?.length
                  ? closeGrantOperations(request.scopes)
                  : API_SCOPES
              }
              submitLabel="Allow access"
              onSubmit={approve}
              footer={
                <Button type="button" variant="outline" onClick={deny}>
                  Deny access
                </Button>
              }
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
