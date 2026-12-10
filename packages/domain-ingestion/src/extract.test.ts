import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";
import { htmlToCleanMarkdown, parseFeedDocument } from "@almetia/connectors";
import {
  areProjectionsParityEqual,
  buildHighlightAnchor,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { chunkMarkdown } from "./chunker";
import {
  buildPinnedTlsConnectOptions,
  buildYouTubeOEmbedUrl,
  canonicalizeUrl,
  canonicalizeYouTubeUrl,
  createGuardedRenderedFallback,
  createGuardedRenderedFallbackFromEnv,
  escapeMarkdownHtmlTags,
  extractHtml,
  extractMarkdownImageUrls,
  extractUrl,
  FEED_ACCEPT_HEADER,
  FetchFailed,
  fetchGuarded,
  fetchGuardedBinaryResource,
  fetchGuardedResource,
  fetchPage,
  fetchYouTubeOEmbed,
  guardTarget,
  MAX_FETCH_BODY_BYTES,
  makeGuardedWebFetchLayer,
  parseYouTubeVideoUrl,
  rewriteMarkdownImageUrls,
  sanitize,
  sanitizeMarkdown,
  sanitizePlainTextSnapshot,
  stripUnresolvedEmbeddedImagePlaceholders,
  WebFetchService,
} from "./extract";
import { prepareFeedEntrySnapshotContent } from "./feeds";
import { rewriteMarkdownPreservingParity } from "./media-rehost";
import * as svgCss from "./svg-css";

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
  test("canonicalizes URLs idempotently by stripping tracking parameters, hashes, and trailing slashes", () => {
    const cases = [
      [
        "https://Example.COM/essays/metis/?utm_source=twitter&b=2&fbclid=xyz&a=1#section",
        "https://example.com/essays/metis?a=1&b=2",
      ],
      [
        "https://Example.COM/essays/metis///?utm_campaign=launch&ref=hn#top",
        "https://example.com/essays/metis",
      ],
      ["https://Example.COM:443/?gclid=123#frag", "https://example.com/"],
    ] as const;

    for (const [raw, expected] of cases) {
      const once = canonicalizeUrl(raw);
      expect(once).toBe(expected);
      expect(canonicalizeUrl(once)).toBe(once);
    }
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

  test("guardTarget refuses non-HTTP schemes, blocked IPv4/IPv6 ranges, and multi-answer DNS [control:blocked-targets]", async () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://example.com/archive.zip",
      "gopher://example.com/1",
      "javascript:alert(1)",
      "http://localhost/admin",
      "http://sub.localhost/admin",
      "http://127.0.0.1/secret",
      "http://127.255.255.254/secret",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/internal",
      "http://172.31.255.254/internal",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/cgnat",
      "http://100.127.255.254/cgnat",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:93.184.216.34]/",
    ];

    const layer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    for (const target of blockedUrls) {
      const exit = await Effect.runPromiseExit(
        Effect.provide(guardTarget(target), layer),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Option.getOrUndefined(Cause.failureOption(exit.cause));
        expect(err?.code).toBe("blocked_target");
      }
    }

    const multiAnswerLayer = makeGuardedWebFetchLayer({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const multiExit = await Effect.runPromiseExit(
      Effect.provide(
        guardTarget("https://dual.example/page"),
        multiAnswerLayer,
      ),
    );
    expect(Exit.isFailure(multiExit)).toBe(true);
    if (Exit.isFailure(multiExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(multiExit.cause));
      expect(err?.code).toBe("blocked_target");
    }

    const allowedExit = await Effect.runPromiseExit(
      Effect.provide(guardTarget("https://public.example/essay"), layer),
    );
    expect(Exit.isSuccess(allowedExit)).toBe(true);
  });

  test("keeps transient DNS lookup errors retryable while blocking private targets", async () => {
    const transientLayer = makeGuardedWebFetchLayer({
      lookup: async (hostname) => {
        const err = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
        throw Object.assign(err, { code: "EAI_AGAIN" });
      },
    });

    const guardExit = await Effect.runPromiseExit(
      Effect.provide(
        guardTarget("https://transient.example/article"),
        transientLayer,
      ),
    );
    expect(Exit.isFailure(guardExit)).toBe(true);
    if (Exit.isFailure(guardExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(guardExit.cause));
      expect(err?._tag).toBe("FetchFailed");
      expect(err?.code).toBe("dns_lookup_failed");
      if (err?._tag === "FetchFailed") {
        expect(err.retryable).toBe(true);
      }
    }

    const pageExit = await Effect.runPromiseExit(
      Effect.provide(
        fetchPage("https://transient.example/article"),
        transientLayer,
      ),
    );
    expect(Exit.isFailure(pageExit)).toBe(true);
    if (Exit.isFailure(pageExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(pageExit.cause));
      expect(err?.code).toBe("dns_lookup_failed");
      expect(err?.retryable).toBe(true);
    }

    const extractExit = await Effect.runPromiseExit(
      Effect.provide(
        extractUrl("https://transient.example/article"),
        transientLayer,
      ),
    );
    expect(Exit.isFailure(extractExit)).toBe(true);
    if (Exit.isFailure(extractExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(extractExit.cause));
      expect(err?.code).toBe("dns_lookup_failed");
    }

    const emptyDnsLayer = makeGuardedWebFetchLayer({
      lookup: async () => [],
    });
    const emptyExit = await Effect.runPromiseExit(
      Effect.provide(
        guardTarget("https://empty.example/article"),
        emptyDnsLayer,
      ),
    );
    expect(Exit.isFailure(emptyExit)).toBe(true);
    if (Exit.isFailure(emptyExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(emptyExit.cause));
      expect(err?._tag).toBe("FetchFailed");
      expect(err?.code).toBe("dns_lookup_failed");
    }

    const privateExit = await Effect.runPromiseExit(
      Effect.provide(guardTarget("http://127.0.0.1/secret"), transientLayer),
    );
    expect(Exit.isFailure(privateExit)).toBe(true);
    if (Exit.isFailure(privateExit)) {
      const err = Option.getOrUndefined(Cause.failureOption(privateExit.cause));
      expect(err?._tag).toBe("BlockedTarget");
      expect(err?.code).toBe("blocked_target");
    }
  });

  test("fetchGuarded pins resolved IP, blocks DNS rebinding to loopback, enforces 5 redirects and 5 MB limit", async () => {
    const secretHits: string[] = [];
    const server = http.createServer((req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath === "/ok") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><p>Pinned fetch ok</p></body></html>");
        return;
      }
      if (urlPath === "/redirect-to-loopback") {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      if (urlPath === "/secret") {
        secretHits.push(urlPath);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("TOP SECRET");
        return;
      }
      if (urlPath.startsWith("/hop/")) {
        const hop = Number(urlPath.slice("/hop/".length));
        if (hop < 6) {
          res.writeHead(302, { location: `/hop/${hop + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>Reached hop 6</p>");
        return;
      }
      if (urlPath === "/oversized") {
        res.writeHead(200, { "content-type": "text/html" });
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        for (let i = 0; i < 6; i += 1) {
          res.write(chunk);
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const pinnedTargets: string[] = [];
      const fixtureLayer = makeGuardedWebFetchLayer({
        lookup: async (hostname) => {
          if (hostname === "fixtures.example") {
            return [{ address: "93.184.216.34", family: 4 }];
          }
          return [{ address: "127.0.0.1", family: 4 }];
        },
        createConnection: (target) => {
          pinnedTargets.push(`${target.address}:${target.port}`);
          return net.connect({ host: "127.0.0.1", port });
        },
      });

      const okBody = await Effect.runPromise(
        Effect.provide(
          fetchGuarded(`http://fixtures.example:${port}/ok`),
          fixtureLayer,
        ),
      );
      expect(okBody).toContain("Pinned fetch ok");
      expect(pinnedTargets).toEqual([`93.184.216.34:${port}`]);

      const redirectBlocked = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://fixtures.example:${port}/redirect-to-loopback`),
          fixtureLayer,
        ),
      );
      expect(Exit.isFailure(redirectBlocked)).toBe(true);
      if (Exit.isFailure(redirectBlocked)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(redirectBlocked.cause),
        );
        expect(err?.code).toBe("blocked_target");
      }
      expect(secretHits).toEqual([]);

      const okFiveHops = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://fixtures.example:${port}/hop/1`),
          fixtureLayer,
        ),
      );
      expect(okFiveHops).toContain("Reached hop 6");

      const tooManyRedirects = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://fixtures.example:${port}/hop/0`),
          fixtureLayer,
        ),
      );
      expect(Exit.isFailure(tooManyRedirects)).toBe(true);
      if (Exit.isFailure(tooManyRedirects)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(tooManyRedirects.cause),
        );
        expect(err?.code).toBe("too_many_redirects");
      }

      const oversized = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://fixtures.example:${port}/oversized`),
          fixtureLayer,
        ),
      );
      expect(Exit.isFailure(oversized)).toBe(true);
      if (Exit.isFailure(oversized)) {
        const err = Option.getOrUndefined(Cause.failureOption(oversized.cause));
        expect(err?.code).toBe("body_too_large");
      }

      let dnsCalls = 0;
      let rebindSocketOpened = 0;
      const rebindLayer = makeGuardedWebFetchLayer({
        lookup: async () => {
          dnsCalls += 1;
          if (dnsCalls === 1) {
            return [{ address: "93.184.216.34", family: 4 }];
          }
          return [{ address: "127.0.0.1", family: 4 }];
        },
        createConnection: () => {
          rebindSocketOpened += 1;
          return net.connect({ host: "127.0.0.1", port });
        },
      });
      const rebindExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchGuarded(`http://rebind.example:${port}/secret`),
          rebindLayer,
        ),
      );
      expect(Exit.isFailure(rebindExit)).toBe(true);
      if (Exit.isFailure(rebindExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(rebindExit.cause),
        );
        expect(err?.code).toBe("blocked_target");
      }
      expect(rebindSocketOpened).toBe(0);
      expect(secretHits).toEqual([]);
    } finally {
      server.close();
    }
  });

  test("decodes gzip, deflate, and br responses before extraction and rejects oversized compressed or decompressed bodies", async () => {
    const gzipArticle = zlib.gzipSync(Buffer.from(SAMPLE_ARTICLE_HTML, "utf8"));
    const deflateArticle = zlib.deflateSync(
      Buffer.from(SAMPLE_ARTICLE_HTML, "utf8"),
    );
    const brArticle = zlib.brotliCompressSync(
      Buffer.from(SAMPLE_ARTICLE_HTML, "utf8"),
    );
    const stackedArticle = zlib.brotliCompressSync(gzipArticle);
    const gzipBomb = zlib.gzipSync(
      Buffer.alloc(MAX_FETCH_BODY_BYTES + 1024 * 1024, 0x61),
    );
    const oversizedWire = Buffer.alloc(2048, 0x42);

    const server = http.createServer((req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath === "/gzip") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        });
        res.end(gzipArticle);
        return;
      }
      if (urlPath === "/deflate") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "deflate",
        });
        res.end(deflateArticle);
        return;
      }
      if (urlPath === "/br") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "br",
        });
        res.end(brArticle);
        return;
      }
      if (urlPath === "/stacked") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip, br",
        });
        res.end(stackedArticle);
        return;
      }
      if (urlPath === "/gzip-bomb") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        });
        res.end(gzipBomb);
        return;
      }
      if (urlPath === "/wire-oversized") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        });
        res.write(oversizedWire);
        res.end();
        return;
      }
      if (urlPath === "/unsupported") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "zstd",
        });
        res.end(Buffer.from("compressed-unknown"));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const layer = makeGuardedWebFetchLayer({
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        createConnection: () => net.connect({ host: "127.0.0.1", port }),
      });

      const extractedGzip = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://compressed.example:${port}/gzip`),
          layer,
        ),
      );
      expect(extractedGzip.title).toBe("Metis and Memory");
      expect(extractedGzip.markdown).toContain("Resourceful intelligence");

      const deflateBody = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/deflate`),
          layer,
        ),
      );
      expect(deflateBody).toContain("<title>Metis and Memory</title>");

      const brBody = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/br`),
          layer,
        ),
      );
      expect(brBody).toContain("<title>Metis and Memory</title>");

      const stackedBody = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/stacked`),
          layer,
        ),
      );
      expect(stackedBody).toContain("<title>Metis and Memory</title>");

      expect(gzipBomb.byteLength).toBeLessThan(MAX_FETCH_BODY_BYTES);
      const bombExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/gzip-bomb`),
          layer,
        ),
      );
      expect(Exit.isFailure(bombExit)).toBe(true);
      if (Exit.isFailure(bombExit)) {
        const err = Option.getOrUndefined(Cause.failureOption(bombExit.cause));
        expect(err?.code).toBe("body_too_large");
        expect(err?.retryable).toBe(false);
      }

      const tightLayer = makeGuardedWebFetchLayer({
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        createConnection: () => net.connect({ host: "127.0.0.1", port }),
        maxBytes: 1024,
      });
      const wireExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/wire-oversized`),
          tightLayer,
        ),
      );
      expect(Exit.isFailure(wireExit)).toBe(true);
      if (Exit.isFailure(wireExit)) {
        const err = Option.getOrUndefined(Cause.failureOption(wireExit.cause));
        expect(err?.code).toBe("body_too_large");
        expect(err?.retryable).toBe(false);
      }

      const unsupportedExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://compressed.example:${port}/unsupported`),
          layer,
        ),
      );
      expect(Exit.isFailure(unsupportedExit)).toBe(true);
      if (Exit.isFailure(unsupportedExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(unsupportedExit.cause),
        );
        expect(err?.code).not.toBe("blocked_target");
        expect(err?.retryable).toBe(false);
      }
    } finally {
      server.close();
    }
  });

  test("sanitize strips script, iframe, event attributes, and javascript links across fetch extraction", async () => {
    const dirty = `<!doctype html>
      <html>
        <head><title>Safe Reading</title></head>
        <body>
          <article>
            <h1>Safe Reading</h1>
            <script>window.pwned = true;</script>
            <iframe src="https://evil.example/frame"></iframe>
            <p onclick="steal()">Spaced repetition works best when every archived Snapshot strips unsafe markup before storage in the reader database.</p>
            <p><img src="https://cdn.example.com/chart.png" alt="Chart" onerror="alert(1)" /></p>
            <p><a href="javascript:alert(2)" onmouseover="evil()">Bad link</a> and <a href="java&#x09;script:alert(3)">Obfuscated</a> and <a href="https://almetia.com/guide">Good link</a>.</p>
          </article>
        </body>
      </html>`;

    const cleaned = sanitize(dirty);
    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("window.pwned");
    expect(cleaned).not.toContain("<iframe");
    expect(cleaned).not.toContain("onerror");
    expect(cleaned).not.toContain("onclick");
    expect(cleaned).not.toContain("onmouseover");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).toContain("https://almetia.com/guide");
    expect(cleaned).toContain("https://cdn.example.com/chart.png");
    expect(sanitize(cleaned)).toBe(cleaned);

    const stubLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => dirty,
    });
    const extracted = await Effect.runPromise(
      Effect.provide(extractUrl("https://safe.example/post"), stubLayer),
    );
    expect(extracted.sanitizedHtml).not.toContain("<script");
    expect(extracted.sanitizedHtml).not.toContain("<iframe");
    expect(extracted.sanitizedHtml).not.toContain("onerror");
    expect(extracted.sanitizedHtml).not.toContain("onclick");
    expect(extracted.sanitizedHtml).not.toContain("javascript:");
    expect(extracted.markdown).not.toContain("javascript:");
    expect(extracted.markdown).not.toContain("<script");
    expect(extracted.markdown).not.toContain("onerror");
  });

  test("preserves literal HTML inside Markdown code spans and fences while stripping raw HTML outside code", async () => {
    const markdownArticle = [
      "# Button Component Guide",
      "",
      "> Keep Markdown blockquotes intact.",
      "",
      "Render a form action with a fenced example:",
      "",
      "```html",
      "<button>Save</button>",
      '<script>console.log("fence-example")</script>',
      "```",
      "",
      "<script>window.pwned = true;</script>",
      '<iframe src="https://evil.example/embed"></iframe>',
      "<script>alert(`template-xss`)</script>",
      '<img src="https://cdn.example.com/a.png" onerror="alert(`attr-xss`)" />',
      "",
      'Inline example `<button>Cancel</button>` and ``Use `<input type="text">` here``.',
      "",
      "If x<y then render `<button>Go</button>` safely.",
      "",
      "~~~html",
      '<iframe src="https://docs.example/frame"></iframe>',
      "~~~",
      "",
      "Avoid [bad link](javascript:alert(1)) and <javascript:alert(2)> outside code, keep <https://almetia.com>.",
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdownArticle);

    expect(cleaned).toContain("```html\n<button>Save</button>");
    expect(cleaned).toContain('<script>console.log("fence-example")</script>');
    expect(cleaned).toContain("`<button>Cancel</button>`");
    expect(cleaned).toContain('``Use `<input type="text">` here``');
    expect(cleaned).toContain("`<button>Go</button>`");
    expect(cleaned).toContain(
      '~~~html\n<iframe src="https://docs.example/frame"></iframe>\n~~~',
    );
    expect(cleaned).toContain("> Keep Markdown blockquotes intact.");
    expect(cleaned).toContain("<https://almetia.com>");
    expect(cleaned).not.toContain("window.pwned");
    expect(cleaned).not.toContain("evil.example");
    expect(cleaned).not.toContain("template-xss");
    expect(cleaned).not.toContain("attr-xss");
    expect(cleaned).not.toContain("onerror");
    expect(cleaned).not.toContain("javascript:alert(1)");
    expect(cleaned).not.toContain("javascript:alert(2)");
    expect(sanitizeMarkdown(cleaned)).toBe(cleaned);

    const htmlWithCodeExample = `<!doctype html>
      <html>
        <head><title>HTML Components</title></head>
        <body>
          <article>
            <h1>HTML Components</h1>
            <p>Technical articles often include literal markup snippets inside fenced code blocks and inline code spans so readers can copy exact tags.</p>
            <pre><code class="language-html">&lt;button&gt;Save&lt;/button&gt;</code></pre>
            <p>Use <code>&lt;button&gt;Cancel&lt;/button&gt;</code> for secondary actions in dialogs and forms.</p>
            <script>window.pwned = true;</script>
            <iframe src="https://evil.example/frame"></iframe>
          </article>
        </body>
      </html>`;

    const stubLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => htmlWithCodeExample,
    });
    const extracted = await Effect.runPromise(
      Effect.provide(extractUrl("https://docs.example/buttons"), stubLayer),
    );
    expect(extracted.markdown).toContain("<button>Save</button>");
    expect(extracted.markdown).toContain("<button>Cancel</button>");
    expect(extracted.markdown).not.toContain("window.pwned");
    expect(extracted.markdown).not.toContain("evil.example");
  });

  test("preserves IP literal hostname for TLS certificate verification while omitting SNI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-tls-ip-san-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=tls.example",
      "-addext",
      "subjectAltName=IP:93.184.216.34,IP:2001:db8::1,DNS:tls.example",
    ]);
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    const seenSni: (string | null)[] = [];
    const server = https.createServer({ key, cert }, (req, res) => {
      const servername =
        "servername" in req.socket && typeof req.socket.servername === "string"
          ? req.socket.servername
          : null;
      seenSni.push(servername);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body><p>Verified IP SAN</p></body></html>");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const dummySocket = new net.Socket();
      const ipv4Opts = buildPinnedTlsConnectOptions(
        {
          protocol: "https:",
          hostname: "93.184.216.34",
          port,
          address: "93.184.216.34",
          family: 4,
        },
        dummySocket,
      );
      expect(ipv4Opts.host).toBe("93.184.216.34");
      expect(ipv4Opts.servername).toBeUndefined();

      const ipv6Opts = buildPinnedTlsConnectOptions(
        {
          protocol: "https:",
          hostname: "2001:db8::1",
          port,
          address: "2001:db8::1",
          family: 6,
        },
        dummySocket,
      );
      expect(ipv6Opts.host).toBe("2001:db8::1");
      expect(ipv6Opts.servername).toBeUndefined();

      const dnsOpts = buildPinnedTlsConnectOptions(
        {
          protocol: "https:",
          hostname: "tls.example",
          port,
          address: "93.184.216.34",
          family: 4,
        },
        dummySocket,
      );
      expect(dnsOpts.servername).toBe("tls.example");
      dummySocket.destroy();

      const layer = makeGuardedWebFetchLayer({
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        createConnection: (target) => {
          const rawSocket = net.connect({ host: "127.0.0.1", port, family: 4 });
          return tls.connect({
            ...buildPinnedTlsConnectOptions(target, rawSocket),
            ca: cert,
          });
        },
      });

      const ipv4Body = await Effect.runPromise(
        Effect.provide(fetchGuarded(`https://93.184.216.34:${port}/ok`), layer),
      );
      expect(ipv4Body).toContain("Verified IP SAN");

      const ipv6Body = await Effect.runPromise(
        Effect.provide(fetchGuarded(`https://[2001:db8::1]:${port}/ok`), layer),
      );
      expect(ipv6Body).toContain("Verified IP SAN");

      const wrongIpExit = await Effect.runPromiseExit(
        Effect.provide(fetchGuarded(`https://198.51.100.10:${port}/ok`), layer),
      );
      expect(Exit.isFailure(wrongIpExit)).toBe(true);
      if (Exit.isFailure(wrongIpExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(wrongIpExit.cause),
        );
        expect(err?.code).toBe("network_error");
        expect(err?.reason).toContain("198.51.100.10");
      }

      const dnsBody = await Effect.runPromise(
        Effect.provide(fetchGuarded(`https://tls.example:${port}/ok`), layer),
      );
      expect(dnsBody).toContain("Verified IP SAN");
      expect(seenSni).toEqual([null, null, "tls.example"]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves backslash-escaped raw-text tags, unclosed tag prose, and extractUrl paragraphs while still stripping closed XSS", async () => {
    const rawTags = [
      "script",
      "style",
      "title",
      "textarea",
      "template",
      "iframe",
      "noscript",
      "svg",
      "math",
    ] as const;

    for (const tag of rawTags) {
      const escapedInput = `Put a \\<${tag}> tag in the head.\n\nSecond paragraph after ${tag}.`;
      const cleanedEscaped = sanitizeMarkdown(escapedInput);
      expect(cleanedEscaped).toBe(escapedInput);
      expect(sanitizeMarkdown(cleanedEscaped)).toBe(cleanedEscaped);

      const unclosedInput = `This week: why the <${tag}> tag blocks rendering.\n\nSecond paragraph after ${tag}.`;
      const cleanedHtml = sanitize(unclosedInput);
      expect(cleanedHtml).toBe(
        `This week: why the  tag blocks rendering.\n\nSecond paragraph after ${tag}.`,
      );
      expect(cleanedHtml).not.toContain(`<${tag}`);

      const cleanedMd = sanitizeMarkdown(unclosedInput);
      expect(cleanedMd).toBe(
        `This week: why the  tag blocks rendering.\n\nSecond paragraph after ${tag}.`,
      );
      expect(cleanedMd).not.toContain(`<${tag}`);
    }

    expect(
      sanitizeMarkdown(
        "Keep \\<script> here and <script>alert(1)</script> keep tail.",
      ),
    ).toBe("Keep \\<script&gt; here and  keep tail.");
    expect(
      sanitizeMarkdown(
        "Literal backslash before real \\\\<script>alert(1)</script> tail.",
      ),
    ).toBe("Literal backslash before real \\\\ tail.");

    expect(sanitize("<p>Before</p><script>alert(1)</script><p>After</p>")).toBe(
      "<p>Before</p><p>After</p>",
    );
    expect(
      sanitizeMarkdown("Before\n\n<script>alert(1)</script>\n\nAfter"),
    ).toBe("Before\n\nAfter");
    expect(sanitize("<scr<script>ipt>alert(1)")).toBe("alert(1)");
    expect(sanitize("<scr<style>ipt>alert(1)</script>")).toBe("");
    expect(sanitize("Before <script/>alert(1)</script> after")).toBe(
      "Before  after",
    );
    expect(sanitize("Before <script/> still here.\n\nSecond paragraph.")).toBe(
      "Before  still here.\n\nSecond paragraph.",
    );

    const htmlWithEscapedScriptProse = `<!doctype html>
      <html>
        <head><title>Script Loading Guide</title></head>
        <body>
          <article>
            <h1>Script Loading Guide</h1>
            <p>When browsers encounter a &lt;script&gt; tag in the document head, parsing pauses until the script downloads and executes unless defer is present.</p>
            <p>Second paragraph explains how defer preserves execution order across multiple external scripts while letting HTML parsing proceed without blocking.</p>
            <p>Third paragraph covers async scripts for independent analytics widgets that do not depend on DOM construction or other modules.</p>
            <script>window.pwned = true;</script>
          </article>
        </body>
      </html>`;

    const stubLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => htmlWithEscapedScriptProse,
    });
    const extracted = await Effect.runPromise(
      Effect.provide(
        extractUrl("https://docs.example/script-loading"),
        stubLayer,
      ),
    );
    expect(extracted.sanitizedHtml).toContain("&lt;script&gt;");
    expect(extracted.sanitizedHtml).toContain(
      "Second paragraph explains how defer preserves execution order",
    );
    expect(extracted.sanitizedHtml).toContain(
      "Third paragraph covers async scripts",
    );
    expect(extracted.sanitizedHtml).not.toContain("window.pwned");
    expect(extracted.markdown).toContain("\\<script>");
    expect(extracted.markdown).toContain(
      "Second paragraph explains how defer preserves execution order",
    );
    expect(extracted.markdown).toContain(
      "Third paragraph covers async scripts",
    );
    expect(extracted.markdown).not.toContain("window.pwned");
  });

  test("sanitizePlainTextSnapshot escapes plain text into paragraph HTML and safe Markdown without dropping tag pairs or emitting img elements", () => {
    const plainText =
      'Use <script>example</script>.\n\nMention <img> and <img src="x" onerror="alert(1)"> & \'quotes\' here.';
    const result = sanitizePlainTextSnapshot(plainText);

    expect(result.sanitizedHtml).toBe(
      "<p>Use &lt;script&gt;example&lt;/script&gt;.</p>\n<p>Mention &lt;img&gt; and &lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; &amp; &#39;quotes&#39; here.</p>",
    );
    expect(result.sanitizedHtml).not.toContain("<script");
    expect(result.sanitizedHtml).not.toContain("<img");
    expect(result.markdownContent).toBe(
      'Use \\<script>example\\</script>.\n\nMention \\<img> and \\<img src="x" onerror="alert(1)"> & \'quotes\' here.',
    );
    expect(sanitizeMarkdown(result.markdownContent)).toBe(
      result.markdownContent,
    );
  });

  test("preserves content after closed raw blocks and unclosed raw tags when earlier text contains İ", () => {
    const htmlWithDottedI =
      "<p>İstanbul</p><style>p{color:red}</style><script><p>Second paragraph.</p>";
    expect(sanitize(htmlWithDottedI)).toBe(
      "<p>İstanbul</p><p>Second paragraph.</p>",
    );
    expect(sanitizeMarkdown(htmlWithDottedI)).toBe(
      "<p>İstanbul</p><p>Second paragraph.</p>",
    );

    const htmlWithDottedIInsideStyle =
      "<p>İstanbul</p><style>/* İstanbul */</STYLE><script><p>Second paragraph.</p>";
    expect(sanitize(htmlWithDottedIInsideStyle)).toBe(
      "<p>İstanbul</p><p>Second paragraph.</p>",
    );
    expect(sanitizeMarkdown(htmlWithDottedIInsideStyle)).toBe(
      "<p>İstanbul</p><p>Second paragraph.</p>",
    );

    expect(
      sanitizeMarkdown(
        "İstanbul<style>/* İstanbul */</style>`<script>keep</script>`",
      ),
    ).toBe("İstanbul`<script>keep</script>`");
  });

  test("falls back across deduplicated validated DNS addresses on connection failure while blocking mixed private answers and never retrying HTTP failures", async () => {
    const server = http.createServer((req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath === "/article") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(SAMPLE_ARTICLE_HTML);
        return;
      }
      if (urlPath === "/server-error") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream failure");
        return;
      }
      if (urlPath === "/oversized") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(Buffer.alloc(2048, 0x61));
        return;
      }
      if (urlPath === "/bad-redirect") {
        res.writeHead(302);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const liveAddr = server.address();
    const livePort =
      typeof liveAddr === "object" && liveAddr !== null ? liveAddr.port : 0;

    const closedServer = net.createServer();
    await new Promise<void>((resolve) =>
      closedServer.listen(0, "127.0.0.1", resolve),
    );
    const closedAddr = closedServer.address();
    const closedPort =
      typeof closedAddr === "object" && closedAddr !== null
        ? closedAddr.port
        : 0;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const createHangingSocket = (): Duplex =>
      new Duplex({
        read() {},
        write(_chunk, _encoding, callback) {
          callback();
        },
      });

    try {
      let lookupCalls = 0;
      const attemptedTargets: string[] = [];
      const dualStackLayer = makeGuardedWebFetchLayer({
        lookup: async () => {
          lookupCalls += 1;
          return [
            { address: "2001:db8::1", family: 6 },
            { address: "2001:DB8::1", family: 6 },
            { address: "93.184.216.34", family: 4 },
          ];
        },
        createConnection: (target) => {
          attemptedTargets.push(`${target.address}:${String(target.family)}`);
          if (target.address === "93.184.216.34") {
            return net.connect({ host: "127.0.0.1", port: livePort });
          }
          return net.connect({ host: "127.0.0.1", port: closedPort });
        },
      });

      const pageHtml = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://dualstack.example:${livePort}/article`),
          dualStackLayer,
        ),
      );
      expect(pageHtml).toContain("<title>Metis and Memory</title>");
      expect(lookupCalls).toBe(1);
      expect(attemptedTargets).toEqual(["2001:db8::1:6", "93.184.216.34:4"]);

      attemptedTargets.length = 0;
      const extracted = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://dualstack.example:${livePort}/article`),
          dualStackLayer,
        ),
      );
      expect(extracted.title).toBe("Metis and Memory");
      expect(extracted.markdown).toContain("Resourceful intelligence");
      expect(attemptedTargets).toEqual(["2001:db8::1:6", "93.184.216.34:4"]);

      let stallLookupCalls = 0;
      const stallAttempts: string[] = [];
      const stalledFirstLayer = makeGuardedWebFetchLayer({
        timeoutMs: 400,
        lookup: async () => {
          stallLookupCalls += 1;
          return [
            { address: "2001:db8::2", family: 6 },
            { address: "93.184.216.34", family: 4 },
          ];
        },
        createConnection: (target) => {
          stallAttempts.push(`${target.address}:${String(target.family)}`);
          if (target.address === "93.184.216.34") {
            return net.connect({ host: "127.0.0.1", port: livePort });
          }
          return createHangingSocket();
        },
      });
      const recoveredHtml = await Effect.runPromise(
        Effect.provide(
          fetchPage(`http://blackhole.example:${livePort}/article`),
          stalledFirstLayer,
        ),
      );
      expect(recoveredHtml).toContain("<title>Metis and Memory</title>");
      expect(stallLookupCalls).toBe(1);
      expect(stallAttempts).toEqual(["2001:db8::2:6", "93.184.216.34:4"]);

      const allStalledAttempts: string[] = [];
      const allStalledLayer = makeGuardedWebFetchLayer({
        timeoutMs: 300,
        lookup: async () => [
          { address: "2001:db8::3", family: 6 },
          { address: "2001:db8::4", family: 6 },
        ],
        createConnection: (target) => {
          allStalledAttempts.push(target.address);
          return createHangingSocket();
        },
      });
      const allStalledExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://all-stalled.example:${livePort}/article`),
          allStalledLayer,
        ),
      );
      expect(Exit.isFailure(allStalledExit)).toBe(true);
      if (Exit.isFailure(allStalledExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(allStalledExit.cause),
        );
        expect(err?.code).toBe("network_error");
        expect(err?.retryable).toBe(true);
        expect(err?.reason).toContain("300ms");
      }
      expect(allStalledAttempts).toEqual(["2001:db8::3", "2001:db8::4"]);

      const noRetryAttempts: string[] = [];
      const noRetryLayer = makeGuardedWebFetchLayer({
        maxBytes: 1024,
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "93.184.216.35", family: 4 },
        ],
        createConnection: (target) => {
          noRetryAttempts.push(target.address);
          return net.connect({ host: "127.0.0.1", port: livePort });
        },
      });

      const nonRetryCases = [
        ["/server-error", "http_error"],
        ["/oversized", "body_too_large"],
        ["/bad-redirect", "invalid_redirect"],
      ] as const;

      for (const [path, expectedCode] of nonRetryCases) {
        noRetryAttempts.length = 0;
        const exit = await Effect.runPromiseExit(
          Effect.provide(
            fetchPage(`http://no-retry.example:${livePort}${path}`),
            noRetryLayer,
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Option.getOrUndefined(Cause.failureOption(exit.cause));
          expect(err?.code).toBe(expectedCode);
        }
        expect(noRetryAttempts).toEqual(["93.184.216.34"]);
      }

      let mixedConnects = 0;
      const mixedLayer = makeGuardedWebFetchLayer({
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        createConnection: () => {
          mixedConnects += 1;
          return net.connect({ host: "127.0.0.1", port: livePort });
        },
      });

      const mixedPageExit = await Effect.runPromiseExit(
        Effect.provide(
          fetchPage(`http://mixed.example:${livePort}/article`),
          mixedLayer,
        ),
      );
      expect(Exit.isFailure(mixedPageExit)).toBe(true);
      if (Exit.isFailure(mixedPageExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(mixedPageExit.cause),
        );
        expect(err?.code).toBe("blocked_target");
      }

      const mixedExtractExit = await Effect.runPromiseExit(
        Effect.provide(
          extractUrl(`http://mixed.example:${livePort}/article`),
          mixedLayer,
        ),
      );
      expect(Exit.isFailure(mixedExtractExit)).toBe(true);
      if (Exit.isFailure(mixedExtractExit)) {
        const err = Option.getOrUndefined(
          Cause.failureOption(mixedExtractExit.cause),
        );
        expect(err?.code).toBe("blocked_target");
      }
      expect(mixedConnects).toBe(0);
    } finally {
      server.close();
    }
  });

  test("fetchGuardedResource sends conditional feed headers, handles HTTP 304, and blocks private targets [criterion:B23-PARSE-1]", async () => {
    let observedAccept = "";
    let observedEtag = "";
    let observedIfMod = "";
    const server = http.createServer((req, res) => {
      observedAccept = String(req.headers.accept ?? "");
      observedEtag = String(req.headers["if-none-match"] ?? "");
      observedIfMod = String(req.headers["if-modified-since"] ?? "");
      if (observedEtag === '"feed-v1"') {
        res.writeHead(304, {
          etag: '"feed-v1"',
          "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT",
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/rss+xml",
        etag: '"feed-v1"',
        "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT",
      });
      res.end(
        "<rss version='2.0'><channel><title>Feed</title></channel></rss>",
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      server.close();
      throw new Error("Expected numeric port");
    }

    try {
      const opts = {
        lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
        createConnection: () =>
          net.connect({ host: "127.0.0.1", port: addr.port }),
        accept: FEED_ACCEPT_HEADER,
        allowNotModified: true,
      };

      const first = await fetchGuardedResource(
        `http://feed.example:${addr.port}/rss.xml`,
        opts,
      );
      expect(first.status).toBe("ok");
      if (first.status === "ok") {
        expect(first.etag).toBe('"feed-v1"');
        expect(first.lastModified).toBe("Mon, 01 Dec 2026 00:00:00 GMT");
        expect(first.contentType).toBe("application/rss+xml");
        expect(first.body).toContain("<rss");
      }
      expect(observedAccept).toBe(FEED_ACCEPT_HEADER);

      const second = await fetchGuardedResource(
        `http://feed.example:${addr.port}/rss.xml`,
        {
          ...opts,
          ifNoneMatch: '"feed-v1"',
          ifModifiedSince: "Mon, 01 Dec 2026 00:00:00 GMT",
        },
      );
      expect(second).toMatchObject({
        status: "not_modified",
        statusCode: 304,
        etag: '"feed-v1"',
      });
      expect(observedIfMod).toBe("Mon, 01 Dec 2026 00:00:00 GMT");

      let blockedCode = "";
      try {
        await fetchGuardedResource("http://127.0.0.1/private.xml", {
          allowNotModified: true,
        });
      } catch (err) {
        blockedCode =
          typeof err === "object" && err !== null && "code" in err
            ? String(err.code)
            : "";
      }
      expect(blockedCode).toBe("blocked_target");
    } finally {
      server.close();
    }
  });

  test("canonicalizes YouTube video URLs host-scoped while keeping non-YouTube t/list params and rejecting malformed IDs [criterion:B26-CANON-1] [prop:b26-youtube-canonicalize]", () => {
    const expected = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const variants = [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&si=abc123&feature=youtu.be&list=PL123&pp=ygU",
      "https://youtu.be/dQw4w9WgXcQ?si=xyz987&t=90",
      "https://m.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123&index=2",
      "https://youtube.com/shorts/dQw4w9WgXcQ?feature=share",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=15",
      "https://www.youtube.com/live/dQw4w9WgXcQ?si=live123",
    ];
    for (const raw of variants) {
      expect(canonicalizeUrl(raw)).toBe(expected);
      expect(canonicalizeYouTubeUrl(raw)).toBe(expected);
    }

    const nonYoutube =
      "https://docs.example.com/search?list=active&t=42&si=keep&feature=v2&pp=1&utm_source=x";
    expect(canonicalizeUrl(nonYoutube)).toBe(
      "https://docs.example.com/search?feature=v2&list=active&pp=1&si=keep&t=42",
    );
    expect(parseYouTubeVideoUrl(nonYoutube)).toEqual({ kind: "not_youtube" });

    expect(
      canonicalizeUrl(
        "https://www.youtube.com/playlist?list=PLxyz&si=drop&feature=share",
      ),
    ).toBe("https://www.youtube.com/playlist?list=PLxyz");

    const malformed = [
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=bad!chars12",
      "https://www.youtube.com/watch",
      "https://youtu.be/tooShort",
      "https://www.youtube.com/shorts/bad",
      "https://www.youtube.com/embed/12345",
    ];
    for (const bad of malformed) {
      expect(() => canonicalizeUrl(bad)).toThrow();
    }
  });

  test("extracts YouTube metadata exclusively from pinned https://www.youtube.com/oembed with https thumbnail validation and zero timedtext calls [criterion:B26-OEMBED-1] [prop:b26-youtube-oembed-ready]", async () => {
    const requestedUrls: string[] = [];
    const stubLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async (url: string) => {
        requestedUrls.push(url);
        return JSON.stringify({
          title: "How Memory Systems Work",
          author_name: "Systems Channel",
          author_url: "https://www.youtube.com/@systemschannel",
          thumbnail_url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
          thumbnail_width: 480,
          thumbnail_height: 360,
        });
      },
    });

    const extracted = await Effect.runPromise(
      Effect.provide(
        extractUrl("https://youtu.be/dQw4w9WgXcQ?t=12&si=track"),
        stubLayer,
      ),
    );

    expect(requestedUrls).toEqual([
      buildYouTubeOEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    ]);
    expect(requestedUrls.some((url) => url.includes("timedtext"))).toBe(false);
    expect(extracted.canonicalUrl).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(extracted.documentKind).toBe("video");
    expect(extracted.extractedWith).toBe("youtube_oembed");
    expect(extracted.title).toBe("How Memory Systems Work");
    expect(extracted.author).toBe("Systems Channel");
    expect(extracted.metadata).toEqual({
      provider: "youtube",
      videoId: "dQw4w9WgXcQ",
      channelName: "Systems Channel",
      channelUrl: "https://www.youtube.com/@systemschannel",
      thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      thumbnailWidth: 480,
      thumbnailHeight: 360,
      hasTranscript: false,
    });

    const badThumbLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () =>
        JSON.stringify({
          title: "Unsafe Thumbnail Video",
          author_name: "Tester",
          author_url: "javascript:alert(1)",
          thumbnail_url: "http://insecure.example.com/thumb.jpg",
        }),
    });
    const sanitized = await Effect.runPromise(
      Effect.provide(
        extractUrl("https://www.youtube.com/watch?v=abcDEF12345"),
        badThumbLayer,
      ),
    );
    expect(sanitized.metadata?.thumbnailUrl).toBeNull();
    expect(sanitized.metadata?.channelUrl).toBeNull();
    expect(sanitized.imageUrls).toEqual([]);

    await expect(
      fetchYouTubeOEmbed("https://example.com/not-youtube"),
    ).rejects.toThrow();
  });

  test("propagates post-redirect finalUrl into Defuddle and renderedFallback, skips UTF-8 decode on binary fetches, and validates renderer finalUrl [criterion:B07-EXTRACT-1]", async () => {
    const rawBinary = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x81,
    ]);
    const server = http.createServer((req, res) => {
      if (req.url === "/short") {
        res.writeHead(302, {
          location: `http://dest.example:${String(port)}/blog/2026/post`,
        });
        res.end();
        return;
      }
      if (req.url === "/blog/2026/post") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<html><body><article><h1>Redirected Essay</h1>` +
            `<p>${"Substantive body prose discussing thermodynamic measurements in living cells. ".repeat(8)}</p>` +
            `<figure><a href="full/diagram.png"><img src="assets/diagram.png" alt="Cell diagram"></a><figcaption>Caption text</figcaption></figure>` +
            `</article></body></html>`,
        );
        return;
      }
      if (req.url === "/spa-short") {
        res.writeHead(302, {
          location: `http://dest.example:${String(port)}/app/article`,
        });
        res.end();
        return;
      }
      if (req.url === "/app/article") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<html><body><div id="root"><p>Loading...</p></div></body></html>`,
        );
        return;
      }
      if (req.url === "/img.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(rawBinary);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    const port = addr.port;
    const publicDns = async (hostname: string) => {
      if (hostname === "short.example" || hostname === "dest.example") {
        return [{ address: "93.184.216.34", family: 4 as const }];
      }
      if (hostname === "evil.example") {
        return [{ address: "127.0.0.1", family: 4 as const }];
      }
      return [];
    };
    const connectToLocal = () =>
      net.createConnection({ host: "127.0.0.1", port });

    try {
      const layer = makeGuardedWebFetchLayer({
        lookup: publicDns,
        createConnection: connectToLocal,
      });
      const redirected = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://short.example:${String(port)}/short`),
          layer,
        ),
      );
      expect(redirected.imageUrls).toEqual([
        `http://dest.example:${String(port)}/blog/2026/assets/diagram.png`,
      ]);
      expect(redirected.markdown).toContain(
        `http://dest.example:${String(port)}/blog/2026/assets/diagram.png`,
      );

      let utf8DecodeCalls = 0;
      const origToString = Buffer.prototype.toString;
      Buffer.prototype.toString = function patchedToString(
        encoding?: BufferEncoding,
        start?: number,
        end?: number,
      ): string {
        if (
          this.byteLength === rawBinary.byteLength &&
          this[0] === 0x89 &&
          this[1] === 0x50 &&
          (encoding === undefined ||
            encoding === "utf8" ||
            encoding === "utf-8")
        ) {
          utf8DecodeCalls += 1;
        }
        return origToString.call(this, encoding, start, end);
      };
      try {
        const bin = await fetchGuardedBinaryResource(
          `http://dest.example:${String(port)}/img.png`,
          {
            lookup: publicDns,
            createConnection: connectToLocal,
          },
        );
        expect(Buffer.from(bin.bytes).equals(rawBinary)).toBe(true);
        expect(utf8DecodeCalls).toBe(0);
      } finally {
        Buffer.prototype.toString = origToString;
      }

      const fallbackCalls: string[] = [];
      const fallbackLayer = makeGuardedWebFetchLayer({
        lookup: publicDns,
        createConnection: connectToLocal,
        renderedFallback: async (url) => {
          fallbackCalls.push(url);
          return {
            html: `<html><body><article><h1>Hydrated SPA</h1><p>${"Hydrated essay body text for fallback verification across relative images. ".repeat(8)}</p><img src="media/chart.webp" alt="Chart"></article></body></html>`,
            finalUrl: `http://dest.example:${String(port)}/hydrated/post`,
          };
        },
      });
      const hydrated = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://short.example:${String(port)}/spa-short`),
          fallbackLayer,
        ),
      );
      expect(fallbackCalls).toEqual([
        `http://dest.example:${String(port)}/app/article`,
      ]);
      expect(hydrated.extractedWith).toBe("defuddle_playwright");
      expect(hydrated.imageUrls).toEqual([
        `http://dest.example:${String(port)}/hydrated/media/chart.webp`,
      ]);

      const blockedFallbackLayer = makeGuardedWebFetchLayer({
        lookup: publicDns,
        createConnection: connectToLocal,
        renderedFallback: async () => ({
          html: `<html><body><article><p>${"Blocked private redirect content should be rejected. ".repeat(10)}</p></article></body></html>`,
          finalUrl: "http://evil.example/internal",
        }),
      });
      const keptStatic = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://short.example:${String(port)}/spa-short`),
          blockedFallbackLayer,
        ),
      );
      expect(keptStatic.extractedWith).toBe("defuddle");

      const throwingFallbackLayer = makeGuardedWebFetchLayer({
        lookup: publicDns,
        createConnection: connectToLocal,
        renderedFallback: async () => {
          throw new Error("Renderer service down");
        },
      });
      const degraded = await Effect.runPromise(
        Effect.provide(
          extractUrl(`http://short.example:${String(port)}/spa-short`),
          throwingFallbackLayer,
        ),
      );
      expect(degraded.extractedWith).toBe("defuddle");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("balances nested Substack linked images in sanitizeMarkdown and rewrites Markdown images without touching code spans or alt text [criterion:B07-EXTRACT-1]", () => {
    const mediaUri = "almetia-media:11111111-1111-4111-8111-111111111111";
    const nestedUnsafeOuter =
      "[![Chart](https://cdn.example/a.png)](javascript:alert(1))";
    const cleanedOuter = sanitizeMarkdown(nestedUnsafeOuter);
    expect(cleanedOuter).not.toContain("javascript:");
    expect(cleanedOuter).toBe("![Chart](https://cdn.example/a.png)");

    const nestedUnsafeInner =
      "[![Chart](data:image/png;base64,AAAA)](https://example.com/full)";
    const cleanedInner = sanitizeMarkdown(nestedUnsafeInner);
    expect(cleanedInner).not.toContain("data:");
    expect(cleanedInner).not.toContain("![Chart](https://example.com/full)");

    expect(sanitizeMarkdown(`![Private](${mediaUri})`)).toBe(
      `![Private](${mediaUri})`,
    );

    const sampleMd = [
      "[![](https://substackcdn.com/image/a.png)](https://substackcdn.com/full/a.png)",
      '![Escaped \\] alt](https://cdn.example/with\\(paren\\).png "Caption")',
      "![https://cdn.example/same.png](https://cdn.example/same.png)",
      "![Angle](<https://cdn.example/path%201.webp>)",
      "Inline `![ignored](https://cdn.example/inline-code.png)` text",
      "```md",
      "![ignored](https://cdn.example/fenced-code.png)",
      "```",
    ].join("\n\n");

    const extracted = extractMarkdownImageUrls(sampleMd);
    expect(extracted).toEqual([
      "https://substackcdn.com/image/a.png",
      "https://cdn.example/with(paren).png",
      "https://cdn.example/same.png",
      "https://cdn.example/path%201.webp",
    ]);

    const rewritten = rewriteMarkdownImageUrls(
      sampleMd,
      new Map([
        [
          "https://substackcdn.com/image/a.png",
          "almetia-media:11111111-1111-4111-8111-111111111111",
        ],
        [
          "https://cdn.example/with(paren).png",
          "almetia-media:22222222-2222-4222-8222-222222222222",
        ],
        [
          "https://cdn.example/same.png",
          "almetia-media:33333333-3333-4333-8333-333333333333",
        ],
        [
          "https://cdn.example/path%201.webp",
          "almetia-media:44444444-4444-4444-8444-444444444444",
        ],
      ]),
    );
    expect(rewritten).toContain(
      "[![](almetia-media:11111111-1111-4111-8111-111111111111)](https://substackcdn.com/full/a.png)",
    );
    expect(rewritten).toContain(
      '![Escaped \\] alt](almetia-media:22222222-2222-4222-8222-222222222222 "Caption")',
    );
    expect(rewritten).toContain(
      "![https://cdn.example/same.png](almetia-media:33333333-3333-4333-8333-333333333333)",
    );
    expect(rewritten).toContain(
      "![Angle](almetia-media:44444444-4444-4444-8444-444444444444)",
    );
    expect(rewritten).toContain(
      "`![ignored](https://cdn.example/inline-code.png)`",
    );
    expect(rewritten).toContain(
      "![ignored](https://cdn.example/fenced-code.png)",
    );
  });

  test("degrades gracefully on invalid renderer config, streams renderer body limit, and enforces DNS lookup deadline", async () => {
    expect(
      createGuardedRenderedFallbackFromEnv({
        ALMETIA_RENDERED_HTML_ENDPOINT: "not-a-valid-url",
      }),
    ).toBeUndefined();
    expect(
      createGuardedRenderedFallbackFromEnv({
        ALMETIA_RENDERED_HTML_ENDPOINT: "ftp://renderer.example/render",
      }),
    ).toBeUndefined();

    let chunksPulled = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64).fill(0x61));
        if (chunksPulled >= 100) controller.close();
      },
    });
    const fallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.example/render",
      maxBytes: 128,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: async () =>
        new Response(oversizedStream, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    let fallbackErr: unknown;
    try {
      await fallback("https://example.com/page");
    } catch (err) {
      fallbackErr = err;
    }
    expect(fallbackErr).toBeInstanceOf(FetchFailed);
    if (fallbackErr instanceof FetchFailed) {
      expect(fallbackErr.code).toBe("body_too_large");
    }
    expect(chunksPulled).toBeLessThan(10);

    let dnsErr: unknown;
    try {
      await fetchGuardedBinaryResource("https://slow-dns.example/img.png", {
        timeoutMs: 60,
        lookup: () => new Promise(() => {}),
      });
    } catch (err) {
      dnsErr = err;
    }
    expect(dnsErr).toBeInstanceOf(FetchFailed);
    if (dnsErr instanceof FetchFailed) {
      expect(dnsErr.retryable).toBe(true);
      expect(dnsErr.reason).toMatch(/DNS lookup timed out/i);
    }
  });

  test("stripUnresolvedEmbeddedImagePlaceholders preserves alt text so Reader offsets do not shift", () => {
    const raw =
      "Before ![Diagram One](almetia-epub-asset:images/missing.png) and ![](almetia-cid:empty) after.";
    const stripped = stripUnresolvedEmbeddedImagePlaceholders(raw);
    expect(stripped).toBe("Before Diagram One and  after.");
    expect(stripped).not.toContain("almetia-epub-asset:");
    expect(stripped).not.toContain("almetia-cid:");
  });

  test("createGuardedRenderedFallback enforces one shared deadline across target DNS, HTTP stream, and finalUrl DNS", async () => {
    const slowTargetFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 25,
      lookup: () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve([{ address: "93.184.216.34", family: 4 }]),
            250,
          ),
        ),
      fetchFn: async () => new Response("<html></html>"),
    });
    const t0 = Date.now();
    let targetErr: unknown;
    try {
      await slowTargetFallback("https://slow-target.example/page");
    } catch (err) {
      targetErr = err;
    }
    expect(Date.now() - t0).toBeLessThan(150);
    expect(targetErr).toBeInstanceOf(FetchFailed);

    let lookupCount = 0;
    const slowFinalFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 25,
      lookup: () => {
        lookupCount += 1;
        if (lookupCount === 1) {
          return Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
        }
        return new Promise((resolve) =>
          setTimeout(
            () => resolve([{ address: "93.184.216.34", family: 4 }]),
            250,
          ),
        );
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            html: "<p>ok</p>",
            finalUrl: "https://slow-final.example/article",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const t1 = Date.now();
    let finalErr: unknown;
    try {
      await slowFinalFallback("https://fast-target.example/page");
    } catch (err) {
      finalErr = err;
    }
    expect(Date.now() - t1).toBeLessThan(150);
    expect(finalErr).toBeInstanceOf(FetchFailed);
  });

  test("extracts and rewrites Markdown image destinations containing apostrophes while preserving quoted titles", () => {
    const md = [
      "![cover](https://cdn.example/o'reilly.png)",
      "![titled](https://cdn.example/o'reilly-2.png \"O'Reilly (2026) Cover\")",
      "![single](https://cdn.example/d'angelo.png 'Caption with ) paren')",
    ].join("\n\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      "https://cdn.example/o'reilly.png",
      "https://cdn.example/o'reilly-2.png",
      "https://cdn.example/d'angelo.png",
    ]);

    const rewritten = rewriteMarkdownImageUrls(
      md,
      new Map([
        [
          "https://cdn.example/o'reilly.png",
          "almetia-media:11111111-1111-4111-8111-111111111111",
        ],
        [
          "https://cdn.example/o'reilly-2.png",
          "almetia-media:22222222-2222-4222-8222-222222222222",
        ],
        [
          "https://cdn.example/d'angelo.png",
          "almetia-media:33333333-3333-4333-8333-333333333333",
        ],
      ]),
    );
    expect(rewritten).toBe(
      [
        "![cover](almetia-media:11111111-1111-4111-8111-111111111111)",
        '![titled](almetia-media:22222222-2222-4222-8222-222222222222 "O\'Reilly (2026) Cover")',
        "![single](almetia-media:33333333-3333-4333-8333-333333333333 'Caption with ) paren')",
      ].join("\n\n"),
    );
  });

  test("createGuardedRenderedFallback cancels stalled or oversized streams once without awaiting hung cancel()", async () => {
    let stalledCancelCalls = 0;
    const stalledFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 25,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              stalledCancelCalls += 1;
              return new Promise(() => {});
            },
          }),
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    });

    const stalledOutcome = await Promise.race([
      stalledFallback("https://stalled-stream.example/page").then(
        () => "resolved" as const,
        (err) => err,
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
    ]);
    expect(stalledOutcome).toBeInstanceOf(FetchFailed);
    expect(stalledCancelCalls).toBe(1);

    let oversizedCancelCalls = 0;
    const oversizedFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 200,
      maxBytes: 16,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(64));
            },
            cancel() {
              oversizedCancelCalls += 1;
              return new Promise(() => {});
            },
          }),
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    });

    const oversizedOutcome = await Promise.race([
      oversizedFallback("https://oversized-stream.example/page").then(
        () => "resolved" as const,
        (err) => err,
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
    ]);
    expect(oversizedOutcome).toBeInstanceOf(FetchFailed);
    if (oversizedOutcome instanceof FetchFailed) {
      expect(oversizedOutcome.code).toBe("body_too_large");
    }
    expect(oversizedCancelCalls).toBe(1);
  });

  test("cancels oversized Content-Length renderer streams and bounds post-fallback finalUrl DNS validation to the shared deadline", async () => {
    let headerCancelCalls = 0;
    const headerOversizedFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 200,
      maxBytes: 16,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              headerCancelCalls += 1;
              return new Promise(() => {});
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/html",
              "content-length": "999999",
            },
          },
        ),
    });

    const headerOutcome = await Promise.race([
      headerOversizedFallback("https://oversized-cl.example/page").then(
        () => "resolved" as const,
        (err) => err,
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
    ]);
    expect(headerOutcome).toBeInstanceOf(FetchFailed);
    if (headerOutcome instanceof FetchFailed) {
      expect(headerOutcome.code).toBe("body_too_large");
    }
    expect(headerCancelCalls).toBe(1);

    const fastPublicLookup = async () => [
      { address: "93.184.216.34", family: 4 as const },
    ];
    const slowSecondaryLookup = async (host: string) => {
      if (host === "final-slow.example") {
        await new Promise((r) => setTimeout(r, 250));
      }
      return [{ address: "93.184.216.34", family: 4 as const }];
    };
    const renderedFallback = createGuardedRenderedFallback({
      endpointUrl: "https://renderer.internal.example/render",
      timeoutMs: 30,
      lookup: fastPublicLookup,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            html: "<article><h1>Rendered</h1><p>Plenty of rendered words to exceed the minimum word count threshold in extraction tests easily.</p></article>",
            finalUrl: "https://final-slow.example/article",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const layer = Layer.succeed(WebFetchService, {
      lookup: slowSecondaryLookup,
      fetchHtml: async () => "<html><body><p>JS shell</p></body></html>",
      fetchRenderedHtml: renderedFallback,
    });
    const t0 = Date.now();
    await Effect.runPromise(
      extractUrl("https://shell.example/post").pipe(Effect.provide(layer)),
    );
    expect(Date.now() - t0).toBeLessThan(150);
  });

  test("extractUrl preserves density-only srcset, picture source srcset, and lazy data-src images through Defuddle", async () => {
    const html = `<!doctype html><html><head><title>Responsive Images Essay</title></head><body><article><h1>Responsive Images Essay</h1><p>This article contains plenty of real prose words so Defuddle keeps the full article body and every responsive figure cleanly without falling back or discarding paragraphs.</p><p><img srcset="https://cdn.example/small.png 1x, https://cdn.example/large.png 2x" alt="Density Photo" /></p><picture><source srcset="/assets/hero-1x.webp 1x, /assets/hero-2x.webp 2x" /><img alt="Picture Hero" /></picture><p><img data-src="https://cdn.example/lazy-chart.png" alt="Lazy Chart" /></p></article></body></html>`;
    const layer = Layer.succeed(WebFetchService, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
      fetchHtml: async () => html,
    });

    const extracted = await Effect.runPromise(
      extractUrl("https://article.example/responsive-post").pipe(
        Effect.provide(layer),
      ),
    );
    expect(extracted.imageUrls).toContain("https://cdn.example/large.png");
    expect(extracted.imageUrls).toContain(
      "https://article.example/assets/hero-2x.webp",
    );
    expect(extracted.imageUrls).toContain("https://cdn.example/lazy-chart.png");
    expect(extracted.markdown).toContain(
      "![Density Photo](https://cdn.example/large.png)",
    );
  });

  test("extractUrl parses scientific-notation srcset density descriptors and prevents data-src previews from displacing normalized 2x images", async () => {
    const html = `<!doctype html><html><head><title>Sci Srcset Essay</title></head><body><article><h1>Sci Srcset Essay</h1><p>This article has plenty of body words so Defuddle keeps the full content and every image element intact without discarding paragraphs or falling back.</p><p><img srcset="https://cdn.example/sci-1x.png 1x, https://cdn.example/sci-2x.png 2e0x" alt="Sci Density" /></p><p><img src="https://cdn.example/low.png" data-src="https://cdn.example/preview.png" srcset="https://cdn.example/hi-1x.png 1x, https://cdn.example/hi-2x.png 2x" alt="No Preview Override" /></p></article></body></html>`;
    const layer = Layer.succeed(WebFetchService, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
      fetchHtml: async () => html,
    });

    const extracted = await Effect.runPromise(
      extractUrl("https://article.example/sci-srcset").pipe(
        Effect.provide(layer),
      ),
    );
    expect(extracted.imageUrls).toContain("https://cdn.example/sci-2x.png");
    expect(extracted.imageUrls).toContain("https://cdn.example/hi-2x.png");
    expect(extracted.imageUrls).not.toContain(
      "https://cdn.example/preview.png",
    );
  });

  test("extractUrl strips normalized picture source elements so Defuddle keeps 2e0x and comma-containing srcset images", async () => {
    const html = `<!doctype html><html><head><title>Picture Sci Srcset Essay</title></head><body><article><h1>Picture Sci Srcset Essay</h1><p>This article has plenty of body words so Defuddle keeps the full content and every picture element intact without discarding paragraphs or falling back.</p><picture><source srcset="https://cdn.example/one.png 1x, https://cdn.example/two.png 2e0x" /><img alt="Picture Sci" /></picture><picture><source data-lazy-srcset="https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg 2x" /><img src="https://cdn.example/low.png" alt="Picture Comma" /></picture></article></body></html>`;
    const layer = Layer.succeed(WebFetchService, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
      fetchHtml: async () => html,
    });

    const extracted = await Effect.runPromise(
      extractUrl("https://article.example/picture-sci-srcset").pipe(
        Effect.provide(layer),
      ),
    );
    expect(extracted.markdown).toContain(
      "![Picture Sci](https://cdn.example/two.png)",
    );
    expect(extracted.sanitizedHtml).toContain("https://cdn.example/two.png");
    expect(extracted.imageUrls).toContain("https://cdn.example/two.png");
    expect(extracted.imageUrls).not.toContain("https://cdn.example/one.png");
    expect(extracted.imageUrls).toContain(
      "https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg",
    );
  });

  test("does not let unclosed inline backticks consume a fenced code block on the next line", () => {
    const mdTriple = [
      "Paragraph ending with three literal backticks ```",
      "```",
      "![code-sample](https://cdn.example/sample.png)",
      "```",
      "",
      "![real-visible](https://cdn.example/visible.png)",
    ].join("\n");
    expect(extractMarkdownImageUrls(mdTriple)).toEqual([
      "https://cdn.example/visible.png",
    ]);

    const mdSingle = [
      "Paragraph ending with one literal backtick `",
      "```",
      "inline ` tick inside fence",
      "![code-sample](https://cdn.example/sample2.png)",
      "```",
      "![real-visible](https://cdn.example/visible2.png)",
    ].join("\n");
    expect(extractMarkdownImageUrls(mdSingle)).toEqual([
      "https://cdn.example/visible2.png",
    ]);
  });

  test("extracts and rewrites images with code in alt or title, next-line destinations, unmatched backticks before lists, and ignores blockquoted fences", () => {
    const md = [
      "![The `foo` output](https://cdn.example/alt-code.png)",
      "![Array `a[0]` and `]` value](https://cdn.example/alt-bracket.png)",
      '![Chart](https://cdn.example/title-code.png "Title with `code`")',
      "![Nextline](\n  https://cdn.example/nextline.png\n)",
      "Intro with unmatched `",
      "- ![List Img](https://cdn.example/list-img.png)",
      "- trailing ` tick",
      "",
      "> ```",
      "> ![Sample](https://cdn.example/bq-sample.png)",
      "> ```",
      "",
      "![Visible](https://cdn.example/bq-visible.png)",
      "`![In Code](https://cdn.example/in-code.png)`",
      "![Fake `](https://cdn.example/fake-split.png)` text",
    ].join("\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      "https://cdn.example/alt-code.png",
      "https://cdn.example/alt-bracket.png",
      "https://cdn.example/title-code.png",
      "https://cdn.example/nextline.png",
      "https://cdn.example/list-img.png",
      "https://cdn.example/bq-visible.png",
    ]);

    const rewritten = rewriteMarkdownImageUrls(
      md,
      new Map([
        [
          "https://cdn.example/alt-code.png",
          "almetia-media:11111111-1111-4111-8111-111111111111",
        ],
        [
          "https://cdn.example/title-code.png",
          "almetia-media:22222222-2222-4222-8222-222222222222",
        ],
        [
          "https://cdn.example/nextline.png",
          "almetia-media:33333333-3333-4333-8333-333333333333",
        ],
      ]),
    );
    expect(rewritten).toContain(
      "![The `foo` output](almetia-media:11111111-1111-4111-8111-111111111111)",
    );
    expect(rewritten).toContain(
      '![Chart](almetia-media:22222222-2222-4222-8222-222222222222 "Title with `code`")',
    );
    expect(rewritten).toContain(
      "![Nextline](\n  almetia-media:33333333-3333-4333-8333-333333333333\n)",
    );
    expect(rewritten).toContain(
      "> ![Sample](https://cdn.example/bq-sample.png)",
    );
  });

  test("decodes CommonMark HTML entities and numeric character references in Markdown image destinations", () => {
    const md = [
      "![Signed](https://cdn.example/img.png?token=abc&amp;signature=good)",
      "![Numeric](https://cdn.example/img.png?a=1&#38;b=2&#x26;c=3)",
      "![EscapedAmp](https://cdn.example/img.png?a=1\\&amp;b=2)",
    ].join("\n\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      "https://cdn.example/img.png?token=abc&signature=good",
      "https://cdn.example/img.png?a=1&b=2&c=3",
      "https://cdn.example/img.png?a=1&amp;b=2",
    ]);

    const rewritten = rewriteMarkdownImageUrls(
      md,
      new Map([
        [
          "https://cdn.example/img.png?token=abc&signature=good",
          "almetia-media:11111111-1111-4111-8111-111111111111",
        ],
      ]),
    );
    expect(rewritten).toContain(
      "![Signed](almetia-media:11111111-1111-4111-8111-111111111111)",
    );
  });

  test("ignores fenced code inside list items and does not let inner quoted fence markers close an outer blockquoted fence", () => {
    const md = [
      "- ```",
      "  ![Sample 1](https://cdn.example/list-sample-1.png)",
      "  ```",
      "",
      "![Real 1](https://cdn.example/list-real-1.png)",
      "",
      "10. Ordered item",
      "    ```",
      "    ![Sample 2](https://cdn.example/list-sample-2.png)",
      "    ```",
      "",
      "![Real 2](https://cdn.example/list-real-2.png)",
      "",
      "> ```",
      "> > ```",
      "> ![Sample 3](https://cdn.example/bq-inner-sample.png)",
      "> ```",
      "",
      "![Real 3](https://cdn.example/bq-inner-real.png)",
      "",
      "- > ```",
      "  > ![Sample 4](https://cdn.example/bq-in-list.png)",
      "  > ```",
      "",
      "> - ```",
      ">   ![Sample 5](https://cdn.example/list-in-bq.png)",
      ">   ```",
      "",
      "10. Multi-line item",
      "    Line with `unclosed backtick",
      "    ```",
      "    ![Sample 6](https://cdn.example/unclosed-in-list.png)",
      "    ```",
      "",
      "Example:",
      "",
      "    ![Indented](https://cdn.example/indented-code.png)",
      "",
      "Paragraph start",
      "    ![LazyReal](https://cdn.example/lazy-real.png)",
      "",
      "> ![QuotedNextLine](",
      "> https://cdn.example/quoted-next-line.png)",
    ].join("\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      "https://cdn.example/list-real-1.png",
      "https://cdn.example/list-real-2.png",
      "https://cdn.example/bq-inner-real.png",
      "https://cdn.example/lazy-real.png",
      "https://cdn.example/quoted-next-line.png",
    ]);
  });

  test("ignores indented code blocks after spaced thematic breaks and extracts images after non-interrupting ordered list numbers", () => {
    const afterHrCode = [
      "- - -",
      "    ![CodeFigure](https://cdn.example/after-hr-code.png)",
    ].join("\n");
    expect(extractMarkdownImageUrls(afterHrCode)).toEqual([]);

    const afterTwoDot = [
      "Paragraph text.",
      "2. ```",
      "   ![VisibleFigure](https://cdn.example/after-two-dot.png)",
    ].join("\n");
    expect(extractMarkdownImageUrls(afterTwoDot)).toEqual([
      "https://cdn.example/after-two-dot.png",
    ]);
  });

  test("decodes uppercase hex and full HTML5 named entities in Markdown image destinations per CommonMark 2.5", () => {
    const md = [
      "![Signed](https://cdn.example/figure&#X2D;1&lowbar;v2.png?token=abc&amp;signature=x)",
      "![Escaped](https://cdn.example/keep\\&lowbar;literal.png)",
      "![CaseSensitive](https://cdn.example/&Aacute;&aacute;.png)",
      "![Surrogate](https://cdn.example/bad&#0;&#xD800;&#x110000;.png)",
    ].join("\n\n");
    expect(extractMarkdownImageUrls(md)).toEqual([
      "https://cdn.example/figure-1_v2.png?token=abc&signature=x",
      "https://cdn.example/keep&lowbar;literal.png",
      "https://cdn.example/%C3%81%C3%A1.png",
      "https://cdn.example/bad%EF%BF%BD%EF%BF%BD%EF%BF%BD.png",
    ]);
  });

  test("preserves exact UTF-16 offsets when Markdown starts with a leading BOM", () => {
    const mediaRef = "almetia-media:11111111-1111-4111-8111-111111111111";
    const url = "https://cdn.example/figure(2026).png?signature=exact";
    const md =
      "\uFEFFIntro\n\n![Figure](https://cdn.example/figure\\(2026\\).png?signature=exact)\n\nAfter.";
    expect(extractMarkdownImageUrls(md)).toEqual([url]);
    expect(rewriteMarkdownImageUrls(md, new Map([[url, mediaRef]]))).toBe(
      `\uFEFFIntro\n\n![Figure](${mediaRef})\n\nAfter.`,
    );
    expect(
      sanitizeMarkdown(
        "\uFEFFUse `<script>keep</script>` and <script>drop</script>.",
      ),
    ).toBe("Use `<script>keep</script>` and .");
    expect(
      stripUnresolvedEmbeddedImagePlaceholders(
        "\uFEFF![Cover](almetia-cid:cover@example)",
      ),
    ).toBe("Cover");
  });

  test("resolves and sanitizes CommonMark reference-style images while preserving shared link definitions", () => {
    const signedUrl =
      "https://cdn.example/figure(2026).png?signature=exact-request-target";
    const sharedUrl = "https://cdn.example/shared.png";
    const collapsedUrl = "https://cdn.example/collapsed.png";
    const shortcutUrl = "https://cdn.example/shortcut.png";
    const md = [
      "🐝 Intro",
      "",
      "![Figure][FIG  1]",
      "",
      "![Collapsed][]",
      "",
      "![Shortcut]",
      "",
      "See [the link][shared] and ![Shared][shared].",
      "",
      "![Bad][xss]",
      "",
      `[fig 1]: <${signedUrl}>`,
      `[collapsed]: ${collapsedUrl}`,
      `[shortcut]: ${shortcutUrl}`,
      `[shared]: ${sharedUrl}`,
      "[xss]: javascript:alert(1)",
      "",
      "After.",
    ].join("\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      signedUrl,
      collapsedUrl,
      shortcutUrl,
      sharedUrl,
    ]);

    const cleaned = sanitizeMarkdown(md);
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).not.toContain("[fig 1]:");
    expect(cleaned).not.toContain("[collapsed]:");
    expect(cleaned).not.toContain("[shortcut]:");
    expect(cleaned).toContain(`[shared]: ${sharedUrl}`);
    expect(cleaned).toContain("See [the link][shared]");
    expect(extractMarkdownImageUrls(cleaned)).toEqual([
      signedUrl,
      collapsedUrl,
      shortcutUrl,
      sharedUrl,
    ]);

    const mediaRef = "almetia-media:11111111-1111-4111-8111-111111111111";
    const rewritten = rewriteMarkdownImageUrls(
      cleaned,
      new Map([[signedUrl, mediaRef]]),
    );
    expect(rewritten).toContain(`![Figure](${mediaRef})`);
  });

  test("preserves leading indented code blocks and literal iframe examples inside indented code blocks in sanitizeMarkdown", () => {
    const leadingCode = [
      "    ![Literal](https://cdn.example/leading-code.png)",
      "",
      "Reader text.",
    ].join("\n");
    const cleanedLeading = sanitizeMarkdown(leadingCode);
    expect(cleanedLeading).toBe(leadingCode);
    expect(extractMarkdownImageUrls(cleanedLeading)).toEqual([]);

    const cleanedBomLeading = sanitizeMarkdown(`\uFEFF${leadingCode}`);
    expect(cleanedBomLeading).toBe(leadingCode);
    expect(extractMarkdownImageUrls(cleanedBomLeading)).toEqual([]);

    const indentedIframeInList = [
      "- Main text",
      "",
      '      <iframe src="https://example.test/sample">Literal tutorial example</iframe>',
      "",
      "- More narrative.",
    ].join("\n");
    expect(sanitizeMarkdown(indentedIframeInList)).toBe(indentedIframeInList);
  });

  test("normalizes angle-bracketed reference image destinations containing spaces so extraction and parity rewrite succeed", () => {
    const markdown = [
      "Intro paragraph.",
      "",
      "![Figure][fig]",
      "",
      "![Signed][signed]",
      "",
      "[fig]: <https://cdn.example/figure one.png>",
      "[signed]: <https://cdn.example/figure (2026) one.png?signature=exact&expires=2000>",
    ].join("\n");
    const cleaned = sanitizeMarkdown(markdown);
    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual([
      "https://cdn.example/figure%20one.png",
      "https://cdn.example/figure%20(2026)%20one.png?signature=exact&expires=2000",
    ]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const ref2 = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([
        ["https://cdn.example/figure%20one.png", ref1],
        [
          "https://cdn.example/figure%20(2026)%20one.png?signature=exact&expires=2000",
          ref2,
        ],
      ]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(2);
    expect(result.markdown).toContain(`![Figure](${ref1})`);
    expect(result.markdown).toContain(`![Signed](${ref2})`);
  });

  test("preserves multiple blank lines inside unrelated fenced and indented code blocks during reference cleanup and placeholder stripping", () => {
    const fencedBlock = "```txt\nfirst line\n\n\nsecond line\n```";
    const indentedBlock = "    code line 1\n\n\n    code line 2";
    const withRef = [
      fencedBlock,
      "",
      indentedBlock,
      "",
      "![Figure][fig]",
      "",
      "[fig]: https://cdn.example/figure.png",
      "",
      "After.",
    ].join("\n");

    const cleaned = sanitizeMarkdown(withRef);
    expect(cleaned).toContain(fencedBlock);
    expect(cleaned).toContain(indentedBlock);
    expect(cleaned).toContain(
      "![Figure](https://cdn.example/figure.png)\n\nAfter.",
    );
    expect(cleaned).not.toContain("[fig]:");

    const withPlaceholder = [
      fencedBlock,
      "",
      "![](almetia-cid:missing-1)",
      "",
      "Trailing paragraph.",
    ].join("\n");
    const stripped = stripUnresolvedEmbeddedImagePlaceholders(withPlaceholder);
    expect(stripped).toContain(fencedBlock);
    expect(stripped).toBe(`${fencedBlock}\n\nTrailing paragraph.`);
  });

  test("preserves CommonMark wire URLs for backslash and C0 control entities across sanitizeMarkdown and parity rewrites", () => {
    const markdown = [
      "![Backslash][bs]",
      "",
      "![Control][ctrl]",
      "",
      "[bs]: http://fixture.almetia.test/assets/chart&#92;(1).png?sig=x+y&expires=20",
      "[ctrl]: http://fixture.almetia.test/assets/control.png?sig=x&#1;y(1)&expires=20",
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdown);
    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual([
      "http://fixture.almetia.test/assets/chart%5C(1).png?sig=x+y&expires=20",
      "http://fixture.almetia.test/assets/control.png?sig=x%EF%BF%BDy(1)&expires=20",
    ]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const ref2 = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([
        [urls[0] ?? "", ref1],
        [urls[1] ?? "", ref2],
      ]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(2);
  });

  test("normalizes reference images with bracketed alt text and nested-paren titles with zero Highlight parity skips", () => {
    const markdown = [
      "Before 🧭.",
      "",
      "![Revenue [USD]][chart]",
      "",
      "![Revenue [USD] and `[EUR]`][titled]",
      "",
      "[chart]: http://fixture.almetia.test/assets/paren(1).png",
      '[titled]: http://fixture.almetia.test/assets/paren(2).png "Notes ((USD))"',
      "",
      "After.",
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdown);
    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual([
      "http://fixture.almetia.test/assets/paren(1).png",
      "http://fixture.almetia.test/assets/paren(2).png",
    ]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const ref2 = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([
        [urls[0] ?? "", ref1],
        [urls[1] ?? "", ref2],
      ]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(2);
    expect(result.markdown).toContain(`![Revenue \\[USD\\]](${ref1})`);
    expect(result.markdown).toContain(
      `![Revenue \\[USD\\] and \`[EUR]\`](${ref2} "Notes ((USD\\)\\)")`,
    );
  });

  test("normalizes fresh inline images with parentheses, alt brackets, and title parens in sanitizeMarkdown for zero Highlight parity skips", () => {
    const markdown = [
      "Before 🧭.",
      "",
      "![Revenue](http://fixture.almetia.test/assets/paren(1).png)",
      "",
      '![Revenue [USD]](http://fixture.almetia.test/assets/paren(2).png "Notes (USD)")',
      "",
      "After.",
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdown);
    expect(sanitizeMarkdown(cleaned)).toBe(cleaned);
    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual([
      "http://fixture.almetia.test/assets/paren(1).png",
      "http://fixture.almetia.test/assets/paren(2).png",
    ]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const ref2 = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([
        [urls[0] ?? "", ref1],
        [urls[1] ?? "", ref2],
      ]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(2);
    expect(result.markdown).toContain(`![Revenue](${ref1})`);
    expect(result.markdown).toContain(
      `![Revenue \\[USD\\]](${ref2} "Notes (USD\\)")`,
    );
  });

  test("preserves CommonMark alt text for reference links inside image alt with zero Highlight parity skips", () => {
    const markdown = [
      "Before 🧭.",
      "",
      "![Revenue [USD][units]][chart]",
      "",
      "[units]: https://example.com/usd",
      "[chart]: http://fixture.almetia.test/assets/paren(1).png",
      "",
      "After.",
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdown);
    expect(cleaned).toContain(
      "![Revenue USD](http://fixture.almetia.test/assets/paren\\(1\\).png)",
    );
    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual(["http://fixture.almetia.test/assets/paren(1).png"]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([[urls[0] ?? "", ref1]]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(1);
    expect(result.markdown).toContain(`![Revenue USD](${ref1})`);
  });

  test("normalizes formatted links in alt text and 4-level nested images idempotently with zero Highlight parity skips", () => {
    const url = "http://fixture.almetia.test/assets/paren(1).png";
    const markdown = [
      `![x[_USD_](https://example.org)y](${url})`,
      "",
      `![Outer ![Inner ![Middle ![Deep](${url})](${url}?m)](${url}?i)](${url}?o)`,
    ].join("\n");

    const cleaned = sanitizeMarkdown(markdown);
    expect(sanitizeMarkdown(cleaned)).toBe(cleaned);
    expect(cleaned).toBe(
      [
        "![xUSDy](http://fixture.almetia.test/assets/paren\\(1\\).png)",
        "",
        "![Outer Inner Middle Deep](http://fixture.almetia.test/assets/paren\\(1\\).png?o)",
      ].join("\n"),
    );

    const urls = extractMarkdownImageUrls(cleaned);
    expect(urls).toEqual([url, `${url}?o`]);

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const ref2 = "almetia-media:22222222-2222-4222-8222-222222222222";
    const result = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([
        [url, ref1],
        [`${url}?o`, ref2],
      ]),
    );
    expect(result.paritySkipped).toEqual([]);
    expect(result.applied.size).toBe(2);
    expect(result.markdown).toContain(`![xUSDy](${ref1})`);
    expect(result.markdown).toContain(`![Outer Inner Middle Deep](${ref2})`);
  });

  test("preserves Reader paragraph blocks and avoids stray backslashes when flattening alt text with line-start hashes, email autolinks, and entities", () => {
    const hashMarkdown =
      "![A [B](https://example.com)\n\\# C](https://example.com/a.png)";
    const cleanedHash = sanitizeMarkdown(hashMarkdown);
    const hashProjection = projectMarkdownToReaderText(cleanedHash);
    expect(hashProjection.blocks.map((b) => b.kind)).toEqual(["paragraph"]);
    expect(hashProjection.plainText).toBe("A B # C");
    expect(extractMarkdownImageUrls(cleanedHash)).toEqual([
      "https://example.com/a.png",
    ]);

    const entityMarkdown =
      "![A [B](https://example.com) &lt;42@example.com&gt; &amp;copy;](https://example.com/a.png)";
    const cleanedEntity = sanitizeMarkdown(entityMarkdown);
    const entityProjection = projectMarkdownToReaderText(cleanedEntity);
    expect(entityProjection.plainText).not.toContain("\\");
    expect(extractMarkdownImageUrls(cleanedEntity)).toEqual([
      "https://example.com/a.png",
    ]);

    const ref = "almetia-media:11111111-1111-4111-8111-111111111111";
    const rewritten = rewriteMarkdownPreservingParity(
      cleanedHash,
      new Map([["https://example.com/a.png", ref]]),
    );
    expect(rewritten.paritySkipped).toEqual([]);
    expect(rewritten.applied.size).toBe(1);
  });

  test("normalizes images exposed after stripping leading HTML comments so sanitizeMarkdown is idempotent and preserves rehost parity", () => {
    const commentedInline =
      "<!-- note --> ![A [B](https://example.com)](https://example.com/a.png)";
    const commentedRef = [
      "<!-- note --> ![Caption][ref]",
      "",
      "[ref]: https://example.com/b(1).png",
    ].join("\n");

    const cleanedInline = sanitizeMarkdown(commentedInline);
    expect(cleanedInline).toBe("![A B](https://example.com/a.png)");
    expect(sanitizeMarkdown(cleanedInline)).toBe(cleanedInline);
    const inlineProj = projectMarkdownToReaderText(cleanedInline);
    expect(inlineProj.blocks[0]?.inlineSpans).toBeUndefined();

    const ref1 = "almetia-media:11111111-1111-4111-8111-111111111111";
    const rewrittenInline = rewriteMarkdownPreservingParity(
      cleanedInline,
      new Map([["https://example.com/a.png", ref1]]),
    );
    expect(rewrittenInline.paritySkipped).toEqual([]);
    expect(rewrittenInline.applied.size).toBe(1);

    const cleanedRef = sanitizeMarkdown(commentedRef);
    expect(cleanedRef).toBe("![Caption](https://example.com/b\\(1\\).png)");
    expect(sanitizeMarkdown(cleanedRef)).toBe(cleanedRef);
  });

  test("extractUrl reports external image URLs that survive only in sanitizedHtml such as images inside code elements", async () => {
    const html = `<!doctype html><html><head><title>Code Image Article</title></head><body><article><h1>Code Image Article</h1><p>This article includes enough prose words so Defuddle preserves the main content reliably alongside an inline code image element.</p><p><code><img src="https://example.com/a.png" alt="caption"></code></p></article></body></html>`;
    const layer = Layer.succeed(WebFetchService, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
      fetchHtml: async () => html,
    });

    const extracted = await Effect.runPromise(
      extractUrl("https://article.example/code-img").pipe(
        Effect.provide(layer),
      ),
    );
    expect(extracted.sanitizedHtml).toContain("https://example.com/a.png");
    expect(extracted.imageUrls).toContain("https://example.com/a.png");
  });

  test("keeps blockquoted multiline flattened images inside one Reader blockquote with zero rehost parity skips", () => {
    const markdown =
      "> ![A [B](https://example.com)\n> C](https://example.com/a.png)";
    const cleaned = sanitizeMarkdown(markdown);
    expect(cleaned).toBe("> ![A B\n> C](https://example.com/a.png)");

    const proj = projectMarkdownToReaderText(cleaned);
    expect(proj.blocks.map((b) => b.kind)).toEqual(["blockquote"]);
    expect(proj.plainText).toBe("A B C");

    const ref = "almetia-media:11111111-1111-4111-8111-111111111111";
    const rewritten = rewriteMarkdownPreservingParity(
      cleaned,
      new Map([["https://example.com/a.png", ref]]),
    );
    expect(rewritten.paritySkipped).toEqual([]);
    expect(rewritten.applied.size).toBe(1);
    expect(rewritten.markdown).toBe(`> ![A B\n> C](${ref})`);
  });

  test("renders literal angle brackets and clean spacing without raw character references in Reader for flattened captions", () => {
    const doubleNewlineCaption =
      "![[x](https://example.com)&#10;&#10;y](https://example.com/a.png)";
    const emailAngleCaption =
      "![[x](https://example.com) &lt;42@example.com&gt;](https://example.com/a.png)";

    const cleanedNewline = sanitizeMarkdown(doubleNewlineCaption);
    expect(cleanedNewline).toBe("![x\ny](https://example.com/a.png)");
    expect(projectMarkdownToReaderText(cleanedNewline).plainText).toBe("x y");
    expect(sanitizeMarkdown(cleanedNewline)).toBe(cleanedNewline);

    const cleanedEmail = sanitizeMarkdown(emailAngleCaption);
    expect(cleanedEmail).toBe(
      "![x <42@example.com\\>](https://example.com/a.png)",
    );
    expect(projectMarkdownToReaderText(cleanedEmail).plainText).toBe(
      "x <42@example.com>",
    );
    expect(sanitizeMarkdown(cleanedEmail)).toBe(cleanedEmail);

    const entityInLinkCaption =
      "![[x &amp;copy;](https://example.com)](https://example.com/a.png)";
    const uriAutolinkInLinkCaption =
      "![[x &lt;https://example.com&gt;](https://example.com)](https://example.com/a.png)";

    const cleanedEntityInLink = sanitizeMarkdown(entityInLinkCaption);
    expect(projectMarkdownToReaderText(cleanedEntityInLink).plainText).toBe(
      "x &copy;",
    );
    expect(sanitizeMarkdown(cleanedEntityInLink)).toBe(cleanedEntityInLink);

    const cleanedUriInLink = sanitizeMarkdown(uriAutolinkInLinkCaption);
    expect(projectMarkdownToReaderText(cleanedUriInLink).plainText).toBe(
      "x <https://example.com>",
    );
    expect(sanitizeMarkdown(cleanedUriInLink)).toBe(cleanedUriInLink);

    const nestedQuotedCaption =
      "> > ![A [B](https://example.com)\n> > \\# C](http://fixture.almetia.test/assets/feed.png)";
    const cleanedNested = sanitizeMarkdown(nestedQuotedCaption);
    expect(cleanedNested).toBe(
      ">> ![A B\n>> \\# C](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(projectMarkdownToReaderText(cleanedNested).plainText).toBe(
      "A B # C",
    );
    expect(sanitizeMarkdown(cleanedNested)).toBe(cleanedNested);

    const legacySnapshotId = "00000000-0000-4000-8000-000000000001";
    const legacyDuplicateProj = projectMarkdownToReaderText(
      "> > a\n> > a > a > a",
    );
    const legacyDupAnchor = buildHighlightAnchor({
      snapshotId: legacySnapshotId,
      plainText: legacyDuplicateProj.plainText,
      startOffset: 2,
      endOffset: 3,
    });
    expect(legacyDupAnchor.ok).toBe(true);
    if (legacyDupAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          legacyDuplicateProj.plainText,
          legacyDupAnchor.value,
          legacySnapshotId,
        ),
      ).toEqual({
        status: "exact",
        startOffset: 2,
        endOffset: 3,
        exact: "a",
      });
    }

    const legacySpanProj = projectMarkdownToReaderText(
      "> > Keep this\n> > passage intact.",
    );
    const spanStart = legacySpanProj.plainText.indexOf("Keep this > passage");
    expect(spanStart).toBeGreaterThanOrEqual(0);
    const legacySpanAnchor = buildHighlightAnchor({
      snapshotId: legacySnapshotId,
      plainText: legacySpanProj.plainText,
      startOffset: spanStart,
      endOffset: spanStart + "Keep this > passage".length,
    });
    expect(legacySpanAnchor.ok).toBe(true);
    if (legacySpanAnchor.ok) {
      expect(
        resolveHighlightAnchor(
          legacySpanProj.plainText,
          legacySpanAnchor.value,
          legacySnapshotId,
        ),
      ).toEqual({
        status: "exact",
        startOffset: spanStart,
        endOffset: spanStart + "Keep this > passage".length,
        exact: "Keep this > passage",
      });
    }
  });

  test("keeps list-quoted multiline captions on one list-item line so Reader never splits the image and rehosting has zero parity skips", () => {
    const listQuoted =
      "- > ![A [B](https://example.com)\n  > \\# C](http://fixture.almetia.test/assets/feed.png)";
    const plainListMultiline =
      "- ![First line\n  Second line](http://fixture.almetia.test/assets/feed.png)";

    const cleanedQuoted = sanitizeMarkdown(listQuoted);
    expect(cleanedQuoted).toBe(
      "- > ![A B \\# C](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(sanitizeMarkdown(cleanedQuoted)).toBe(cleanedQuoted);
    const quotedProj = projectMarkdownToReaderText(cleanedQuoted);
    expect(quotedProj.blocks.map((b) => b.kind)).toEqual(["list_item"]);
    expect(quotedProj.plainText).not.toContain("http://fixture.almetia.test");

    const ref = "almetia-media:11111111-1111-4111-8111-111111111111";
    const rewrittenQuoted = rewriteMarkdownPreservingParity(
      cleanedQuoted,
      new Map([["http://fixture.almetia.test/assets/feed.png", ref]]),
    );
    expect(rewrittenQuoted.paritySkipped).toEqual([]);
    expect(rewrittenQuoted.applied.size).toBe(1);

    const cleanedPlainList = sanitizeMarkdown(plainListMultiline);
    expect(cleanedPlainList).toBe(
      "- ![First line Second line](http://fixture.almetia.test/assets/feed.png)",
    );
    const rewrittenPlain = rewriteMarkdownPreservingParity(
      cleanedPlainList,
      new Map([["http://fixture.almetia.test/assets/feed.png", ref]]),
    );
    expect(rewrittenPlain.paritySkipped).toEqual([]);
    expect(rewrittenPlain.applied.size).toBe(1);
  });

  test("strips closed multiline title elements containing tilde lines in sanitizeMarkdown so prose and images remain visible", () => {
    const markdown = [
      "# Heading",
      "",
      "<title>Title",
      "",
      "~~~",
      "",
      "</title>",
      "",
      "Visible",
      "",
      "![A](http://fixture.almetia.test/assets/feed.png)",
    ].join("\n");
    const cleaned = sanitizeMarkdown(markdown);
    expect(cleaned).toBe(
      "# Heading\n\nVisible\n\n![A](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(extractMarkdownImageUrls(cleaned)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);
    const proj = projectMarkdownToReaderText(cleaned);
    expect(proj.blocks.map((b) => ({ kind: b.kind, text: b.text }))).toEqual([
      { kind: "heading", text: "Heading" },
      { kind: "paragraph", text: "Visible" },
      { kind: "paragraph", text: "A" },
    ]);
  });

  test("preserves tight-list fenced code blocks verbatim and rehosts images after list-item fences with Reader parity", () => {
    const tightListFence = [
      "- first",
      "- ~~~",
      "  code",
      "  ~~~",
      "- last",
    ].join("\n");
    expect(sanitizeMarkdown(tightListFence)).toBe(tightListFence);

    const listFenceWithImage = [
      "# Heading",
      "",
      "- ~~~html",
      "  <title>",
      "  ~~~",
      "",
      'See <img src="feed.png" alt="A">.',
      "",
      "Closing tag example: </title>.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>List Fence Parity Guard RSS</title>
          <item>
            <guid>urn:rss:list-fence-guard:1</guid>
            <title>List Fence With Image</title>
            <description><![CDATA[${listFenceWithImage}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r27.rss.xml",
    );
    const entry = parsed.entries[0];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toContain("- ~~~html\n  <title>\n  ~~~");
      expect(cleanedMarkdown).toContain(
        "See ![A](http://fixture.almetia.test/assets/feed.png).",
      );
      expect(sanitizeMarkdown(cleanedMarkdown)).toBe(cleanedMarkdown);

      const ref = "almetia-media:11111111-1111-4111-8111-111111111111";
      const baseProj = projectMarkdownToReaderText(cleanedMarkdown);
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([["http://fixture.almetia.test/assets/feed.png", ref]]),
      );
      expect(rewritten.paritySkipped).toEqual([]);
      expect(
        rewritten.applied.get("http://fixture.almetia.test/assets/feed.png"),
      ).toBe(ref);
      const afterProj = projectMarkdownToReaderText(rewritten.markdown);
      expect(areProjectionsParityEqual(baseProj, afterProj)).toBe(true);
      expect(afterProj.media.map((entry) => entry.mediaId)).toEqual([
        "11111111-1111-4111-8111-111111111111",
      ]);
    }
  });

  test("renders explicit Atom type=text ampersands and angle brackets as ordinary text without backticks or code spans", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Explicit Text Atom</title>
        <entry>
          <id>urn:atom:text-amp:1</id>
          <title>Logical Ampersands</title>
          <content type="text"><![CDATA[Stock A && Stock B]]></content>
        </entry>
        <entry>
          <id>urn:atom:text-amp:2</id>
          <title>Angles And Tags</title>
          <content type="text"><![CDATA[1 < 2 && 3 > 1 && a << b | List<Widget> | <script>alert(1)</script> | &#65; | <!-- hi --> | <42@example.com>]]></content>
        </entry>
        <entry>
          <id>urn:atom:text-amp:3</id>
          <title>Entities And Autolinks</title>
          <content type="text"><![CDATA[&copy; and &&copy; and <https://example.com> and ![Literal](http://fixture.almetia.test/assets/feed.png)]]></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(
      atom,
      "http://fixture.almetia.test/assets/r26.atom.xml",
    );

    const stockEntry = parsed.entries[0];
    expect(stockEntry).toBeDefined();
    if (stockEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(stockEntry);
      expect(cleanedMarkdown).toBe("Stock A && Stock B");
      expect(cleanedMarkdown).not.toContain("`");
      const proj = projectMarkdownToReaderText(cleanedMarkdown);
      expect(proj.plainText).toBe("Stock A && Stock B");
      expect(proj.blocks[0]?.inlineSpans ?? []).toEqual([]);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
    }

    const anglesEntry = parsed.entries[1];
    expect(anglesEntry).toBeDefined();
    if (anglesEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(anglesEntry);
      expect(cleanedMarkdown).not.toContain("`");
      const proj = projectMarkdownToReaderText(cleanedMarkdown);
      expect(proj.plainText).toBe(
        "1 < 2 && 3 > 1 && a << b | List<Widget> | <script>alert(1)</script> | &#65; | <!-- hi --> | <42@example.com>",
      );
      expect(proj.blocks[0]?.inlineSpans ?? []).toEqual([]);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
    }

    const entitiesEntry = parsed.entries[2];
    expect(entitiesEntry).toBeDefined();
    if (entitiesEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(entitiesEntry);
      expect(cleanedMarkdown).not.toContain("``");
      const proj = projectMarkdownToReaderText(cleanedMarkdown);
      expect(proj.plainText).toBe(
        "&copy; and &&copy; and <https://example.com> and ![Literal](http://fixture.almetia.test/assets/feed.png)",
      );
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
    }
  });

  test("preserves blockquotes, headings, and rehostable images around raw HTML during sanitizeMarkdown while still stripping quoted scripts", () => {
    const quotedMixed = [
      "> <div>",
      '> <img src="p.png" alt="Figure">',
      ">",
      "> # Keep Heading",
      ">",
      "> </div>",
    ].join("\n");
    const nestedQuotedMixed = [
      "> > <div>",
      '> > <img src="p.png" alt="Figure">',
      "> >",
      "> > # Keep Heading",
      "> >",
      "> > </div>",
    ].join("\n");
    const quotedWithFence = [
      "> <div>",
      ">",
      "> ```html",
      "> <script>literal()</script>",
      "> ```",
      ">",
      "> # Keep Heading",
      ">",
      "> </div>",
    ].join("\n");
    const listQuotedMixed = [
      "- > <div>",
      '  > <img src="p.png" alt="Figure">',
      "  >",
      "  > # Keep Heading",
      "  >",
      "  > </div>",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Quoted Mixed HTML RSS</title>
          <item>
            <guid>urn:rss:quoted-mixed:1</guid>
            <title>Quoted Mixed</title>
            <description><![CDATA[${quotedMixed}]]></description>
          </item>
          <item>
            <guid>urn:rss:quoted-mixed:2</guid>
            <title>Nested Quoted Mixed</title>
            <description><![CDATA[${nestedQuotedMixed}]]></description>
          </item>
          <item>
            <guid>urn:rss:quoted-mixed:3</guid>
            <title>Quoted With Fence</title>
            <description><![CDATA[${quotedWithFence}]]></description>
          </item>
          <item>
            <guid>urn:rss:quoted-mixed:4</guid>
            <title>List Quoted Mixed</title>
            <description><![CDATA[${listQuotedMixed}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/base/feed.xml");

    const expectedCases: readonly (readonly [number, string])[] = [
      [
        0,
        [
          "> <div></div>",
          ">",
          "> ![Figure](https://example.test/base/p.png)",
          ">",
          "> # Keep Heading",
        ].join("\n"),
      ],
      [
        1,
        [
          "> > <div></div>",
          "> >",
          "> > ![Figure](https://example.test/base/p.png)",
          "> >",
          "> > # Keep Heading",
        ].join("\n"),
      ],
      [
        3,
        [
          "- > <div></div>",
          "  >",
          "  > ![Figure](https://example.test/base/p.png)",
          "  >",
          "  > # Keep Heading",
        ].join("\n"),
      ],
    ];
    for (const [entryIdx, expectedMarkdown] of expectedCases) {
      const entry = parsed.entries[entryIdx];
      expect(entry).toBeDefined();
      if (entry === undefined) continue;
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toBe(expectedMarkdown);
      expect(sanitizeMarkdown(cleanedMarkdown)).toBe(cleanedMarkdown);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/base/p.png",
      ]);
      const ref = "almetia-media:11111111-1111-4111-8111-111111111111";
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([["https://example.test/base/p.png", ref]]),
      );
      expect(rewritten.paritySkipped).toEqual([]);
      expect(rewritten.applied.size).toBe(1);
    }

    const fenceEntry = parsed.entries[2];
    expect(fenceEntry).toBeDefined();
    if (fenceEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(fenceEntry);
      expect(cleanedMarkdown).not.toContain("&gt;");
      expect(cleanedMarkdown).toContain(
        "> ```html\n> <script>literal()</script>\n> ```",
      );
      expect(cleanedMarkdown).toContain("> # Keep Heading");
      expect(sanitizeMarkdown(cleanedMarkdown)).toBe(cleanedMarkdown);
    }

    const quotedScript = [
      "> <script>",
      ">",
      "> alert(1)",
      ">",
      "> </script>",
      ">",
      "> Safe quoted text",
    ].join("\n");
    expect(sanitizeMarkdown(quotedScript)).toBe("> Safe quoted text");

    const scriptWithGtLine = [
      "<script>",
      "> alert(1)",
      "</script>",
      "",
      "After script",
    ].join("\n");
    expect(sanitizeMarkdown(scriptWithGtLine)).toBe("After script");

    const inlineCodeBeforeGt = "`code`> <em>hi</em>";
    expect(sanitizeMarkdown(inlineCodeBeforeGt)).toBe("`code`&gt; <em>hi</em>");
  });

  test("preserves ordered-list blockquote marker and following content when script stripping removes the first quoted line", () => {
    const orderedQuotedWithCode = [
      "10. > <script></script>",
      "    >",
      "    > `x`",
      "    > # H",
      "    > ![A](https://example.test/p.png)",
    ].join("\n");
    const expectedWithCode = [
      "10. > `x`",
      "    > # H",
      "    > ![A](https://example.test/p.png)",
    ].join("\n");
    const cleanedDirect = sanitizeMarkdown(orderedQuotedWithCode);
    expect(cleanedDirect).toBe(expectedWithCode);
    expect(sanitizeMarkdown(cleanedDirect)).toBe(cleanedDirect);
    expect(extractMarkdownImageUrls(cleanedDirect)).toEqual([
      "https://example.test/p.png",
    ]);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Ordered List Script RSS</title>
          <item>
            <guid>urn:rss:ordered-list-script:1</guid>
            <title>Ordered List Script</title>
            <description><![CDATA[${orderedQuotedWithCode}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");
    const entry = parsed.entries[0];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toBe(expectedWithCode);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
    }

    const withFollowingRawHtml = [
      "10. > <script></script>",
      "    >",
      "    > `x`",
      "    > <div>",
      "    >",
      "    > # H",
      "    >",
      "    > </div>",
      "    > ![A](https://example.test/p.png)",
    ].join("\n");
    const cleanedFollowingHtml = sanitizeMarkdown(withFollowingRawHtml);
    expect(cleanedFollowingHtml).not.toContain("&gt;");
    expect(cleanedFollowingHtml).toContain("10. > `x`");
    expect(cleanedFollowingHtml).toContain("    > # H");
    expect(extractMarkdownImageUrls(cleanedFollowingHtml)).toEqual([
      "https://example.test/p.png",
    ]);

    const separatedByBlankQuote = [
      "10. > <script></script>",
      "",
      "    > `x`",
      "    > # H",
      "    > ![A](https://example.test/p.png)",
    ].join("\n");
    expect(sanitizeMarkdown(separatedByBlankQuote)).toBe(expectedWithCode);

    const separatedByBlankHeading = [
      "10. > <script></script>",
      "",
      "    # H",
      "",
      "    ![A](https://example.test/p.png)",
    ].join("\n");
    const cleanedBlankHeading = sanitizeMarkdown(separatedByBlankHeading);
    expect(cleanedBlankHeading).toBe(
      ["10. # H", "", "    ![A](https://example.test/p.png)"].join("\n"),
    );
    expect(extractMarkdownImageUrls(cleanedBlankHeading)).toEqual([
      "https://example.test/p.png",
    ]);

    expect(sanitizeMarkdown("- > <script></script>")).toBe("");
  });

  test("preserves tab-indented list blockquote continuations and promotes their list markers after script stripping", () => {
    const tabQuotedImg = [
      "10. > <script></script>",
      "\t> ![A](https://example.test/p.png)",
    ].join("\n");
    const tabQuotedWithCode = [
      "10. > <script></script>",
      "\t>",
      "\t> `x`",
      "\t> # H",
      "\t> ![A](https://example.test/p.png)",
    ].join("\n");
    const tabSeparatedByBlank = [
      "10. > <script></script>",
      "",
      "\t> ![A](https://example.test/p.png)",
    ].join("\n");
    const unorderedTabQuoted = [
      "- > <script></script>",
      "\t> ![A](https://example.test/p.png)",
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Tab List Quote RSS</title>
          <item>
            <guid>urn:rss:tab-list-quote:1</guid>
            <title>Tab Quoted Img</title>
            <description><![CDATA[${tabQuotedImg}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");
    const entry = parsed.entries[0];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toBe("10. > ![A](https://example.test/p.png)");
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
    }

    const cleanedWithCode = sanitizeMarkdown(tabQuotedWithCode);
    expect(cleanedWithCode).toBe(
      ["10. > `x`", "\t> # H", "\t> ![A](https://example.test/p.png)"].join(
        "\n",
      ),
    );
    expect(extractMarkdownImageUrls(cleanedWithCode)).toEqual([
      "https://example.test/p.png",
    ]);

    expect(sanitizeMarkdown(tabSeparatedByBlank)).toBe(
      "10. > ![A](https://example.test/p.png)",
    );
    expect(sanitizeMarkdown(unorderedTabQuoted)).toBe(
      "- > ![A](https://example.test/p.png)",
    );
  });

  test("preserves deep-indented quoted headings after inline HTML following inline code in a list quote", () => {
    const htmlAfterInlineCode = [
      "10. > <script></script>",
      "    > `x` <em>y</em>",
      "    > # H",
    ].join("\n");
    expect(sanitizeMarkdown(htmlAfterInlineCode)).toBe(
      ["10. > `x` <em>y</em>", "    > # H"].join("\n"),
    );

    const tabHtmlAfterInlineCode = [
      "10. > <script></script>",
      "\t> `x` <em>y</em>",
      "\t> # H",
    ].join("\n");
    expect(sanitizeMarkdown(tabHtmlAfterInlineCode)).toBe(
      ["10. > `x` <em>y</em>", "\t> # H"].join("\n"),
    );

    const multipleInlineHtmlLines = [
      "10. > <script></script>",
      "    > `x` <span>a</span>",
      "    > <em>b</em>",
      "    > # H",
    ].join("\n");
    const cleanedMulti = sanitizeMarkdown(multipleInlineHtmlLines);
    expect(cleanedMulti).not.toContain("&gt;");
    expect(cleanedMulti).toBe(
      ["10. > `x` <span>a</span>", "    > <em>b</em>", "    > # H"].join("\n"),
    );

    const lazyParagraphContinuation = [
      "hello `x` <em>y</em>",
      "    > <em>z</em>",
    ].join("\n");
    expect(sanitizeMarkdown(lazyParagraphContinuation)).toBe(
      ["hello `x` <em>y</em>", "    &gt; <em>z</em>"].join("\n"),
    );
  });

  test("escapes literal Markdown image syntax from Atom XHTML CDATA and HTML text nodes so it renders verbatim without rehosting", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Literal CDATA Markdown Atom</title>
        <entry>
          <id>urn:atom:cdata-md:1</id>
          <title>CDATA Image Example</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p><![CDATA[![A](https://example.test/p.png)]]></h:p></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:cdata-md:2</id>
          <title>Split Span And Backslash</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p>!<h:span>[A](https://example.test/p.png)</h:span> and !\\<h:span>[B](https://example.test/b.png)</h:span></h:p></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:cdata-md:3</id>
          <title>Reference Image Text And Real Img</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p><![CDATA[![A][r]]]></h:p><h:p><![CDATA[[r]: https://example.test/ref.png]]></h:p><h:img src="https://example.test/real.png" alt="Real"/></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:cdata-md:4</id>
          <title>Direct Div Text</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><![CDATA[![A](https://example.test/direct.png)]]></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:cdata-md:5</id>
          <title>CDATA Raw Html Tag</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p><![CDATA[<img src="https://example.test/html-cdata.png"/>]]></h:p></h:div></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.test/feed.atom");

    const cdataEntry = parsed.entries[0];
    expect(cdataEntry).toBeDefined();
    if (cdataEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(cdataEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "![A](https://example.test/p.png)",
      );
    }

    const splitEntry = parsed.entries[1];
    expect(splitEntry).toBeDefined();
    if (splitEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(splitEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "![A](https://example.test/p.png) and !\\[B](https://example.test/b.png)",
      );
    }

    const refAndRealEntry = parsed.entries[2];
    expect(refAndRealEntry).toBeDefined();
    if (refAndRealEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(refAndRealEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/real.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toContain(
        "![A][r]",
      );
    }

    const directDivEntry = parsed.entries[3];
    expect(directDivEntry).toBeDefined();
    if (directDivEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(directDivEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "![A](https://example.test/direct.png)",
      );
    }

    const htmlCdataEntry = parsed.entries[4];
    expect(htmlCdataEntry).toBeDefined();
    if (htmlCdataEntry !== undefined) {
      const { cleanedMarkdown, sanitizedHtml } =
        prepareFeedEntrySnapshotContent(htmlCdataEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      expect(sanitizedHtml).not.toContain("<img");
    }
  });

  test("escapes a literal exclamation mark before an HTML hyperlink so it stays a clickable link instead of an image", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Bang Link Feed</title>
          <item>
            <guid>urn:rss:bang-link:1</guid>
            <title>Direct Bang Before Link</title>
            <description><![CDATA[<p>!<a href="https://example.test/p.png">A</a></p>]]></description>
          </item>
          <item>
            <guid>urn:rss:bang-link:2</guid>
            <title>Span Bang Before Link</title>
            <description><![CDATA[<p><span>!</span><a href="https://example.test/p.png">A</a></p>]]></description>
          </item>
          <item>
            <guid>urn:rss:bang-link:3</guid>
            <title>Div Bang Before Link</title>
            <description><![CDATA[<div>!<a href="https://example.test/p.png">A</a></div>]]></description>
          </item>
          <item>
            <guid>urn:rss:bang-link:4</guid>
            <title>Backslash Bang Before Link</title>
            <description><![CDATA[<p>\\!<a href="https://example.test/p.png">A</a></p>]]></description>
          </item>
          <item>
            <guid>urn:rss:bang-link:5</guid>
            <title>Bang Before Linked Image</title>
            <description><![CDATA[<p>!<a href="https://example.test/p.png"><img src="https://example.test/q.png" alt="B"/></a></p>]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");

    for (const idx of [0, 1, 2]) {
      const entry = parsed.entries[idx];
      expect(entry).toBeDefined();
      if (entry === undefined) continue;
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toBe("\\![A](https://example.test/p.png)");
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("!A");
      expect(projected.blocks[0]?.inlineSpans).toEqual([
        { startOffset: 1, endOffset: 2, href: "https://example.test/p.png" },
      ]);
    }

    const slashEntry = parsed.entries[3];
    expect(slashEntry).toBeDefined();
    if (slashEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(slashEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("\\!A");
      expect(projected.blocks[0]?.inlineSpans).toEqual([
        { startOffset: 2, endOffset: 3, href: "https://example.test/p.png" },
      ]);
    }

    const linkedImgEntry = parsed.entries[4];
    expect(linkedImgEntry).toBeDefined();
    if (linkedImgEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(linkedImgEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/q.png",
      ]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("!B");
      expect(projected.blocks[0]?.inlineSpans).toEqual([
        { startOffset: 1, endOffset: 2, href: "https://example.test/p.png" },
      ]);
    }
  });

  test("escapes literal backticks and leading tilde fences in HTML text nodes so real images stay visible and backtick-wrapped CDATA has no stray backslash", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Literal Backtick HTML Feed</title>
          <item>
            <guid>urn:rss:tick:1</guid>
            <title>Single Backticks Around Image</title>
            <description><![CDATA[<p>&#96;<img src="https://example.test/p.png" alt="A"/>&#96;</p>]]></description>
          </item>
          <item>
            <guid>urn:rss:tick:2</guid>
            <title>Double Backticks Around Image</title>
            <description><![CDATA[<p>&#96;&#96;<img src="https://example.test/p.png" alt="A"/>&#96;&#96;</p>]]></description>
          </item>
          <item>
            <guid>urn:rss:tick:3</guid>
            <title>Backslash Before Backtick And Image</title>
            <description><![CDATA[<p>\\&#96;<img src="https://example.test/p.png" alt="A"/>&#96;</p>]]></description>
          </item>
          <item>
            <guid>urn:rss:tick:4</guid>
            <title>Literal Tilde Fence Paragraphs Around Image</title>
            <description><![CDATA[<p>~~~</p><p><img src="https://example.test/p.png" alt="A"/></p><p>~~~</p>]]></description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.test/feed.xml");

    const singleEntry = parsedRss.entries[0];
    expect(singleEntry).toBeDefined();
    if (singleEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(singleEntry);
      expect(cleanedMarkdown).toBe("\\`![A](https://example.test/p.png)\\`");
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("`A`");
      expect(projected.blocks[0]?.inlineSpans ?? []).toEqual([]);
    }

    const doubleEntry = parsedRss.entries[1];
    expect(doubleEntry).toBeDefined();
    if (doubleEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(doubleEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("``A``");
    }

    const slashTickEntry = parsedRss.entries[2];
    expect(slashTickEntry).toBeDefined();
    if (slashTickEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(slashTickEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("\\`A`");
    }

    const tildeEntry = parsedRss.entries[3];
    expect(tildeEntry).toBeDefined();
    if (tildeEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(tildeEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "~~~\n\nA\n\n~~~",
      );
    }

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Backtick CDATA Atom</title>
        <entry>
          <id>urn:atom:cdata-tick:1</id>
          <title>Backtick Wrapped Literal Image</title>
          <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p><![CDATA[\`![A](https://example.test/p.png)\`]]></p></div></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://example.test/feed.xml");
    const cdataEntry = parsedAtom.entries[0];
    expect(cdataEntry).toBeDefined();
    if (cdataEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(cdataEntry);
      expect(cleanedMarkdown).toBe("\\`!\\[A](https://example.test/p.png)\\`");
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("`![A](https://example.test/p.png)`");
      expect(projected.plainText).not.toContain("\\[");
    }
  });

  test("escapes backslashes and backticks in HTML image alt text so images stay rehostable with literal alt", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Image Alt Escaping Feed</title>
          <item>
            <guid>urn:rss:alt:1</guid>
            <title>Trailing Backslash Alt</title>
            <description><![CDATA[<p><img src="https://example.test/p.png" alt="C:&#92;"/></p>]]></description>
          </item>
          <item>
            <guid>urn:rss:alt:2</guid>
            <title>Mid And Trailing Backslash Alt</title>
            <description><![CDATA[<p><img src="https://example.test/p.png" alt="C:&#92;temp&#92;"/></p>]]></description>
          </item>
          <item>
            <guid>urn:rss:alt:3</guid>
            <title>Backtick Alts On Same Line</title>
            <description><![CDATA[<p><img src="https://example.test/p.png" alt="&#96;"/> and <img src="https://example.test/q.png" alt="&#96;"/></p>]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");

    const trailingEntry = parsed.entries[0];
    expect(trailingEntry).toBeDefined();
    if (trailingEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(trailingEntry);
      expect(cleanedMarkdown).toBe("![C:\\\\](https://example.test/p.png)");
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "C:\\",
      );
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([
          [
            "https://example.test/p.png",
            "almetia-media:00000000-0000-4000-8000-000000000001",
          ],
        ]),
      );
      expect(rewritten.applied.size).toBe(1);
      expect(rewritten.paritySkipped).toEqual([]);
      expect(rewritten.markdown).toBe(
        "![C:\\\\](almetia-media:00000000-0000-4000-8000-000000000001)",
      );
      expect(projectMarkdownToReaderText(rewritten.markdown).plainText).toBe(
        "C:\\",
      );
    }

    const midEntry = parsed.entries[1];
    expect(midEntry).toBeDefined();
    if (midEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(midEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "C:\\temp\\",
      );
    }

    const tickAltEntry = parsed.entries[2];
    expect(tickAltEntry).toBeDefined();
    if (tickAltEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(tickAltEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
        "https://example.test/q.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "` and `",
      );
    }
  });

  test("preserves headings inside list and nested-list blockquotes across multiline comments and scripts in sanitizeMarkdown", () => {
    const commentInListQuote = [
      "10. > `x` <!-- note",
      "    > -->",
      "    > # H",
    ].join("\n");
    expect(sanitizeMarkdown(commentInListQuote)).toBe("10. > `x`\n    > # H");

    const nestedListQuote = [
      "10. - first",
      "    - > <script></script>",
      "      > # H",
    ].join("\n");
    expect(sanitizeMarkdown(nestedListQuote)).toBe("10. - first\n    - > # H");

    const listFollowedByQuote = [
      "10. first",
      "    > <script></script>",
      "    > # H",
    ].join("\n");
    expect(sanitizeMarkdown(listFollowedByQuote)).toBe("10. first\n    > # H");

    const tripleNestedListQuote = [
      "10. - first",
      "    - 2. > <script></script>",
      "         > # H",
    ].join("\n");
    expect(sanitizeMarkdown(tripleNestedListQuote)).toBe(
      "10. - first\n    - 2. > # H",
    );

    const nestedListCommentQuote = [
      "10. - first",
      "    - > `x` <!-- note",
      "      > -->",
      "      > # H",
    ].join("\n");
    expect(sanitizeMarkdown(nestedListCommentQuote)).toBe(
      "10. - first\n    - > `x`\n      > # H",
    );

    const topLevelCommentQuote = ["> `x` <!-- note", "> -->", "> # H"].join(
      "\n",
    );
    expect(sanitizeMarkdown(topLevelCommentQuote)).toBe("> `x`\n> # H");

    const quotedNestedListQuote = [
      "> 10. - first",
      ">     - > <script></script>",
      ">       > # H",
    ].join("\n");
    expect(sanitizeMarkdown(quotedNestedListQuote)).toBe(
      "> 10. - first\n>     - > # H",
    );

    const multilineScriptInListQuote = [
      "10. > `x` <script>",
      "    > alert(1)",
      "    > </script>",
      "    > # H",
    ].join("\n");
    expect(sanitizeMarkdown(multilineScriptInListQuote)).toBe(
      "10. > `x`\n    > # H",
    );

    const nestedListPromotionAfterBlank = [
      "10. - first",
      "    - > <script></script>",
      "",
      "      > # H",
    ].join("\n");
    expect(sanitizeMarkdown(nestedListPromotionAfterBlank)).toBe(
      "10. - first\n    - > # H",
    );

    const lazyParagraphNotQuote = "Hello <em>world</em>\n    > # H";
    expect(sanitizeMarkdown(lazyParagraphNotQuote)).toContain("&gt; # H");
  });

  test("preserves literal HTML-like image alt text and HTML text angle brackets without truncating Snapshots or dropping images", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>HTML-Like Alt Feed</title>
          <item>
            <guid>urn:rss:html-alt:1</guid>
            <title>Comment Alt Before Tail Image</title>
            <content:encoded><![CDATA[<p><img src="https://example.test/p.png" alt="&lt;!--"> Tail <img src="https://example.test/q.png"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-alt:2</guid>
            <title>Script And Quoted-Bracket Tag Alt</title>
            <content:encoded><![CDATA[<p><img src="https://example.test/p.png" alt="&lt;script&gt;"> Mid <img src="https://example.test/q.png" alt="&lt;a title=&#39;]&#39;&gt;"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-alt:3</guid>
            <title>Literal Comment And Script Paragraphs Around Image</title>
            <content:encoded><![CDATA[<p>&lt;!--</p><p>&lt;script&gt;</p><p><img src="https://example.test/p.png" alt="A"></p><p>&lt;/script&gt;</p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-alt:4</guid>
            <title>Split Span Comment Before Image</title>
            <content:encoded><![CDATA[<p><span>&lt;</span><span>!--</span></p><p><img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-alt:5</guid>
            <title>Mixed Markdown Comment Alt</title>
            <content:encoded><![CDATA[# Heading

<img src="https://example.test/p.png" alt="&lt;!--"> Tail <img src="https://example.test/q.png">]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");

    const commentAltEntry = parsed.entries[0];
    expect(commentAltEntry).toBeDefined();
    if (commentAltEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(commentAltEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
        "https://example.test/q.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "<!-- Tail",
      );
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([
          [
            "https://example.test/p.png",
            "almetia-media:00000000-0000-4000-8000-000000000001",
          ],
          [
            "https://example.test/q.png",
            "almetia-media:00000000-0000-4000-8000-000000000002",
          ],
        ]),
      );
      expect(rewritten.applied.size).toBe(2);
      expect(rewritten.paritySkipped).toEqual([]);
    }

    const scriptTagAltEntry = parsed.entries[1];
    expect(scriptTagAltEntry).toBeDefined();
    if (scriptTagAltEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(scriptTagAltEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
        "https://example.test/q.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "<script> Mid <a title=']'>",
      );
    }

    const literalTagsEntry = parsed.entries[2];
    expect(literalTagsEntry).toBeDefined();
    if (literalTagsEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(literalTagsEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "<!--\n\n<script>\n\nA\n\n</script>",
      );
    }

    const splitSpanEntry = parsed.entries[3];
    expect(splitSpanEntry).toBeDefined();
    if (splitSpanEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(splitSpanEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "<!--\n\nA",
      );
    }

    const mixedEntry = parsed.entries[4];
    expect(mixedEntry).toBeDefined();
    if (mixedEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(mixedEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
        "https://example.test/q.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "Heading\n\n<!-- Tail",
      );
    }
  });

  test("escapes literal tildes and leading blockquote markers in HTML text so block markers plus tildes never open a fence or drop images", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>HTML Tilde Fence Feed</title>
          <item>
            <guid>urn:rss:tilde-block:1</guid>
            <title>Literal Quote Marker Before Tildes And Image</title>
            <content:encoded><![CDATA[<p>&gt; ~~~ <img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:tilde-block:2</guid>
            <title>Literal Bullet Before Tildes And Image</title>
            <content:encoded><![CDATA[<p>- ~~~ <img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:tilde-block:3</guid>
            <title>Literal Ordered Marker Before Split Tildes And Tilde URL</title>
            <content:encoded><![CDATA[<p>1. <span>~</span><span>~~</span> <img src="https://example.test/~~~.png" alt="A"></p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");

    const quoteTildeEntry = parsed.entries[0];
    expect(quoteTildeEntry).toBeDefined();
    if (quoteTildeEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(quoteTildeEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const projected = projectMarkdownToReaderText(cleanedMarkdown);
      expect(projected.plainText).toBe("> ~~~ A");
      expect(projected.blocks[0]?.kind).toBe("paragraph");
    }

    const bulletTildeEntry = parsed.entries[1];
    expect(bulletTildeEntry).toBeDefined();
    if (bulletTildeEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(bulletTildeEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toContain(
        "~~~ A",
      );
    }

    const orderedTildeEntry = parsed.entries[2];
    expect(orderedTildeEntry).toBeDefined();
    if (orderedTildeEntry !== undefined) {
      const { cleanedMarkdown } =
        prepareFeedEntrySnapshotContent(orderedTildeEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/~~~.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toContain(
        "~~~ A",
      );
    }
  });

  test("preserves nested list-item blockquote indentation when removing multiline comments or scripts before images", () => {
    const quotedListComment = [
      "> - > `x` <!-- note",
      ">   > -->",
      ">   > ![A](https://example.test/p.png)",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Quoted List Comment Feed</title>
          <item>
            <guid>urn:rss:qlc:1</guid>
            <title>Quoted List Comment Image</title>
            <content:encoded><![CDATA[${quotedListComment}]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/feed.xml");
    const entry = parsed.entries[0];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(cleanedMarkdown).toBe(
        "> - > `x`\n>   > ![A](https://example.test/p.png)",
      );
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([
          [
            "https://example.test/p.png",
            "almetia-media:00000000-0000-4000-8000-000000000001",
          ],
        ]),
      );
      expect(rewritten.applied.size).toBe(1);
      expect(rewritten.paritySkipped).toEqual([]);
    }

    const orderedQuotedListComment = [
      "> 10. > `x` <!-- note",
      ">     > -->",
      ">     > ![A](https://example.test/p.png)",
    ].join("\n");
    expect(sanitizeMarkdown(orderedQuotedListComment)).toBe(
      "> 10. > `x`\n>     > ![A](https://example.test/p.png)",
    );

    const multilineImgInQuotedList = [
      "> - > `x` <!-- note",
      ">   > -->",
      ">   > ![A",
      ">   > B](https://example.test/p.png)",
    ].join("\n");
    expect(sanitizeMarkdown(multilineImgInQuotedList)).toBe(
      "> - > `x`\n>   > ![A B](https://example.test/p.png)",
    );

    const scriptInQuotedList = [
      "> - > <script></script>",
      ">   > ![A](https://example.test/p.png)",
    ].join("\n");
    expect(sanitizeMarkdown(scriptInQuotedList)).toBe(
      "> - > ![A](https://example.test/p.png)",
    );
  });

  test("escapes block-start literal HTML tags with attributes or processing instructions in HTML feeds so CommonMark does not hide following images", () => {
    const htmlScriptWithAttr = [
      '<p>&lt;script type="text/plain"&gt;</p>',
      '<p>Tail <img src="https://example.test/p.png" alt="A"></p>',
      "<p>&lt;/script&gt;</p>",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>HTML Block Opener Feed</title>
          <item>
            <guid>urn:rss:html-block:1</guid>
            <title>Literal Script With Attribute</title>
            <content:encoded><![CDATA[${htmlScriptWithAttr}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-block:2</guid>
            <title>Literal Div With Attribute And Inline Image</title>
            <content:encoded><![CDATA[<p>&lt;div id="x"&gt; <img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-block:3</guid>
            <title>Literal Processing Instruction Before Image</title>
            <content:encoded><![CDATA[<p>&lt;?xml version="1.0"?&gt;</p><p>Tail <img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:html-block:4</guid>
            <title>List Marker Before Literal Script With Attribute</title>
            <content:encoded><![CDATA[<p>- &lt;script type="text/plain"&gt; <img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.test/feed.xml");
    for (const entry of parsedRss.entries) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      const rewritten = rewriteMarkdownPreservingParity(
        cleanedMarkdown,
        new Map([
          [
            "https://example.test/p.png",
            "almetia-media:00000000-0000-4000-8000-000000000001",
          ],
        ]),
      );
      expect(rewritten.applied.size).toBe(1);
      expect(rewritten.paritySkipped).toEqual([]);
    }

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom HTML Block Opener</title>
        <entry>
          <id>urn:atom:html-block:1</id>
          <title>Atom Script With Attribute</title>
          <content type="html"><![CDATA[${htmlScriptWithAttr}]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(
      atom,
      "https://example.test/feed.atom",
    );
    const atomEntry = parsedAtom.entries[0];
    expect(atomEntry).toBeDefined();
    if (atomEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(atomEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
    }
  });

  test("escapes literal HTML entities when normalizing HTML image blocks inside mixed Markdown across RSS, Atom, and Readwise", () => {
    const mixedCommentHtml = [
      "# Header",
      "",
      '<p>&lt;!-- Tail <img src="https://example.test/p.png" alt="A"></p>',
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Mixed Comment Feed</title>
          <item>
            <guid>urn:rss:mixed-comment:1</guid>
            <title>Mixed Comment Paragraph</title>
            <content:encoded><![CDATA[${mixedCommentHtml}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:mixed-comment:2</guid>
            <title>Mixed Script Block Wrapper</title>
            <content:encoded><![CDATA[# Header

<div><p>&lt;script type="text/plain"&gt;</p><p>Tail <img src="https://example.test/p.png" alt="A"></p><p>&lt;/script&gt;</p></div>]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:mixed-comment:3</guid>
            <title>Mixed Contiguous Comment Then Image</title>
            <content:encoded><![CDATA[# Header

<p>&lt;!-- Tail</p>
<p><img src="https://example.test/p.png" alt="A"></p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.test/feed.xml");

    const rssFirst = parsedRss.entries[0];
    expect(rssFirst).toBeDefined();
    if (rssFirst !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(rssFirst);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "Header\n\n<!-- Tail A",
      );
    }

    for (const entry of parsedRss.entries.slice(1)) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(entry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toContain(
        "Tail",
      );
    }

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Mixed Comment Atom</title>
        <entry>
          <id>urn:atom:mixed-comment:1</id>
          <title>Atom Markdown Mixed Comment</title>
          <content type="text/markdown"><![CDATA[${mixedCommentHtml}]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(
      atom,
      "https://example.test/feed.atom",
    );
    const atomEntry = parsedAtom.entries[0];
    expect(atomEntry).toBeDefined();
    if (atomEntry !== undefined) {
      const { cleanedMarkdown } = prepareFeedEntrySnapshotContent(atomEntry);
      expect(extractMarkdownImageUrls(cleanedMarkdown)).toEqual([
        "https://example.test/p.png",
      ]);
      expect(projectMarkdownToReaderText(cleanedMarkdown).plainText).toBe(
        "Header\n\n<!-- Tail A",
      );
    }
  });

  test("escapes unclosed block-start HTML tags in escapeMarkdownHtmlTags so Newsletter, CID, EPUB, and Readwise HTML images stay rehostable", () => {
    const prePlusImg = "<pre\n\n![Figure](https://example.test/fig.png)";
    const snap = sanitizePlainTextSnapshot(prePlusImg);
    expect(snap.markdownContent).toBe(
      "\\<pre\n\n![Figure](https://example.test/fig.png)",
    );
    expect(extractMarkdownImageUrls(snap.markdownContent)).toEqual([
      "https://example.test/fig.png",
    ]);
    const rewritten = rewriteMarkdownPreservingParity(
      snap.markdownContent,
      new Map([
        [
          "https://example.test/fig.png",
          "almetia-media:00000000-0000-4000-8000-000000000001",
        ],
      ]),
    );
    expect(rewritten.applied.size).toBe(1);
    expect(rewritten.paritySkipped).toEqual([]);

    for (const [label, raw] of [
      ["cid", "<pre\n\n![Figure](almetia-cid:fig)"],
      ["epub", "<pre\n\n![Figure](almetia-epub-asset:fig.png)"],
      ["quoted-pre", "> <pre\n> ![Figure](https://example.test/fig.png)"],
      ["list-pre", "- <pre\n\n  ![Figure](https://example.test/fig.png)"],
      [
        "list-10-4sp",
        "10. item\n\n    <pre\n\n    ![Figure](https://example.test/fig.png)",
      ],
      [
        "code-interrupt",
        "`code\n<pre\nmore`\n\n![Figure](https://example.test/fig.png)",
      ],
      [
        "unclosed-div-inline",
        '<div id="x" ![Figure](https://example.test/fig.png)',
      ],
      [
        "after-code-newline",
        "`x`\n\n<script\n\n![Figure](https://example.test/fig.png)",
      ],
    ] as const) {
      const escaped = sanitizeMarkdown(escapeMarkdownHtmlTags(raw), {
        allowEmbeddedPlaceholders: true,
      });
      if (label === "cid" || label === "epub") {
        expect(escaped).toContain("\\<pre");
        expect(escaped).toContain(
          label === "cid" ? "almetia-cid:fig" : "almetia-epub-asset:fig.png",
        );
      } else {
        expect(extractMarkdownImageUrls(escaped)).toEqual([
          "https://example.test/fig.png",
        ]);
      }
    }

    for (const opener of ["<pre", "<!--", "<?xml", "<!DOCTYPE", "<![CDATA["]) {
      const withFollowingFence = `${opener}\n\n\`\`\`\n<script>alert(1)</script>\n\`\`\`\n\n![Figure](https://example.test/fig.png)`;
      const escapedWithFence = sanitizeMarkdown(
        escapeMarkdownHtmlTags(withFollowingFence),
      );
      expect(escapedWithFence).toContain("```\n<script>alert(1)</script>\n```");
      expect(extractMarkdownImageUrls(escapedWithFence)).toEqual([
        "https://example.test/fig.png",
      ]);
    }

    const bqUnclosedFence =
      "> ```\n> <pre\n\n<pre\n\n![Figure](https://example.test/fig.png)";
    const escapedBqFence = sanitizeMarkdown(
      escapeMarkdownHtmlTags(bqUnclosedFence),
    );
    expect(escapedBqFence).toContain("> ```\n> <pre");
    expect(extractMarkdownImageUrls(escapedBqFence)).toEqual([
      "https://example.test/fig.png",
    ]);

    const indentedCodePre = "    <pre\n    code";
    expect(escapeMarkdownHtmlTags(indentedCodePre)).toBe(indentedCodePre);
  });

  test("extractUrl discards invalid srcset and picture source candidates, ranks img src at 1x over native .5x/0x, and keeps lazy data-srcset figures", async () => {
    const html = `<!doctype html><html><head><title>Invalid Srcset Web Essay</title></head><body><article><h1>Invalid Srcset Web Essay</h1><p>This article holds enough body prose words so Defuddle retains every paragraph and every responsive image cleanly without triggering a fallback path.</p><p><img src="https://images.example.test/real-img.png" srcset="https://images.example.test/missing-img.png 4x 640w" alt="Figure Img" /></p><picture><source srcset="https://images.example.test/missing-pic.png 4x 640w" /><img src="https://images.example.test/real-pic.png" alt="Figure Picture" /></picture><p><img srcset="https://images.example.test/half-img.png .5x" alt="Half Density" /></p><p><img src="https://images.example.test/default-1x.png" srcset="https://images.example.test/missing-half.png .5x" alt="Default 1x Over Half" /></p><p><img src="https://images.example.test/default-zero.png" srcset="https://images.example.test/missing-zero.png 0x" alt="Default 1x Over Zero" /></p><p><img src="https://images.example.test/placeholder-1.png" data-srcset="https://images.example.test/lazy-figure-1.png .5x" alt="Lazy Data Srcset" /></p><p><img src="https://images.example.test/placeholder-2.png" data-lazy-srcset="https://images.example.test/lazy-figure-2.png .5x" alt="Lazy Srcset" /></p><p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-srcset="https://images.example.test/lazy-after-data-1.png .5x" alt="Lazy After Data 1" /></p><p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-lazy-srcset="https://images.example.test/lazy-after-data-2.png .5x" alt="Lazy After Data 2" /></p></article></body></html>`;
    const res = await Effect.runPromise(
      extractUrl("https://images.example.test/essay").pipe(
        Effect.provideService(WebFetchService, {
          fetchHtml: async () => ({
            html,
            finalUrl: "https://images.example.test/essay",
          }),
        }),
      ),
    );
    expect(extractMarkdownImageUrls(res.markdown)).toEqual([
      "https://images.example.test/real-img.png",
      "https://images.example.test/real-pic.png",
      "https://images.example.test/half-img.png",
      "https://images.example.test/default-1x.png",
      "https://images.example.test/default-zero.png",
      "https://images.example.test/lazy-figure-1.png",
      "https://images.example.test/lazy-figure-2.png",
      "https://images.example.test/lazy-after-data-1.png",
      "https://images.example.test/lazy-after-data-2.png",
    ]);
    expect(res.markdown).not.toContain("missing-img.png");
    expect(res.markdown).not.toContain("missing-pic.png");
    expect(res.markdown).not.toContain("missing-half.png");
    expect(res.markdown).not.toContain("missing-zero.png");
    expect(res.markdown).not.toContain("placeholder-1.png");
    expect(res.markdown).not.toContain("placeholder-2.png");
    expect(res.markdown).not.toContain("pixel.gif");
    expect(res.sanitizedHtml).not.toContain("missing-img.png");
    expect(res.sanitizedHtml).not.toContain("missing-pic.png");
    expect(res.sanitizedHtml).not.toContain("missing-half.png");
    expect(res.sanitizedHtml).not.toContain("missing-zero.png");
    expect(res.sanitizedHtml).not.toContain("placeholder-1.png");
    expect(res.sanitizedHtml).not.toContain("placeholder-2.png");
    expect(res.sanitizedHtml).not.toContain("pixel.gif");
  });

  test("resolves relative srcset, picture source, and lazy image URLs against the first valid HTML base href", async () => {
    const words = Array.from({ length: 80 }, (_, idx) => `word${idx}`).join(
      " ",
    );
    const html = `<!doctype html>
      <html>
        <head>
          <title>Base Href Article</title>
          <base target="_blank">
          <template><base href="https://wrong-template.example.org/"></template>
          <base href="https://cdn.example.org/assets/">
          <base href="https://second-base.example.org/">
        </head>
        <body>
          <article>
            <h1>Base Href Article</h1>
            <p>${words}</p>
            <img src="pic.png" srcset="pic.png 1x, pic@2x.png 2x" alt="Srcset">
            <img data-src="lazy.png" alt="Lazy">
            <picture>
              <source srcset="hero.webp 2x" type="image/webp">
              <img src="hero.png" alt="Picture">
            </picture>
            <p>${words}</p>
          </article>
        </body>
      </html>`;

    const res = await Effect.runPromise(
      extractUrl("https://example.com/blog/post").pipe(
        Effect.provideService(WebFetchService, {
          fetchHtml: async () => ({
            html,
            finalUrl: "https://example.com/blog/post",
          }),
        }),
      ),
    );
    expect(res.imageUrls).toEqual([
      "https://cdn.example.org/assets/pic@2x.png",
      "https://cdn.example.org/assets/lazy.png",
      "https://cdn.example.org/assets/hero.webp",
    ]);

    const unsafeBaseHtml = `<!doctype html>
      <html>
        <head>
          <title>Unsafe Base Article</title>
          <base href="javascript:alert(1)">
        </head>
        <body>
          <article>
            <h1>Unsafe Base Article</h1>
            <p>${words}</p>
            <img src="pic.png" srcset="pic@2x.png 2x" alt="Srcset">
            <p>${words}</p>
          </article>
        </body>
      </html>`;

    const unsafeRes = await Effect.runPromise(
      extractUrl("https://example.com/blog/post").pipe(
        Effect.provideService(WebFetchService, {
          fetchHtml: async () => ({
            html: unsafeBaseHtml,
            finalUrl: "https://example.com/blog/post",
          }),
        }),
      ),
    );
    expect(unsafeRes.imageUrls).toEqual([
      "https://example.com/blog/pic@2x.png",
    ]);
  });

  test("escapes angle brackets when stripping unresolved embedded image placeholders so unsafe autolinks never become live links", () => {
    for (const alt of [
      "&lt;javascript:alert%28document%2Edomain%29//&gt;",
      "&lt;data:text/html,%3Cscript%3Ealert%281%29%3C/script%3E&gt;",
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    ]) {
      const html = `<p>Hello</p><p><img src="cid:logo@x" alt="${alt}"></p><p>Bye</p>`;
      const md = htmlToCleanMarkdown(html, undefined, {
        canResolveImageSrc: (src) => src.startsWith("cid:"),
        resolveImageSrc: (src) =>
          src.startsWith("cid:") ? "almetia-cid:logo%40x" : null,
      });
      const sanitized = sanitizeMarkdown(md, {
        allowEmbeddedPlaceholders: true,
      });
      const stripped = stripUnresolvedEmbeddedImagePlaceholders(sanitized);
      expect(stripped).toContain("\\<");
      expect(stripped).not.toMatch(/(?<!\\)<(?:javascript|data|script)/i);
      expect(sanitizeMarkdown(stripped)).toBe(stripped);
      expect(sanitizePlainTextSnapshot(stripped).sanitizedHtml).not.toContain(
        "<a ",
      );
      expect(sanitizePlainTextSnapshot(stripped).sanitizedHtml).not.toContain(
        "<script",
      );
    }

    const alreadyEscaped = stripUnresolvedEmbeddedImagePlaceholders(
      "![\\<javascript:alert(1)\\>](almetia-cid:logo%40x)",
    );
    expect(alreadyEscaped).toBe("\\<javascript:alert\\(1\\)\\>");
  });

  test("extracts inline base64 PNG images and rasterizes content SVG diagrams while skipping tiny icons and lazy spacers [criterion:B08-MEDIA-1] [prop:b08-inline-svg-media]", async () => {
    const pngSample = await import("./svg-raster").then((m) =>
      m.rasterizeInlineSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#2563eb"/></svg>`,
      ),
    );
    expect(pngSample).not.toBeNull();
    if (pngSample === null) return;
    const inlinePngDataUri = `data:image/png;base64,${Buffer.from(pngSample.bytes).toString("base64")}`;
    const spacerGif =
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

    const html = `<!doctype html>
      <html>
        <head><title>Math and Diagrams</title></head>
        <body>
          <header><button><svg width="24" height="24" viewBox="0 0 24 24"><path d="M2 2 L22 22"/></svg></button></header>
          <article>
            <h1>Math and Diagrams</h1>
            <p>This article examines fast multiplication algorithms and includes a raster diagram, an inline SVG chart, and a lazy loaded image with a spacer placeholder.</p>
            <p><img src="${inlinePngDataUri}" alt="Inline raster chart"></p>
            <figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 160" width="320" height="160"><title>walsh_one.svg</title><rect width="320" height="160" fill="#ffffff"/><text x="160" y="88" text-anchor="middle">2⁶ = 64</text></svg></figure>
            <figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 160" width="320" height="160"><title>walsh_two.svg</title><rect width="320" height="160" fill="#ffffff"/><text x="160" y="88" text-anchor="middle">64</text></svg><figcaption>Explicit Walsh caption</figcaption></figure>
            <p><img src="${spacerGif}" data-src="https://cdn.example.invalid/lazy.png" alt="Lazy figure"></p>
          </article>
        </body>
      </html>`;

    const layer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => ({
        html,
        finalUrl: "https://articles.example.invalid/math-diagrams",
      }),
    });
    const doc = await Effect.runPromise(
      Effect.provide(
        extractUrl("https://articles.example.invalid/math-diagrams"),
        layer,
      ),
    );

    expect(doc.embeddedMedia).toHaveLength(3);
    expect(doc.imageUrls).toEqual(["https://cdn.example.invalid/lazy.png"]);
    expect(doc.markdown).toContain(
      "![Inline raster chart](almetia-inline-media:img-",
    );
    expect(doc.markdown).toContain(
      "![Walsh one diagram](almetia-inline-media:svg-",
    );
    expect(doc.markdown.match(/Walsh one diagram/g)).toHaveLength(1);
    expect(doc.markdown).toContain("Explicit Walsh caption");
    expect(doc.markdown).toContain(
      "![Lazy figure](https://cdn.example.invalid/lazy.png)",
    );
  });

  test("extractHtml binds verified uploadedMedia without srcset overwrite, preserves inline PNG and SVG, and makes zero network calls [control:b09-extract-html] [criterion:B09-REPLAY-1] [criterion:B09-REPLAY-3]", async () => {
    const uploadedMediaId = "11111111-2222-4333-8444-555555555555";
    const pngSample = await import("./svg-raster").then((m) =>
      m.rasterizeInlineSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#0f172a"/></svg>`,
      ),
    );
    expect(pngSample).not.toBeNull();
    if (pngSample === null) return;
    const inlinePngDataUri = `data:image/png;base64,${Buffer.from(pngSample.bytes).toString("base64")}`;

    const html = `<!doctype html>
      <html>
        <head><title></title></head>
        <body>
          <article>
            <h1>Subscriber Research Report</h1>
            <p>Cookie-gated content captured directly from the active browser tab with a pre-uploaded hero figure, an inline PNG, an inline SVG diagram, and a remaining remote figure.</p>
            <p><img src="https://paywall.example.invalid/hero.png" srcset="https://paywall.example.invalid/hero-2x.png 2x" alt="Hero figure"></p>
            <p><img src="${inlinePngDataUri}" alt="Inline bitmap"></p>
            <figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><title>flow_chart.svg</title><rect width="240" height="120" fill="#ffffff"/><text x="120" y="64" text-anchor="middle">Step 1</text></svg></figure>
            <p><img src="https://cdn.example.invalid/remote.jpg" alt="Remote figure"></p>
          </article>
        </body>
      </html>`;

    const noNetworkFetch: typeof fetch = Object.assign(
      (): Promise<Response> => {
        throw new Error("extractHtml must never perform network calls");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      noNetworkFetch,
    );
    try {
      const doc = await extractHtml({
        url: "https://paywall.example.invalid/report?utm_source=test",
        html,
        fallbackTitle: "Fallback Report Title",
        uploadedMedia: [
          {
            sourceUrl: "https://paywall.example.invalid/hero.png",
            mediaId: uploadedMediaId,
          },
        ],
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(doc.extractedWith).toBe("defuddle_dom");
      expect(doc.canonicalUrl).toBe("https://paywall.example.invalid/report");
      expect(doc.boundMediaIds).toEqual([uploadedMediaId]);
      expect(doc.markdown).toContain(
        `![Hero figure](almetia-media:${uploadedMediaId})`,
      );
      expect(doc.markdown).not.toContain("hero-2x.png");
      expect(doc.markdown).toContain("![Inline bitmap](almetia-inline-media:");
      expect(doc.markdown).toContain(
        "![Flow chart diagram](almetia-inline-media:svg-",
      );
      expect(doc.markdown).toContain(
        "![Remote figure](https://cdn.example.invalid/remote.jpg)",
      );
      expect(doc.embeddedMedia).toHaveLength(2);
      expect(doc.sanitizedHtml).toContain(
        `data-almetia-media="${uploadedMediaId}"`,
      );
      expect(doc.sanitizedHtml).not.toContain(
        "https://paywall.example.invalid/hero.png",
      );
      expect(doc.imageUrls).toEqual(["https://cdn.example.invalid/remote.jpg"]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("extractHtml strips client-spoofed internal media URIs, attributes, and XSS before Defuddle [criterion:B09-REPLAY-2]", async () => {
    const victimMediaId = "99999999-8888-4777-8666-555555555555";
    const allowedMediaId = "22222222-3333-4444-8555-666666666666";
    const html = `<!doctype html>
      <html>
        <head><title>Untrusted Page</title></head>
        <body>
          <article>
            <h1>Untrusted Page</h1>
            <p>This article tries to spoof private media references across HTML attributes, links, and raw text while also injecting XSS scripts and handlers.</p>
            <script>alert('xss')</script>
            <p><img src="almetia-media:${victimMediaId}" alt="Spoofed src" onerror="alert(1)"></p>
            <p><img data-almetia-media="${victimMediaId}" data-almetia-retry-url="https://evil.example.invalid/x.png" alt="Spoofed attr"></p>
            <p><img src="almetia-cid:forged" alt="Spoofed cid"></p>
            <p><a href="almetia-media:${victimMediaId}">Spoofed link</a> <a href="javascript:alert(1)">Bad js link</a></p>
            <p>Literal ![text spoof](almetia-media:${victimMediaId}) stays scrubbed.</p>
            <p><img src="https://safe.example.invalid/real.png" alt="Real upload"></p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://safe.example.invalid/untrusted",
      html,
      uploadedMedia: [
        {
          sourceUrl: "https://safe.example.invalid/real.png",
          mediaId: allowedMediaId,
        },
      ],
    });

    const projected = projectMarkdownToReaderText(doc.markdown);
    expect(projected.media.map((slot) => slot.mediaId)).toEqual([
      allowedMediaId,
    ]);
    expect(doc.markdown).not.toContain(`![Spoofed src](almetia-media:`);
    expect(doc.markdown).not.toContain("almetia-cid:");
    expect(doc.markdown).not.toContain("javascript:");
    expect(doc.sanitizedHtml).not.toContain(
      `data-almetia-media="${victimMediaId}"`,
    );
    expect(doc.sanitizedHtml).not.toContain(
      `src="almetia-media:${victimMediaId}"`,
    );
    expect(doc.sanitizedHtml).not.toContain(
      `href="almetia-media:${victimMediaId}"`,
    );
    expect(doc.sanitizedHtml).not.toContain("<script");
    expect(doc.sanitizedHtml).not.toContain("onerror");
    expect(doc.sanitizedHtml).not.toContain("javascript:");
    expect(doc.sanitizedHtml).not.toContain("evil.example.invalid");
    expect(doc.boundMediaIds).toEqual([allowedMediaId]);
    expect(doc.markdown).toContain(
      `![Real upload](almetia-media:${allowedMediaId})`,
    );
  });

  test("extractHtml blocks HTML-entity-encoded almetia-media src and cite spoofing when no literal scheme appears [criterion:B09-REPLAY-2]", async () => {
    const victimMediaId = "88888888-7777-4666-8555-444444444444";
    const html = `<!doctype html>
      <html>
        <head><title>Entity Spoof Page</title></head>
        <body>
          <article>
            <h1>Entity Spoof Page</h1>
            <p>Article body prose with enough words for Defuddle extraction to keep the main article cleanly.</p>
            <p><img src="&#97;lmetia-media:${victimMediaId}" alt="Entity spoof"></p>
            <blockquote cite="&#x61;lmetia-media:${victimMediaId}"><p>Quoted text with spoofed cite attribute.</p></blockquote>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://entity.example.invalid/post",
      html,
    });
    expect(doc.markdown).not.toContain(victimMediaId);
    expect(doc.sanitizedHtml).not.toContain(victimMediaId);
    expect(doc.boundMediaIds).toBeUndefined();
  });

  test("extractHtml preserves trailing-slash page URL for relative image resolution while keeping canonicalUrl for identity [criterion:B09-REPLAY-1]", async () => {
    const uploadedMediaId = "33333333-4444-4555-8666-777777777777";
    const html = `<!doctype html>
      <html>
        <head><title>Trailing Slash Guide</title></head>
        <body>
          <article>
            <h1>Trailing Slash Guide</h1>
            <p>Relative images on directory URLs without a base element must resolve against the trailing-slash directory rather than the parent path.</p>
            <p><img src="diagram.png" alt="Uploaded diagram"></p>
            <p><img src="remote.png" alt="Remote diagram"></p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://example.com/articles/",
      html,
      uploadedMedia: [
        {
          sourceUrl: "https://example.com/articles/diagram.png",
          mediaId: uploadedMediaId,
        },
      ],
    });

    expect(doc.canonicalUrl).toBe("https://example.com/articles");
    expect(doc.effectiveBaseUrl).toBe("https://example.com/articles/");
    expect(doc.boundMediaIds).toEqual([uploadedMediaId]);
    expect(doc.markdown).toContain(
      `![Uploaded diagram](almetia-media:${uploadedMediaId})`,
    );
    expect(doc.markdown).toContain(
      "![Remote diagram](https://example.com/articles/remote.png)",
    );
    expect(doc.sanitizedHtml).toContain(
      `data-almetia-media="${uploadedMediaId}"`,
    );
    expect(doc.sanitizedHtml).toContain(
      'data-almetia-retry-url="https://example.com/articles/remote.png"',
    );
    expect(doc.imageUrls).toEqual(["https://example.com/articles/remote.png"]);

    const docWithoutUploads = await extractHtml({
      url: "https://example.com/articles/",
      html,
    });
    expect(docWithoutUploads.canonicalUrl).toBe("https://example.com/articles");
    expect(docWithoutUploads.effectiveBaseUrl).toBe(
      "https://example.com/articles/",
    );
    expect(docWithoutUploads.markdown).toContain(
      "![Uploaded diagram](https://example.com/articles/diagram.png)",
    );
    expect(docWithoutUploads.markdown).toContain(
      "![Remote diagram](https://example.com/articles/remote.png)",
    );
    expect(docWithoutUploads.sanitizedHtml).toContain(
      "https://example.com/articles/diagram.png",
    );
    expect(docWithoutUploads.sanitizedHtml).toContain(
      "https://example.com/articles/remote.png",
    );
    expect(docWithoutUploads.imageUrls).toEqual([
      "https://example.com/articles/diagram.png",
      "https://example.com/articles/remote.png",
    ]);
  });

  test("[control:ingest-u2028-u2029] preserves heading, list, and code fence blocks containing U+2028 or U+2029 across sanitizeMarkdown and Reader projection [criterion:BUG-155-1]", () => {
    const markdown = [
      "# Title\u2028Line",
      "",
      "- Unordered\u2029Item",
      "1. Ordered\u2028Item",
      "",
      "```ts\u2028extra",
      "const ok = true;",
      "```",
    ].join("\n");
    const sanitized = sanitizeMarkdown(markdown);
    const projected = projectMarkdownToReaderText(sanitized);

    expect(projected.blocks.map((block) => block.kind)).toEqual([
      "heading",
      "list_item",
      "list_item",
      "code",
    ]);
    expect(projected.blocks[3]?.text).toBe("const ok = true;");
  });

  test("[control:rehost-list-code-fence] rewrites images after a list-item fenced code block with paritySkippedCount 0 [criterion:BUG-161-1] [criterion:BUG-161-2]", () => {
    const markdown = [
      "- first",
      "- ~~~html",
      "  <title>",
      "  ~~~",
      "- last",
      "",
      "10. ~~~ts",
      "    const x = 1;",
      "    ~~~",
      "",
      "See ![A](https://example.com/feed.png).",
    ].join("\n");
    const mediaRef = "almetia-media:11111111-1111-4111-8111-111111111111";
    const baseProj = projectMarkdownToReaderText(markdown);

    const rewritten = rewriteMarkdownPreservingParity(
      markdown,
      new Map([["https://example.com/feed.png", mediaRef]]),
    );

    expect(rewritten.paritySkipped).toEqual([]);
    expect(rewritten.applied.get("https://example.com/feed.png")).toBe(
      mediaRef,
    );
    expect(rewritten.markdown).toContain(`See ![A](${mediaRef}).`);
    const afterProj = projectMarkdownToReaderText(rewritten.markdown);
    expect(areProjectionsParityEqual(baseProj, afterProj)).toBe(true);
    expect(afterProj.media.map((entry) => entry.mediaId)).toEqual([
      "11111111-1111-4111-8111-111111111111",
    ]);
  });

  test("[control:svg-aria-label] resolves ancestor-scoped page CSS rules and CSS custom properties for inline SVGs and falls back to aria-label or aria-labelledby when title is absent [criterion:BUG-177-1] [criterion:BUG-177-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>What every Agent Harness is missing</title>
          <style data-styled="true">
            html{--news-canvas:#fff;--news-surface:#f7f7f7;--news-ink:#000;--news-ink-muted:rgb(0 0 0 / 60%);--news-ink-faint:rgb(0 0 0 / 30%);}
            @media (prefers-color-scheme: dark){html:not([data-ryu-theme]){--news-canvas:#000;--news-surface:#101010;--news-ink:#fff;--news-ink-muted:rgb(255 255 255 / 60%);}}
            .fFaKBK .box{fill:var(--news-surface);stroke:transparent;}
            .fFaKBK .label{fill:var(--news-ink);font-size:13px;font-weight:400;}
            .fFaKBK .item{fill:var(--news-ink-muted);font-size:11px;font-weight:300;}
            .fFaKBK .line{fill:none;stroke:var(--news-ink-muted);stroke-width:2;}
            .fFaKBK .head{fill:var(--news-ink-muted);}
          </style>
        </head>
        <body>
          <article>
            <h1>What every Agent Harness is missing</h1>
            <p>DeepSeek released a paper introducing spatiotemporal composability, showing how every capability in an agent harness can live as an isolated plugin.</p>
            <figure class="sc-jrsLdz fFaKBK">
              <svg viewBox="0 0 638 194" role="img" aria-label="Hundreds of teams, one agent platform">
                <g class="step"><path class="line" d="M67 77L67 133" /><polygon class="head" points="67,133 64,127 70,127" /></g>
                <g class="step"><rect class="box" x="1" y="1" width="132" height="76" /><text class="label" x="15" y="27">Support</text><text class="item" x="15" y="47">Resolution agent</text></g>
                <g class="step"><rect class="box" x="1" y="133" width="636" height="60" /><text class="label" x="15" y="159">Shared harness</text></g>
              </svg>
              <figcaption>Teams running custom plugins on one shared harness.</figcaption>
            </figure>
            <figure class="sc-jrsLdz fFaKBK">
              <svg viewBox="0 0 240 120" role="img" aria-label="Fallback label">
                <title>Explicit SVG title</title>
                <rect class="box" x="1" y="1" width="238" height="118" />
                <text class="label" x="20" y="60">Preferred title</text>
              </svg>
            </figure>
            <p id="labelled-diagram-heading">Plugin isolation architecture</p>
            <figure class="sc-jrsLdz fFaKBK">
              <svg viewBox="0 0 240 120" role="img" aria-labelledby="labelled-diagram-heading">
                <rect class="box" x="1" y="1" width="238" height="118" />
                <text class="label" x="20" y="60">Labelled by heading</text>
              </svg>
            </figure>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://glass.ramp.com/news/what-every-agent-harness-is-missing",
      html,
    });

    expect(doc.markdown).toContain(
      "![Hundreds of teams, one agent platform](almetia-inline-media:svg-",
    );
    expect(doc.markdown).toContain(
      "![Explicit SVG title](almetia-inline-media:svg-",
    );
    expect(doc.markdown).toContain(
      "![Plugin isolation architecture](almetia-inline-media:svg-",
    );
    expect(doc.markdown).not.toContain("![Diagram](");

    expect(doc.embeddedMedia).toHaveLength(3);
    const firstSvgPng = doc.embeddedMedia?.[0]?.bytes;
    expect(firstSvgPng).toBeDefined();
    if (firstSvgPng === undefined) return;

    const view = new DataView(
      firstSvgPng.buffer,
      firstSvgPng.byteOffset,
      firstSvgPng.byteLength,
    );
    let offset = 8;
    let width = 0;
    let height = 0;
    const idatChunks: Uint8Array[] = [];
    while (offset + 12 <= firstSvgPng.byteLength) {
      const length = view.getUint32(offset);
      const chunkType = new TextDecoder().decode(
        firstSvgPng.subarray(offset + 4, offset + 8),
      );
      const data = firstSvgPng.subarray(offset + 8, offset + 8 + length);
      if (chunkType === "IHDR") {
        width = view.getUint32(offset + 8);
        height = view.getUint32(offset + 12);
      } else if (chunkType === "IDAT") {
        idatChunks.push(data);
      }
      offset += 12 + length;
    }
    const inflated = new Uint8Array(
      zlib.inflateSync(Buffer.concat(idatChunks)),
    );
    const stride = width * 4;
    const pixels = new Uint8Array(height * stride);
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * (stride + 1);
      const filter = inflated[rowStart] ?? 0;
      const dstStart = y * stride;
      for (let x = 0; x < stride; x += 1) {
        const rawByte = inflated[rowStart + 1 + x] ?? 0;
        const left = x >= 4 ? (pixels[dstStart + x - 4] ?? 0) : 0;
        const up = y > 0 ? (pixels[dstStart - stride + x] ?? 0) : 0;
        const upLeft =
          x >= 4 && y > 0 ? (pixels[dstStart - stride + x - 4] ?? 0) : 0;
        let decoded = rawByte;
        if (filter === 1) {
          decoded = (rawByte + left) & 0xff;
        } else if (filter === 2) {
          decoded = (rawByte + up) & 0xff;
        } else if (filter === 3) {
          decoded = (rawByte + ((left + up) >> 1)) & 0xff;
        } else if (filter === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          decoded = (rawByte + pred) & 0xff;
        }
        pixels[dstStart + x] = decoded;
      }
    }
    const sampleRgb = (
      x: number,
      y: number,
    ): readonly [number, number, number] => {
      const idx = (y * width + x) * 4;
      return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0];
    };
    expect(sampleRgb(230, 120)).toEqual([247, 247, 247]);
    expect(sampleRgb(134, 210)).toEqual([102, 102, 102]);
    let darkTextPixels = 0;
    for (let y = 25; y < 70; y += 1) {
      for (let x = 25; x < 180; x += 1) {
        const [r, g, b] = sampleRgb(x, y);
        if (r < 120 && g < 120 && b < 120) {
          darkTextPixels += 1;
        }
      }
    }
    expect(darkTextPixels).toBeGreaterThan(50);
  });

  test("[control:strip-canvas-overlay] strips decorative overlay label containers paired with aria-hidden canvas elements while keeping captions and prose intact [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>What every Agent Harness is missing</title>
          <style>
            .fMaQqf{position:absolute;top:50%;right:0;left:0;transform:translateY(-50%);}
            .fMaQqf span{position:absolute;}
          </style>
        </head>
        <body>
          <article>
            <h1>What every Agent Harness is missing</h1>
            <div data-live-cover="" class="sc-hKFxhv dTexbu">
              <canvas data-news-cover="plugins" aria-hidden="true"></canvas>
              <div data-news-labels="true" class="sc-eCAofS fMaQqf"><span data-large="" style="left:4%;top:40%;--beam:#e4f222">Harness</span><span data-centered="" style="left:34%;top:24%;--beam:#7b9ee8">Sessions</span><span data-centered="" style="left:47%;top:76%;--beam:#d9809a">Tools</span><span data-centered="" style="left:60%;top:24%;--beam:#f0883e">LlmRuntime</span><span data-centered="" style="left:73%;top:76%;--beam:#b78ad0">Loops</span><span data-centered="" style="left:86%;top:24%;--beam:#6fc7b5">Swarms</span></div>
            </div>
            <div class="hero-stage">
              <canvas aria-hidden="true"></canvas>
              <div class="labels" aria-hidden="true"><span>Alpha</span><span>Beta</span><span>Gamma</span></div>
            </div>
            <div>
              <p>DeepSeek released one of the most important papers of 2026 and none of the major harnesses have taken its central idea seriously.</p>
              <figure>
                <canvas aria-hidden="true"></canvas>
                <figcaption>Figure 1: Live simulation of particle flow.</figcaption>
              </figure>
              <div class="backdrop-wrapper">
                <canvas aria-hidden="true"></canvas>
                <div class="prose-layer">
                  <p>Real article paragraph next to a decorative canvas stays preserved.</p>
                </div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div><strong>Expected result:</strong> <span>Payment succeeds.</span></div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div><span>Status</span> <span>Ready to deploy</span></div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div><div>First detail line</div><div>Second detail line</div></div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div><span>Inter</span><span>operability</span></div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div><span>Type</span><span>Script</span><span>5</span></div>
              </div>
              <div>
                <canvas aria-hidden="true"></canvas>
                <div style="margin-top:1em; padding-left:8px; text-transform:uppercase"><span>Margin</span><span>Safe</span></div>
              </div>
            </div>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://glass.ramp.com/news/what-every-agent-harness-is-missing",
      html,
    });

    expect(doc.markdown).not.toContain("HarnessSessionsTools");
    expect(doc.markdown).not.toContain("AlphaBetaGamma");
    expect(doc.sanitizedHtml).not.toContain("HarnessSessionsTools");
    expect(doc.markdown.trimStart().startsWith("DeepSeek released")).toBe(true);
    expect(doc.markdown).toContain(
      "Figure 1: Live simulation of particle flow.",
    );
    expect(doc.markdown).toContain(
      "Real article paragraph next to a decorative canvas stays preserved.",
    );
    expect(doc.markdown).toContain("Expected result:");
    expect(doc.markdown).toContain("Payment succeeds.");
    expect(doc.sanitizedHtml).toContain("Payment succeeds.");
    expect(doc.markdown).toContain("Ready to deploy");
    expect(doc.markdown).toContain("First detail line");
    expect(doc.markdown).toContain("Second detail line");
    expect(doc.markdown).toContain("Interoperability");
    expect(doc.sanitizedHtml).toContain("Inter");
    expect(doc.sanitizedHtml).toContain("operability");
    expect(doc.markdown).toContain("TypeScript5");
    expect(doc.markdown).toContain("MarginSafe");
    expect(doc.sanitizedHtml).toContain("Margin");
  });

  test("[control:strip-metadata-dl-footer] strips article metadata and share dl footers while preserving author extraction and legitimate definition lists [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>What every Agent Harness is missing</title>
        </head>
        <body>
          <article class="sc-cOieHo hqIjed">
            <div class="sc-ArinF eXPyVN">
              <div class="sc-khIiyK kTNNEo">
                <header class="sc-hTRmfb dUFnsd">
                  <nav aria-label="Breadcrumb"><a href="/news">News</a><span aria-hidden="true">/</span><a href="/news/category/engineering">Engineering</a></nav>
                  <h1>What every Agent Harness is missing</h1>
                </header>
                <div class="sc-hBMWDO fwHJDo">
                  <p>DeepSeek released one of the most important papers of 2026 introducing spatiotemporal composability for agent harnesses across modern production teams.</p>
                  <p>The paper shows how every capability in an agent harness can live as an isolated plugin with clean lifecycle boundaries, predictable permissions, and full observability.</p>
                  <p>When many engineering teams share one core runtime, custom approval rules, escalation logic, and storage compliance plugins must remain isolated without forking the harness.</p>
                  <dl>
                    <dt>Spatiotemporal composability</dt>
                    <dd>A programming paradigm where every capability in the agent harness is modeled as an isolated plugin.</dd>
                    <dt>Harness</dt>
                    <dd>The shared runtime handling sessions, tool execution, permissions, and tracing.</dd>
                  </dl>
                  <dl>
                    <dt>Author</dt>
                    <dd>The HTTP header field or JSON property that identifies the service that created the commit record.</dd>
                    <dt>Date</dt>
                    <dd>An RFC 3339 timestamp recorded in UTC when the snapshot was signed by the ingestion pipeline.</dd>
                  </dl>
                  <h2>Product vs. Harness</h2>
                  <p>If you want to talk agents, reach out on X or connect on LinkedIn.</p>
                </div>
              </div>
            </div>
            <dl class="sc-oeeib jPNOpC">
              <dt>Author</dt>
              <dd><div class="sc-laZKXu bNTHSl"><span aria-hidden="true"><img src="/news/authors/alexosmonov.jpg" alt=""></span><a href="https://x.com/alexosmonov">Alexander Osmonov</a></div></dd>
              <dt>Date</dt>
              <dd><time datetime="2026-12-09">Wednesday<span>, December 9, 2026</span></time></dd>
              <dt>Category</dt>
              <dd><a href="/news/category/engineering">Engineering</a></dd>
              <dt data-beside="true">Share</dt>
              <dd data-beside="true">
                <span role="group" aria-label="Share this post" data-news-share-links="true">
                  <a href="https://x.com/intent/post?url=https%3A%2F%2Fglass.ramp.com%2Fnews%2Fpost" aria-label="Share on X"><svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M1 1 L23 23"/></svg></a>
                  <button type="button" data-news-share="copy" aria-label="Copy link"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1 L15 15"/></svg></button>
                </span>
              </dd>
            </dl>
            <dl>
              <div><dt>Published</dt><dd></dd></div>
              <div><dt>Share</dt><dd><button type="button">Copy link</button></dd></div>
            </dl>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://glass.ramp.com/news/what-every-agent-harness-is-missing",
      html,
    });

    expect(doc.markdown).not.toContain("Category");
    expect(doc.markdown).not.toContain("[Engineering](");
    expect(doc.markdown).not.toContain("\nShare");
    expect(doc.markdown).not.toContain("Published");
    expect(doc.markdown.trimEnd().endsWith("connect on LinkedIn.")).toBe(true);
    expect(doc.author).toBe("Alexander Osmonov");
    expect(doc.markdown).toContain("Spatiotemporal composability");
    expect(doc.markdown).toContain(
      "A programming paradigm where every capability in the agent harness is modeled as an isolated plugin.",
    );
    expect(doc.markdown).toContain(
      "The HTTP header field or JSON property that identifies the service that created the commit record.",
    );
    expect(doc.markdown).toContain(
      "An RFC 3339 timestamp recorded in UTC when the snapshot was signed by the ingestion pipeline.",
    );
  });

  test("preserves inline SVGs whose attributes contain HTML-escaped ampersand or less-than characters [criterion:BUG-177-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Comparison charts</title></head>
        <body>
          <article>
            <h1>Comparison charts</h1>
            <p>Each inline diagram below uses HTML entities inside aria-label attributes and text nodes so XML serialization must escape them cleanly before rasterization.</p>
            <svg width="100" height="50" viewBox="0 0 100 50" aria-label="Costs &amp; benefits">
              <rect width="100" height="50" fill="#2563eb" />
            </svg>
            <svg width="100" height="50" viewBox="0 0 100 50" aria-label="Values &lt; 5">
              <rect width="100" height="50" fill="#16a34a" />
            </svg>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/comparison",
      html,
    });

    expect(doc.embeddedMedia?.length).toBe(2);
    expect(doc.markdown).toContain("![Costs & benefits](");
    expect(doc.markdown).toContain("![Values \\< 5](");
  });

  test("does not double-decode literal HTML entities in inline SVG aria-label during extractHtml [criterion:BUG-177-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Entity preservation</title></head>
        <body>
          <article>
            <h1>Entity preservation</h1>
            <p>Client HTML extraction must preserve literal entity strings inside inline SVG labels without double-decoding them during DOM preprocessing.</p>
            <svg width="100" height="50" viewBox="0 0 100 50" aria-label="Values &amp;lt; 5">
              <rect width="100" height="50" fill="#2563eb" />
            </svg>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/entities",
      html,
    });

    expect(doc.embeddedMedia?.length).toBe(1);
    expect(doc.markdown).toContain("![Values &amp;lt; 5](");
    expect(doc.sanitizedHtml).toContain('alt="Values &amp;lt; 5"');
  });

  test("preserves body API field definition lists containing time elements without overwriting article author [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Audit Record Schema</title></head>
        <body>
          <article>
            <h1>Audit Record Schema</h1>
            <p>Each audit payload documents the fields returned by the ingestion endpoint so downstream callers can validate schema changes accurately.</p>
            <dl>
              <dt>Author</dt>
              <dd>Identity of record owner</dd>
              <dt>Date</dt>
              <dd><time datetime="2026-12-09">2026-12-09</time></dd>
              <dt>Category</dt>
              <dd>Type of content</dd>
            </dl>
            <dl>
              <dt>Author</dt>
              <dd>Service identity string</dd>
              <dt>Date</dt>
              <dd>2026-12-09</dd>
              <dt>Category</dt>
              <dd>Event payload type</dd>
            </dl>
            <p>All three fields appear in every webhook event so clients can index records without extra lookups.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/audit-schema",
      html,
    });

    expect(doc.author).toBeNull();
    expect(doc.markdown).toContain("Service identity string");
    expect(doc.markdown).toContain("2026-12-09");
    expect(doc.markdown).toContain("Event payload type");
  });

  test("resolves styles for adjacent inline SVGs before mutating earlier SVG elements [criterion:BUG-177-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Sibling SVG selectors</title>
          <style>
            svg { fill: #ef4444; }
            svg + svg { fill: #2563eb; }
          </style>
        </head>
        <body>
          <article>
            <h1>Sibling SVG selectors</h1>
            <p>Two adjacent inline SVG diagrams rely on sibling combinators so both must resolve against the unmodified document before replacement.</p>
            <svg width="100" height="50" viewBox="0 0 100 50" aria-label="First diagram">
              <rect width="100" height="50" />
            </svg>
            <svg width="100" height="50" viewBox="0 0 100 50" aria-label="Second diagram">
              <rect width="100" height="50" />
            </svg>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://diagrams.example/siblings",
      html,
    });

    expect(doc.embeddedMedia?.length).toBe(2);
    const first = doc.embeddedMedia?.[0];
    const second = doc.embeddedMedia?.[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    expect(first.placeholderUri).not.toBe(second.placeholderUri);
    expect(Buffer.compare(first.bytes, second.bytes)).not.toBe(0);
  });

  test("preserves both adjacent inline SVGs when both share identical default Diagram alt text [criterion:BUG-177-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Adjacent untitled SVGs</title>
          <style>
            svg { fill: #ef4444; }
            svg + svg { fill: #2563eb; }
          </style>
        </head>
        <body>
          <article>
            <h1>Adjacent untitled SVGs</h1>
            <p>Two adjacent untitled SVG diagrams render with different colors and share the fallback Diagram alt text so Defuddle must keep both images.</p>
            <svg width="100" height="50" viewBox="0 0 100 50">
              <rect width="100" height="50" />
            </svg>
            <svg width="100" height="50" viewBox="0 0 100 50">
              <rect width="100" height="50" />
            </svg>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://diagrams.example/adjacent-untitled",
      html,
    });

    expect(doc.embeddedMedia?.length).toBe(2);
    const matches = [
      ...doc.markdown.matchAll(
        /!\[Diagram\]\(almetia-inline-media:svg-[0-9a-f]+\)/g,
      ),
    ];
    expect(matches.length).toBe(2);
    expect(matches[0]?.[0]).not.toBe(matches[1]?.[0]);
    const imgTags =
      doc.sanitizedHtml.match(/<img\b[^>]*alt="Diagram"[^>]*>/g) ?? [];
    expect(imgTags.length).toBe(2);
  });

  test("keeps non-empty body definitions intact and does not extract a false author when another dd is empty [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Record Schema</title></head>
        <body>
          <article>
            <h1>Record Schema</h1>
            <p>Each stored record includes fields documented below so ingestion clients can map payloads without guesswork.</p>
            <dl>
              <dt>Author</dt>
              <dd>Identity of record owner</dd>
              <dt>Category</dt>
              <dd></dd>
            </dl>
            <p>Fields left blank are populated by downstream enrichment workers after validation completes.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/record-schema",
      html,
    });

    expect(doc.author).toBeNull();
    expect(doc.markdown).toContain("Identity of record owner");
    expect(doc.markdown).not.toContain("Category");
  });

  test("preserves author metadata from dated article footer definition lists without share controls [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Footer Metadata Article</title>
          <script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","author":null}</script>
        </head>
        <body>
          <article>
            <h1>Footer Metadata Article</h1>
            <p>Modern engineering essays frequently place author and publication dates inside a semantic footer definition list with no social share buttons.</p>
            <p>When extraction removes footer chrome, it should preserve the author name in document metadata rather than dropping the byline completely.</p>
            <footer>
              <dl>
                <dt>Author</dt>
                <dd>Ada Reader</dd>
                <dt>Date</dt>
                <dd><time datetime="2026-12-09">2026-12-09</time></dd>
              </dl>
            </footer>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/footer-metadata",
      html,
    });

    expect(doc.author).toBe("Ada Reader");
    expect(doc.markdown).not.toContain("Ada Reader");
    expect(doc.markdown).toContain("Modern engineering essays");
  });

  test("keeps non-empty body definitions between paragraphs and avoids false author extraction when a sibling dt holds a share button [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Record Schema Share Field</title></head>
        <body>
          <article>
            <h1>Record Schema Share Field</h1>
            <p>Each stored record includes fields documented below so ingestion clients can map payloads without guesswork.</p>
            <dl>
              <dt>Author</dt>
              <dd>Identity of record owner</dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <p>Fields left blank are populated by downstream enrichment workers after validation completes.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/record-schema-share",
      html,
    });

    expect(doc.author).toBeNull();
    expect(doc.markdown).toContain("Identity of record owner");
    expect(doc.markdown).not.toContain("Copy link");
  });

  test("strips trailing share metadata dl before a semantic footer without treating footer text as body prose [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Trailing Share Metadata</title></head>
        <body>
          <article>
            <h1>Trailing Share Metadata</h1>
            <p>First body paragraph discussing distributed systems reliability and observability patterns in production environments.</p>
            <p>Second body paragraph closing the technical discussion before the article metadata bar and site footer.</p>
            <div class="post-meta">
              <dl>
                <dt>Author</dt>
                <dd>Ada Reader</dd>
                <dt>Share</dt>
                <dd><button aria-label="Copy link">Copy link</button></dd>
              </dl>
            </div>
            <footer>
              <p>Copyright 2026 Engineering Blog</p>
            </footer>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/trailing-share-meta",
      html,
    });

    expect(doc.author).toBe("Ada Reader");
    expect(doc.markdown).not.toContain("Ada Reader");
    expect(doc.markdown).toContain("First body paragraph");
  });

  test("preserves visible inline SVG diagrams inside metadata-labeled dd elements while stripping hidden icon SVGs and share icon buttons [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Diagram Definition List</title></head>
        <body>
          <article>
            <h1>Diagram Definition List</h1>
            <p>Each taxonomy level is illustrated directly inside the specification definition list below.</p>
            <dl>
              <dt>Category</dt>
              <dd>
                <svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80" aria-label="Category taxonomy diagram">
                  <rect width="120" height="80" fill="#2563eb" />
                </svg>
              </dd>
              <dt>Published</dt>
              <dd>
                <svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                  <path d="M0 0h16v16z" />
                </svg>
              </dd>
              <dt>Share</dt>
              <dd>
                <button aria-label="Copy link">
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
                    <path d="M0 0h16v16z" />
                  </svg>
                </button>
              </dd>
            </dl>
            <p>Downstream renderers display each diagram alongside the surrounding prose.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/diagram-dl",
      html,
    });

    expect(doc.embeddedMedia?.length).toBe(1);
    expect(doc.markdown).toContain("Category");
    expect(doc.markdown).toMatch(
      /!\[Category taxonomy diagram\]\(almetia-inline-media:svg-[0-9a-f]+\)/,
    );
    expect(doc.markdown).not.toContain("Published");
    expect(doc.markdown).not.toContain("Share");
    expect(doc.markdown).not.toContain("Copy link");
  });

  test("ignores semicolons inside quoted CSS strings or parentheses when detecting canvas overlay position styles [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Quoted Canvas Style</title></head>
        <body>
          <article>
            <h1>Quoted Canvas Style</h1>
            <p>First article paragraph explaining how decorative canvas backgrounds can appear next to ordinary content blocks.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="--foo:&quot;example;position:absolute;end&quot;">
                <span>Inter</span><span>operability</span>
              </div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="--bar:'a;position:static;b'; position: absolute">
                <span>Overlay</span><span>Badge</span>
              </div>
            </div>
            <p>Closing paragraph confirming that non-overlay prose survives while real positioned overlays are removed.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/quoted-canvas-style",
      html,
    });

    expect(doc.markdown).toContain("Interoperability");
    expect(doc.sanitizedHtml).toContain("Interoperability");
    expect(doc.markdown).not.toContain("OverlayBadge");
    expect(doc.markdown).not.toContain("Overlay");
  });

  test("keeps body definition lists embedded between text-bearing prose divs while still stripping leading share metadata bars [criterion:BUG-178-2]", async () => {
    const bodyHtml = `<!doctype html>
      <html>
        <head><title>Protocol Schema Div Prose</title></head>
        <body>
          <article>
            <h1>Protocol Schema Div Prose</h1>
            <div>Each record stores a unique customer identifier and timestamps for each event.</div>
            <dl>
              <dt>Author</dt>
              <dd>Identity of record owner</dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <div>Each row maps to a field in the protocol schema before downstream validation.</div>
          </article>
        </body>
      </html>`;

    const bodyDoc = await extractHtml({
      url: "https://docs.example/div-prose-dl",
      html: bodyHtml,
    });

    expect(bodyDoc.author).toBeNull();
    expect(bodyDoc.markdown).toContain("Identity of record owner");
    expect(bodyDoc.markdown).not.toContain("Copy link");

    const leadingMetaHtml = `<!doctype html>
      <html>
        <head><title>Leading Meta Div Article</title></head>
        <body>
          <article>
            <div><h1>Leading Meta Div Article</h1><time datetime="2026-12-10">Dec 10, 2026</time></div>
            <dl>
              <dt>Author</dt>
              <dd>Ada Reader</dd>
              <dt>Date</dt>
              <dd><time datetime="2026-12-10">Dec 10, 2026</time></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <div>Each record stores a unique customer identifier and timestamps for each event before downstream validation completes.</div>
          </article>
        </body>
      </html>`;

    const leadingDoc = await extractHtml({
      url: "https://essays.example/leading-meta-div",
      html: leadingMetaHtml,
    });

    expect(leadingDoc.author).toBe("Ada Reader");
    expect(leadingDoc.markdown).not.toContain("Ada Reader");
    expect(leadingDoc.markdown).not.toContain("Copy link");
  });

  test("applies stripped footer dl fallback author whenever Defuddle yields no author even with non-extracted JSON-LD author shapes [criterion:BUG-178-2]", async () => {
    const buildHtml = (headExtra: string) => `<!doctype html>
      <html>
        <head>
          <title>JSON-LD Fallback Author</title>
          ${headExtra}
        </head>
        <body>
          <article>
            <h1>JSON-LD Fallback Author</h1>
            <p>Modern engineering essays frequently place author and publication dates inside a semantic footer definition list with no social share buttons.</p>
            <p>When Defuddle extracts no author from page metadata, extraction preserves the stripped footer author instead of returning null.</p>
            <footer>
              <dl>
                <dt>Author</dt>
                <dd>Ada Reader</dd>
                <dt>Date</dt>
                <dd><time datetime="2026-12-09">2026-12-09</time></dd>
              </dl>
            </footer>
          </article>
        </body>
      </html>`;

    const stringAuthorDoc = await extractHtml({
      url: "https://essays.example/jsonld-string-author",
      html: buildHtml(
        `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","author":"Robin Writer"}</script>`,
      ),
    });
    expect(stringAuthorDoc.author).toBe("Ada Reader");

    const altNameDoc = await extractHtml({
      url: "https://essays.example/jsonld-altname-author",
      html: buildHtml(
        `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","author":{"alternateName":"Robin Writer"}}</script>`,
      ),
    });
    expect(altNameDoc.author).toBe("Ada Reader");

    const metaWinsDoc = await extractHtml({
      url: "https://essays.example/meta-author-wins",
      html: buildHtml(`<meta name="author" content="Meta Author">`),
    });
    expect(metaWinsDoc.author).toBe("Meta Author");
  });

  test("preserves captioned visible SVG diagrams inside trailing dl definitions while still stripping tiny avatar or icon metadata footers [criterion:BUG-178-2]", async () => {
    const captionedSvgHtml = `<!doctype html>
      <html>
        <head><title>Captioned SVG Definition</title></head>
        <body>
          <article>
            <h1>Captioned SVG Definition</h1>
            <p>First article paragraph introducing the taxonomy classification model used across ingestion pipelines.</p>
            <p>Second article paragraph describing the final visual summary diagram below.</p>
            <dl>
              <dt>Category</dt>
              <dd>Taxonomy <svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" aria-label="Taxonomy diagram"><rect width="120" height="80" fill="red" /></svg></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const captionedDoc = await extractHtml({
      url: "https://docs.example/captioned-svg-dl",
      html: captionedSvgHtml,
    });

    expect(captionedDoc.embeddedMedia?.length).toBe(1);
    expect(captionedDoc.markdown).toContain("Taxonomy");
    expect(captionedDoc.markdown).toMatch(
      /!\[Taxonomy diagram\]\(almetia-inline-media:svg-[0-9a-f]+\)/,
    );
    expect(captionedDoc.markdown).not.toContain("Copy link");

    const tinyIconFooterHtml = `<!doctype html>
      <html>
        <head><title>Tiny Icon Footer</title></head>
        <body>
          <article>
            <h1>Tiny Icon Footer</h1>
            <p>First article paragraph explaining how engineering essays present compact author and date footers.</p>
            <p>Second article paragraph closing the essay cleanly before the footer metadata bar.</p>
            <dl>
              <dt>Author</dt>
              <dd><img src="https://cdn.example/avatar.png" width="24" height="24" alt="" /> Ada Reader</dd>
              <dt>Published</dt>
              <dd><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="M0 0h16v16z" /></svg> <time datetime="2026-12-09">2026-12-09</time></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const footerDoc = await extractHtml({
      url: "https://essays.example/tiny-icon-footer",
      html: tinyIconFooterHtml,
    });

    expect(footerDoc.author).toBe("Ada Reader");
    expect(footerDoc.markdown).not.toContain("Ada Reader");
    expect(footerDoc.markdown).not.toContain("Copy link");
  });

  test("honors effective inline CSS cascade and ignores position:static, left:auto, and transform:none in canvas overlay checks [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Normal Flow Canvas Sibling</title></head>
        <body>
          <article>
            <h1>Normal Flow Canvas Sibling</h1>
            <p>First article paragraph describing visual backgrounds beside normal flow text containers.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:absolute;position:static"><span>Inter</span><span>operability</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="left:auto;transform:none"><span>Static</span><span>Label</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:static;left:20px"><span>Normal</span><span>Flow</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:absolute !important;position:static"><span>Pinned</span><span>Overlay</span></div>
            </div>
            <p>Closing paragraph confirming that static or auto-offset siblings remain intact while active overlays are removed.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/normal-flow-canvas",
      html,
    });

    expect(doc.markdown).toContain("Interoperability");
    expect(doc.markdown).toContain("StaticLabel");
    expect(doc.markdown).toContain("NormalFlow");
    expect(doc.markdown).not.toContain("PinnedOverlay");
    expect(doc.markdown).not.toContain("Pinned");
  });

  test("ignores time-only and button-only paragraphs when checking whether a share dl is embedded between body prose [criterion:BUG-178-2]", async () => {
    const leadingTimeParaHtml = `<!doctype html>
      <html>
        <head><title>Leading Time Paragraph</title></head>
        <body>
          <article>
            <h1>Leading Time Paragraph</h1>
            <p><time datetime="2026-12-09">Wednesday, December 9, 2026</time></p>
            <dl>
              <dt>Author</dt>
              <dd>Ada Reader</dd>
              <dt>Date</dt>
              <dd><time datetime="2026-12-09">Dec 9, 2026</time></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <p>First real article paragraph explaining distributed indexing architecture in production systems.</p>
            <p>Second real article paragraph detailing replication checkpoints and fault tolerance.</p>
          </article>
        </body>
      </html>`;

    const leadingDoc = await extractHtml({
      url: "https://essays.example/leading-time-para",
      html: leadingTimeParaHtml,
    });
    expect(leadingDoc.author).toBe("Ada Reader");
    expect(leadingDoc.markdown).not.toContain("Ada Reader");
    expect(leadingDoc.markdown).not.toContain("Copy link");

    const trailingButtonParaHtml = `<!doctype html>
      <html>
        <head><title>Trailing Button Paragraph</title></head>
        <body>
          <article>
            <h1>Trailing Button Paragraph</h1>
            <p>First real article paragraph explaining distributed indexing architecture in production systems.</p>
            <p>Second real article paragraph detailing replication checkpoints and fault tolerance.</p>
            <dl>
              <dt>Author</dt>
              <dd>Ada Reader</dd>
              <dt>Date</dt>
              <dd><time datetime="2026-12-09">Dec 9, 2026</time></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <p><button>Read more engineering articles</button></p>
          </article>
        </body>
      </html>`;

    const trailingDoc = await extractHtml({
      url: "https://essays.example/trailing-button-para",
      html: trailingButtonParaHtml,
    });
    expect(trailingDoc.author).toBe("Ada Reader");
    expect(trailingDoc.markdown).not.toContain("Ada Reader");
    expect(trailingDoc.markdown).not.toContain("Copy link");
  });

  test("handles spaced ! important and inset shorthand overrides when checking canvas overlay styles [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Inset And Important Canvas Siblings</title></head>
        <body>
          <article>
            <h1>Inset And Important Canvas Siblings</h1>
            <p>First article paragraph describing normal flow content beside decorative canvas layers.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:absolute;position:static ! important"><span>Inter</span><span>operability</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;top:20px;inset:auto"><span>Reset</span><span>Inset</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset:20px auto auto;top:auto"><span>Reset</span><span>Top</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset:20px 10px auto;top:auto"><span>Active</span><span>Right</span></div>
            </div>
            <p>Closing paragraph confirming superseded offsets keep prose while active inset offsets strip overlays.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/inset-important-canvas",
      html,
    });

    expect(doc.markdown).toContain("Interoperability");
    expect(doc.markdown).toContain("ResetInset");
    expect(doc.markdown).toContain("ResetTop");
    expect(doc.markdown).not.toContain("ActiveRight");
    expect(doc.markdown).not.toContain("Active");
  });

  test("respects inline CSS width and height overrides when classifying tiny icons vs captioned figures in dl elements [criterion:BUG-178-2]", async () => {
    const cssUpscaledImgHtml = `<!doctype html>
      <html>
        <head><title>CSS Sized Figure In DL</title></head>
        <body>
          <article>
            <h1>CSS Sized Figure In DL</h1>
            <p>First article paragraph describing the system taxonomy and domain boundaries in detail.</p>
            <p>Second article paragraph pointing readers to the visual taxonomy figure below.</p>
            <dl>
              <dt>Category</dt>
              <dd>Taxonomy <img src="https://assets.example/taxonomy.png" alt="Taxonomy figure" width="40" height="40" style="width:240px;height:100px" /></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const imgDoc = await extractHtml({
      url: "https://docs.example/css-sized-dl-img",
      html: cssUpscaledImgHtml,
    });
    expect(imgDoc.markdown).toContain("Taxonomy");
    expect(imgDoc.markdown).toContain("https://assets.example/taxonomy.png");
    expect(imgDoc.markdown).not.toContain("Copy link");

    const pctSizedImgHtml = `<!doctype html>
      <html>
        <head><title>Percent Sized Figure In DL</title></head>
        <body>
          <article>
            <h1>Percent Sized Figure In DL</h1>
            <p>First article paragraph describing responsive figures rendered inside definition lists.</p>
            <p>Second article paragraph concluding the layout note before the diagram below.</p>
            <dl>
              <dt>Category</dt>
              <dd>Layout <img src="https://assets.example/layout.png" alt="Layout figure" width="40" height="40" style="width:100%;height:auto" /></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const pctDoc = await extractHtml({
      url: "https://docs.example/pct-sized-dl-img",
      html: pctSizedImgHtml,
    });
    expect(pctDoc.markdown).toContain("Layout");
    expect(pctDoc.markdown).toContain("https://assets.example/layout.png");
    expect(pctDoc.markdown).not.toContain("Copy link");

    const cssTinyAvatarHtml = `<!doctype html>
      <html>
        <head><title>CSS Sized Avatar Footer</title></head>
        <body>
          <article>
            <h1>CSS Sized Avatar Footer</h1>
            <p>First article paragraph explaining footer author avatars styled with inline dimensions.</p>
            <p>Second article paragraph finishing the essay before the author metadata bar.</p>
            <dl>
              <dt>Author</dt>
              <dd><img src="https://cdn.example/avatar.png" width="40" height="40" style="width:24px;height:24px" alt="" /> Ada Reader</dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const avatarDoc = await extractHtml({
      url: "https://essays.example/css-avatar-footer",
      html: cssTinyAvatarHtml,
    });
    expect(avatarDoc.author).toBe("Ada Reader");
    expect(avatarDoc.markdown).not.toContain("Ada Reader");
    expect(avatarDoc.markdown).not.toContain("Copy link");
  });

  test("preserves ordinary definition-list terms whose non-control titles or links mention copy or share [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>C++ and Finance Glossary</title></head>
        <body>
          <article>
            <h1>C++ and Finance Glossary</h1>
            <p>Technical articles frequently define programming and equity terms inside semantic definition lists.</p>
            <dl>
              <dt>Copy constructor</dt>
              <dd><code title="Copy constructor">A constructor that copies an existing object.</code></dd>
              <dt>Share price</dt>
              <dd><a href="/finance/share-price" title="Share price">Share price</a></dd>
              <dt>Copy</dt>
              <dd><button title="Copy constructor">Copy constructor</button></dd>
              <dt>Share</dt>
              <dd><a href="/docs/share-price">Share price</a></dd>
            </dl>
            <p>Each term remains intact because none of those definitions are interactive sharing widgets.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/glossary-copy-share",
      html,
    });
    expect(doc.markdown).toContain("Copy constructor");
    expect(doc.markdown).toContain(
      "A constructor that copies an existing object.",
    );
    expect(doc.markdown).toContain("Share price");
    expect(doc.markdown).toContain("/finance/share-price");
    expect(doc.markdown).toContain("/docs/share-price");
  });

  test("preserves static offset styles and zero-offset relative spans beside decorative canvases [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Static And Zero Offset Canvas Siblings</title></head>
        <body>
          <article>
            <h1>Static And Zero Offset Canvas Siblings</h1>
            <p>First article paragraph describing performance charts with inline captions next to decorative canvases.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="top:20px">Latency in milliseconds</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="position:relative;top:0">Throughput per second</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="position:relative;inset:0px 0%">Zero inset label</span>
            </div>
            <p>Closing paragraph confirming that static offsets and zero relative offsets stay in normal flow.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/static-zero-canvas",
      html,
    });
    expect(doc.markdown).toContain("Latency in milliseconds");
    expect(doc.sanitizedHtml).toContain("Latency in milliseconds");
    expect(doc.markdown).toContain("Throughput per second");
    expect(doc.markdown).toContain("Zero inset label");
  });

  test("resolves physical and logical inline CSS media dimensions by cascade order and !important [criterion:BUG-178-2]", async () => {
    const importantPhysicalHtml = `<!doctype html>
      <html>
        <head><title>Important Physical Figure Size</title></head>
        <body>
          <article>
            <h1>Important Physical Figure Size</h1>
            <p>First article paragraph describing architecture figures styled with mixed physical and logical CSS sizing.</p>
            <p>Second article paragraph finishing the walkthrough before the trailing figure definition list.</p>
            <dl>
              <dt>Category</dt>
              <dd>Taxonomy <img width="40" height="40" src="https://assets.example/figure.png" alt="Taxonomy figure" style="width:240px!important;height:100px!important;inline-size:24px;block-size:24px" /></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const importantDoc = await extractHtml({
      url: "https://essays.example/important-physical-figure",
      html: importantPhysicalHtml,
    });
    expect(importantDoc.markdown).toContain("Taxonomy");
    expect(importantDoc.markdown).toContain(
      "https://assets.example/figure.png",
    );
    expect(importantDoc.markdown).not.toContain("Copy link");

    const laterPhysicalHtml = `<!doctype html>
      <html>
        <head><title>Later Physical Figure Size</title></head>
        <body>
          <article>
            <h1>Later Physical Figure Size</h1>
            <p>First article paragraph describing figures where physical CSS dimensions appear after logical defaults.</p>
            <p>Second article paragraph finishing the walkthrough before the trailing figure definition list.</p>
            <dl>
              <dt>Category</dt>
              <dd>Taxonomy <img width="40" height="40" src="https://assets.example/figure-later.png" alt="Taxonomy figure" style="inline-size:24px;block-size:24px;width:240px;height:100px" /></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const laterDoc = await extractHtml({
      url: "https://essays.example/later-physical-figure",
      html: laterPhysicalHtml,
    });
    expect(laterDoc.markdown).toContain("Taxonomy");
    expect(laterDoc.markdown).toContain(
      "https://assets.example/figure-later.png",
    );
    expect(laterDoc.markdown).not.toContain("Copy link");
  });

  test("preserves identity transforms beside decorative canvases while stripping non-zero transforms [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Identity Transform Canvas Sibling</title></head>
        <body>
          <article>
            <h1>Identity Transform Canvas Sibling</h1>
            <p>First article paragraph introducing timing metrics beside an illustrative canvas.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="transform:translateY(0)">Latency in milliseconds</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="transform:translate(0px, 0%) scale(1) rotate(0deg)">Throughput in ops</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="transform:matrix(1, 0, 0, 1, 0, 0)">Memory footprint</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="display:inline-block;transform:translateY(-50%)">Floating Badge</span>
            </div>
            <p>Closing paragraph confirming identity transforms stay intact while shifted badges are removed.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/identity-transform-canvas",
      html,
    });
    expect(doc.markdown).toContain("Latency in milliseconds");
    expect(doc.sanitizedHtml).toContain("Latency in milliseconds");
    expect(doc.markdown).toContain("Throughput in ops");
    expect(doc.markdown).toContain("Memory footprint");
    expect(doc.markdown).not.toContain("Floating Badge");
  });

  test("preserves local documentation links whose path mentions share-intent hostnames [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>API Endpoint Reference</title></head>
        <body>
          <article>
            <h1>API Endpoint Reference</h1>
            <p>Documentation pages sometimes mirror third-party endpoint paths inside local reference links.</p>
            <dl>
              <dt>API endpoint</dt>
              <dd><a href="/docs/x.com/intent/tweet">X</a></dd>
              <dt>Mirror link</dt>
              <dd><a href="https://docs.example/x.com/intent/tweet">X</a></dd>
            </dl>
            <p>Neither link points at a live social share intent host so both entries stay intact.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/api-endpoints",
      html,
    });
    expect(doc.markdown).toContain("API endpoint");
    expect(doc.markdown).toContain("/docs/x.com/intent/tweet");
    expect(doc.markdown).toContain("https://docs.example/x.com/intent/tweet");
  });

  test("preserves visible definition values marked with role=status [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Incident Status Summary</title></head>
        <body>
          <article>
            <h1>Incident Status Summary</h1>
            <p>Operations reports display live incident categories inside definition lists with accessible status roles.</p>
            <dl>
              <dt>Category</dt>
              <dd role="status">Persistent connection failures</dd>
            </dl>
            <p>Following remediation, traffic recovered across all edge clusters.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://status.example/incident-42",
      html,
    });
    expect(doc.markdown).toContain("Category");
    expect(doc.markdown).toContain("Persistent connection failures");
  });

  test("resolves inline SVG styles before canvas overlay cleanup mutates adjacent sibling selectors [criterion:BUG-177-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Canvas Sibling SVG Style Order</title>
          <style>canvas + svg rect { display: none; }</style>
        </head>
        <body>
          <article>
            <h1>Canvas Sibling SVG Style Order</h1>
            <p>First article paragraph describing a live chart next to a decorative canvas header.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="position:absolute">Overlay</span>
              <svg xmlns="http://www.w3.org/2000/svg" width="160" height="100">
                <title>Chart legend</title>
                <rect width="160" height="100" fill="red" />
              </svg>
            </div>
            <p>Closing paragraph confirming the legend chart keeps its original non-adjacent styling.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://essays.example/canvas-sibling-svg",
      html,
    });
    expect(doc.markdown).not.toContain("Overlay");
    expect(doc.markdown).toContain("Chart legend");
    expect(doc.embeddedMedia?.length).toBe(1);
    const pngBytes = doc.embeddedMedia?.[0]?.bytes;
    expect(pngBytes).toBeDefined();
    if (pngBytes === undefined) return;
    const { rasterizeInlineSvgToPng } = await import("./svg-raster");
    const redControl = await rasterizeInlineSvgToPng(
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><title>Chart legend</title><rect width="160" height="100" fill="red" /></svg>`,
    );
    expect(redControl).not.toBeNull();
    if (redControl === null) return;
    expect(Buffer.from(pngBytes).equals(Buffer.from(redControl.bytes))).toBe(
      true,
    );
  });

  test("checks the raw SVG byte limit on source markup rather than CSS-expanded XML [criterion:BUG-177-1]", async () => {
    const points = Array.from(
      { length: 4173 },
      (_, i) =>
        `<rect class="point" x="${String(i % 100)}" y="${String(Math.floor(i / 100))}" width="1" height="1"/>`,
    ).join("");
    const svg = `<svg width="160" height="100"><style>.point{fill:royalblue;stroke:navy;stroke-width:.5;opacity:.8}</style>${points}</svg>`;
    const html = `<!doctype html>
      <html>
        <head><title>Dense Scatter Chart</title></head>
        <body>
          <article>
            <h1>Dense Scatter Chart</h1>
            <p>First article paragraph describing latency percentiles across thousands of requests.</p>
            <figure>${svg}</figure>
            <p>Closing paragraph analyzing tail latency outliers after deployment.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/dense-scatter",
      html,
    });
    expect(doc.embeddedMedia?.length).toBe(1);

    const oversizedPoints = Array.from(
      { length: 12000 },
      (_, i) =>
        `<rect class="point" x="${String(i % 100)}" y="${String(Math.floor(i / 100))}" width="1" height="1"/>`,
    ).join("");
    const oversizedHtml = `<!doctype html>
      <html>
        <head><title>Oversized Chart</title></head>
        <body>
          <article>
            <h1>Oversized Chart</h1>
            <p>First article paragraph introducing a raw SVG larger than the source byte limit.</p>
            <figure><svg width="160" height="100">${oversizedPoints}</svg></figure>
            <p>Closing paragraph confirming oversized raw SVGs stay skipped.</p>
          </article>
        </body>
      </html>`;
    const oversizedDoc = await extractHtml({
      url: "https://charts.example/oversized-scatter",
      html: oversizedHtml,
    });
    expect(oversizedDoc.embeddedMedia?.length ?? 0).toBe(0);
  });

  test("preserves normal-flow data-label captions beside decorative canvases while stripping positioned chips [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Canvas Normal Flow Captions</title></head>
        <body>
          <article>
            <h1>Canvas Normal Flow Captions</h1>
            <p>First article paragraph describing latency measurements across regions.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="position:static" data-label="series">Median latency</span>
              <span data-label="unit">Milliseconds</span>
              <span style="position:absolute">Decorative chip</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:static" data-news-labels="true"><span>Static</span><span>Caption</span></div>
            </div>
            <p>Closing paragraph explaining tail latency recovery after failover.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/canvas-normal-flow-captions",
      html,
    });
    expect(doc.markdown).toContain("Median latency");
    expect(doc.sanitizedHtml).toContain("Median latency");
    expect(doc.markdown).toContain("Milliseconds");
    expect(doc.markdown).toContain("StaticCaption");
    expect(doc.markdown).not.toContain("Decorative chip");
    expect(doc.sanitizedHtml).not.toContain("Decorative chip");
  });

  test("preserves normal-flow captions with intra-span spaces, stylesheet position:static, or positioned child badges beside decorative canvases [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Canvas Caption Normal Flow Variants</title>
          <style>
            .static-labels { position: static; }
            .labels { position: static; }
          </style>
        </head>
        <body>
          <article>
            <h1>Canvas Caption Normal Flow Variants</h1>
            <p>First article paragraph introducing latency distributions across edge nodes.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="labels"><span>Median</span><span> latency</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="static-labels"><span>Inter</span><span>operability</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:static">
                <span>P99 latency</span>
                <span style="position:absolute" aria-hidden="true">Live</span>
              </div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div>
                <span style="position:absolute">Floating A</span>
                <span style="position:absolute">Floating B</span>
              </div>
            </div>
            <p>Closing paragraph confirming normal-flow captions stay visible while floating chips strip.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/canvas-caption-normal-flow",
      html,
    });
    expect(doc.markdown).toContain("Median latency");
    expect(doc.sanitizedHtml).toContain("Median");
    expect(doc.markdown).toContain("Interoperability");
    expect(doc.markdown).toContain("P99 latency");
    expect(doc.markdown).not.toContain("Floating A");
    expect(doc.markdown).not.toContain("Floating B");
  });

  test("resolves CSS var() custom properties and fallbacks for canvas caption position rules [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Canvas Caption Variable Position</title>
          <style>
            :root { --caption-position: static; }
            .labels-from-var { position: var(--caption-position); }
          </style>
        </head>
        <body>
          <article>
            <h1>Canvas Caption Variable Position</h1>
            <p>First article paragraph describing CSS variable driven layout rules.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="labels labels-from-var"><span>Inter</span><span>operability</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="labels" style="position: var(--absent, static)"><span>Fallback</span><span>Static</span></div>
            </div>
            <div style="--flow-pos: static">
              <canvas aria-hidden="true"></canvas>
              <div class="labels" style="position: var(--flow-pos)"><span>Inline</span><span>Inherited</span></div>
            </div>
            <div style="--chip-pos: absolute">
              <canvas aria-hidden="true"></canvas>
              <span style="position: var(--chip-pos)">DynamicChip</span>
            </div>
            <div style="position: static">
              <canvas aria-hidden="true"></canvas>
              <div class="labels" style="position: inherit"><span>Inherit</span><span>Static</span></div>
            </div>
            <p>Closing paragraph verifying variable-resolved positions match browser flow.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/canvas-caption-var-position",
      html,
    });
    expect(doc.markdown).toContain("Interoperability");
    expect(doc.sanitizedHtml).toContain("Inter");
    expect(doc.markdown).toContain("FallbackStatic");
    expect(doc.markdown).toContain("InlineInherited");
    expect(doc.markdown).toContain("InheritStatic");
    expect(doc.markdown).not.toContain("DynamicChip");
    expect(doc.sanitizedHtml).not.toContain("DynamicChip");
  });

  test("preserves unpositioned default-static label containers beside decorative canvases while stripping stylesheet-positioned overlays [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Default Static Chart Labels</title>
          <style>
            .positioned-overlay { position: absolute; }
          </style>
        </head>
        <body>
          <article>
            <h1>Default Static Chart Labels</h1>
            <p>First article paragraph describing tail latency percentiles measured across production clusters.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="chart-labels"><span>p</span><span>99</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div data-news-labels="true"><span>p</span><span>95</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="positioned-overlay"><span>Floating</span><span>Overlay</span></div>
            </div>
            <p>Closing paragraph confirming unpositioned default-static labels stay visible in Markdown and sanitized HTML.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/default-static-chart-labels",
      html,
    });
    expect(doc.markdown).toContain("p99");
    expect(doc.sanitizedHtml).toContain("p99");
    expect(doc.markdown).toContain("p95");
    expect(doc.sanitizedHtml).toContain("p95");
    expect(doc.markdown).not.toContain("FloatingOverlay");
    expect(doc.sanitizedHtml).not.toContain("Floating");
  });

  test("resolves stylesheet transform and offset rules across cascade and !important in canvas cleanup [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Stylesheet Transform And Offset Canvas</title>
          <style>
            :root { --cancel-shift: none; }
            .caption { transform: none !important; }
            .var-cancelled { transform: var(--cancel-shift) !important; }
            .css-overlay { transform: translateY(-50%); }
            .rel-overlay { position: relative; top: -24px; }
            .rel-cancelled { position: relative; top: auto !important; }
          </style>
        </head>
        <body>
          <article>
            <h1>Stylesheet Transform And Offset Canvas</h1>
            <p>First article paragraph describing chart telemetry captured across edge regions.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="transform:translateX(8px)"><span>Measured</span><span> latency</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="var-cancelled" style="transform:translateY(-12px)"><span>Variable</span><span> cleared</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="rel-cancelled" style="top:24px"><span>Offset</span><span> cleared</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="css-overlay"><span>Stylesheet</span><span>Chip</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="rel-overlay"><span>Relative</span><span>Chip</span></div>
            </div>
            <p>Closing paragraph confirming stylesheet overrides match rendered browser layout.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/stylesheet-transform-canvas",
      html,
    });
    expect(doc.markdown).toContain("Measured latency");
    expect(doc.sanitizedHtml).toContain("Measured latency");
    expect(doc.markdown).toContain("Variable cleared");
    expect(doc.markdown).toContain("Offset cleared");
    expect(doc.markdown).not.toContain("StylesheetChip");
    expect(doc.sanitizedHtml).not.toContain("Stylesheet");
    expect(doc.markdown).not.toContain("RelativeChip");
    expect(doc.sanitizedHtml).not.toContain("Relative");
  });

  test("preserves embedded iframe, canvas, and object media inside metadata-labeled dl definitions [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Embedded Media Definition List</title></head>
        <body>
          <article>
            <h1>Embedded Media Definition List</h1>
            <p>First article paragraph describing interactive system traces embedded in documentation.</p>
            <dl>
              <dt>Category</dt>
              <dd><iframe title="Interactive legend" src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe></dd>
              <dt>Owner</dt>
              <dd>Assigned team.</dd>
            </dl>
            <dl>
              <dt>Published</dt>
              <dd><canvas width="120" height="80"></canvas></dd>
              <dt>Share</dt>
              <dd><button aria-label="Copy link">Copy link</button></dd>
            </dl>
            <p>Closing paragraph confirming embedded media terms stay intact while share widgets strip.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/embedded-media-dl",
      html,
    });
    expect(doc.markdown).toContain("Category");
    expect(doc.sanitizedHtml).toContain("Category");
    expect(doc.markdown).toContain("dQw4w9WgXcQ");
    expect(doc.markdown).toContain("Owner");
    expect(doc.markdown).toContain("Assigned team.");
    expect(doc.markdown).toContain("Published");
    expect(doc.markdown).not.toContain("Copy link");
  });

  test("preserves captions left in place by relative axis precedence, zero calc expressions, inline display, or all:unset [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Stationary Canvas Captions</title>
          <style>
            .reset-all { all: unset !important; }
          </style>
        </head>
        <body>
          <article>
            <h1>Stationary Canvas Captions</h1>
            <p>First article paragraph introducing stationary chart labels beside decorative canvases.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="position:relative;top:0;bottom:24px"><span>Measured</span><span> latency</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="position:relative;left:0;right:24px"><span>Left</span><span> zero</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="position:relative;top:calc(4px - 4px)"><span>Calc</span><span> zero</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="transform:translateX(calc(4px - 4px))"><span>Transform</span><span> zero</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="display:inline;transform:translateX(8px)"><span>Inline</span><span> box</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <span style="transform:translateX(8px)">Inline span label</span>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption reset-all" style="transform:translateX(8px)"><span>Reset</span><span> caption</span></div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="caption" style="display:inline-block;transform:translateX(8px)"><span>Moved</span><span>Badge</span></div>
            </div>
            <p>Closing paragraph confirming stationary labels stay intact while moved badges strip.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/stationary-canvas-captions",
      html,
    });
    expect(doc.markdown).toContain("Measured latency");
    expect(doc.sanitizedHtml).toContain("Measured latency");
    expect(doc.markdown).toContain("Left zero");
    expect(doc.markdown).toContain("Calc zero");
    expect(doc.markdown).toContain("Transform zero");
    expect(doc.markdown).toContain("Inline box");
    expect(doc.markdown).toContain("Inline span label");
    expect(doc.markdown).toContain("Reset caption");
    expect(doc.markdown).not.toContain("MovedBadge");
    expect(doc.sanitizedHtml).not.toContain("Moved");
  });

  test("evaluates all decorative canvas siblings before removing overlays so :first-of-type does not shift onto captions [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Canvas Sibling Selector Order</title>
          <style>
            .chip:first-of-type { position: absolute; }
          </style>
        </head>
        <body>
          <article>
            <h1>Canvas Sibling Selector Order</h1>
            <p>First article paragraph describing latency metrics beside an interactive canvas.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div class="chip"><span>Overlay</span><span> chip</span></div>
              <div class="chip"><span>Measured</span><span> latency</span></div>
            </div>
            <p>Closing paragraph confirming that only the original first-of-type overlay is removed.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/canvas-sibling-selector-order",
      html,
    });
    expect(doc.markdown).not.toContain("Overlay chip");
    expect(doc.sanitizedHtml).not.toContain("Overlay chip");
    expect(doc.markdown).toContain("Measured latency");
    expect(doc.sanitizedHtml).toContain("Measured latency");
  });

  test("preserves trailing article definition terms beside a share button while removing only the share group [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Packet Telemetry Definitions</title></head>
        <body>
          <article>
            <h1>Packet Telemetry Definitions</h1>
            <p>Network telemetry pipelines classify every incoming frame before forwarding metrics downstream.</p>
            <p>The final term below defines the primary classification label used in queue reports.</p>
            <dl>
              <dt>Category</dt>
              <dd>Packet arrival classification.</dd>
              <dt>Share</dt>
              <dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/packet-telemetry-dl",
      html,
    });
    expect(doc.markdown).toContain("Category");
    expect(doc.sanitizedHtml).toContain("Category");
    expect(doc.markdown).toContain("Packet arrival classification.");
    expect(doc.sanitizedHtml).toContain("Packet arrival classification.");
    expect(doc.markdown).not.toContain("Copy link");
  });

  test("does not extract a false article author from a definition list inside an article aside sidebar [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Protocol Sidebar Reference</title></head>
        <body>
          <article>
            <h1>Protocol Sidebar Reference</h1>
            <p>Each protocol revision records maintainer notes inside an embedded callout sidebar between sections.</p>
            <aside>
              <dl>
                <dt>Author</dt>
                <dd>Protocol maintainer</dd>
                <dt>Date</dt>
                <dd><time datetime="2026-11-09">Patch release</time></dd>
              </dl>
            </aside>
            <p>Subsequent paragraphs continue describing wire compatibility guarantees across versions.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/protocol-sidebar",
      html,
    });
    expect(doc.author).toBeNull();
  });

  test("preserves stationary captions under CSS direction:rtl, display:contents, and cancelling transform chains [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>RTL Contents And Cancelling Transforms</title>
          <style>
            .rtl-wrap { direction: rtl; }
          </style>
        </head>
        <body>
          <article>
            <h1>RTL Contents And Cancelling Transforms</h1>
            <p>First article paragraph describing visual layout edge cases beside decorative canvases.</p>
            <div style="direction:rtl">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;left:24px;right:0">Measured latency</div>
            </div>
            <div class="rtl-wrap">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;left:12px;right:0">Stylesheet RTL</div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="display:contents;position:absolute">Contents box</div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="transform:translateX(8px) translateX(-8px)">Cancelled shift</div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="transform:rotate(45deg) rotate(-45deg) scale(2) scale(0.5)">Cancelled matrix</div>
            </div>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="transform:translateY(50%) translateY(-50%)">Cancelled percent</div>
            </div>
            <div style="direction:ltr">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;left:24px;right:0">MovedLTR</div>
            </div>
            <p>Closing paragraph confirming stationary captions stay intact while shifted overlays strip.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://charts.example/rtl-contents-cancelling-transforms",
      html,
    });
    expect(doc.markdown).toContain("Measured latency");
    expect(doc.sanitizedHtml).toContain("Measured latency");
    expect(doc.markdown).toContain("Stylesheet RTL");
    expect(doc.markdown).toContain("Contents box");
    expect(doc.markdown).toContain("Cancelled shift");
    expect(doc.markdown).toContain("Cancelled matrix");
    expect(doc.markdown).toContain("Cancelled percent");
    expect(doc.markdown).not.toContain("MovedLTR");
    expect(doc.sanitizedHtml).not.toContain("MovedLTR");
  });

  test("preserves trailing glossary Date and Author descriptions beside a share button [criterion:BUG-178-2]", async () => {
    const dateGlossaryHtml = `<!doctype html>
      <html>
        <head><title>Packet Queue Fields</title></head>
        <body>
          <article>
            <h1>Packet Queue Fields</h1>
            <p>Each queued packet records header metadata for downstream scheduler metrics.</p>
            <p>The glossary entry below explains the timestamp field used by queue workers.</p>
            <dl>
              <dt>Date</dt>
              <dd>Packet enqueue time</dd>
              <dt>Share</dt>
              <dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const dateDoc = await extractHtml({
      url: "https://docs.example/packet-queue-fields",
      html: dateGlossaryHtml,
    });
    expect(dateDoc.markdown).toContain("Date");
    expect(dateDoc.sanitizedHtml).toContain("Date");
    expect(dateDoc.markdown).toContain("Packet enqueue time");
    expect(dateDoc.sanitizedHtml).toContain("Packet enqueue time");
    expect(dateDoc.markdown).not.toContain("Copy link");

    const authorGlossaryHtml = `<!doctype html>
      <html>
        <head><title>Packet Owner Fields</title></head>
        <body>
          <article>
            <h1>Packet Owner Fields</h1>
            <p>Each queued packet records ownership metadata for downstream audit logs.</p>
            <p>The glossary entry below explains the author field stored on every record.</p>
            <dl>
              <dt>Author</dt>
              <dd>Packet creator identity</dd>
              <dt>Share</dt>
              <dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const authorDoc = await extractHtml({
      url: "https://docs.example/packet-owner-fields",
      html: authorGlossaryHtml,
    });
    expect(authorDoc.author).toBeNull();
    expect(authorDoc.markdown).toContain("Author");
    expect(authorDoc.markdown).toContain("Packet creator identity");
    expect(authorDoc.markdown).not.toContain("Copy link");
  });

  test("never promotes a fallback article author from a trailing aside sidebar containing a share button [criterion:BUG-178-2]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Trailing Sidebar With Share</title></head>
        <body>
          <article>
            <h1>Trailing Sidebar With Share</h1>
            <p>First article paragraph describing distributed consensus checkpoints in production clusters.</p>
            <p>Final article paragraph concluding the architecture specification.</p>
            <aside>
              <dl>
                <dt>Author</dt>
                <dd>Ada Maintainer</dd>
                <dt>Share</dt>
                <dd><button>Copy link</button></dd>
              </dl>
            </aside>
            <aside>
              <dl>
                <dt>Author</dt>
                <dd>Protocol maintainer</dd>
                <dt>Share</dt>
                <dd><button>Copy link</button></dd>
              </dl>
            </aside>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/trailing-sidebar-share",
      html,
    });
    expect(doc.author).toBeNull();
  });

  test("maps logical inset offsets and over-constrained relative edges using direction and writing-mode [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Logical Insets And Writing Modes</title>
          <style>
            .vrl { writing-mode: vertical-rl; }
            .vrl-rtl { writing-mode: vertical-rl; direction: rtl; }
            .reset-wm { writing-mode: vertical-rl; all: initial; position: relative; inset-inline: 0 12px; }
          </style>
        </head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <div style="direction:rtl">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset-inline:0 12px">Latency legend</div>
              <div style="position:relative;inset-inline-start:0;inset-inline-end:12px">Start zero RTL</div>
              <div style="position:relative;inset-inline-start:12px;inset-inline-end:0">MovedRTL</div>
            </div>
            <div class="vrl">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset-block:0 12px">Vertical block zero</div>
              <div style="position:relative;right:0;left:12px">Vertical physical right zero</div>
              <div style="position:relative;inset-block:12px 0">MovedVRL</div>
            </div>
            <div class="vrl-rtl">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset-inline:0 12px">Vertical RTL inline zero</div>
            </div>
            <div style="direction:ltr">
              <canvas aria-hidden="true"></canvas>
              <div style="direction:rtl;position:relative;inset-inline:12px 0">Child RTL left zero</div>
              <div style="direction:rtl;position:relative;inset-inline:0 12px">MovedChildRTL</div>
            </div>
            <div style="direction:rtl">
              <canvas aria-hidden="true"></canvas>
              <div class="reset-wm">Reset writing mode keeps RTL</div>
            </div>
            <div style="direction:rtl;--rtl-inset:0 12px">
              <canvas aria-hidden="true"></canvas>
              <div style="position:relative;inset-inline:var(--rtl-inset)">Dynamic var RTL inset</div>
              <div style="display:contents;direction:ltr">
                <span style="position:relative;inset-inline:12px 0">Contents skipped CB RTL</span>
              </div>
            </div>
            <p>Closing paragraph confirming stationary logical captions stay intact while shifted overlays strip.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/logical-insets-writing-mode",
      html,
    });
    expect(doc.markdown).toContain("Latency legend");
    expect(doc.sanitizedHtml).toContain("Latency legend");
    expect(doc.markdown).toContain("Start zero RTL");
    expect(doc.sanitizedHtml).toContain("Start zero RTL");
    expect(doc.markdown).toContain("Vertical block zero");
    expect(doc.markdown).toContain("Vertical physical right zero");
    expect(doc.markdown).toContain("Vertical RTL inline zero");
    expect(doc.markdown).toContain("Child RTL left zero");
    expect(doc.markdown).toContain("Reset writing mode keeps RTL");
    expect(doc.markdown).toContain("Dynamic var RTL inset");
    expect(doc.markdown).toContain("Contents skipped CB RTL");
    expect(doc.markdown).not.toContain("MovedRTL");
    expect(doc.sanitizedHtml).not.toContain("MovedRTL");
    expect(doc.markdown).not.toContain("MovedVRL");
    expect(doc.sanitizedHtml).not.toContain("MovedVRL");
    expect(doc.markdown).not.toContain("MovedChildRTL");
    expect(doc.sanitizedHtml).not.toContain("MovedChildRTL");
  });

  test("preserves trailing glossary inline-code, acronym, and prose-date entries beside a share button [criterion:BUG-178-2]", async () => {
    const codeAuthorHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <dl>
              <dt>Author</dt><dd><code>UUID</code></dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const codeAuthorDoc = await extractHtml({
      url: "https://docs.example/queue-reference",
      html: codeAuthorHtml,
    });
    expect(codeAuthorDoc.author).toBeNull();
    expect(codeAuthorDoc.markdown).toContain("Author");
    expect(codeAuthorDoc.markdown).toContain("UUID");
    expect(codeAuthorDoc.sanitizedHtml).toContain("Author");
    expect(codeAuthorDoc.sanitizedHtml).toContain("UUID");
    expect(codeAuthorDoc.markdown).not.toContain("Copy link");

    const codeDateHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <dl>
              <dt>Date</dt><dd><code>2026-12-10</code></dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const codeDateDoc = await extractHtml({
      url: "https://docs.example/queue-reference-date",
      html: codeDateHtml,
    });
    expect(codeDateDoc.markdown).toContain("Date");
    expect(codeDateDoc.markdown).toContain("2026-12-10");
    expect(codeDateDoc.sanitizedHtml).toContain("Date");
    expect(codeDateDoc.sanitizedHtml).toContain("2026-12-10");
    expect(codeDateDoc.markdown).not.toContain("Copy link");

    const plainAcronymHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <dl>
              <dt>Author</dt><dd>UUID</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const plainAcronymDoc = await extractHtml({
      url: "https://docs.example/queue-reference-acronym",
      html: plainAcronymHtml,
    });
    expect(plainAcronymDoc.author).toBeNull();
    expect(plainAcronymDoc.markdown).toContain("Author");
    expect(plainAcronymDoc.markdown).toContain("UUID");
    expect(plainAcronymDoc.markdown).not.toContain("Copy link");

    const proseDateHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <dl>
              <dt>Date</dt><dd>ISO 8601 format like 2026-12-10</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const proseDateDoc = await extractHtml({
      url: "https://docs.example/queue-reference-prose-date",
      html: proseDateHtml,
    });
    expect(proseDateDoc.markdown).toContain("Date");
    expect(proseDateDoc.markdown).toContain("ISO 8601 format like 2026-12-10");
    expect(proseDateDoc.markdown).not.toContain("Copy link");

    const codeDtHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <dl>
              <dt><code>Author</code></dt><dd>Ada Reader</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </article>
        </body>
      </html>`;

    const codeDtDoc = await extractHtml({
      url: "https://docs.example/queue-reference-code-dt",
      html: codeDtHtml,
    });
    expect(codeDtDoc.author).toBeNull();
    expect(codeDtDoc.markdown).toContain("Author");
    expect(codeDtDoc.markdown).toContain("Ada Reader");
    expect(codeDtDoc.markdown).not.toContain("Copy link");
  });

  test("preserves position:sticky captions beside decorative canvases while stripping transformed sticky overlays [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="position:sticky;top:1rem">Latency legend</div>
              <div style="position:sticky;inset-block-start:16px">Sticky logical caption</div>
              <div style="position:sticky;top:1rem;transform:translateY(-20px)">StickyMoved</div>
            </div>
            <p>A final paragraph documents which configuration settings operators must apply before starting the service or moving the archive to a different region.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/queue-reference",
      html,
    });
    expect(doc.markdown).toContain("Latency legend");
    expect(doc.sanitizedHtml).toContain("Latency legend");
    expect(doc.markdown).toContain("Sticky logical caption");
    expect(doc.sanitizedHtml).toContain("Sticky logical caption");
    expect(doc.markdown).not.toContain("StickyMoved");
    expect(doc.sanitizedHtml).not.toContain("StickyMoved");
  });

  test("preserves trailing glossary and uncorroborated body dl definitions beside share controls without promoting false authors [criterion:BUG-178-2]", async () => {
    const buildArticle = (dlHtml: string) => `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            ${dlHtml}
          </article>
        </body>
      </html>`;

    const glossaryDoc = await extractHtml({
      url: "https://docs.example/queue-reference",
      html: buildArticle(`
        <dl class="glossary">
          <dt>Author</dt><dd>Current User</dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(glossaryDoc.author).toBeNull();
    expect(glossaryDoc.markdown).toContain("Author");
    expect(glossaryDoc.markdown).toContain("Current User");
    expect(glossaryDoc.sanitizedHtml).toContain("Author");
    expect(glossaryDoc.sanitizedHtml).toContain("Current User");
    expect(glossaryDoc.markdown).not.toContain("Copy link");

    const bareDoc = await extractHtml({
      url: "https://docs.example/queue-reference-bare",
      html: buildArticle(`
        <dl>
          <dt>Author</dt><dd>Current User</dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(bareDoc.author).toBeNull();
    expect(bareDoc.markdown).toContain("Author");
    expect(bareDoc.markdown).toContain("Current User");
    expect(bareDoc.markdown).not.toContain("Copy link");

    const glossaryWithTimeDoc = await extractHtml({
      url: "https://docs.example/queue-reference-glossary-time",
      html: buildArticle(`
        <dl class="glossary">
          <dt>Author</dt><dd>Current User</dd>
          <dt>Date</dt><dd><time datetime="2026-12-10">Dec 10</time></dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(glossaryWithTimeDoc.author).toBeNull();
    expect(glossaryWithTimeDoc.markdown).toContain("Current User");
    expect(glossaryWithTimeDoc.markdown).toContain("Dec 10");
    expect(glossaryWithTimeDoc.sanitizedHtml).toContain("Current User");
    expect(glossaryWithTimeDoc.sanitizedHtml).toContain("Dec 10");
    expect(glossaryWithTimeDoc.markdown).not.toContain("Copy link");

    const dataGlossaryDoc = await extractHtml({
      url: "https://docs.example/queue-reference-data-glossary",
      html: buildArticle(`
        <dl data-glossary>
          <dt>Author</dt><dd>Current User</dd>
          <dt>Date</dt><dd><time datetime="2026-12-10">Dec 10</time></dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(dataGlossaryDoc.author).toBeNull();
    expect(dataGlossaryDoc.markdown).toContain("Current User");
    expect(dataGlossaryDoc.markdown).toContain("Dec 10");
    expect(dataGlossaryDoc.sanitizedHtml).toContain("Current User");
    expect(dataGlossaryDoc.sanitizedHtml).toContain("Dec 10");
    expect(dataGlossaryDoc.markdown).not.toContain("Copy link");

    const dataKindSchemaDoc = await extractHtml({
      url: "https://docs.example/queue-reference-data-kind",
      html: buildArticle(`
        <dl data-kind="schema">
          <dt>Author</dt><dd>Current User</dd>
          <dt>Date</dt><dd><time datetime="2026-12-10">Dec 10</time></dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(dataKindSchemaDoc.author).toBeNull();
    expect(dataKindSchemaDoc.markdown).toContain("Current User");
    expect(dataKindSchemaDoc.markdown).toContain("Dec 10");
    expect(dataKindSchemaDoc.markdown).not.toContain("Copy link");

    const hiddenTimeShareDoc = await extractHtml({
      url: "https://docs.example/queue-reference-hidden-time",
      html: buildArticle(`
        <dl>
          <dt>Author</dt><dd>Current User</dd>
          <dt>Share</dt><dd><button aria-label="Copy link"><time hidden></time></button></dd>
        </dl>
      `),
    });
    expect(hiddenTimeShareDoc.author).toBeNull();
    expect(hiddenTimeShareDoc.markdown).toContain("Current User");
    expect(hiddenTimeShareDoc.sanitizedHtml).toContain("Current User");
    expect(hiddenTimeShareDoc.markdown).not.toContain("Copy link");

    const hiddenAvatarDoc = await extractHtml({
      url: "https://docs.example/queue-reference-hidden-avatar",
      html: buildArticle(`
        <dl>
          <dt>Author</dt><dd><img hidden src="https://docs.example/a.png" width="20" height="20" alt="" /> Current User</dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(hiddenAvatarDoc.author).toBeNull();
    expect(hiddenAvatarDoc.markdown).toContain("Current User");
    expect(hiddenAvatarDoc.markdown).not.toContain("Copy link");

    const glossaryWithIconDoc = await extractHtml({
      url: "https://docs.example/queue-reference-glossary-icon",
      html: buildArticle(`
        <dl class="glossary">
          <dt>Author</dt><dd><img src="https://docs.example/icon.png" width="20" height="20" alt="" /> Current User</dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(glossaryWithIconDoc.author).toBeNull();
    expect(glossaryWithIconDoc.markdown).toContain("Current User");
    expect(glossaryWithIconDoc.sanitizedHtml).toContain("Current User");
    expect(glossaryWithIconDoc.markdown).not.toContain("Copy link");

    const linkedBareDoc = await extractHtml({
      url: "https://docs.example/queue-reference-linked-bare",
      html: buildArticle(`
        <dl>
          <dt>Author</dt><dd><a href="/docs/fields#author">Current User</a></dd>
          <dt>Share</dt><dd><button>Copy link</button></dd>
        </dl>
      `),
    });
    expect(linkedBareDoc.author).toBeNull();
    expect(linkedBareDoc.markdown).not.toContain("Copy link");
  });

  test("preserves semantic ARIA caption and labelledby elements beside decorative canvases while still stripping presentation overlays [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <figure>
              <canvas aria-hidden="true"></canvas>
              <div role="caption" style="position:sticky;top:1rem;transform:translateY(1px)">Median request latency</div>
              <div role="presentation" style="position:absolute">OverlayChip</div>
            </figure>
            <div>
              <canvas aria-hidden="true"></canvas>
              <div style="transform:translateY(1px)"><span role="note">Sampled hourly</span></div>
            </div>
            <figure aria-labelledby="latency-cap">
              <canvas aria-hidden="true"></canvas>
              <div id="latency-cap" style="transform:translateY(1px)">Latency distribution</div>
            </figure>
            <p>A final paragraph documents which configuration settings operators must apply before starting the service or moving the archive to a different region.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/queue-reference",
      html,
    });
    expect(doc.markdown).toContain("Median request latency");
    expect(doc.sanitizedHtml).toContain("Median request latency");
    expect(doc.markdown).toContain("Sampled hourly");
    expect(doc.sanitizedHtml).toContain("Sampled hourly");
    expect(doc.markdown).toContain("Latency distribution");
    expect(doc.sanitizedHtml).toContain("Latency distribution");
    expect(doc.markdown).not.toContain("OverlayChip");
    expect(doc.sanitizedHtml).not.toContain("OverlayChip");
  });

  test("ignores page-level header and nav metadata lists when resolving article fallback author [criterion:BUG-178-2]", async () => {
    const headerBeforeArticleHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <header>
            <dl>
              <dt>Author</dt><dd>Site Publisher</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </header>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <footer>
              <dl>
                <dt>Author</dt><dd>Ada Reader</dd>
                <dt>Share</dt><dd><button>Copy link</button></dd>
              </dl>
            </footer>
          </article>
        </body>
      </html>`;

    const docWithFooter = await extractHtml({
      url: "https://docs.example/queue-reference",
      html: headerBeforeArticleHtml,
    });
    expect(docWithFooter.author).toBe("Ada Reader");
    expect(docWithFooter.markdown).not.toContain("Ada Reader");
    expect(docWithFooter.markdown).not.toContain("Site Publisher");

    const headerOnlyHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <header>
            <dl>
              <dt>Author</dt><dd>Site Publisher</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </header>
          <article>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
          </article>
        </body>
      </html>`;

    const headerOnlyDoc = await extractHtml({
      url: "https://docs.example/queue-reference-header-only",
      html: headerOnlyHtml,
    });
    expect(headerOnlyDoc.author).toBeNull();

    const navInsideArticleHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <article>
            <nav>
              <dl>
                <dt>Author</dt><dd>Nav Owner</dd>
                <dt>Share</dt><dd><button>Copy link</button></dd>
              </dl>
            </nav>
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
          </article>
        </body>
      </html>`;

    const navDoc = await extractHtml({
      url: "https://docs.example/queue-reference-nav",
      html: navInsideArticleHtml,
    });
    expect(navDoc.author).toBeNull();

    const bodyBannerNoArticleHtml = `<!doctype html>
      <html>
        <head><title>Queue Reference</title></head>
        <body>
          <header>
            <dl>
              <dt>Author</dt><dd>Site Publisher</dd>
              <dt>Share</dt><dd><button>Copy link</button></dd>
            </dl>
          </header>
          <div class="post">
            <h1>Queue Reference</h1>
            <p>Each packet records ownership and timing fields that operators can use to inspect distributed queues, reproduce scheduler decisions, and verify the provenance of old entries in the archive.</p>
            <footer>
              <dl>
                <dt>Author</dt><dd>Ada Reader</dd>
                <dt>Share</dt><dd><button>Copy link</button></dd>
              </dl>
            </footer>
          </div>
        </body>
      </html>`;

    const noArticleDoc = await extractHtml({
      url: "https://docs.example/queue-reference-no-article",
      html: bodyBannerNoArticleHtml,
    });
    expect(noArticleDoc.author).toBe("Ada Reader");
  });

  test("skips inline ancestors when resolving the containing block for relative canvas captions [criterion:BUG-178-1]", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Inline Wrapper Containing Block</title></head>
        <body>
          <article>
            <h1>Inline Wrapper Containing Block</h1>
            <p>First article paragraph describing inline wrappers inside right-to-left containers around decorative canvases.</p>
            <div dir="rtl">
              <span dir="ltr">
                <canvas aria-hidden="true"></canvas>
                <span style="position:relative;left:12px;right:0">Latency legend</span>
              </span>
            </div>
            <div dir="rtl" style="display:flex">
              <span dir="ltr">
                <canvas aria-hidden="true"></canvas>
                <span style="position:relative;left:12px;right:0">MovedFlexItem</span>
              </span>
            </div>
            <p>Closing paragraph confirming inline wrappers inherit the enclosing block direction while blockified flex items establish their own containing block.</p>
          </article>
        </body>
      </html>`;

    const doc = await extractHtml({
      url: "https://docs.example/inline-wrapper-cb",
      html,
    });
    expect(doc.markdown).toContain("Latency legend");
    expect(doc.sanitizedHtml).toContain("Latency legend");
    expect(doc.markdown).not.toContain("MovedFlexItem");
    expect(doc.sanitizedHtml).not.toContain("MovedFlexItem");
  });

  test("resolves inline SVG CSS lazily within the embedded media budget [criterion:BUG-177-1]", async () => {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    const pngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, "ascii");
      let crc = 0xffffffff;
      for (const buf of [typeBuf, data]) {
        for (const byte of buf) {
          crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
        }
      }
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };
    const makeDistinctInlinePngImg = (idx: number): string => {
      const width = 64;
      const height = 64;
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const row = Buffer.alloc(1 + width * 3);
      const r = (idx * 41) % 256;
      const g = (idx * 79) % 256;
      const b = (idx * 127) % 256;
      for (let x = 0; x < width; x += 1) {
        row[1 + x * 3] = r;
        row[1 + x * 3 + 1] = g;
        row[1 + x * 3 + 2] = b;
      }
      const raw = Buffer.concat(Array.from({ length: height }, () => row));
      const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", zlib.deflateSync(raw)),
        pngChunk("IEND", Buffer.alloc(0)),
      ]);
      return `<figure><img src="data:image/png;base64,${png.toString("base64")}" width="64" height="64" alt="Inline chart ${String(idx)}"></figure>`;
    };
    const makeDistinctSvg = (idx: number): string => {
      const r = (idx * 37) % 256;
      const g = (idx * 73) % 256;
      const b = (idx * 113) % 256;
      const color = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
      return `<figure><svg xmlns="http://www.w3.org/2000/svg" width="100" height="60" viewBox="0 0 100 60" aria-label="Chart ${String(idx)}"><rect width="100" height="60" fill="${color}"/></svg></figure>`;
    };

    const parseSpy = spyOn(svgCss, "parsePageSvgStylesheets");
    const resolveSpy = spyOn(svgCss, "resolveInlineSvgMarkupInDocument");
    try {
      const imageBudgetHtml = `<!doctype html>
        <html>
          <head>
            <title>Exhausted Inline Budget</title>
            <style>rect { stroke: #111111; }</style>
          </head>
          <body>
            <article>
              <h1>Exhausted Inline Budget</h1>
              <p>Article containing sixty inline raster images before any inline SVG diagram appears in the prose body.</p>
              ${Array.from({ length: 60 }, (_, idx) => makeDistinctInlinePngImg(idx)).join("\n")}
              ${Array.from({ length: 5 }, (_, idx) => makeDistinctSvg(idx)).join("\n")}
              <p>Closing paragraph ensuring the article preserves all sixty inline raster figures and skips SVG preprocessing.</p>
            </article>
          </body>
        </html>`;

      const imageBudgetDoc = await extractHtml({
        url: "https://docs.example/inline-budget-images",
        html: imageBudgetHtml,
      });
      expect(imageBudgetDoc.embeddedMedia).toHaveLength(60);
      expect(parseSpy).toHaveBeenCalledTimes(0);
      expect(resolveSpy).toHaveBeenCalledTimes(0);

      parseSpy.mockClear();
      resolveSpy.mockClear();

      const manySvgHtml = `<!doctype html>
        <html>
          <head>
            <title>Bounded Inline SVGs</title>
            <style>.overlay + figure svg rect { fill: #2563eb; }</style>
          </head>
          <body>
            <article>
              <h1>Bounded Inline SVGs</h1>
              <p>Article containing more eligible inline SVG diagrams than the embedded media cap allows.</p>
              <div class="diagram-gallery">
                <canvas aria-hidden="true"></canvas>
                <span class="overlay" style="position:absolute;top:0;left:0">Hero overlay</span>
                ${Array.from({ length: 65 }, (_, idx) => makeDistinctSvg(idx)).join("\n")}
              </div>
              <p>Closing paragraph confirming sixty diagrams are rasterized lazily while hero overlays stay stripped.</p>
            </article>
          </body>
        </html>`;

      const manySvgDoc = await extractHtml({
        url: "https://docs.example/inline-budget-svgs",
        html: manySvgHtml,
      });
      expect(manySvgDoc.embeddedMedia).toHaveLength(60);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy).toHaveBeenCalledTimes(60);
      expect(String(resolveSpy.mock.results[0]?.value ?? "")).toContain(
        "#2563eb",
      );
      expect(manySvgDoc.markdown).not.toContain("Hero overlay");

      parseSpy.mockClear();
      resolveSpy.mockClear();

      const identicalSvg = makeDistinctSvg(1);
      const duplicateSvgHtml = `<!doctype html>
        <html>
          <head><title>Repeated Inline SVGs</title></head>
          <body>
            <article>
              <h1>Repeated Inline SVGs</h1>
              <p>Article repeating the same eligible inline SVG diagram past the lazy resolution cap.</p>
              ${Array.from({ length: 130 }, () => identicalSvg).join("\n")}
            </article>
          </body>
        </html>`;

      const duplicateSvgDoc = await extractHtml({
        url: "https://docs.example/inline-budget-duplicate-svgs",
        html: duplicateSvgHtml,
      });
      expect(duplicateSvgDoc.embeddedMedia).toHaveLength(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy).toHaveBeenCalledTimes(120);
    } finally {
      parseSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });
});
