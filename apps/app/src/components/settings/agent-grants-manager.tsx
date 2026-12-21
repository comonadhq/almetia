"use client";

import {
  AGENT_FULL_OPERATIONS,
  ApiScopeSchema,
  decideConsent,
  type GrantCredential,
} from "@almetia/schemas";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@almetia/ui";
import { Copy } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  type ApiTokenItem,
  createAgentGrant,
  createApiClient,
  DEFAULT_API_BASE_URL,
  listAgentGrantEvents,
  listAgentGrants,
  listApiTokens,
  revokeAgentGrant,
  updateAgentGrant,
} from "@/lib/api";
import { GrantActions, presets, scopeCopy } from "./agent-grant-controls";
import { GrantChoiceForm, GrantTime } from "./agent-grant-form";
import { CopyButton } from "./tokens-manager";

type Grant = Awaited<ReturnType<typeof updateAgentGrant>>;
type GrantEvents = Awaited<ReturnType<typeof listAgentGrantEvents>>["events"];

const auditSubjects = new Map([
  ["documents", "Document"],
  ["highlights", "Highlight"],
  ["notes", "Note"],
  ["project_items", "Project membership"],
  ["capture_events", "Capture"],
]);

function describeEvent(event: GrantEvents[number]) {
  if (event.kind === "call") return `${event.door} · ${event.outcome}`;
  if (event.tableName === "removal_requests")
    return event.operation === "insert"
      ? "Proposed Agent Request"
      : "Reviewed Agent Request";
  const action = event.operation === "insert" ? "Added" : "Updated";
  const subject = auditSubjects.get(event.tableName ?? "") ?? "item";
  return [`${action} ${subject}`, event.targetTitle]
    .filter(Boolean)
    .join(" · ");
}

function readableError(error: unknown) {
  return error instanceof Error
    ? error.message
    : "The Agent Grant request failed.";
}

function GrantAudit({ id }: { readonly id: string }) {
  const [events, setEvents] = useState<GrantEvents | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void listAgentGrantEvents(createApiClient(), id).then(
      (result) => {
        if (!cancelled) setEvents(result.events);
      },
      (cause) => {
        if (!cancelled) setError(readableError(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <div className="space-y-2 border-t pt-3 text-sm">
      <h3 className="font-medium">Audit history</h3>
      {error !== null ? (
        <p role="alert">{error}</p>
      ) : events === null ? (
        <p>Loading events…</p>
      ) : events.length === 0 ? (
        <p>No events in the last 90 days.</p>
      ) : (
        <ol className="space-y-2">
          {events.map((event) => (
            <li
              key={event.id}
              className="flex flex-wrap justify-between gap-x-3"
            >
              <span>{describeEvent(event)}</span>
              <span className="text-muted-foreground">
                <GrantTime value={event.occurredAt} />
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function GrantEdit({
  grant,
  onChange,
  onClose,
}: {
  readonly grant: Grant;
  readonly onChange: (value: Grant) => void;
  readonly onClose: () => void;
}) {
  const [label, setLabel] = useState(grant.label);
  const [date, setDate] = useState(() => grant.expiresAt.slice(0, 10));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      onChange(
        await updateAgentGrant(createApiClient(), {
          id: grant.id,
          label,
          ...(date === grant.expiresAt.slice(0, 10)
            ? {}
            : { expiresAt: new Date(`${date}T00:00:00Z`).toISOString() }),
        }),
      );
      onClose();
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <form className="space-y-3 border-t pt-3" onSubmit={save}>
      <Field>
        <FieldLabel>Grant label</FieldLabel>
        <Input
          required
          maxLength={120}
          value={label}
          onValueChange={setLabel}
        />
      </Field>
      <Field>
        <FieldLabel>Expires on (UTC)</FieldLabel>
        <Input type="date" required value={date} onValueChange={setDate} />
        <p className="text-xs text-muted-foreground">
          Change this date to renew the grant. The token expiry stays the same.
        </p>
      </Field>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          data-agent-confirm={`Update ${grant.label}`}
          disabled={saving}
        >
          Save changes
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={onClose}
        >
          Cancel edit
        </Button>
      </div>
    </form>
  );
}

function EditAccess({
  grant,
  onChange,
  onClose,
}: {
  readonly grant: Grant;
  readonly onChange: (value: Grant) => void;
  readonly onClose: () => void;
}) {
  const [token, setToken] = useState<ApiTokenItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { credential } = grant;
  useEffect(() => {
    if (credential.kind !== "pat") return;
    let cancelled = false;
    void listApiTokens(createApiClient()).then(
      ({ tokens }) => {
        if (cancelled) return;
        const selected = tokens.find(
          (item) =>
            item.id === credential.apiTokenId && item.revokedAt === null,
        );
        if (selected) setToken(selected);
        else setError("This token is no longer available.");
      },
      (cause) => {
        if (!cancelled) setError(readableError(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [credential]);
  if (error) return <p role="alert">{error}</p>;
  if (credential.kind === "pat" && !token)
    return <p role="status">Checking token permissions…</p>;
  return (
    <GrantChoiceForm
      credential={credential}
      credentialScopes={token ? tokenScopes(token) : grant.operations}
      credentialExpiresAt={grant.renewableUntil ?? grant.credentialExpiresAt}
      existing={grant}
      label={grant.label}
      onSubmit={async (choice) => {
        onChange(
          await updateAgentGrant(createApiClient(), {
            ...choice,
            id: grant.id,
          }),
        );
        onClose();
      }}
      submitLabel="Save access"
      onCancel={onClose}
    />
  );
}

function grantSummary(grant: Grant, now: Date) {
  const { operations, preset, status } = decideConsent({
    scopeKind: grant.scopeKind,
    operations: grant.operations,
    credentialScopes: AGENT_FULL_OPERATIONS,
    requestedScopes: AGENT_FULL_OPERATIONS,
    expiresAt: new Date(grant.expiresAt),
    revokedAt: grant.revokedAt ? new Date(grant.revokedAt) : null,
    now,
  });
  const revoked = status === "revoked" || grant.status === "revoked";
  const expired = status === "expired" || grant.status === "expired";
  const tokenExpired =
    grant.credentialStatus === "expired" ||
    (grant.credentialExpiresAt !== null &&
      Date.parse(grant.credentialExpiresAt) <= now.getTime());
  const renewableUntil =
    grant.credential.kind === "oauth_client" &&
    grant.credentialStatus !== "revoked" &&
    grant.credentialStatus !== null &&
    !expired &&
    !revoked &&
    grant.renewableUntil &&
    Date.parse(grant.renewableUntil) > now.getTime()
      ? grant.renewableUntil
      : null;
  const needsReconnect =
    !renewableUntil &&
    !revoked &&
    !expired &&
    grant.credential.kind === "oauth_client" &&
    (tokenExpired || grant.credentialStatus !== "active");
  const reconnect = !needsReconnect
    ? null
    : grant.credentialStatus === "revoked"
      ? "The token was revoked. "
      : tokenExpired
        ? "The token expired. "
        : "";
  const hasProjects = grant.projectIds.length > 0;
  const library = grant.scopeKind === "entire_library";
  const live =
    !revoked &&
    !expired &&
    !tokenExpired &&
    grant.credentialStatus === "active" &&
    (library || hasProjects) &&
    operations.length > 0;
  const badge = revoked
    ? "Revoked"
    : expired
      ? "Expired"
      : needsReconnect
        ? "Reconnect"
        : tokenExpired
          ? renewableUntil
            ? "Can renew"
            : "Token expired"
          : grant.credentialStatus === "revoked"
            ? "Token revoked"
            : live
              ? "Active"
              : "Inactive";
  const { label } = scopeCopy[grant.scopeKind];
  const scope = library
    ? label
    : hasProjects
      ? label + " · " + grant.projectNames.join(", ")
      : "No Projects shared";
  return {
    live,
    renewableUntil,
    reconnect,
    badge,
    scope,
    rights: live
      ? presets[preset]
      : tokenExpired && renewableUntil
        ? "Token expired"
        : "No access",
    operations: live || renewableUntil ? operations : [],
  };
}

function GrantSummary({ grant }: { readonly grant: Grant }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const permission = Date.parse(grant.expiresAt);
    if (grant.status !== "active" || permission <= now.getTime()) return;
    const next = Math.min(
      permission,
      ...[grant.credentialExpiresAt, grant.renewableUntil]
        .flatMap((value) => (value ? [Date.parse(value)] : []))
        .filter((time) => time > now.getTime()),
    );
    const timer = window.setTimeout(
      () => setNow(new Date()),
      Math.min(2_147_483_647, Math.max(0, next - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [
    grant.status,
    grant.expiresAt,
    grant.credentialExpiresAt,
    grant.renewableUntil,
    now,
  ]);
  const { live, badge, scope, rights, operations, reconnect, renewableUntil } =
    grantSummary(grant, now);
  const pat = grant.credential.kind === "pat";
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium">{grant.label}</span>
        <Badge variant={live ? "evergreen" : "outline"}>{badge}</Badge>
        <span className="text-xs text-muted-foreground">
          {pat ? "Personal access token" : "OAuth"}
        </span>
      </div>
      <p>
        {scope} · {rights}
      </p>
      {renewableUntil ? (
        <p className="text-xs text-muted-foreground">
          The app can renew access until <GrantTime value={renewableUntil} />.
        </p>
      ) : null}
      {reconnect !== null ? (
        <p role="status">
          {reconnect}
          Reconnect from the app to review permissions and restore access.
          Revoke the grant here to end permission.
        </p>
      ) : null}
      <dl className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-3">
        <div>
          <dt>Permission expires</dt>
          <dd>
            <GrantTime value={grant.expiresAt} />
          </dd>
        </div>
        <div>
          <dt>Token expires</dt>
          <dd>
            {grant.credentialExpiresAt ? (
              <GrantTime value={grant.credentialExpiresAt} />
            ) : pat ? (
              "Never"
            ) : (
              "No token"
            )}
          </dd>
        </div>
        <div>
          <dt>Last used</dt>
          <dd>
            {grant.lastUsedAt ? (
              <GrantTime value={grant.lastUsedAt} />
            ) : (
              "Never"
            )}
          </dd>
        </div>
      </dl>
      <GrantActions label={`Inspect ${grant.label}`} operations={operations} />
    </div>
  );
}

function GrantRow({
  grant,
  onChange,
}: {
  readonly grant: Grant;
  readonly onChange: (value: Grant) => void;
}) {
  const { rawToken, ...details } = grant;
  const [showAudit, setShowAudit] = useState(false);
  const [editing, setEditing] = useState<"details" | "access" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function revoke() {
    setRevoking(true);
    setError(null);
    try {
      onChange(await revokeAgentGrant(createApiClient(), grant.id));
      setConfirming(false);
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setRevoking(false);
    }
  }
  return (
    <li className="min-w-0 space-y-3 rounded-material-base bg-background p-3 text-sm [overflow-wrap:anywhere]">
      <GrantSummary grant={grant} />
      {rawToken ? (
        <div className="space-y-2 rounded-material-base border p-3">
          <p role="status">
            Access updated. Copy your new token now. The old token has stopped
            working.
          </p>
          <code className="block break-all text-xs">{rawToken}</code>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={rawToken} label="Copy new token" />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onChange(details)}
            >
              Hide new token
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Audit for ${grant.label}`}
          aria-expanded={showAudit}
          onClick={() => setShowAudit(!showAudit)}
        >
          Audit history
        </Button>
        {grant.status !== "revoked" ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Edit ${grant.label}`}
              aria-expanded={editing === "details"}
              onClick={() =>
                setEditing(editing === "details" ? null : "details")
              }
            >
              Edit
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Edit access for ${grant.label}`}
              aria-expanded={editing === "access"}
              onClick={() => setEditing(editing === "access" ? null : "access")}
            >
              Edit access
            </Button>
            <AlertDialog
              open={confirming}
              onOpenChange={(open) => {
                if (!revoking) setConfirming(open);
              }}
            >
              <AlertDialogTrigger
                size="sm"
                variant="outline"
                aria-label={`Revoke ${grant.label}`}
              >
                Revoke
              </AlertDialogTrigger>
              <AlertDialogBackdrop />
              <AlertDialogContent>
                <AlertDialogTitle className="[overflow-wrap:anywhere]">
                  Revoke {grant.label}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  This app loses access immediately. It can keep a copy of
                  material it already read.
                </AlertDialogDescription>
                {error !== null ? (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                ) : null}
                <div className="flex justify-end gap-2">
                  <AlertDialogClose disabled={revoking}>
                    Cancel
                  </AlertDialogClose>
                  <Button
                    type="button"
                    variant="destructive"
                    data-agent-confirm={`Revoke ${grant.label}`}
                    disabled={revoking}
                    onClick={() => void revoke()}
                  >
                    Revoke grant
                  </Button>
                </div>
              </AlertDialogContent>
            </AlertDialog>
          </>
        ) : null}
      </div>
      {editing === "access" && grant.status !== "revoked" ? (
        <EditAccess
          grant={grant}
          onChange={onChange}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {editing === "details" && grant.status !== "revoked" ? (
        <GrantEdit
          grant={grant}
          onChange={onChange}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {showAudit ? <GrantAudit id={grant.id} /> : null}
    </li>
  );
}

function tokenScopes(token: ApiTokenItem) {
  return token.scopes.flatMap((scope) => {
    const parsed = ApiScopeSchema.safeParse(scope);
    return parsed.success ? [parsed.data] : [];
  });
}

function NewGrant({
  tokens,
  onCreate,
  onClose,
}: {
  readonly tokens: readonly ApiTokenItem[];
  readonly onCreate: (value: Grant) => void;
  readonly onClose: () => void;
}) {
  const [tokenId, setTokenId] = useState(tokens[0]?.id ?? null);
  const [label, setLabel] = useState("");
  const token = tokens.find(({ id }) => id === tokenId);
  const credential = useMemo<GrantCredential | null>(
    () => (token ? { kind: "pat", apiTokenId: token.id } : null),
    [token],
  );
  const scopes = useMemo(() => (token ? tokenScopes(token) : []), [token]);
  if (token === undefined || !credential) {
    return (
      <p className="text-sm text-muted-foreground">
        No unused tokens.{" "}
        <Link className="underline" href="/settings#tokens">
          Create a personal access token
        </Link>{" "}
        or connect with OAuth.
      </p>
    );
  }
  return (
    <div className="space-y-4 rounded-material-base bg-background p-4">
      <Select
        value={tokenId}
        onValueChange={setTokenId}
        items={tokens.map((item) => ({ value: item.id, label: item.name }))}
      >
        <SelectLabel>Personal access token</SelectLabel>
        <SelectTrigger>
          <SelectValue placeholder="Select a token" />
        </SelectTrigger>
        <SelectContent>
          {tokens.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <GrantChoiceForm
        credential={credential}
        credentialScopes={scopes}
        credentialExpiresAt={token.expiresAt}
        label={label}
        onLabelChange={setLabel}
        submitLabel="Create grant"
        onSubmit={async (choice) => {
          onCreate(
            await createAgentGrant(createApiClient(), {
              ...choice,
              credential,
            }),
          );
          onClose();
        }}
        onCancel={onClose}
      />
    </div>
  );
}

function ConnectionSetup() {
  const [feedback, setFeedback] = useState("");
  const address = DEFAULT_API_BASE_URL.replace(/\/$/, "") + "/mcp";
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setFeedback("Address copied.");
    } catch {
      setFeedback("Select the address and copy it manually.");
    }
  }
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-material-base bg-background px-3 py-2">
        <code className="min-w-0 break-all text-xs select-all">{address}</code>
        <Button type="button" size="sm" variant="outline" onClick={copy}>
          <Copy className="size-3.5" aria-hidden="true" />
          Copy address
        </Button>
      </div>
      <p role="status" className="text-xs empty:hidden">
        {feedback}
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>Add a remote MCP server in your app. Paste the address above.</li>
        <li>Choose OAuth. Sign in to Almetia and review access.</li>
      </ol>
      <p className="text-muted-foreground">
        <Link
          className="text-foreground underline underline-offset-4"
          href="https://docs.almetia.com/api-and-mcp#connect-an-assistant"
          target="_blank"
          rel="noopener noreferrer"
        >
          ChatGPT and Claude setup
        </Link>
      </p>
      <p className="text-muted-foreground">
        For a personal access token, create a grant below.
      </p>
    </div>
  );
}

export function AgentGrantsManager() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tokens, setTokens] = useState<ApiTokenItem[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listAgentGrants(createApiClient()).then(
      ({ grants: items }) => {
        if (!cancelled) setGrants(items);
      },
      (cause) => {
        if (!cancelled) setError(readableError(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  async function beginCreate() {
    if (tokens !== null) {
      setTokens(null);
      return;
    }
    if (!grants) return;
    setError(null);
    try {
      const used = new Set(
        grants.flatMap(({ credential }) =>
          credential.kind === "pat" ? [credential.apiTokenId] : [],
        ),
      );
      const result = await listApiTokens(createApiClient());
      const now = Date.now();
      setTokens(
        result.tokens.filter(
          (token) =>
            !used.has(token.id) &&
            token.revokedAt === null &&
            (token.expiresAt === null || Date.parse(token.expiresAt) > now),
        ),
      );
    } catch (cause) {
      setError(readableError(cause));
    }
  }

  return (
    <Card id="agent-grants" className="min-w-0 scroll-mt-20">
      <CardHeader>
        <CardTitle level={2}>Agent Grants</CardTitle>
        <CardDescription>
          Connect an app to your library or a few Projects. Choose what it can
          do.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ConnectionSetup />
        <Button
          type="button"
          variant="outline"
          disabled={grants === null}
          aria-expanded={tokens !== null}
          onClick={beginCreate}
        >
          {tokens !== null ? "Close grant form" : "New grant"}
        </Button>
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {tokens !== null ? (
          <NewGrant
            tokens={tokens}
            onClose={() => setTokens(null)}
            onCreate={(grant) =>
              setGrants((current) => [grant, ...(current ?? [])])
            }
          />
        ) : null}
        {grants === null ? (
          error === null ? (
            <p className="text-sm text-muted-foreground">
              Loading Agent Grants…
            </p>
          ) : null
        ) : grants.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Agent Grants yet.</p>
        ) : (
          <ul className="space-y-2">
            {grants.map((grant) => (
              <GrantRow
                key={grant.id}
                grant={grant}
                onChange={(value) =>
                  setGrants(
                    (rows) =>
                      rows?.map((row) => (row.id === grant.id ? value : row)) ??
                      null,
                  )
                }
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
