"use client";

import {
  AGENT_ACTIONS,
  type AgentConsentPreview,
  type AgentOperation,
  type ApiScope,
  closeGrantOperations,
  type GrantDecision,
  hasAgentActionTarget,
} from "@almetia/schemas";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  Field,
  FieldLabel,
  Input,
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Toggle,
  ToggleGroup,
} from "@almetia/ui";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { createApiClient, listProjects, type ProjectSummary } from "@/lib/api";

export const presets = {
  read_only: "Read only",
  full: "Full access",
  custom: "Custom",
} satisfies Record<GrantDecision["preset"], string>;

export function GrantActions({
  operations,
  label,
}: {
  readonly operations: readonly ApiScope[];
  readonly label?: string;
}) {
  const allowedActions = new Set(operations);
  return (
    <Collapsible>
      <CollapsibleTrigger
        className="group w-fit gap-1 py-1 motion-reduce:transition-none"
        aria-label={label}
      >
        {label ? "Inspect" : "Allowed and excluded actions"}
        <ChevronDown
          aria-hidden="true"
          className="size-4 group-data-open:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel className="grid gap-3 pt-2 sm:grid-cols-2">
        {[true, false].map((allowed) => (
          <div key={String(allowed)}>
            <p className="font-medium">{allowed ? "Allowed" : "Excluded"}</p>
            <ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-muted-foreground">
              {allowed && allowedActions.size === 0 ? <li>None</li> : null}
              {AGENT_ACTIONS.filter(
                (action) => allowedActions.has(action.operation) === allowed,
              ).map((action) => (
                <li key={action.operation}>{action.description}</li>
              ))}
              {!allowed ? (
                <li>Delete content, end practice or manage access.</li>
              ) : null}
            </ul>
          </div>
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

const optionStyle =
  "group h-auto min-h-9 w-full justify-start gap-2 py-2 text-left text-sm font-normal whitespace-normal [overflow-wrap:anywhere] motion-reduce:transition-none";
const segmentStyle =
  "h-auto min-h-9 min-w-0 flex-1 px-1 py-1 text-center whitespace-normal motion-reduce:transition-none";

function Mark() {
  return (
    <span
      aria-hidden="true"
      className="grid size-4 shrink-0 place-items-center rounded border border-muted-foreground group-data-pressed:border-foreground group-data-pressed:bg-foreground group-data-pressed:text-background"
    >
      <Check className="size-3 opacity-0 group-data-pressed:opacity-100" />
    </span>
  );
}

type Project = Pick<ProjectSummary, "id" | "name">;

export function ProjectPicker({
  selected,
  onChange,
}: {
  readonly selected: string[];
  readonly onChange: (ids: string[]) => void;
}) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [query, setQuery] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const client = createApiClient();
      const results = new Map<string, Project>();
      let offset = 0;
      while (!cancelled) {
        const page = await listProjects(client, {
          limit: 100,
          offset,
        });
        if (cancelled) return;
        for (const { id, name } of page.projects) results.set(id, { id, name });
        if (page.nextOffset == null) break;
        if (page.nextOffset <= offset)
          throw new Error("Project listing did not advance.");
        offset = page.nextOffset;
      }
      setProjects([...results.values()]);
    }
    void load().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed)
    return (
      <p role="alert">
        Could not load Projects. Select this option again to retry.
      </p>
    );
  if (projects === null) return <p role="status">Loading Projects…</p>;
  if (projects.length === 0)
    return (
      <p>
        You have no Projects. Choose Entire library or create a Project first.
      </p>
    );
  const filter = query.trim().toLocaleLowerCase();
  const matches = projects.filter((project) =>
    project.name.toLocaleLowerCase().includes(filter),
  );
  const selectedIds = new Set(selected);
  const chosen = projects.filter((project) => selectedIds.has(project.id));

  return (
    <div className="space-y-2 rounded-material-base bg-gray-alpha-100 p-2">
      <Field>
        <FieldLabel className="sr-only">Search Projects</FieldLabel>
        <Input
          type="search"
          placeholder="Search Projects"
          value={query}
          onValueChange={setQuery}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      </Field>
      <p className="px-1 text-xs text-muted-foreground" aria-live="polite">
        {selected.length} of 50 selected
        {chosen.length > 0
          ? " · " + chosen.map((project) => project.name).join(", ")
          : null}
      </p>
      {matches.length === 0 ? (
        <p className="p-2">No matching Projects.</p>
      ) : (
        <ToggleGroup
          multiple
          orientation="vertical"
          aria-label="Projects to share"
          className="flex max-h-52 w-full items-stretch gap-0 overflow-y-auto bg-transparent p-1"
          value={selected}
          onValueChange={(ids) => onChange([...ids].sort())}
        >
          {matches.map((project) => (
            <Toggle
              key={project.id}
              value={project.id}
              disabled={selectedIds.size >= 50 && !selectedIds.has(project.id)}
              className={optionStyle}
            >
              <Mark />
              {project.name}
            </Toggle>
          ))}
        </ToggleGroup>
      )}
    </div>
  );
}

export const scopeCopy = {
  entire_library: {
    label: "Entire library",
    description: "Includes Inbox, Archive, unfiled material and future saves.",
    media: "The app can open media linked to Documents in your library.",
    capture:
      "Without a Project, links go to Inbox. Highlights and Notes stay unfiled.",
  },
  selected_projects: {
    label: "Selected Projects",
    description: "Only these Projects and their contents.",
    media:
      "The app can open media linked to Documents in the selected Projects.",
    capture: "Each save must go to a selected Project.",
  },
} satisfies Record<
  AgentConsentPreview["scopeKind"],
  Record<"label" | "description" | "media" | "capture", string>
>;

export function ScopeControl({
  value,
  onChange,
}: {
  readonly value: AgentConsentPreview["scopeKind"];
  readonly onChange: (kind: AgentConsentPreview["scopeKind"]) => void;
}) {
  return (
    <Field>
      <FieldLabel>What can this app see?</FieldLabel>
      <SegmentedControl
        className="flex h-auto w-full"
        value={value}
        onValueChange={(kind) => {
          if (kind === "entire_library" || kind === "selected_projects")
            onChange(kind);
        }}
      >
        <SegmentedControlIndicator className="motion-reduce:transition-none" />
        <SegmentedControlItem className={segmentStyle} value="entire_library">
          {scopeCopy.entire_library.label}
        </SegmentedControlItem>
        <SegmentedControlItem
          className={segmentStyle}
          value="selected_projects"
        >
          {scopeCopy.selected_projects.label}
        </SegmentedControlItem>
      </SegmentedControl>
      <p className="text-sm text-muted-foreground">
        {scopeCopy[value].description}
      </p>
    </Field>
  );
}

const requiredOperations = new Map(
  AGENT_ACTIONS.map(({ operation }) => [
    operation,
    new Set(closeGrantOperations([operation])),
  ]),
);

const groupLabels = {
  search: "Search and citations",
  source: "Source text and media",
  capture: "Saving",
  edit: "Editing",
  membership: "Project membership",
  archive: "Archive",
  practice: "Practice",
} satisfies Record<(typeof AGENT_ACTIONS)[number]["group"], string>;

export function ActionControl({
  scopeKind,
  value,
  available,
  onPreset,
  onChange,
}: {
  readonly scopeKind: AgentConsentPreview["scopeKind"];
  readonly value: Pick<GrantDecision, "preset" | "operations">;
  readonly available: GrantDecision;
  readonly onPreset: (preset: GrantDecision["preset"]) => void;
  readonly onChange: (operations: readonly AgentOperation[]) => void;
}) {
  const { preset, operations } = value;
  const supported = new Set(available.operations);
  const checked = new Set(operations);
  const options = AGENT_ACTIONS.filter((action) =>
    supported.has(action.operation),
  );
  function toggle(operation: AgentOperation, pressed: boolean) {
    onChange(
      pressed
        ? [...operations, operation]
        : operations.filter(
            (other) => !requiredOperations.get(other)?.has(operation),
          ),
    );
  }
  if (options.length === 0)
    return <p role="alert">This app has no supported actions.</p>;

  return (
    <div className="space-y-2">
      <Field>
        <FieldLabel>What can this app do?</FieldLabel>
        <SegmentedControl
          className="flex h-auto w-full"
          value={preset}
          onValueChange={(choice) => {
            if (
              choice === "read_only" ||
              choice === "full" ||
              choice === "custom"
            )
              onPreset(choice);
          }}
        >
          <SegmentedControlIndicator className="motion-reduce:transition-none" />
          {options.some((action) => action.group === "search") ? (
            <SegmentedControlItem className={segmentStyle} value="read_only">
              {presets.read_only}
            </SegmentedControlItem>
          ) : null}
          {available.preset === "full" ? (
            <SegmentedControlItem className={segmentStyle} value="full">
              {presets.full}
            </SegmentedControlItem>
          ) : null}
          <SegmentedControlItem className={segmentStyle} value="custom">
            {presets.custom}
          </SegmentedControlItem>
        </SegmentedControl>
      </Field>
      {preset === "custom" ? (
        <div className="grid gap-3 rounded-material-base bg-gray-alpha-100 p-2">
          {[...new Set(options.map((action) => action.group))].map((group) => (
            <fieldset key={group} className="min-w-0">
              <legend className="px-2 text-xs font-medium text-muted-foreground">
                {groupLabels[group]}
              </legend>
              {options
                .filter((action) => action.group === group)
                .map(({ operation, description }) => (
                  <Toggle
                    key={operation}
                    className={optionStyle}
                    pressed={checked.has(operation)}
                    disabled={
                      !hasAgentActionTarget(operation, operations, scopeKind)
                    }
                    onPressedChange={(pressed) => toggle(operation, pressed)}
                  >
                    <Mark />
                    {description}
                  </Toggle>
                ))}
            </fieldset>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {preset === "full"
            ? "Read sources, save, edit, organise, archive and record answers."
            : "Find and cite my saved material."}
        </p>
      )}
    </div>
  );
}
