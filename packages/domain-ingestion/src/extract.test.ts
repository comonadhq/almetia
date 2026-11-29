import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { chunkMarkdown } from "./chunker";
import {
  canonicalizeUrl,
  extractUrl,
  rewriteMarkdownImageUrls,
  WebFetchService,
} from "./extract";

const SAMPLE_ARTICLE_HTML = `<!doctype html>
<html>
  <head>
    <title>Metis and Memory</title>
    <meta name="author" content="Alex Researcher" />
  </head>
  <body>
    <nav>Site Header Links</nav>
    <article>
      <h1>Metis and Memory</h1>
      <p>Resourceful intelligence depends on returning to key passages right before forgetting takes hold. Spaced repetition transforms passive reading into durable thought across books and essays.</p>
      <p>Here is a small scheduling snippet showing how stability grows over repeated successful reviews in a personal second brain:</p>
      <pre><code class="language-ts">const nextInterval = Math.round(stability * 2.1);</code></pre>
      <p><img src="https://cdn.example.com/diagram.png" alt="Forgetting curve" /></p>
    </article>
  </body>
</html>`;

describe("@almetia/domain-ingestion", () => {
  test("canonicalizes URLs by stripping tracking parameters, hashes, and trailing slashes", () => {
    expect(
      canonicalizeUrl(
        "https://Example.COM/essays/metis/?utm_source=twitter&b=2&fbclid=xyz&a=1#section",
      ),
    ).toBe("https://example.com/essays/metis?a=1&b=2");
  });

  test("extracts Markdown with code blocks, image URLs, and passage chunks via defuddle", async () => {
    const layer = Layer.succeed(WebFetchService, {
      async fetchHtml() {
        return SAMPLE_ARTICLE_HTML;
      },
    });

    const doc = await Effect.runPromise(
      Effect.provide(
        extractUrl("https://example.com/metis?utm_campaign=launch"),
        layer,
      ),
    );

    expect(doc.canonicalUrl).toBe("https://example.com/metis");
    expect(doc.title).toBe("Metis and Memory");
    expect(doc.extractedWith).toBe("defuddle");
    expect(doc.markdown).toContain("const nextInterval");
    expect(doc.imageUrls).toEqual(["https://cdn.example.com/diagram.png"]);

    const rewritten = rewriteMarkdownImageUrls(
      doc.markdown,
      new Map([
        ["https://cdn.example.com/diagram.png", "/storage/almetia/diagram.png"],
      ]),
    );
    expect(rewritten).toContain("/storage/almetia/diagram.png");

    const chunks = chunkMarkdown(`# Metis\n\n${doc.markdown}`, 180);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.anchor.heading).toBe("Metis");
  });

  test("falls back to rendered HTML fetcher when initial fetch yields a JS shell", async () => {
    let fallbackCalled = 0;
    const layer = Layer.succeed(WebFetchService, {
      async fetchHtml() {
        return "<html><body><div id='root'>Loading...</div></body></html>";
      },
      async fetchRenderedHtml() {
        fallbackCalled += 1;
        return SAMPLE_ARTICLE_HTML;
      },
    });

    const doc = await Effect.runPromise(
      Effect.provide(extractUrl("https://spa.example.com/post"), layer),
    );

    expect(fallbackCalled).toBe(1);
    expect(doc.extractedWith).toBe("defuddle_playwright");
    expect(doc.wordCount).toBeGreaterThan(25);
  });
});
