"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
} from "@almetia/ui";
import { Check, Copy, KeyRound, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  API_SCOPES,
  type ApiScope,
  type ApiTokenItem,
  buildMcpConfigSnippet,
  createApiClient,
  createApiToken,
  DEFAULT_API_BASE_URL,
  listApiTokens,
  revokeApiToken,
} from "@/lib/api";

const SCOPE_PRESETS: readonly {
  readonly label: string;
  readonly scopes: readonly ApiScope[];
}[] = [
  { label: "Full access", scopes: API_SCOPES },
  {
    label: "Read-only MCP & Brain",
    scopes: [
      "space:read",
      "documents:read",
      "highlights:read",
      "recall:read",
      "brain:read",
    ],
  },
  {
    label: "Capture & Sync",
    scopes: [
      "space:read",
      "documents:read",
      "documents:write",
      "highlights:read",
      "highlights:write",
    ],
  },
];

const EXPIRY_OPTIONS: readonly {
  readonly label: string;
  readonly days: number | null;
}[] = [
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
  { label: "No expiry", days: null },
];

function formatDate(iso: string | null): string {
  if (!iso) return "Never";
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function CopyButton({
  value,
  label,
}: {
  readonly value: string;
  readonly label: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Button type="button" variant="outline" size="sm" onClick={handleCopy}>
      {copied ? (
        <>
          <Check className="size-3.5" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="size-3.5" />
          <span>{label}</span>
        </>
      )}
    </Button>
  );
}

function NewTokenRevealCard({
  name,
  rawToken,
  onDismiss,
}: {
  readonly name: string;
  readonly rawToken: string;
  readonly onDismiss: () => void;
}) {
  const mcpSnippet = buildMcpConfigSnippet(rawToken, DEFAULT_API_BASE_URL);
  const desktopSnippet = `ALMETIA_API_URL=${DEFAULT_API_BASE_URL}\nALMETIA_API_TOKEN=${rawToken}`;

  return (
    <Card className="border-evergreen/40 bg-evergreen/5">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-4 text-evergreen" />
            <span>Token created: {name}</span>
          </CardTitle>
          <CardDescription>
            Copy this secret now. Almetia stores only a SHA-256 hash and never
            shows this token again.
          </CardDescription>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Dismiss token secret"
          onClick={onDismiss}
        >
          <X className="size-4" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5">
          <code className="break-all font-mono text-xs text-foreground">
            {rawToken}
          </code>
          <CopyButton value={rawToken} label="Copy token" />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground">
              MCP client configuration (Claude, Cursor, Windsurf)
            </p>
            <CopyButton value={mcpSnippet} label="Copy MCP JSON" />
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3 font-mono text-xs text-foreground">
            {mcpSnippet}
          </pre>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground">
              Desktop companion environment
            </p>
            <CopyButton value={desktopSnippet} label="Copy env" />
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3 font-mono text-xs text-foreground">
            {desktopSnippet}
          </pre>
        </div>
      </CardContent>
    </Card>
  );
}

function CreateTokenForm({
  busy,
  onCreate,
}: {
  readonly busy: boolean;
  readonly onCreate: (input: {
    readonly name: string;
    readonly scopes: readonly ApiScope[];
    readonly expiresInDays: number | null;
  }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<readonly ApiScope[]>(
    SCOPE_PRESETS[0]?.scopes ?? API_SCOPES,
  );
  const [expiresInDays, setExpiresInDays] = useState<number | null>(90);

  function toggleScope(scope: ApiScope) {
    setScopes((prev) =>
      prev.includes(scope)
        ? prev.filter((item) => item !== scope)
        : [...prev, scope],
    );
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (name.trim().length === 0 || scopes.length === 0) return;
    await onCreate({ name: name.trim(), scopes, expiresInDays });
    setName("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Create Personal Access Token</CardTitle>
        <CardDescription>
          Connect MCP clients, CLI scripts, or the Almetia Desktop companion to{" "}
          <code>{DEFAULT_API_BASE_URL}</code>.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="pat-name"
              className="text-xs font-medium text-foreground"
            >
              Token label
            </label>
            <Input
              id="pat-name"
              required
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder='For example: "Claude Desktop MCP" or "MacBook Companion"'
            />
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-foreground">Scope presets</p>
            <div className="flex flex-wrap gap-2">
              {SCOPE_PRESETS.map((preset) => (
                <Button
                  key={preset.label}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setScopes([...preset.scopes])}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {API_SCOPES.map((scope) => {
                const selected = scopes.includes(scope);
                return (
                  <Button
                    key={scope}
                    type="button"
                    size="sm"
                    variant={selected ? "default" : "ghost"}
                    className="h-7 px-2.5 font-mono text-xs"
                    onClick={() => toggleScope(scope)}
                  >
                    {scope}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-foreground">Expiration</p>
            <div className="flex flex-wrap gap-2">
              {EXPIRY_OPTIONS.map((option) => (
                <Button
                  key={option.label}
                  type="button"
                  size="sm"
                  variant={
                    expiresInDays === option.days ? "default" : "outline"
                  }
                  onClick={() => setExpiresInDays(option.days)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>

          <Button
            type="submit"
            disabled={busy || name.trim().length === 0 || scopes.length === 0}
          >
            {busy ? "Creating..." : "Create token"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function TokenRow({
  token,
  revoking,
  onRevoke,
}: {
  readonly token: ApiTokenItem;
  readonly revoking: boolean;
  readonly onRevoke: (tokenId: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const isRevoked = token.revokedAt !== null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-foreground">{token.name}</p>
          <Badge variant={isRevoked ? "default" : "evergreen"}>
            {isRevoked ? "Revoked" : "Active"}
          </Badge>
        </div>

        {isRevoked ? null : confirming ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={revoking}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={revoking}
              onClick={() => void onRevoke(token.id)}
            >
              {revoking ? "Revoking..." : "Confirm revoke"}
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={revoking}
            onClick={() => setConfirming(true)}
          >
            <Trash2 className="size-3.5" />
            <span>Revoke</span>
          </Button>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {token.scopes.map((scope) => (
          <span
            key={scope}
            className="rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
          >
            {scope}
          </span>
        ))}
      </div>

      <p className="text-xs text-muted-foreground">
        Created {formatDate(token.createdAt)} · Expires{" "}
        {formatDate(token.expiresAt)}
        {token.revokedAt ? ` · Revoked ${formatDate(token.revokedAt)}` : ""}
      </p>
    </div>
  );
}

export function TokensManager() {
  const [tokens, setTokens] = useState<readonly ApiTokenItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [freshToken, setFreshToken] = useState<{
    readonly name: string;
    readonly rawToken: string;
  } | null>(null);

  const loadTokens = useCallback(async () => {
    setError(null);
    try {
      const resp = await listApiTokens(createApiClient());
      setTokens(resp.tokens);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load access tokens",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  async function handleCreate(input: {
    readonly name: string;
    readonly scopes: readonly ApiScope[];
    readonly expiresInDays: number | null;
  }) {
    setBusy(true);
    setError(null);
    try {
      const created = await createApiToken(createApiClient(), input);
      setFreshToken({ name: created.token.name, rawToken: created.rawToken });
      setTokens((prev) => [created.token, ...prev]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create token");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(tokenId: string) {
    setRevokingId(tokenId);
    setError(null);
    try {
      const revoked = await revokeApiToken(createApiClient(), tokenId);
      setTokens((prev) =>
        prev.map((item) =>
          item.id === tokenId
            ? { ...item, revokedAt: revoked.revokedAt }
            : item,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke token");
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div className="space-y-6">
      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      {freshToken ? (
        <NewTokenRevealCard
          name={freshToken.name}
          rawToken={freshToken.rawToken}
          onDismiss={() => setFreshToken(null)}
        />
      ) : null}

      <CreateTokenForm busy={busy} onCreate={handleCreate} />

      <Card>
        <CardHeader>
          <CardTitle>Existing Tokens</CardTitle>
          <CardDescription>
            Revoked tokens stop working immediately on REST, tRPC, and MCP
            endpoints.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p className="text-sm text-muted-foreground">Loading tokens...</p>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No Personal Access Tokens created yet.
            </p>
          ) : (
            <div className="space-y-3">
              {tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  revoking={revokingId === token.id}
                  onRevoke={handleRevoke}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
