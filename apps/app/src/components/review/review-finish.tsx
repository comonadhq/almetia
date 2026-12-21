"use client";

import { type PracticeQuestion } from "@almetia/schemas";
import {
  Button,
  Card,
  CardContent,
  Field,
  FieldLabel,
  Input,
  MarkdownContent,
  buttonVariants,
} from "@almetia/ui";
import Link from "next/link";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createApiClient, getExtraPractice } from "@/lib/api";
import { getOfflineStoreGeneration } from "@/lib/offline-store";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { useReaderReturn } from "../reader/reader-return";
import { ReviewSource } from "./review-source";
import { ReviewSubjectActions } from "./learning-controls";
import {
  countRemainingByMode,
  recallRemainder,
  type ReviewSessionState,
} from "./review-session";

type Practice =
  | { kind: "ready" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "active";
      questions: readonly PracticeQuestion[];
      index: number;
      revealed: boolean;
    }
  | { kind: "finished"; count: number };

function PracticePrompt({
  question,
  revealed,
}: {
  readonly question: PracticeQuestion;
  readonly revealed: boolean;
}) {
  const media = useResolvedMarkdownMedia([question.front, question.back]);
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-sm font-medium text-muted-foreground">
        <ReviewSource
          subject={question.subject}
          documentId={question.documentId}
          label={
            [question.title, question.author].filter(Boolean).join(" · ") ||
            "Open source"
          }
          submitting={false}
        />
      </h2>
      <div className="rounded-material-base bg-background p-5 font-serif">
        <MarkdownContent
          className="text-xl leading-relaxed"
          content={question.front}
          resolveMediaUrl={media}
          clozeMode={
            question.mode === "cloze"
              ? revealed
                ? "revealed"
                : "masked"
              : undefined
          }
        />
        {revealed && question.back ? (
          <div className="mt-4 border-t border-gray-alpha-200 pt-4 motion-safe:animate-in motion-safe:fade-in">
            <MarkdownContent content={question.back} resolveMediaUrl={media} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ExtraPractice({
  session,
  ownerId,
  spaceId,
  scope,
  offline,
  onDaily,
  onPracticeChanged,
}: {
  readonly onDaily?: (() => void) | undefined;
  readonly onPracticeChanged: () => void;
  readonly session: ReviewSessionState;
  readonly ownerId: string | null;
  readonly spaceId: string;
  readonly scope: string;
  readonly offline: boolean;
}) {
  const { capture } = useReaderReturn();
  const resume = session.practiceResume;
  const [topic, setTopic] = useState(resume?.topic ?? "");
  const [state, setState] = useState<Practice>({ kind: "ready" });
  const button = useRef<HTMLButtonElement>(null);
  const id = useRef(0);
  const plan = session.plan;
  const projectId = plan?.projectId;
  async function start(restore?: typeof resume) {
    const request = ++id.current;
    const generation = getOfflineStoreGeneration();
    const stale = () =>
      request !== id.current || generation !== getOfflineStoreGeneration();
    setState({ kind: "loading" });
    try {
      const { questions } = await getExtraPractice(
        createApiClient({ expectedOwnerId: ownerId }),
        {
          ...(projectId ? { projectId } : {}),
          ...(topic.trim() ? { topic: topic.trim() } : {}),
        },
      );
      if (stale()) return;
      if (questions.length === 0) {
        setState({
          kind: "error",
          message: "No questions match. Try another topic or Project.",
        });
        return;
      }
      const savedIndex = questions.findIndex(
        (q) => q.cardId === restore?.cardId,
      );
      setState({
        kind: "active",
        questions,
        index: Math.max(0, savedIndex),
        revealed: savedIndex >= 0 && restore?.revealed === true,
      });
    } catch (error) {
      if (!stale())
        setState({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not load questions.",
        });
    }
  }
  const restorePractice = useEffectEvent(() => {
    if (resume && !offline) void start(resume);
  });
  useEffect(() => {
    restorePractice();
    return () => {
      id.current++;
    };
  }, []);
  const active = state.kind === "active";
  useEffect(() => {
    if (active) button.current?.focus();
  }, [active]);
  if (active) {
    const question = state.questions[state.index];
    if (!question || !plan) return null;
    const size = state.questions.length;
    const last = state.index + 1 === size;
    return (
      <div
        className="flex flex-col gap-4"
        onClickCapture={(event) =>
          capture(event, {
            page: "review",
            ownerId,
            spaceId,
            projectId: scope,
            resume: {
              seed: plan.seed,
              modeFilter: session.modeFilter,
              key: "practice:" + question.cardId,
              completedCount: session.completedCount,
              completedKeys: session.completedKeys,
              skippedKeys: session.skippedKeys,
              revealed: false,
              practice: {
                cardId: question.cardId,
                topic,
                revealed: state.revealed,
              },
            },
          })
        }
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium" aria-live="polite">
            Extra Practice · {state.index + 1} of {size}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={onDaily ?? (() => setState({ kind: "ready" }))}
          >
            End practice
          </Button>
        </div>
        {size < 5 ? (
          <p className="text-sm text-muted-foreground">
            {size === 1
              ? "Only 1 question matches this selection."
              : `Only ${size} questions match this selection.`}
          </p>
        ) : null}
        <PracticePrompt question={question} revealed={state.revealed} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            No grades. Due dates stay the same.
          </span>
          <Button
            type="button"
            ref={button}
            onClick={() => {
              if (!state.revealed) setState({ ...state, revealed: true });
              else if (last) setState({ kind: "finished", count: size });
              else
                setState({ ...state, index: state.index + 1, revealed: false });
            }}
          >
            {!state.revealed
              ? "Reveal Answer"
              : last
                ? "Finish practice"
                : "Next question"}
          </Button>
        </div>
        {!offline && (
          <ReviewSubjectActions
            key={question.cardId}
            subject={question.subject}
            disabled={false}
            onChanged={() => {
              setState({ kind: "ready" });
              onPracticeChanged();
            }}
          />
        )}
      </div>
    );
  }
  const busy = state.kind === "loading";
  const headline =
    state.kind === "finished"
      ? state.count === 1
        ? "1 question practised"
        : `${state.count} questions practised`
      : onDaily
        ? "Extra Practice"
        : session.completedCount
          ? `Session complete · ${session.completedCount} reviewed`
          : "All caught up for today";
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !offline) void start();
      }}
    >
      <div>
        <h2 aria-live="polite" className="text-xl font-semibold tracking-tight">
          {headline}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {offline
            ? "Connect to the internet for Extra Practice."
            : "Extra Practice starts with recent misses. It does not change due dates."}
        </p>
      </div>
      {!offline ? (
        <Field>
          <FieldLabel>Topic (optional)</FieldLabel>
          <Input
            maxLength={120}
            value={topic}
            disabled={busy}
            placeholder="Any topic"
            onValueChange={setTopic}
          />
        </Field>
      ) : null}
      {state.kind === "error" ? (
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Link className={buttonVariants({ variant: "secondary" })} href="/">
          Done
        </Link>
        {onDaily ? (
          <Button type="button" variant="outline" onClick={onDaily}>
            Back to daily Review
          </Button>
        ) : null}
        {!offline ? (
          <Button type="submit" disabled={busy}>
            {busy ? "Getting questions…" : "Practise five more"}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

export function ReviewFinish({
  session,
  spaceId,
  ownerId,
  scope,
  disabled,
  offline,
  onContinue,
  onSkipped,
  onAll,
  onPracticeChanged,
}: {
  readonly session: ReviewSessionState;
  readonly spaceId: string | null;
  readonly ownerId: string | null;
  readonly scope: string;
  readonly disabled: boolean;
  readonly offline: boolean;
  readonly onContinue: () => void;
  readonly onSkipped: () => void;
  readonly onAll: () => void;
  readonly onPracticeChanged: () => void;
}) {
  const { due, unseen, skipped } = recallRemainder(session);
  const { all: available, recall } = countRemainingByMode(session);
  const needsPage = unseen > 0 && recall === 0;
  const skips = session.skippedKeys.length;
  if (!session.plan || session.plan.projectPaused) return null;
  const hasMore = due > 0 || skips > 0 || available > 0;
  return (
    <Card className="mx-auto w-full max-w-2xl motion-safe:animate-in motion-safe:fade-in">
      <CardContent className="flex flex-col gap-4 py-6">
        {hasMore && !session.practiceResume ? (
          <>
            <div role="status">
              {session.completedCount > 0 ? (
                <p className="mb-1 text-sm text-muted-foreground">
                  {session.completedCount} reviewed so far
                </p>
              ) : null}
              <h2 className="text-xl font-semibold tracking-tight">
                {due > 0
                  ? `${due} Recall ${due === 1 ? "card" : "cards"} due`
                  : available > 0
                    ? "More to review"
                    : "Skipped for now"}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {due > 0
                  ? `${due - skipped} unseen · ${skipped} skipped`
                  : available > 0
                    ? "Continue with the other review modes."
                    : "You can return to these items now or later."}
              </p>
              {skips > 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  Skipping leaves due dates unchanged.
                </p>
              ) : null}
              {offline && needsPage ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  Connect to load the next batch.
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              {available > 0 || unseen > 0 ? (
                <Button
                  type="button"
                  disabled={disabled || (needsPage && offline)}
                  onClick={needsPage ? onContinue : onAll}
                >
                  Continue
                </Button>
              ) : null}
              {skips > 0 ? (
                <Button
                  type="button"
                  disabled={disabled}
                  variant="secondary"
                  onClick={onSkipped}
                >
                  Review skipped
                </Button>
              ) : null}
              <Link href="/" className={buttonVariants({ variant: "ghost" })}>
                Done
              </Link>
            </div>
          </>
        ) : spaceId ? (
          <ExtraPractice
            key={spaceId + scope + session.plan.seed}
            session={session}
            spaceId={spaceId}
            ownerId={ownerId}
            scope={scope}
            offline={offline}
            onDaily={hasMore ? onAll : undefined}
            onPracticeChanged={onPracticeChanged}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
