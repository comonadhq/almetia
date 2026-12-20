"use client";

import {
  AGENT_FULL_OPERATIONS,
  AGENT_READ_ONLY_OPERATIONS,
  AgentConsentChoiceSchema,
  AgentConsentPreviewSchema,
  AgentGrantExpirySchema,
  type AgentOperation,
  type ApiScope,
  decideConsent,
  type GrantCredential,
  type GrantDecision,
} from "@almetia/schemas";
import { Button, Field, FieldLabel, Input } from "@almetia/ui";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  type AgentGrant,
  createApiClient,
  type GrantPreview,
  type GrantPreviewInput,
  previewAgentGrant,
  type ReviewedGrant,
} from "@/lib/api";
import {
  ActionControl,
  GrantActions,
  presets,
  ProjectPicker,
  ScopeControl,
} from "./agent-grant-controls";

const DAY_MS = 86_400_000;
type Rights = Pick<GrantDecision, "preset" | "operations">;

export function GrantTime({ value }: { readonly value: string }) {
  return (
    <time className="tabular-nums" dateTime={value}>
      {new Date(value).toISOString().replace("T", " ").slice(0, 19)} UTC
    </time>
  );
}

function SharePreviewPanel({
  preview,
  scopeKind,
  credentialExpiresAt,
  retry,
  issue,
}: {
  readonly retry: () => void;
  readonly issue: string | null;
  readonly preview: GrantPreview | null | undefined;
  readonly scopeKind: GrantPreviewInput["scopeKind"];
  readonly credentialExpiresAt: string | null;
}) {
  if (issue) return <p>{issue}</p>;
  if (preview === undefined) return <p>Updating preview…</p>;
  if (preview === null)
    return (
      <>
        <p>Preview unavailable. Your choices are still here.</p>
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          Retry preview
        </Button>
      </>
    );
  if (!preview.operations.length)
    return <p>This credential allows none of the selected actions.</p>;
  const counts = [
    ["Projects", preview.projectCount],
    ["Documents (metadata)", preview.documentCount],
    ["Highlights", preview.highlightCount],
    ["Evergreen Notes", preview.noteCount],
    ["Recall Cards", preview.recallCardCount],
  ] as const;
  return (
    <>
      <p className="font-medium">
        {presets[preview.preset]} ·{" "}
        {scopeKind === "entire_library"
          ? "Entire library"
          : "Selected Projects"}
      </p>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {counts.map(([label, count]) => (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      <p>
        Snapshots {preview.snapshotsShared ? "shared" : "private"} · Document
        source chunks {preview.documentChunksShared ? "shared" : "private"}
      </p>
      <p className="text-xs text-muted-foreground">
        To see source text in search, the app also needs access to Documents or
        Evergreen Notes.
      </p>
      {preview.operations.includes("source:read") ? (
        <p>
          {scopeKind === "selected_projects"
            ? "The app can open media linked to Documents in the selected Projects."
            : "The app can open media linked to Documents in your library."}
        </p>
      ) : null}
      {preview.operations.includes("capture:write") ? (
        <p>
          {scopeKind === "entire_library"
            ? "Without a Project, links go to Inbox. Highlights and Notes stay unfiled."
            : "Each save must go to a selected Project."}
        </p>
      ) : null}
      <div className="text-xs text-muted-foreground">
        <p>
          Permission expires <GrantTime value={preview.expiresAt} />
        </p>
        {credentialExpiresAt ? (
          <p>
            Token expires <GrantTime value={credentialExpiresAt} />
            {Date.parse(credentialExpiresAt) < Date.parse(preview.expiresAt)
              ? ". Access ends then."
              : null}
          </p>
        ) : null}
      </div>
      <GrantActions operations={preview.operations} />
    </>
  );
}

function useGrantPreview(input: GrantPreviewInput | null) {
  const [result, setResult] = useState<{
    readonly input: GrantPreviewInput;
    readonly preview: GrantPreview | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (input === null) return;
    let cancelled = false;
    void previewAgentGrant(createApiClient(), input).then(
      (preview) => {
        if (!cancelled) setResult({ input, preview });
      },
      () => {
        if (!cancelled) setResult({ input, preview: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [input, attempt]);
  function retry() {
    setResult(null);
    setAttempt((value) => value + 1);
  }
  return {
    preview: result?.input === input ? result.preview : undefined,
    retry,
  };
}

interface GrantFormProps {
  readonly credential: GrantCredential;
  readonly credentialScopes?: readonly ApiScope[];
  readonly credentialExpiresAt?: string | null;
  readonly scopes?: AgentOperation[] | undefined;
  readonly existing?: AgentGrant;
  readonly label: string;
  readonly onLabelChange?: (value: string) => void;
  readonly submitLabel: string;
  readonly onSubmit: (choice: ReviewedGrant) => Promise<void>;
  readonly onCancel: () => void;
}

function useGrantRights(
  {
    credential,
    credentialScopes = AGENT_FULL_OPERATIONS,
    credentialExpiresAt,
    scopes,
    existing,
  }: GrantFormProps,
  now: Date,
  scopeKind: GrantPreviewInput["scopeKind"],
) {
  const [selection, setSelection] = useState<{
    readonly credential: GrantCredential;
    readonly rights: Rights;
  } | null>(null);
  const decide = useMemo(() => {
    const requestedScopes =
      credential.kind === "oauth_client" && !existing
        ? scopes
        : AGENT_FULL_OPERATIONS;
    const expiresAt = credentialExpiresAt
      ? new Date(credentialExpiresAt)
      : new Date(now.getTime() + 365 * DAY_MS);
    return (operations: readonly ApiScope[]) =>
      decideConsent({
        scopeKind,
        operations,
        credentialScopes,
        requestedScopes,
        expiresAt,
        now,
        revokedAt: null,
      });
  }, [
    credential,
    credentialScopes,
    credentialExpiresAt,
    existing,
    now,
    scopeKind,
    scopes,
  ]);
  const available = decide(AGENT_FULL_OPERATIONS);
  const value = useMemo(() => {
    if (selection?.credential !== credential)
      return decide(existing?.operations ?? AGENT_READ_ONLY_OPERATIONS);
    return {
      preset: selection.rights.preset,
      operations: decide(selection.rights.operations).operations,
    };
  }, [credential, decide, existing, selection]);
  function onPreset(preset: Rights["preset"]) {
    let operations = value.operations;
    if (preset === "read_only")
      operations = decide(AGENT_READ_ONLY_OPERATIONS).operations;
    if (preset === "full") operations = available.operations;
    setSelection({ credential, rights: { preset, operations } });
  }
  function onChange(operations: readonly AgentOperation[]) {
    setSelection({
      credential,
      rights: { preset: "custom", operations: decide(operations).operations },
    });
  }
  return { scopeKind, value, available, onPreset, onChange };
}

function useGrantExpiry(now: Date, original: string | undefined) {
  const dateAfter = (days: number) =>
    new Date(now.getTime() + days * DAY_MS).toISOString().slice(0, 10);
  const [date, setDate] = useState(
    () => original?.slice(0, 10) ?? dateAfter(90),
  );
  return {
    expiresAt:
      original && date === original.slice(0, 10)
        ? original
        : date + "T00:00:00.000Z",
    field: {
      value: date,
      onValueChange: setDate,
      min: dateAfter(original && Date.parse(original) > now.getTime() ? 0 : 1),
      max: dateAfter(365),
    },
  };
}

function buildGrantDraft(
  scopeKind: GrantPreviewInput["scopeKind"],
  projectIds: readonly string[],
  operations: Rights["operations"],
  expiresAt: string,
  connection: Pick<GrantPreviewInput, "credential" | "scopes" | "replaceId">,
) {
  if (scopeKind === "selected_projects" && projectIds.length === 0)
    return { issue: "Select Projects to preview access." };
  if (operations.length === 0) return { issue: "Choose at least one action." };
  if (!AgentGrantExpirySchema.safeParse(expiresAt).success)
    return { issue: "Choose an expiry in the next 365 days." };
  const selection = AgentConsentPreviewSchema.safeParse({
    scopeKind,
    ...(scopeKind === "selected_projects" ? { projectIds } : {}),
    operations,
  });
  if (!selection.success)
    return { issue: "Select up to 50 different Projects." };
  const input: GrantPreviewInput = {
    ...selection.data,
    expiresAt,
    ...connection,
  };
  return { issue: null, input, selection: selection.data };
}

export function GrantChoiceForm(props: GrantFormProps) {
  const {
    credential,
    credentialExpiresAt = null,
    scopes,
    existing,
    label,
    onLabelChange,
    submitLabel,
    onSubmit,
    onCancel,
  } = props;
  const [now] = useState(() => new Date());
  const { expiresAt, field: expiryField } = useGrantExpiry(
    now,
    existing?.expiresAt,
  );
  const [scopeKind, setScopeKind] = useState<GrantPreviewInput["scopeKind"]>(
    existing?.scopeKind ?? "entire_library",
  );
  const actions = useGrantRights(props, now, scopeKind);
  const { operations } = actions.value;
  const [projectIds, setProjectIds] = useState<string[]>(
    existing?.projectIds ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft = useMemo(
    () =>
      buildGrantDraft(scopeKind, projectIds, operations, expiresAt, {
        credential,
        ...(scopes === undefined ? {} : { scopes }),
        ...(existing ? { replaceId: existing.id } : {}),
      }),
    [
      credential,
      existing,
      expiresAt,
      operations,
      projectIds,
      scopeKind,
      scopes,
    ],
  );
  const { preview, retry } = useGrantPreview(draft.input ?? null);
  const canSubmit =
    !saving &&
    label.trim().length > 0 &&
    preview != null &&
    preview.operations.length > 0;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || draft.issue !== null || !preview) return;
    const choice = AgentConsentChoiceSchema.safeParse({
      ...draft.selection,
      label,
      expiresAt,
    });
    if (!choice.success) {
      setError("Check your label, actions and expiry.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({ ...choice.data, previewKey: preview.previewKey });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save the Agent Grant.",
      );
      retry();
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="min-w-0 space-y-4 text-sm [overflow-wrap:anywhere]"
      onSubmit={handleSubmit}
    >
      <fieldset className="min-w-0 space-y-4" disabled={saving}>
        <ScopeControl value={scopeKind} onChange={setScopeKind} />
        {scopeKind === "selected_projects" ? (
          <ProjectPicker selected={projectIds} onChange={setProjectIds} />
        ) : null}
        <ActionControl {...actions} />
        <p className="text-xs text-muted-foreground">
          Only you can delete content, end practice or manage access.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {onLabelChange ? (
            <Field>
              <FieldLabel>Grant label</FieldLabel>
              <Input
                required
                maxLength={120}
                value={label}
                onValueChange={onLabelChange}
              />
            </Field>
          ) : null}
          <Field>
            <FieldLabel>Expires on (UTC)</FieldLabel>
            <Input type="date" required {...expiryField} />
          </Field>
        </div>
      </fieldset>
      <section
        aria-label="Share Preview"
        className="space-y-2 rounded-material-base border bg-background p-3"
      >
        <h3 className="font-semibold">Share Preview</h3>
        <div aria-live="polite" className="space-y-2">
          <SharePreviewPanel
            issue={draft.issue}
            retry={retry}
            preview={preview}
            scopeKind={scopeKind}
            credentialExpiresAt={credentialExpiresAt}
          />
        </div>
      </section>
      {existing ? (
        <p className="text-sm">
          {credential.kind === "pat"
            ? "Saving replaces your personal access token. Copy the new token into your app to keep using it."
            : "Saving disconnects this app. Reconnect from the app and review the new permissions."}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          className="h-auto min-h-9 max-w-full whitespace-normal"
          type="submit"
          data-agent-confirm={submitLabel}
          disabled={!canSubmit}
        >
          {saving ? "Saving…" : submitLabel}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={saving}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
