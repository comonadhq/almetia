"use client";

import type { GhostreaderResponse } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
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
  const [ghostError, setGhostError] = useState<string | null>(null);
  const [ghostResponse, setGhostResponse] =
    useState<GhostreaderResponse | null>(null);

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
    setGhostError(null);
    try {
      const client = createApiClient();
      const res = await askGhostreader(client, {
        documentId,
        prompt: trimmed,
        includeRelated: true,
      });
      setGhostResponse(res);
    } catch (err) {
      setGhostError(
        err instanceof Error ? err.message : "Ghostreader request failed",
      );
    } finally {
      setLoadingGhost(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Sparkles className="size-4 text-evergreen" />
            <span>Ghostreader</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void runGhostreader(prompt);
            }}
          >
            <Input
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="Ask about this document..."
              aria-label="Ask Ghostreader"
              disabled={loadingGhost}
            />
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

          {ghostError ? (
            <p role="alert" className="text-xs text-destructive">
              {ghostError}
            </p>
          ) : null}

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
          <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
            Related highlights from Kindle, Apple Books, Kobo, and your
            Evergreen library appear here as you read.
          </p>
        ) : (
          related.map((item) => (
            <Card key={item.highlightId}>
              <CardContent className="space-y-2 pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <Link
                    href={`/documents/${item.documentId}`}
                    className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                  >
                    <BookOpen className="size-3.5 shrink-0" />
                    <span className="truncate">{item.documentTitle}</span>
                  </Link>
                  {item.sourceKind ? (
                    <Badge variant="outline" className="text-[10px]">
                      {item.sourceKind}
                    </Badge>
                  ) : null}
                </div>
                <blockquote className="border-l-2 border-evergreen/50 bg-highlight/50 px-2.5 py-1.5 text-xs leading-relaxed text-highlight-foreground">
                  {item.text}
                </blockquote>
                {item.note ? (
                  <p className="text-xs text-muted-foreground">{item.note}</p>
                ) : null}
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  );
}
