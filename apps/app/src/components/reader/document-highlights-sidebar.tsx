"use client";

import type { ResolvedHighlightAnchor } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldLabel,
  Input,
  Switch,
  SwitchThumb,
  Textarea,
  toast,
} from "@almetia/ui";
import { Highlighter, LocateFixed, Sparkles } from "lucide-react";
import { useState } from "react";
import {
  createApiClient,
  createHighlight,
  type HighlightItem,
  upgradeRecallCard,
} from "@/lib/api";

function HighlightStatusBadge({
  resolved,
}: {
  readonly resolved: ResolvedHighlightAnchor | undefined;
}) {
  if (resolved === undefined || resolved.status === "exact") {
    return null;
  }
  if (resolved.status === "reanchored") {
    return <Badge variant="outline">Re-anchored</Badge>;
  }
  return <Badge variant="destructive">Unanchored</Badge>;
}

export function DocumentHighlightsSidebar({
  documentId,
  highlights,
  resolvedByHighlightId,
  enrolledHighlightIds,
  busyEnrolmentId = null,
  onToggleEnrolment,
  onHighlightEnrolled,
  onLocateHighlight,
  onHighlightsChanged,
}: {
  readonly documentId: string;
  readonly highlights: readonly HighlightItem[];
  readonly resolvedByHighlightId: ReadonlyMap<string, ResolvedHighlightAnchor>;
  readonly enrolledHighlightIds?: ReadonlySet<string> | undefined;
  readonly busyEnrolmentId?: string | null | undefined;
  readonly onToggleEnrolment?:
    ((highlightId: string, nextEnrolled: boolean) => void) | undefined;
  readonly onHighlightEnrolled?: ((highlightId: string) => void) | undefined;
  readonly onLocateHighlight: (highlightId: string) => void;
  readonly onHighlightsChanged: () => Promise<void>;
}) {
  const [highlightText, setHighlightText] = useState("");
  const [highlightNote, setHighlightNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleAddHighlight(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (highlightText.trim().length === 0) return;
    setSubmitting(true);
    try {
      const client = createApiClient();
      const res = await createHighlight(client, {
        documentId,
        text: highlightText.trim(),
        ...(highlightNote.trim().length > 0
          ? { note: highlightNote.trim() }
          : {}),
        color: "amber",
      });
      setHighlightText("");
      setHighlightNote("");
      toast.success(
        res.recallCardCreated
          ? "Highlight saved and enrolled in Review."
          : "Highlight saved.",
      );
      await onHighlightsChanged();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save Highlight.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpgrade(highlightId: string, mode: "cloze" | "qa") {
    try {
      const client = createApiClient();
      const res = await upgradeRecallCard(client, { highlightId, mode });
      onHighlightEnrolled?.(highlightId);
      toast.success(
        `Created active ${res.card.mode} Recall Card: ${res.card.front.slice(0, 72)}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to upgrade card.",
      );
    }
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Highlighter
              className="size-4 text-foreground"
              aria-hidden="true"
            />
            <span>Capture Highlight</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => void handleAddHighlight(event)}
            className="flex flex-col gap-3"
          >
            <Field>
              <FieldLabel>Highlight passage</FieldLabel>
              <Textarea
                required
                value={highlightText}
                onValueChange={setHighlightText}
                placeholder="Paste or type a passage worth keeping..."
              />
            </Field>
            <Field>
              <FieldLabel>Reflection note</FieldLabel>
              <Input
                value={highlightNote}
                onValueChange={setHighlightNote}
                placeholder="Optional reflection note"
              />
            </Field>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? "Saving..." : "Save Highlight"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-muted-foreground">
          Highlights ({highlights.length})
        </h2>
        {highlights.map((hl) => {
          const resolved = resolvedByHighlightId.get(hl.id);
          const canLocate =
            resolved !== undefined && resolved.status !== "unanchored";
          return (
            <Card key={hl.id}>
              <CardContent className="flex flex-col gap-2.5 pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <HighlightStatusBadge resolved={resolved} />
                  {canLocate ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => onLocateHighlight(hl.id)}
                    >
                      <LocateFixed className="size-3" aria-hidden="true" />
                      <span>Locate</span>
                    </Button>
                  ) : null}
                </div>
                <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm text-highlight-foreground">
                  {hl.text}
                </blockquote>
                {hl.note ? (
                  <p className="text-xs text-muted-foreground">{hl.note}</p>
                ) : null}
                {onToggleEnrolment !== undefined ? (
                  <Field className="flex-row items-center justify-between gap-2 border-t border-gray-alpha-100 pt-2">
                    <FieldLabel className="mb-0 text-xs font-medium text-muted-foreground">
                      Enrol in learning
                    </FieldLabel>
                    <Switch
                      checked={enrolledHighlightIds?.has(hl.id) ?? false}
                      disabled={busyEnrolmentId === hl.id}
                      onCheckedChange={(checked) =>
                        onToggleEnrolment(hl.id, checked)
                      }
                    >
                      <SwitchThumb />
                    </Switch>
                  </Field>
                ) : null}
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleUpgrade(hl.id, "cloze")}
                  >
                    <Sparkles className="size-3" aria-hidden="true" />
                    <span>Make Cloze</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleUpgrade(hl.id, "qa")}
                  >
                    <span>Make Q&amp;A</span>
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </>
  );
}
