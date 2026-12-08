"use client";

import {
  type ExtensionAuthorizeInput,
  ExtensionAuthorizeInputSchema,
  type ExtensionBrowser,
  type ExtensionInspectResult,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import { AlertTriangle, CheckCircle2, Globe, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  authorizeExtensionConnect,
  createApiClient,
  inspectExtensionConnect,
} from "@/lib/api";

const BROWSER_LABELS: Readonly<Record<ExtensionBrowser, string>> = {
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
};

const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "space:read": "Read workspace profile and settings",
  "documents:read": "Check whether a URL is already saved",
  "documents:write": "Save pages and update document state",
  "highlights:read": "Read highlights on saved pages",
  "highlights:write": "Create highlights from the browser",
  "projects:read": "List your Projects in the destination picker",
  "projects:write": "Assign saved pages and highlights to Projects",
  "capture:read": "Check background capture status",
  "capture:write": "Upload page HTML and media for offline capture",
};

function readSingleQueryParam(
  params: Record<string, string | string[] | undefined>,
  key: string,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false } {
  const raw = params[key];
  if (Array.isArray(raw)) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

export function parseExtensionConnectParams(
  params: Record<string, string | string[] | undefined>,
):
  | { readonly ok: true; readonly data: ExtensionAuthorizeInput }
  | { readonly ok: false } {
  const browser = readSingleQueryParam(params, "browser");
  const redirectUri = readSingleQueryParam(params, "redirect_uri");
  const codeChallenge = readSingleQueryParam(params, "code_challenge");
  const codeChallengeMethod = readSingleQueryParam(
    params,
    "code_challenge_method",
  );
  const state = readSingleQueryParam(params, "state");
  const deviceLabel = readSingleQueryParam(params, "device_label");

  if (
    !browser.ok ||
    !redirectUri.ok ||
    !codeChallenge.ok ||
    !codeChallengeMethod.ok ||
    !state.ok ||
    !deviceLabel.ok
  ) {
    return { ok: false };
  }

  const parsed = ExtensionAuthorizeInputSchema.safeParse({
    browser: browser.value,
    redirectUri: redirectUri.value,
    codeChallenge: codeChallenge.value,
    codeChallengeMethod: codeChallengeMethod.value,
    state: state.value,
    ...(deviceLabel.value !== undefined && deviceLabel.value.length > 0
      ? { deviceLabel: deviceLabel.value }
      : {}),
  });

  if (!parsed.success) {
    return { ok: false };
  }
  return { ok: true, data: parsed.data };
}

type InspectState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly inspected: ExtensionInspectResult };

export function ExtensionConnectConsent({
  request,
  onRedirect = (url) => window.location.assign(url),
}: {
  readonly request: ExtensionAuthorizeInput;
  readonly onRedirect?: (url: string) => void;
}) {
  const [inspectState, setInspectState] = useState<InspectState>({
    kind: "loading",
  });
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const client = createApiClient();
    void inspectExtensionConnect(client, {
      browser: request.browser,
      redirectUri: request.redirectUri,
      deviceLabel: request.deviceLabel,
    }).then(
      (inspected) => {
        if (!cancelled) {
          setInspectState({ kind: "ready", inspected });
        }
      },
      (cause: unknown) => {
        if (!cancelled) {
          setInspectState({
            kind: "error",
            message:
              cause instanceof Error
                ? cause.message
                : "Could not verify the browser extension request.",
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [request.browser, request.deviceLabel, request.redirectUri]);

  function handleSafeDeny(inspected: ExtensionInspectResult) {
    if (!inspected.allowed) return;
    const callback = new URL(inspected.redirectUri);
    callback.searchParams.set("error", "access_denied");
    callback.searchParams.set("state", request.state);
    onRedirect(callback.toString());
  }

  async function handleApprove(inspected: ExtensionInspectResult) {
    if (!inspected.allowed || inspected.spaceLapsed) return;
    setSubmitError(null);
    try {
      const response = await authorizeExtensionConnect(
        createApiClient(),
        request,
      );
      onRedirect(response.redirectTo);
    } catch (cause: unknown) {
      setSubmitError(
        cause instanceof Error
          ? cause.message
          : "Could not authorize the browser extension.",
      );
    }
  }

  if (inspectState.kind === "loading") {
    return (
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <CardTitle level={2}>Connect browser extension</CardTitle>
          <CardDescription>
            Verifying the extension redirect address and workspace
            permissions...
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            Checking connection request...
          </p>
        </CardContent>
      </Card>
    );
  }

  if (inspectState.kind === "error") {
    return (
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <CardTitle level={2} className="flex items-center gap-2">
            <AlertTriangle
              className="size-4 text-destructive"
              aria-hidden="true"
            />
            <span>Could not verify extension request</span>
          </CardTitle>
          <CardDescription>
            No token was created and no redirect was issued.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="text-sm text-destructive">
            {inspectState.message}
          </p>
          <Button variant="outline" render={<Link href="/settings" />}>
            Return to Settings
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { inspected } = inspectState;
  const browserLabel = BROWSER_LABELS[inspected.browser];

  if (!inspected.allowed) {
    return (
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <CardTitle level={2} className="flex items-center gap-2">
            <AlertTriangle
              className="size-4 text-destructive"
              aria-hidden="true"
            />
            <span>Unauthorized extension redirect</span>
          </CardTitle>
          <CardDescription>
            This redirect address is not on your Almetia server allowlist.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="text-sm text-destructive">
            Connection blocked. Almetia will not issue an access token or
            redirect to an unrecognized extension address.
          </p>
          <div className="rounded-material-base bg-background px-3 py-2">
            <p className="text-xs font-medium text-muted-foreground">
              Requested redirect
            </p>
            <p className="mt-0.5 break-all font-mono text-xs text-foreground">
              {inspected.redirectUri}
            </p>
          </div>
          <Button variant="outline" render={<Link href="/settings" />}>
            Return to Settings
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (inspected.spaceLapsed) {
    return (
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <CardTitle level={2} className="flex items-center gap-2">
            <AlertTriangle
              className="size-4 text-destructive"
              aria-hidden="true"
            />
            <span>Subscription required to connect</span>
          </CardTitle>
          <CardDescription>
            Your Almetia trial or subscription has lapsed. Renew in Billing to
            authorize {inspected.deviceLabel} ({browserLabel}).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="text-sm text-muted-foreground">
            Your saved library remains readable while lapsed, but connecting new
            browser extensions requires an active subscription.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button render={<Link href="/settings#billing" />}>
              Open Billing
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleSafeDeny(inspected)}
            >
              Deny
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="w-full max-w-2xl">
      <CardHeader>
        <CardTitle level={2} className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-evergreen" aria-hidden="true" />
          <span>Connect {inspected.deviceLabel}</span>
        </CardTitle>
        <CardDescription>
          Approve access for your {browserLabel} extension to save pages and
          highlights into your Almetia Space.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 rounded-material-base bg-background px-4 py-3 sm:grid-cols-2">
          <div>
            <p className="text-xs font-medium text-muted-foreground">Browser</p>
            <p className="mt-0.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
              <Globe
                className="size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <span>{browserLabel}</span>
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">
              Token lifetime
            </p>
            <p className="mt-0.5 text-sm font-medium text-foreground">
              {inspected.expiresInDays} days
            </p>
          </div>
          <div className="sm:col-span-2">
            <p className="text-xs font-medium text-muted-foreground">
              Device label
            </p>
            <p className="mt-0.5 text-sm text-foreground">
              {inspected.deviceLabel}
            </p>
          </div>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">
            Permissions requested
          </p>
          <ul className="space-y-2 rounded-material-base bg-background px-4 py-3">
            {inspected.scopes.map((scope) => (
              <li
                key={scope}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <span className="flex items-center gap-2 text-foreground">
                  <CheckCircle2
                    className="size-3.5 shrink-0 text-evergreen"
                    aria-hidden="true"
                  />
                  <span>{SCOPE_DESCRIPTIONS[scope] ?? scope}</span>
                </span>
                <Badge variant="default" className="font-mono text-[11px]">
                  {scope}
                </Badge>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            This creates an independent Personal Access Token valid for{" "}
            {inspected.expiresInDays} days. You can revoke it anytime in{" "}
            <Link href="/settings#tokens" className="underline">
              Settings
            </Link>
            .
          </p>
        </div>

        {submitError !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {submitError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            pendingAnnouncement="Connecting browser extension"
            onClick={() => handleApprove(inspected)}
          >
            Connect extension
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => handleSafeDeny(inspected)}
          >
            Deny
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
