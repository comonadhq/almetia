"use client";

import {
  AGENT_FULL_OPERATIONS,
  AGENT_READ_ONLY_OPERATIONS,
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
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  toast,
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
  { label: "Read only", scopes: AGENT_READ_ONLY_OPERATIONS },
  { label: "Full agent access", scopes: AGENT_FULL_OPERATIONS },
  {
    label: "Capture & Sync",
    scopes: [
      "space:read",
      "documents:read",
      "documents:write",
      "highlights:read",
      "highlights:write",
      "projects:read",
      "projects:write",
      "capture:read",
      "capture:write",
    ],
  },
  { label: "All API permissions", scopes: API_SCOPES },
];

const EXPIRY_OPTIONS: readonly {
  readonly id: string;
  readonly label: string;
  readonly days: number | null;
}[] = [
  { id: "30", label: "30 days", days: 30 },
  { id: "90", label: "90 days", days: 90 },
  { id: "365", label: "1 year", days: 365 },
  { id: "none", label: "No expiry", days: null },
];

export function resolveExpiryDays(expiryId: string): number | null {
  const option = EXPIRY_OPTIONS.find((item) => item.id === expiryId);
  return option === undefined ? 90 : option.days;
}

function formatDate(iso: string | null): string {
  if (!iso) return "Never";
  return iso.slice(0, 10);
}

export function CopyButton({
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
      toast.success("Copied to clipboard.");
    } catch {
      setCopied(false);
      toast.error("Could not copy to clipboard.");
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void handleCopy()}
    >
      {copied ? (
        <>
          <Check className="size-3.5" aria-hidden="true" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="size-3.5" aria-hidden="true" />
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
    <Card className="bg-evergreen-surface">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div>
          <CardTitle level={2} className="flex items-center gap-2 text-base">
            <KeyRound className="size-4 text-evergreen" aria-hidden="true" />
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
          size="icon"
          aria-label="Dismiss token secret"
          onClick={onDismiss}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-material-base bg-background px-3 py-2.5">
          <code className="break-all font-mono text-xs text-foreground">
            {rawToken}
          </code>
          <CopyButton value={rawToken} label="Copy token" />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground">
              MCP configuration
            </p>
            <CopyButton value={mcpSnippet} label="Copy MCP JSON" />
          </div>
          <p className="text-xs text-muted-foreground">
            Until you add a grant, this token can use its permissions across
            your library.{" "}
            <a className="underline" href="#agent-grants">
              Choose library or Project access
            </a>{" "}
            before you connect an app.
          </p>
          <pre className="overflow-x-auto rounded-material-base bg-background p-3 font-mono text-xs text-foreground">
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
          <pre className="overflow-x-auto rounded-material-base bg-background p-3 font-mono text-xs text-foreground">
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
    AGENT_READ_ONLY_OPERATIONS,
  );
  const [expiryId, setExpiryId] = useState("90");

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
    await onCreate({
      name: name.trim(),
      scopes,
      expiresInDays: resolveExpiryDays(expiryId),
    });
    setName("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>Create Personal Access Token</CardTitle>
        <CardDescription>
          Connect CLI scripts or the Almetia Desktop companion to{" "}
          <code>{DEFAULT_API_BASE_URL}</code>.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="space-y-4"
        >
          <Field>
            <FieldLabel>Token label</FieldLabel>
            <Input
              required
              maxLength={80}
              value={name}
              onValueChange={setName}
              placeholder="Reading assistant or MacBook Companion"
            />
          </Field>

          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">Scope presets</p>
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
                    aria-pressed={selected}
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

          <Field>
            <FieldLabel>Expiration</FieldLabel>
            <SegmentedControl
              value={expiryId}
              onValueChange={(next) => {
                if (next !== null) {
                  setExpiryId(next);
                }
              }}
              className="flex-wrap h-auto"
            >
              <SegmentedControlIndicator />
              {EXPIRY_OPTIONS.map((option) => (
                <SegmentedControlItem key={option.id} value={option.id}>
                  {option.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </Field>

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
  nowMs,
  revoking,
  onRevoke,
}: {
  readonly token: ApiTokenItem;
  readonly nowMs: number;
  readonly revoking: boolean;
  readonly onRevoke: (tokenId: string) => Promise<void>;
}) {
  const isRevoked = token.revokedAt !== null;
  const expiresAtMs =
    token.expiresAt !== null ? Date.parse(token.expiresAt) : Number.NaN;
  const isExpired =
    !isRevoked && Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
  const statusLabel = isRevoked ? "Revoked" : isExpired ? "Expired" : "Active";
  const statusVariant = isRevoked || isExpired ? "default" : "evergreen";

  return (
    <div className="flex flex-col gap-2 rounded-material-base bg-background px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-foreground">{token.name}</p>
          <Badge variant={statusVariant}>{statusLabel}</Badge>
        </div>

        {isRevoked ? null : (
          <AlertDialog>
            <AlertDialogTrigger variant="ghost" size="sm" disabled={revoking}>
              <Trash2 className="size-3.5" aria-hidden="true" />
              <span>Revoke</span>
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Revoke {token.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                Clients using this token will lose access immediately on REST,
                tRPC, and MCP endpoints.
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
                <AlertDialogClose
                  variant="destructive"
                  value="confirm"
                  data-agent-confirm={`Revokes access token ${token.name} immediately`}
                  disabled={revoking}
                  onClick={() => void onRevoke(token.id)}
                >
                  {revoking ? "Revoking..." : "Revoke permanently"}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {token.scopes.map((scope) => (
          <Badge
            key={scope}
            variant="default"
            className="font-mono text-[11px]"
          >
            {scope}
          </Badge>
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
  const [renderedAtMs] = useState(() => Date.now());
  const [tokens, setTokens] = useState<readonly ApiTokenItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [freshToken, setFreshToken] = useState<{
    readonly name: string;
    readonly rawToken: string;
  } | null>(null);

  const loadTokens = useCallback(async () => {
    try {
      const resp = await listApiTokens(createApiClient());
      setTokens(resp.tokens);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to load access tokens.",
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
    try {
      const created = await createApiToken(createApiClient(), input);
      setFreshToken({ name: created.token.name, rawToken: created.rawToken });
      setTokens((prev) => [created.token, ...prev]);
      toast.success(`Token "${created.token.name}" created.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to create token.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(tokenId: string) {
    setRevokingId(tokenId);
    try {
      const revoked = await revokeApiToken(createApiClient(), tokenId);
      setTokens((prev) =>
        prev.map((item) =>
          item.id === tokenId
            ? { ...item, revokedAt: revoked.revokedAt }
            : item,
        ),
      );
      toast.success("Access token revoked.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to revoke token.",
      );
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div id="tokens" className="scroll-mt-20 space-y-6">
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
          <CardTitle level={2}>Existing Tokens</CardTitle>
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
                  nowMs={renderedAtMs}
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
