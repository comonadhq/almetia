import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  AiService,
  EMBEDDING_DIMENSIONS,
  enrichDocument,
  FakeAiLayer,
} from "./service";

describe("@almetia/domain-ai", () => {
  test("produces structured enrichment, 1536-dim embeddings, and recall card drafts with FakeAiLayer", async () => {
    const enriched = await Effect.runPromise(
      Effect.provide(
        enrichDocument({
          title: "The Odyssey",
          markdown:
            "Resourceful metis guides Odysseus home across uncertain seas.",
        }),
        FakeAiLayer,
      ),
    );
    expect(enriched.summaryBullets.length).toBeGreaterThanOrEqual(1);
    expect(enriched.suggestedTags.length).toBeGreaterThanOrEqual(1);
    expect(enriched.entities).toContain("The Odyssey");

    const vectors = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(AiService, (svc) =>
          svc.embedTexts(["metis", "metis", "odyssey"]),
        ),
        FakeAiLayer,
      ),
    );
    expect(vectors.length).toBe(3);
    expect(vectors[0]?.length).toBe(EMBEDDING_DIMENSIONS);
    expect(vectors[0]).toEqual(vectors[1]);
    expect(vectors[0]).not.toEqual(vectors[2]);

    const card = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(AiService, (svc) =>
          svc.draftRecallCard({
            highlightText: "Active recall beats passive rereading.",
          }),
        ),
        FakeAiLayer,
      ),
    );
    expect(card.mode).toBe("qa");
    expect(card.back).toBe("Active recall beats passive rereading.");

    const ghost = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(AiService, (svc) =>
          svc.askGhostreader({
            prompt: "Connect this essay to my Kindle notes",
            documentTitle: "Evergreen Memory Systems",
            documentMarkdown:
              "Spaced repetition turns passive reading highlights into durable long-term memory.",
            documentHighlights: [
              "Passive reading fades without spaced review.",
            ],
            relatedHighlights: [
              {
                highlightId: "hl-1",
                sourceTitle: "Make It Stick",
                sourceKind: "kindle_usb",
                text: "Retrieval practice strengthens memory traces far more than rereading.",
                note: "Matches FSRS active track",
              },
            ],
          }),
        ),
        FakeAiLayer,
      ),
    );
    expect(ghost.spec.root).toBe("root");
    expect(ghost.citedHighlightIds).toEqual(["hl-1"]);
    const rootElement = ghost.spec.elements.root;
    expect(rootElement?.type).toBe("GhostreaderStack");
    if (rootElement?.type === "GhostreaderStack") {
      expect(rootElement.props.title).toBe(
        "Reader AI: Connect this essay to my Kindle notes",
      );
      expect(rootElement.props.title.toLowerCase()).not.toContain(
        "ghostreader",
      );
    }
    expect(ghost.spec.elements["citation-1"]?.type).toBe("CitationCard");
  });
});
