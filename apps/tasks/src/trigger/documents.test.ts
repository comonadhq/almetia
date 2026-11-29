import { describe, expect, test } from "bun:test";
import { FakeAiLayer } from "@almetia/domain-ai";
import { WebFetchService } from "@almetia/domain-ingestion";
import { Layer } from "effect";
import { runCacheAndEnrichPipeline } from "./documents";

describe("apps/tasks cache and enrich pipeline", () => {
  test("extracts Markdown, chunks passages, enriches summary, and returns 1536-dim embeddings", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Cunning Intelligence</title></head>
        <body>
          <article>
            <h1>Cunning Intelligence</h1>
            <p>Metis denotes practical wisdom that adapts swiftly to shifting situations across craft and strategy.</p>
            <h2>Spaced Retrieval</h2>
            <p>Active retrieval over curated passages builds durable conceptual links without burying readers in inbox noise.</p>
          </article>
        </body>
      </html>`;

    const stubFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => html,
    });

    const result = await runCacheAndEnrichPipeline(
      "https://almetia.com/essays/metis?utm_source=rss",
      {
        webFetchLayer: stubFetchLayer,
        aiLayer: FakeAiLayer,
      },
    );

    expect(result.extracted.canonicalUrl).toBe(
      "https://almetia.com/essays/metis",
    );
    expect(result.extracted.extractedWith).toBe("defuddle");
    expect(result.chunks.length).toBeGreaterThanOrEqual(1);
    expect(result.enrichment.summaryBullets.length).toBeGreaterThanOrEqual(1);
    expect(result.embeddings.length).toBe(result.chunks.length);
    expect(result.embeddings[0]?.length).toBe(1536);
  });
});
