"use client";

import { type ApiScope, closeGrantOperations } from "@almetia/schemas";
import {
  Button,
  Field,
  FieldLabel,
  Input,
  Toggle,
  ToggleGroup,
} from "@almetia/ui";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { createApiClient, previewAgentGrant } from "@/lib/api";

const DAY_MS = 86_400_000;
const OPERATIONS = {
  "projects:read": "Read Projects",
  "documents:read": "Read Document metadata",
  "highlights:read": "Read Highlights",
  "brain:read": "Read Evergreen Notes",
  "recall:read": "Read Recall Cards",
  "capture:read": "Read Capture Events",
  "projects:write": "Change Project Membership",
  "highlights:write": "Edit Highlight notes, colors and favorites",
  "brain:write": "Edit Evergreen Notes",
  "source:read": "Read Snapshots and source text",
} satisfies Partial<Record<ApiScope, string>>;

type SelectableOperation = keyof typeof OPERATIONS;
const availableOperations = Object.keys(OPERATIONS) as SelectableOperation[];

export type GrantChoice = {
  readonly projectIds: string[];
  readonly operations: ApiScope[];
  readonly label: string;
  readonly expiresAt: string;
};

interface SharePreview {
  readonly projectCount: number;
  readonly documentCount: number;
  readonly highlightCount: number;
  readonly noteCount: number;
  readonly recallCardCount: number;
  readonly snapshotsShared: boolean;
  readonly documentChunksShared: boolean;
}

function SharePreviewPanel({ preview }: { readonly preview: SharePreview }) {
  const counts = [
    ["Projects", preview.projectCount],
    ["Documents (metadata)", preview.documentCount],
    ["Highlights", preview.highlightCount],
    ["Evergreen Notes", preview.noteCount],
    ["Recall Cards", preview.recallCardCount],
  ] as const;
  return (
    <>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {counts.map(([label, count]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      <p>
        Snapshots {preview.snapshotsShared ? "shared" : "private"} · Document
        source chunks {preview.documentChunksShared ? "shared" : "private"}
      </p>
      <p className="text-muted-foreground">
        Library search returns Document source text only when Read Snapshots and
        source text is on with Read Document metadata or Read Evergreen Notes.
      </p>
    </>
  );
}

export function GrantChoiceForm({
  projects,
  allowedOperations,
  initialLabel,
  submitLabel,
  onSubmit,
  footer,
}: {
  readonly projects: readonly { readonly id: string; readonly name: string }[];
  readonly allowedOperations: readonly ApiScope[];
  readonly initialLabel: string;
  readonly submitLabel: string;
  readonly onSubmit: (choice: GrantChoice) => Promise<void>;
  readonly footer?: ReactNode;
}) {
  const [label, setLabel] = useState(initialLabel);
  const [{ defaultExpiry, minExpiry, maxExpiry }] = useState(() => {
    const now = Date.now();
    return {
      defaultExpiry: new Date(now + 90 * DAY_MS).toISOString().slice(0, 10),
      minExpiry: new Date(now + DAY_MS).toISOString().slice(0, 10),
      maxExpiry: new Date(now + 365 * DAY_MS).toISOString().slice(0, 10),
    };
  });
  const [expiry, setExpiry] = useState(defaultExpiry);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const allowedSet = new Set(allowedOperations);
  const options = availableOperations.filter((operation) =>
    closeGrantOperations([operation]).every((required) =>
      allowedSet.has(required),
    ),
  );
  const optionsSet = new Set<ApiScope>(options);
  const [toggled, setToggled] = useState<ApiScope[]>(() =>
    options.filter(
      (operation) => operation.endsWith(":read") && operation !== "source:read",
    ),
  );
  const operations = toggled.filter((value) => optionsSet.has(value));
  const selection = JSON.stringify({ projectIds, operations });
  const [preview, setPreview] = useState<{
    selection: string;
    data: SharePreview | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const input = JSON.parse(selection) as Pick<
        GrantChoice,
        "projectIds" | "operations"
      >;
      void previewAgentGrant(createApiClient(), input).then(
        (data) => {
          if (!cancelled) setPreview({ selection, data });
        },
        () => {
          if (!cancelled) setPreview({ selection, data: null });
        },
      );
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selection]);

  const currentPreview = preview?.selection === selection ? preview : null;
  const canSubmit =
    !saving &&
    currentPreview?.data != null &&
    label.trim().length > 0 &&
    projectIds.length > 0 &&
    operations.length > 0 &&
    expiry.length > 0;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        label,
        projectIds,
        operations,
        expiresAt: new Date(`${expiry}T00:00:00.000Z`).toISOString(),
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save the Agent Grant.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
      <div className="grid gap-4 sm:grid-cols-2">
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
          <Input
            type="date"
            required
            value={expiry}
            onValueChange={setExpiry}
            min={minExpiry}
            max={maxExpiry}
          />
        </Field>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Projects to share</legend>
        {projects.length > 0 ? (
          <ToggleGroup
            multiple
            aria-label="Projects to share"
            className="flex flex-wrap"
            value={projectIds}
            onValueChange={(value) => setProjectIds([...value])}
          >
            {projects.map((project) => (
              <Toggle key={project.id} value={project.id}>
                {project.name}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : (
          <p className="text-sm text-muted-foreground">
            Create a Project before sharing access.
          </p>
        )}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Operations</legend>
        {options.length > 0 ? (
          <ToggleGroup
            multiple
            aria-label="Agent Grant operations"
            className="flex flex-wrap"
            value={operations}
            onValueChange={(value) => setToggled([...value])}
          >
            {options.map((operation) => (
              <Toggle key={operation} value={operation}>
                {OPERATIONS[operation]}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : (
          <p className="text-sm text-muted-foreground">
            This credential cannot use the available operations.
          </p>
        )}
      </fieldset>
      <section
        aria-label="Share Preview"
        className="space-y-2 rounded-material-base border p-3 text-sm"
      >
        <h3 className="font-semibold">Share Preview</h3>
        <div aria-live="polite" className="space-y-2">
          {projectIds.length === 0 ? (
            <p>Select Projects to preview access.</p>
          ) : currentPreview === null ? (
            <p>Updating preview…</p>
          ) : currentPreview.data === null ? (
            <p>Preview unavailable. Change a selection to retry.</p>
          ) : (
            <SharePreviewPanel preview={currentPreview.data} />
          )}
        </div>
      </section>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!canSubmit}>
          {saving ? "Saving…" : submitLabel}
        </Button>
        {footer}
      </div>
    </form>
  );
}
