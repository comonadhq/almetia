import { createHash } from "node:crypto";
import { createGateway } from "@ai-sdk/gateway";
import { embedMany, generateText, Output } from "ai";
import { Context, Data, Effect, Layer } from "effect";
import { z } from "zod";

export const EMBEDDING_DIMENSIONS = 1536;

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
  readonly operation: "enrich" | "embed" | "draft_card";
  readonly message: string;
}> {}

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
}

export class AiService extends Context.Tag("@almetia/domain-ai/AiService")<
  AiService,
  AiOperations
>() {}

export interface GatewayAiConfig {
  readonly apiKey: string;
  readonly fastModel?: string;
  readonly embeddingModel?: string;
}

export function makeGatewayAiLayer(
  config: GatewayAiConfig,
): Layer.Layer<AiService> {
  const gateway = createGateway({ apiKey: config.apiKey });
  const fastModel = config.fastModel ?? "anthropic/claude-haiku-4.5";
  const embeddingModel =
    config.embeddingModel ?? "openai/text-embedding-3-small";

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
        try: async () => {
          const result = await embedMany({
            model: gateway.textEmbeddingModel(embeddingModel),
            values: [...texts],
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
});

export function enrichDocument(input: {
  readonly title: string;
  readonly markdown: string;
}): Effect.Effect<EnrichmentOutput, AiError, AiService> {
  return Effect.flatMap(AiService, (svc) => svc.enrichDocument(input));
}
