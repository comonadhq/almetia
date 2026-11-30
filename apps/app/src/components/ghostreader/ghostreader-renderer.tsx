"use client";

import {
  ActionPromptCardPropsSchema,
  CitationCardPropsSchema,
  ConceptCompareCardPropsSchema,
  type GhostreaderSpec,
  GhostreaderStackPropsSchema,
  KeyTakeawaysCardPropsSchema,
} from "@almetia/schemas";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "@almetia/ui";
import { defineCatalog } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import {
  BookMarked,
  GitCompareArrows,
  Lightbulb,
  Sparkles,
} from "lucide-react";

const ghostreaderCatalog = defineCatalog(schema, {
  components: {
    GhostreaderStack: {
      props: GhostreaderStackPropsSchema,
      slots: ["default"],
      description: "Top-level container for Ghostreader synthesis cards.",
    },
    KeyTakeawaysCard: {
      props: KeyTakeawaysCardPropsSchema,
      slots: [],
      description: "Synthesized takeaway bullets for the active Document.",
    },
    CitationCard: {
      props: CitationCardPropsSchema,
      slots: [],
      description: "Grounded highlight citation from another Evergreen source.",
    },
    ConceptCompareCard: {
      props: ConceptCompareCardPropsSchema,
      slots: [],
      description: "Comparison highlighting support and tension between ideas.",
    },
    ActionPromptCard: {
      props: ActionPromptCardPropsSchema,
      slots: [],
      description: "Suggested Cloze, Q&A, or Evergreen Note prompt.",
    },
  },
  actions: {},
});

const { registry: ghostreaderRegistry } = defineRegistry(ghostreaderCatalog, {
  components: {
    GhostreaderStack: ({ props, children }) => (
      <div className="space-y-3">
        <div className="space-y-0.5">
          <p className="text-sm font-semibold text-foreground">{props.title}</p>
          {props.subtitle ? (
            <p className="text-xs text-muted-foreground">{props.subtitle}</p>
          ) : null}
        </div>
        <div className="space-y-2.5">{children}</div>
      </div>
    ),
    KeyTakeawaysCard: ({ props }) => (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-accent">
            <Lightbulb className="size-3.5" aria-hidden="true" />
            <span>{props.heading}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="space-y-1.5 text-xs leading-relaxed text-foreground">
            {props.bullets.map((bullet) => (
              <li key={bullet} className="flex items-start gap-2">
                <span className="mt-1.5 size-1 shrink-0 rounded-full bg-evergreen" />
                <span>{bullet}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    ),
    CitationCard: ({ props }) => (
      <Card className="bg-evergreen-surface">
        <CardContent className="space-y-2 pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <BookMarked
                className="size-3.5 text-evergreen"
                aria-hidden="true"
              />
              <span className="truncate">{props.sourceTitle}</span>
            </span>
            {props.sourceKind ? (
              <Badge variant="outline" className="text-[10px]">
                {props.sourceKind}
              </Badge>
            ) : null}
          </div>
          <blockquote className="rounded-material-small border-l-2 border-evergreen bg-highlight px-2.5 py-1.5 text-xs leading-relaxed text-highlight-foreground">
            {props.excerpt}
          </blockquote>
          {props.note ? (
            <p className="text-xs text-muted-foreground">{props.note}</p>
          ) : null}
        </CardContent>
      </Card>
    ),
    ConceptCompareCard: ({ props }) => (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-muted-foreground">
            <GitCompareArrows
              className="size-3.5 text-accent"
              aria-hidden="true"
            />
            <span>{props.heading}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs leading-relaxed">
          <div className="rounded-material-base bg-evergreen-surface p-2 text-foreground">
            <span className="font-semibold text-evergreen">Supports: </span>
            {props.supports}
          </div>
          <div className="rounded-material-base bg-muted p-2 text-foreground">
            <span className="font-semibold text-accent">Tension: </span>
            {props.tension}
          </div>
        </CardContent>
      </Card>
    ),
    ActionPromptCard: ({ props }) => (
      <Card className="bg-accent-surface">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-xs text-accent">
              <Sparkles className="size-3.5" aria-hidden="true" />
              <span>{props.heading}</span>
            </CardTitle>
            <Badge variant="primary" className="text-[10px]">
              {props.kind}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-1.5 text-xs">
          <p className="font-serif text-sm leading-relaxed text-foreground">
            {props.prompt}
          </p>
          {props.answer ? (
            <p className="text-muted-foreground">Answer: {props.answer}</p>
          ) : null}
        </CardContent>
      </Card>
    ),
  },
});

export function GhostreaderRenderer({
  spec,
}: {
  readonly spec: GhostreaderSpec;
}) {
  return (
    <JSONUIProvider registry={ghostreaderRegistry}>
      <Renderer spec={spec} registry={ghostreaderRegistry} />
    </JSONUIProvider>
  );
}
