import { createHash } from "node:crypto";
import { createGateway } from "@ai-sdk/gateway";
import { logWarn } from "@almetia/logger";
import {
  type GhostreaderElement,
  type GhostreaderResponse,
  GhostreaderResponseSchema,
} from "@almetia/schemas";
import { embedMany, generateText, Output } from "ai";
import { Context, Data, Effect, Layer } from "effect";
import { z } from "zod";

export const EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_EMBED_TIMEOUT_MS = 10_000;

export const EnrichmentOutputSchema = z.strictObject({
  summaryBullets: z.array(z.string().min(1)).min(1).max(5),
  suggestedTags: z.array(z.string().min(1).max(40)).max(8),
  entities: z.array(z.string().min(1).max(80)).max(12),
});
export type EnrichmentOutput = z.infer<typeof EnrichmentOutputSchema>;

export const RecallCardDraftSchema = z.strictObject({
  mode: z.enum(["cloze", "qa"]),
  front: z.string().min(1),
  back: z.string().min(1),
});
export type RecallCardDraft = z.infer<typeof RecallCardDraftSchema>;

export class AiError extends Data.TaggedError("AiError")<{
  readonly operation: "enrich" | "embed" | "draft_card" | "ghostreader";
  readonly message: string;
}> {}

export interface GhostreaderContextHighlight {
  readonly highlightId: string;
  readonly sourceTitle: string;
  readonly sourceKind: string | null;
  readonly text: string;
  readonly note: string | null;
}

export interface GhostreaderInput {
  readonly prompt: string;
  readonly documentTitle: string;
  readonly documentMarkdown: string;
  readonly documentHighlights: readonly string[];
  readonly relatedHighlights: readonly GhostreaderContextHighlight[];
}

export interface AiOperations {
  readonly enrichDocument: (input: {
    readonly title: string;
    readonly markdown: string;
  }) => Effect.Effect<EnrichmentOutput, AiError>;
  readonly embedTexts: (
    texts: readonly string[],
  ) => Effect.Effect<readonly (readonly number[])[], AiError>;
  readonly draftRecallCard: (input: {
    readonly highlightText: string;
    readonly context?: string;
    readonly preferredMode?: "cloze" | "qa";
  }) => Effect.Effect<RecallCardDraft, AiError>;
  readonly askGhostreader: (
    input: GhostreaderInput,
  ) => Effect.Effect<GhostreaderResponse, AiError>;
}

export class AiService extends Context.Tag("@almetia/domain-ai/AiService")<
  AiService,
  AiOperations
>() {}

export interface GatewayAiConfig {
  readonly apiKey: string;
  readonly fastModel?: string;
  readonly embeddingModel?: string;
  readonly embedTimeoutMs?: number;
}

export function makeGatewayAiLayer(
  config: GatewayAiConfig,
): Layer.Layer<AiService> {
  const gateway = createGateway({ apiKey: config.apiKey });
  const fastModel = config.fastModel ?? "anthropic/claude-haiku-4.5";
  const embeddingModel =
    config.embeddingModel ?? "openai/text-embedding-3-small";
  const embedTimeoutMs =
    config.embedTimeoutMs !== undefined && config.embedTimeoutMs > 0
      ? config.embedTimeoutMs
      : DEFAULT_EMBED_TIMEOUT_MS;

  return Layer.succeed(AiService, {
    enrichDocument({ title, markdown }) {
      return Effect.tryPromise({
        try: async () => {
          const excerpt = markdown.slice(0, 12_000);
          const result = await generateText({
            model: gateway(fastModel),
            output: Output.object({ schema: EnrichmentOutputSchema }),
            providerOptions: {
              gateway: { zeroDataRetention: true },
            },
            prompt: `Summarize this reading document for a personal second brain.\nTitle: ${title}\n\nContent:\n${excerpt}`,
          });
          return EnrichmentOutputSchema.parse(result.output);
        },
        catch: (err) =>
          new AiError({
            operation: "enrich",
            message:
              err instanceof Error ? err.message : "AI enrichment failed",
          }),
      });
    },

    embedTexts(texts) {
      if (texts.length === 0) return Effect.succeed([]);
      return Effect.tryPromise({
        try: async (signal) => {
          const result = await embedMany({
            model: gateway.textEmbeddingModel(embeddingModel),
            values: [...texts],
            abortSignal: AbortSignal.any([
              signal,
              AbortSignal.timeout(embedTimeoutMs),
            ]),
            providerOptions: {
              gateway: { zeroDataRetention: true },
            },
          });
          return result.embeddings;
        },
        catch: (err) =>
          new AiError({
            operation: "embed",
            message:
              err instanceof Error ? err.message : "Embedding call failed",
          }),
      });
    },

    draftRecallCard({ highlightText, context, preferredMode }) {
      return Effect.tryPromise({
        try: async () => {
          const modeHint =
            preferredMode === "cloze"
              ? "Format as a cloze deletion using {{c1::answer}} syntax."
              : preferredMode === "qa"
                ? "Format as a direct question and answer pair."
                : "Choose either qa or cloze format.";
          const result = await generateText({
            model: gateway(fastModel),
            output: Output.object({ schema: RecallCardDraftSchema }),
            providerOptions: {
              gateway: { zeroDataRetention: true },
            },
            prompt: `Turn this highlight into one concise active recall card. ${modeHint}\nHighlight: ${highlightText}\nContext: ${context ?? "None"}`,
          });
          return RecallCardDraftSchema.parse(result.output);
        },
        catch: (err) =>
          new AiError({
            operation: "draft_card",
            message:
              err instanceof Error ? err.message : "Recall card draft failed",
          }),
      });
    },

    askGhostreader(input) {
      return Effect.tryPromise({
        try: async () => {
          const relatedContext = input.relatedHighlights
            .slice(0, 6)
            .map(
              (hl, idx) =>
                `[${idx + 1}] id=${hl.highlightId} source="${hl.sourceTitle}" (${hl.sourceKind ?? "evergreen"}): ${hl.text}${hl.note ? ` | Note: ${hl.note}` : ""}`,
            )
            .join("\n");
          const docExcerpt = input.documentMarkdown.slice(0, 8_000);
          const result = await generateText({
            model: gateway(fastModel),
            output: Output.object({ schema: GhostreaderResponseSchema }),
            providerOptions: {
              gateway: { zeroDataRetention: true },
            },
            prompt: [
              "You are Almetia Reader AI. Return a grounded @json-render/react Spec using only:",
              "GhostreaderStack (root container with children), KeyTakeawaysCard, CitationCard, ConceptCompareCard, ActionPromptCard.",
              `User question: ${input.prompt}`,
              `Current Document: ${input.documentTitle}`,
              `Document Excerpt:\n${docExcerpt}`,
              `Document Highlights:\n${input.documentHighlights.slice(0, 8).join("\n") || "None"}`,
              `Related Highlights from other Evergreen Documents:\n${relatedContext || "None"}`,
            ].join("\n\n"),
          });
          return GhostreaderResponseSchema.parse(result.output);
        },
        catch: (err) =>
          new AiError({
            operation: "ghostreader",
            message:
              err instanceof Error ? err.message : "Reader AI call failed",
          }),
      });
    },
  });
}

function deterministicEmbedding(text: string): number[] {
  const hash = createHash("sha256").update(text, "utf8").digest();
  const vec: number[] = [];
  let sumSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const byte = hash[i % hash.length] ?? 0;
    const val = ((byte + (i % 17)) / 255) * 2 - 1;
    vec.push(val);
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export const FakeAiLayer: Layer.Layer<AiService> = Layer.succeed(AiService, {
  enrichDocument({ title, markdown }) {
    const words = markdown
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 5);
    const uniqueTags = Array.from(new Set(words)).slice(0, 4);
    const firstSentence = markdown.split(/[.!?\n]/)[0]?.trim() || title;
    return Effect.succeed({
      summaryBullets: [
        `Key takeaway from ${title}: ${firstSentence.slice(0, 140)}`,
      ],
      suggestedTags: uniqueTags.length > 0 ? uniqueTags : ["reading"],
      entities: [title],
    });
  },

  embedTexts(texts) {
    return Effect.succeed(texts.map((text) => deterministicEmbedding(text)));
  },

  draftRecallCard({ highlightText, preferredMode }) {
    const trimmed = highlightText.trim();
    if (preferredMode === "cloze") {
      const words = trimmed.split(/\s+/);
      const target = words.find((w) => w.length >= 5) ?? words[0] ?? "concept";
      const clozed = trimmed.replace(target, `{{c1::${target}}}`);
      return Effect.succeed({
        mode: "cloze",
        front: clozed,
        back: target,
      });
    }
    return Effect.succeed({
      mode: "qa",
      front: `What core insight is captured by: "${trimmed.slice(0, 80)}"?`,
      back: trimmed,
    });
  },

  askGhostreader(input) {
    const childIds: string[] = ["takeaways"];
    const elements: Record<string, GhostreaderElement> = {};

    const firstSentence =
      input.documentMarkdown
        .split(/[.!?\n]/)
        .map((s) => s.trim())
        .find((s) => s.length > 20) ?? input.documentTitle;

    const bullets: string[] = [
      `Active document "${input.documentTitle}" highlights: ${firstSentence.slice(0, 180)}`,
    ];
    const firstDocHighlight = input.documentHighlights[0];
    if (firstDocHighlight !== undefined) {
      bullets.push(`Captured passage: ${firstDocHighlight.slice(0, 180)}`);
    }
    if (input.relatedHighlights.length > 0) {
      bullets.push(
        `Connected ${input.relatedHighlights.length} related highlight(s) across your Evergreen library.`,
      );
    }

    elements.takeaways = {
      type: "KeyTakeawaysCard",
      props: {
        heading: "Synthesis",
        bullets,
      },
    };

    const citedHighlightIds: string[] = [];
    for (const [idx, related] of input.relatedHighlights
      .slice(0, 3)
      .entries()) {
      const key = `citation-${idx + 1}`;
      childIds.push(key);
      citedHighlightIds.push(related.highlightId);
      elements[key] = {
        type: "CitationCard",
        props: {
          sourceTitle: related.sourceTitle,
          ...(related.sourceKind !== null
            ? { sourceKind: related.sourceKind }
            : {}),
          excerpt: related.text.slice(0, 400),
          ...(related.note !== null
            ? { note: related.note.slice(0, 240) }
            : {}),
          highlightId: related.highlightId,
        },
      };
    }

    const firstRelated = input.relatedHighlights[0];
    if (firstRelated !== undefined) {
      childIds.push("compare");
      elements.compare = {
        type: "ConceptCompareCard",
        props: {
          heading: "Cross-Source Connection",
          supports: `"${input.documentTitle}" reinforces "${firstRelated.sourceTitle}" on deliberate retention.`,
          tension: `Check whether "${input.documentTitle}" assumes a different context than "${firstRelated.sourceTitle}".`,
        },
      };
    }

    childIds.push("action");
    elements.action = {
      type: "ActionPromptCard",
      props: {
        kind: "cloze",
        heading: "Suggested Recall Prompt",
        prompt: `In "${input.documentTitle}", {{c1::${firstSentence.slice(0, 60)}}} anchors the core claim.`,
        answer: firstSentence.slice(0, 120),
      },
    };

    elements.root = {
      type: "GhostreaderStack",
      props: {
        title: `Reader AI: ${input.prompt.slice(0, 80)}`,
        subtitle: `Grounded in "${input.documentTitle}" and ${citedHighlightIds.length} related highlight(s)`,
      },
      children: childIds,
    };

    return Effect.succeed({
      answerSummary: `Synthesized "${input.documentTitle}" for "${input.prompt}" with ${citedHighlightIds.length} related highlight citation(s).`,
      spec: {
        root: "root",
        elements,
      },
      citedHighlightIds,
    });
  },
});

export function enrichDocument(input: {
  readonly title: string;
  readonly markdown: string;
}): Effect.Effect<EnrichmentOutput, AiError, AiService> {
  return Effect.flatMap(AiService, (svc) => svc.enrichDocument(input));
}

export async function embedTextsWithFallback(
  texts: readonly string[],
  options?: {
    readonly apiKey?: string | undefined;
    readonly aiLayer?: Layer.Layer<AiService> | undefined;
  },
): Promise<readonly (readonly number[])[]> {
  if (texts.length === 0) return [];
  const apiKey = options?.apiKey ?? process.env.AI_GATEWAY_API_KEY;
  const aiLayer =
    options?.aiLayer ??
    (apiKey !== undefined && apiKey.trim().length > 0
      ? makeGatewayAiLayer({ apiKey })
      : FakeAiLayer);
  const program = Effect.flatMap(AiService, (svc) =>
    svc.embedTexts(texts),
  ).pipe(
    Effect.catchTag("AiError", (err) =>
      Effect.sync(() => {
        logWarn("ai.embed.degraded", {
          count: texts.length,
          operation: err.operation,
          message: err.message,
        });
        const empty: readonly (readonly number[])[] = texts.map(() => []);
        return empty;
      }),
    ),
  );
  return Effect.runPromise(Effect.provide(program, aiLayer));
}
