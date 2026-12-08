"use client";

import type { GhostreaderResponse } from "@almetia/schemas";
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
  MarkdownContent,
  PassageContent,
  toast,
} from "@almetia/ui";
import { BookOpen, Sparkles } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  askGhostreader,
  createApiClient,
  fetchRelatedHighlights,
  type RelatedHighlightItem,
} from "@/lib/api";
import { formatSourceLabel } from "@/lib/portal-m2";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { GhostreaderRenderer } from "./ghostreader-renderer";

const QUICK_PROMPTS = [
  "Connect with my related highlights",
  "Find tensions and draft a recall prompt",
] as const;

export function ReaderMarginIntelligence({
  documentId,
}: {
  readonly documentId: string;
}) {
  const [related, setRelated] = useState<readonly RelatedHighlightItem[]>([]);
  const [prompt, setPrompt] = useState("");
  const [loadingGhost, setLoadingGhost] = useState(false);
  const [ghostResponse, setGhostResponse] =
    useState<GhostreaderResponse | null>(null);
  const resolveMediaUrl = useResolvedMarkdownMedia(
    related.map((item) => item.note),
  );

  useEffect(() => {
    let active = true;
    async function loadRelated() {
      try {
        const client = createApiClient();
        const res = await fetchRelatedHighlights(client, {
          documentId,
          limit: 5,
        });
        if (active) {
          setRelated(res.related);
        }
      } catch {
        if (active) {
          setRelated([]);
        }
      }
    }
    void loadRelated();
    return () => {
      active = false;
    };
  }, [documentId]);

  async function runGhostreader(question: string) {
    const trimmed = question.trim();
    if (trimmed.length === 0) return;
    setLoadingGhost(true);
    try {
      const client = createApiClient();
      const res = await askGhostreader(client, {
        documentId,
        prompt: trimmed,
        includeRelated: true,
      });
      setGhostResponse(res);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Reader AI request failed.",
      );
    } finally {
      setLoadingGhost(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle level={2} className="flex items-center gap-2 text-sm">
            <Sparkles className="size-4 text-evergreen" aria-hidden="true" />
            <span>Reader AI</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <form
            className="flex items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void runGhostreader(prompt);
            }}
          >
            <Field className="min-w-0 flex-1">
              <FieldLabel className="sr-only">Ask Reader AI</FieldLabel>
              <Input
                value={prompt}
                onValueChange={setPrompt}
                placeholder="Ask about this document..."
                disabled={loadingGhost}
              />
            </Field>
            <Button type="submit" size="sm" disabled={loadingGhost}>
              {loadingGhost ? "..." : "Ask"}
            </Button>
          </form>

          <div className="flex flex-wrap gap-1.5">
            {QUICK_PROMPTS.map((preset) => (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant="outline"
                disabled={loadingGhost}
                onClick={() => {
                  setPrompt(preset);
                  void runGhostreader(preset);
                }}
              >
                {preset}
              </Button>
            ))}
          </div>

          {ghostResponse ? (
            <GhostreaderRenderer spec={ghostResponse.spec} />
          ) : null}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-muted-foreground">
            Related Highlights ({related.length})
          </h2>
          <Badge variant="evergreen" className="text-[10px]">
            Evergreen
          </Badge>
        </div>

        {related.length === 0 ? (
          <p className="rounded-material-base bg-gray-alpha-100 px-3 py-3 text-xs text-muted-foreground">
            Related highlights from Kindle, Apple Books, Kobo, and your
            Evergreen library appear here as you read.
          </p>
        ) : (
          related.map((item) => (
            <Card key={item.highlightId}>
              <CardContent className="space-y-2 pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  {item.documentId !== null ? (
                    <Link
                      href={`/documents/${item.documentId}`}
                      className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                    >
                      <BookOpen
                        className="size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {item.documentTitle ?? "Untitled Document"}
                      </span>
                    </Link>
                  ) : (
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <BookOpen
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {item.documentTitle ?? "Standalone Highlight"}
                      </span>
                    </span>
                  )}
                  {item.sourceKind ? (
                    <Badge variant="outline" className="text-[10px]">
                      {formatSourceLabel(item.sourceKind)}
                    </Badge>
                  ) : item.documentId === null ? (
                    <Badge variant="primary" className="text-[10px]">
                      Standalone
                    </Badge>
                  ) : null}
                </div>
                <blockquote className="rounded-material-small bg-highlight px-2.5 py-1.5 text-xs leading-relaxed text-highlight-foreground">
                  <PassageContent text={item.text} />
                </blockquote>
                {item.note ? (
                  <MarkdownContent
                    content={item.note}
                    variant="compact"
                    resolveMediaUrl={resolveMediaUrl}
                    className="text-xs text-muted-foreground"
                  />
                ) : null}
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  );
}
