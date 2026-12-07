"use client";

import { ApiScopeSchema } from "@almetia/schemas";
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
import { useEffect, useState } from "react";
import {
  type ApiTokenItem,
  createAgentGrant,
  createApiClient,
  DEFAULT_API_BASE_URL,
  listAgentGrantEvents,
  listAgentGrants,
  listApiTokens,
  listProjects,
  revokeAgentGrant,
  updateAgentGrant,
} from "@/lib/api";
import { type GrantChoice, GrantChoiceForm } from "./agent-grant-form";

type Grant = Awaited<ReturnType<typeof listAgentGrants>>["grants"][number];
type GrantEvents = Awaited<ReturnType<typeof listAgentGrantEvents>>["events"];
type FormOptions = {
  readonly tokens: ApiTokenItem[];
  readonly projects: Awaited<ReturnType<typeof listProjects>>["projects"];
};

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
              <span>
                {event.kind === "call"
                  ? `${event.door} · ${event.outcome}`
                  : `${event.operation} · ${event.tableName} · ${event.rowId}`}
              </span>
              <time
                className="text-muted-foreground"
                dateTime={event.occurredAt}
              >
                {event.occurredAt.replace("T", " ").slice(0, 19)} UTC
              </time>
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
  const [date, setDate] = useState(grant.expiresAt.slice(0, 10));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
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
    <form
      className="space-y-3 border-t pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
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
      </Field>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          Save changes
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onClose}>
          Cancel edit
        </Button>
      </div>
    </form>
  );
}

function GrantRow({
  grant,
  onChange,
}: {
  readonly grant: Grant;
  readonly onChange: (value: Grant) => void;
}) {
  const [showAudit, setShowAudit] = useState(false);
  const [editing, setEditing] = useState(false);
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
    <li className="space-y-3 rounded-material-base border p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium">{grant.label}</span>
        <Badge variant="outline" className="capitalize">
          {grant.status === "revoked" ? "Revoked" : grant.status}
        </Badge>
        <span className="text-sm text-muted-foreground">
          {grant.credential.kind === "pat" ? "Personal access token" : "OAuth"}{" "}
          · {grant.projectIds.length} Projects · Expires{" "}
          {grant.expiresAt.slice(0, 10)}
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        {grant.operations.join(", ")}
      </p>
      <div className="flex flex-wrap gap-2">
        <ToggleAudit
          label={grant.label}
          active={showAudit}
          toggle={() => setShowAudit(!showAudit)}
        />
        {grant.status !== "revoked" ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Edit ${grant.label}`}
              aria-expanded={editing}
              onClick={() => setEditing(!editing)}
            >
              Edit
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
                <AlertDialogTitle>Revoke {grant.label}?</AlertDialogTitle>
                <AlertDialogDescription>
                  The credential loses access through this Agent Grant
                  immediately.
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
      {editing && grant.status !== "revoked" ? (
        <GrantEdit
          grant={grant}
          onChange={onChange}
          onClose={() => setEditing(false)}
        />
      ) : null}
      {showAudit ? <GrantAudit id={grant.id} /> : null}
    </li>
  );
}

function ToggleAudit({
  label,
  active,
  toggle,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly toggle: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      aria-label={`Audit for ${label}`}
      aria-expanded={active}
      onClick={toggle}
    >
      Audit history
    </Button>
  );
}

function NewGrant({
  options,
  onCreate,
  onClose,
}: {
  readonly options: FormOptions;
  readonly onCreate: (value: Grant) => void;
  readonly onClose: () => void;
}) {
  const [tokenId, setTokenId] = useState(options.tokens[0]?.id ?? null);
  const token = options.tokens.find(({ id }) => id === tokenId);
  async function create(choice: GrantChoice, apiTokenId: string) {
    onCreate(
      await createAgentGrant(createApiClient(), {
        ...choice,
        credential: { kind: "pat", apiTokenId },
      }),
    );
    onClose();
  }
  return (
    <div className="space-y-4 rounded-material-base border p-4">
      <Select value={tokenId} onValueChange={(id) => setTokenId(id)}>
        <SelectLabel>Personal access token</SelectLabel>
        <SelectTrigger>
          <SelectValue placeholder="Select a token" />
        </SelectTrigger>
        <SelectContent>
          {options.tokens.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {token === undefined ? (
        <p className="text-sm text-muted-foreground">
          Create a personal access token in Settings before adding a grant.
        </p>
      ) : (
        <GrantChoiceForm
          key={token.id}
          allowedOperations={token.scopes.flatMap((scope) => {
            const parsed = ApiScopeSchema.safeParse(scope);
            return parsed.success ? [parsed.data] : [];
          })}
          projects={options.projects}
          initialLabel=""
          submitLabel="Create grant"
          onSubmit={(choice) => create(choice, token.id)}
        />
      )}
    </div>
  );
}

export function AgentGrantsManager() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(false);
  const [options, setOptions] = useState<FormOptions | null>(null);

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
    if (creating) {
      setCreating(false);
      return;
    }
    setLoading(true);
    setError(null);
    const client = createApiClient();
    try {
      const [tokens, projects] = await Promise.all([
        listApiTokens(client),
        listProjects(client, { limit: 100 }),
      ]);
      setOptions({
        projects: projects.projects,
        tokens: tokens.tokens.filter(
          (token) =>
            token.revokedAt === null &&
            (token.expiresAt === null ||
              Date.parse(token.expiresAt) > Date.now()),
        ),
      });
      setCreating(true);
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card id="agent-grants" className="scroll-mt-20">
      <CardHeader>
        <CardTitle level={2}>Agent Grants</CardTitle>
        <CardDescription>
          Share selected Projects with an external agent. For MCP, connect to{" "}
          <code className="break-all">{DEFAULT_API_BASE_URL}/mcp</code> and sign
          in with OAuth, or add a grant to a personal access token.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button
          type="button"
          variant="outline"
          disabled={loading}
          aria-expanded={creating}
          onClick={() => void beginCreate()}
        >
          {loading ? "Loading…" : creating ? "Close grant form" : "New grant"}
        </Button>
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {creating && options !== null ? (
          <NewGrant
            options={options}
            onClose={() => setCreating(false)}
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
                      rows?.map((row) => (row.id === value.id ? value : row)) ??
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
