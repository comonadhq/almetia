"use client";

import {
  Badge,
  Button,
  Card,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "@almetia/ui";
import {
  BookOpen,
  Brain,
  Check,
  Inbox,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import {
  nextScheduleForRating,
  parseClozeTemplate,
  RECALL_RATINGS,
  type RecallRating,
  SAMPLE_CLOZE_PROMPT,
  WORKFLOW_STAGES,
  type WorkflowStageId,
} from "@/lib/site";

function TriagePreview() {
  const [promoted, setPromoted] = useState(false);

  return (
    <div className="grid gap-4 md:grid-cols-[1.25fr_0.95fr]">
      <div className="space-y-3">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="font-mono uppercase tracking-wider">
            Reading Inbox · 3 items
          </span>
          <Badge variant="outline">reading_status</Badge>
        </div>

        <div className="rounded-material-medium border border-border bg-background p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-serif text-lg font-medium text-foreground">
                How Spaced Repetition Turns Reading Into Permanent Memory
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                michaelnielsen.org · 14 min read · Cached offline
              </p>
            </div>
            <Badge variant={promoted ? "evergreen" : "primary"}>
              {promoted ? "Evergreen" : "Inbox"}
            </Badge>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={promoted ? "evergreen" : "default"}
              onClick={() => setPromoted((current) => !current)}
            >
              {promoted ? (
                <>
                  <Check className="size-3.5" aria-hidden="true" />
                  <span>Promoted to Second Brain</span>
                </>
              ) : (
                "Promote to Evergreen"
              )}
            </Button>
            <Badge variant="default">Later</Badge>
            <Badge variant="default">Archive</Badge>
          </div>
        </div>

        <div className="rounded-material-medium border border-border bg-background-subtle p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              The Art of Doing Science and Engineering · Kindle Clippings
            </p>
            <Badge variant="highlight">42 highlights</Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Synced from Kindle USB · Deduplicated by passage hash
          </p>
        </div>
      </div>

      <div className="flex flex-col justify-between rounded-material-medium border border-border bg-background-subtle p-4">
        <div>
          <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Why two axes matter
          </p>
          <p className="mt-2 text-sm leading-relaxed text-foreground">
            Archiving an essay clears your reading queue without adding noise to
            retrieval. Only documents you explicitly mark{" "}
            <span className="font-mono text-xs text-evergreen">evergreen</span>{" "}
            enter your Second Brain by default.
          </p>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 border-t border-border pt-3 text-xs">
          <div>
            <span className="text-muted-foreground">Reading axis</span>
            <p className="mt-0.5 font-mono text-foreground">
              inbox → later → archived
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">Brain axis</span>
            <p className="mt-0.5 font-mono text-evergreen">
              none → reference → evergreen
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function ReaderPreview() {
  const [upgraded, setUpgraded] = useState(false);

  return (
    <div className="grid gap-5 md:grid-cols-[1.35fr_0.85fr]">
      <article className="rounded-material-medium border border-border bg-background p-5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Clean Reader · Defuddle extraction</span>
          <Badge variant="highlight">1 Highlight</Badge>
        </div>
        <h4 className="mt-3 font-serif text-xl font-medium text-foreground">
          Notes on Evergreen Knowledge Systems
        </h4>
        <p className="mt-3 font-serif text-[15px] leading-7 text-foreground">
          Most read-it-later tools treat every saved link as an equal entry in
          search. Over time,{" "}
          <mark className="rounded-sm bg-highlight px-1 py-0.5 text-highlight-foreground">
            unverified bookmarks drown out the passages you actually studied and
            annotated
          </mark>
          . A durable archive separates transient capture from deliberate
          synthesis.
        </p>
      </article>

      <div className="flex flex-col justify-between rounded-material-medium border border-border bg-background-subtle p-4">
        <div>
          <div className="flex items-center justify-between">
            <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
              Margin Note
            </span>
            <Badge variant={upgraded ? "evergreen" : "outline"}>
              {upgraded ? "Active Card · 90%" : "Passive · 82%"}
            </Badge>
          </div>
          <p className="mt-2.5 text-sm leading-relaxed text-foreground">
            Keep capture frictionless, then promote only tested ideas into
            active recall cards and Evergreen search.
          </p>
        </div>
        <div className="mt-4 border-t border-border pt-3">
          <Button
            type="button"
            size="sm"
            variant={upgraded ? "evergreen" : "default"}
            className="w-full"
            onClick={() => setUpgraded((current) => !current)}
          >
            <Sparkles className="size-3.5" aria-hidden="true" />
            <span>
              {upgraded
                ? "Upgraded to Active Cloze Card"
                : "Upgrade to Active Recall Card"}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}

const CLOZE_SEGMENTS = parseClozeTemplate(SAMPLE_CLOZE_PROMPT);

function RecallPreview() {
  const [revealed, setRevealed] = useState(false);
  const [rating, setRating] = useState<RecallRating | null>(null);
  const scheduled = rating ? nextScheduleForRating(rating) : null;

  return (
    <div className="rounded-material-medium border border-border bg-background p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant="evergreen">Active FSRS · 0.90 retention</Badge>
          <span className="font-mono text-xs text-muted-foreground">
            Card 1 of 8 · Cloze
          </span>
        </div>
        {scheduled ? (
          <Badge variant="primary">
            Next due: {scheduled.nextInterval} ({scheduled.stabilityDelta})
          </Badge>
        ) : null}
      </div>

      <p className="mt-5 font-serif text-xl leading-relaxed text-foreground">
        {CLOZE_SEGMENTS.map((segment, index) => {
          if (segment.kind === "text") {
            return <span key={`text-${index}`}>{segment.value}</span>;
          }
          return revealed ? (
            <span
              key={`cloze-${segment.index}`}
              className="mx-0.5 rounded-material-small bg-evergreen-surface px-2 py-0.5 font-mono text-base font-medium text-evergreen"
            >
              {segment.answer}
            </span>
          ) : (
            <span
              key={`cloze-${segment.index}`}
              className="mx-0.5 inline-block rounded-material-small border border-dashed border-input bg-accent-surface px-3 py-0.5 font-mono text-base text-accent"
            >
              [...]
            </span>
          );
        })}
      </p>

      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-border pt-4">
        {revealed ? (
          <>
            {RECALL_RATINGS.map((option) => (
              <Button
                key={option.rating}
                type="button"
                size="sm"
                variant={rating === option.rating ? "evergreen" : "outline"}
                onClick={() => setRating(option.rating)}
              >
                <span>{option.label}</span>
                <span className="font-mono text-[11px] opacity-75">
                  {option.nextInterval}
                </span>
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setRevealed(false);
                setRating(null);
              }}
            >
              Reset
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" onClick={() => setRevealed(true)}>
            Reveal Cloze Answer
          </Button>
        )}
      </div>
    </div>
  );
}

function BrainPreview() {
  return (
    <div className="grid gap-4 md:grid-cols-[1.2fr_0.9fr]">
      <div className="space-y-3 rounded-material-medium border border-border bg-background p-4">
        <div className="flex items-center gap-2 rounded-material-base border border-border bg-background-subtle px-3 py-2 text-sm text-foreground">
          <Search className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono text-xs">
            fsrs retention passive vs active
          </span>
          <Badge variant="evergreen" className="ml-auto">
            evergreen only
          </Badge>
        </div>

        <div className="space-y-2">
          <div className="rounded-material-base border border-border bg-card p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">
                Dual-track FSRS memory policy
              </span>
              <span className="font-mono text-evergreen">RRF 0.94</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Passive highlights surface serendipitously at 0.82 desired
              retention; promoted cloze cards schedule at 0.90.
            </p>
          </div>
          <div className="rounded-material-base border border-border bg-card p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">
                Kindle Highlight · Augmenting Long-Term Memory
              </span>
              <span className="font-mono text-evergreen">RRF 0.88</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Hybrid Postgres FTS + pgvector cosine ranking with per-document
              MMR diversity cap.
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-col justify-between rounded-material-medium border border-border bg-background-subtle p-4 font-mono text-xs">
        <div>
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Terminal className="size-3.5" aria-hidden="true" />
            <span>MCP · Streamable HTTP</span>
          </div>
          <pre className="mt-3 overflow-x-auto leading-relaxed text-foreground">
            {`POST https://api.almetia.com/mcp
tool: brain_search
args: {
  "query": "fsrs retention",
  "brainScope": "evergreen"
}`}
          </pre>
        </div>
        <p className="mt-3 border-t border-border pt-2.5 font-sans text-xs text-muted-foreground">
          Same schema powers Web, Desktop, Mobile, REST `/v1`, and MCP tools.
        </p>
      </div>
    </div>
  );
}

function StageContent({ stage }: { readonly stage: WorkflowStageId }) {
  switch (stage) {
    case "triage":
      return <TriagePreview />;
    case "reader":
      return <ReaderPreview />;
    case "recall":
      return <RecallPreview />;
    case "brain":
      return <BrainPreview />;
    default: {
      const exhaustive: never = stage;
      throw new Error(`Unhandled workflow stage: ${String(exhaustive)}`);
    }
  }
}

function StageIcon({ stage }: { readonly stage: WorkflowStageId }) {
  switch (stage) {
    case "triage":
      return <Inbox className="size-4" aria-hidden="true" />;
    case "reader":
      return <BookOpen className="size-4" aria-hidden="true" />;
    case "recall":
      return <Sparkles className="size-4" aria-hidden="true" />;
    case "brain":
      return <Brain className="size-4" aria-hidden="true" />;
    default: {
      const exhaustive: never = stage;
      throw new Error(`Unhandled stage icon: ${String(exhaustive)}`);
    }
  }
}

export function WorkflowPreview() {
  return (
    <Card className="overflow-hidden border-border bg-card shadow-small">
      <Tabs defaultValue="recall" className="gap-0">
        <TabsList
          aria-label="Workflow preview stages"
          className="grid h-auto w-full grid-cols-2 rounded-none border-x-0 border-t-0 border-b border-border bg-background-subtle p-1.5 lg:grid-cols-4"
        >
          {WORKFLOW_STAGES.map((stage) => (
            <TabsTab
              key={stage.id}
              value={stage.id}
              className="h-10 justify-start gap-2.5 px-3"
            >
              <span className="font-mono text-xs text-muted-foreground">
                {stage.step}
              </span>
              <StageIcon stage={stage.id} />
              <span className="truncate">{stage.label}</span>
            </TabsTab>
          ))}
        </TabsList>

        {WORKFLOW_STAGES.map((stage) => (
          <TabsPanel key={stage.id} value={stage.id} className="p-5 sm:p-6">
            <p className="mb-5 text-sm text-muted-foreground">
              {stage.summary}
            </p>
            <StageContent stage={stage.id} />
          </TabsPanel>
        ))}
      </Tabs>
    </Card>
  );
}
