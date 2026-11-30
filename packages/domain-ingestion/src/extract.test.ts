import { describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { chunkMarkdown } from "./chunker";
import {
  canonicalizeUrl,
  extractUrl,
  fetchGuarded,
  fetchPage,
  guardTarget,
  makeGuardedWebFetchLayer,
  rewriteMarkdownImageUrls,
  sanitize,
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
});
