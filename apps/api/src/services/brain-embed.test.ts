import { describe, expect, test } from "bun:test";
import { AiError, AiService, FakeAiLayer } from "@almetia/domain-ai";
import { Effect, Layer } from "effect";
import { embedBatchTexts } from "./brain";

const FailingEmbedAiLayer = Layer.succeed(AiService, {
  enrichDocument: () =>
    Effect.fail(new AiError({ operation: "enrich", message: "unavailable" })),
  embedTexts: () =>
    Effect.fail(
      new AiError({
        operation: "embed",
        message: "Free tier users do not have access to this model.",
      }),
    ),
  draftRecallCard: () =>
    Effect.fail(
      new AiError({ operation: "draft_card", message: "unavailable" }),
    ),
  askGhostreader: () =>
    Effect.fail(
      new AiError({ operation: "ghostreader", message: "unavailable" }),
    ),
});

describe("embedBatchTexts graceful degradation", () => {
  test("returns empty vectors instead of failing writes when embedding gateway returns AiError", async () => {
    const vectors = await embedBatchTexts(
      ["First highlight", "Second highlight"],
      FailingEmbedAiLayer,
    );
    expect(vectors).toEqual([[], []]);
  });

  test("returns 1536-dim vectors when embedding provider succeeds", async () => {
    const vectors = await embedBatchTexts(["Healthy highlight"], FakeAiLayer);
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(1536);
  });
});
