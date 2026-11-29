import { createHash } from "node:crypto";
import { Defuddle } from "defuddle/node";
import { Context, Data, Effect, Layer } from "effect";

const STRIP_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "ref_url",
  "s",
]);

export function canonicalizeUrl(raw: string): string {
  const url = new URL(raw.trim());
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  for (const key of Array.from(url.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || STRIP_QUERY_PARAMS.has(lower)) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
  }
  return url.toString();
}

export class IngestionError extends Data.TaggedError("IngestionError")<{
  readonly url: string;
  readonly stage: "fetch" | "extract" | "fallback";
  readonly message: string;
}> {}

export interface ExtractedDocument {
  readonly canonicalUrl: string;
  readonly title: string;
  readonly author: string | null;
  readonly markdown: string;
  readonly sanitizedHtml: string;
  readonly wordCount: number;
  readonly contentHash: string;
  readonly extractedWith: "defuddle" | "defuddle_playwright";
  readonly imageUrls: readonly string[];
}

export interface WebFetcher {
  readonly fetchHtml: (url: string) => Promise<string>;
  readonly fetchRenderedHtml?: (url: string) => Promise<string>;
}

export class WebFetchService extends Context.Tag(
  "@almetia/domain-ingestion/WebFetchService",
)<WebFetchService, WebFetcher>() {}

export function makeDefaultWebFetchLayer(
  renderedFallback?: (url: string) => Promise<string>,
): Layer.Layer<WebFetchService> {
  return Layer.succeed(WebFetchService, {
    async fetchHtml(url: string): Promise<string> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const resp = await fetch(url, {
          signal: controller.signal,
          headers: {
            "user-agent": "AlmetiaBot/0.1 (+https://almetia.com)",
            accept: "text/html,application/xhtml+xml",
          },
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        return await resp.text();
      } finally {
        clearTimeout(timer);
      }
    },
    ...(renderedFallback !== undefined
      ? { fetchRenderedHtml: renderedFallback }
      : {}),
  });
}

const IMAGE_MD_RE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;

export function extractMarkdownImageUrls(markdown: string): string[] {
  const urls = new Set<string>();
  let match: RegExpExecArray | null;
  IMAGE_MD_RE.lastIndex = 0;
  while ((match = IMAGE_MD_RE.exec(markdown)) !== null) {
    if (match[1] !== undefined) urls.add(match[1]);
  }
  return Array.from(urls);
}

export function rewriteMarkdownImageUrls(
  markdown: string,
  rewrites: ReadonlyMap<string, string>,
): string {
  return markdown.replace(IMAGE_MD_RE, (full, url: string) => {
    const replacement = rewrites.get(url);
    return replacement !== undefined ? full.replace(url, replacement) : full;
  });
}

async function runDefuddle(html: string, url: string) {
  const mdResult = await Defuddle(html, url, { markdown: true });
  const htmlResult = await Defuddle(html, url, { markdown: false });
  return {
    title: mdResult.title || htmlResult.title || url,
    author: mdResult.author || htmlResult.author || null,
    markdown: mdResult.content.trim(),
    sanitizedHtml: htmlResult.content.trim(),
    wordCount: mdResult.wordCount,
  };
}

const MIN_USABLE_WORDS = 25;

export function extractUrl(
  rawUrl: string,
): Effect.Effect<ExtractedDocument, IngestionError, WebFetchService> {
  return Effect.gen(function* () {
    const canonicalUrl = yield* Effect.try({
      try: () => canonicalizeUrl(rawUrl),
      catch: () =>
        new IngestionError({
          url: rawUrl,
          stage: "fetch",
          message: "Invalid URL",
        }),
    });

    const fetcher = yield* WebFetchService;
    const rawHtml = yield* Effect.tryPromise({
      try: () => fetcher.fetchHtml(canonicalUrl),
      catch: (err) =>
        new IngestionError({
          url: canonicalUrl,
          stage: "fetch",
          message: err instanceof Error ? err.message : "Failed to fetch URL",
        }),
    });

    let extracted = yield* Effect.tryPromise({
      try: () => runDefuddle(rawHtml, canonicalUrl),
      catch: (err) =>
        new IngestionError({
          url: canonicalUrl,
          stage: "extract",
          message:
            err instanceof Error ? err.message : "Defuddle extraction failed",
        }),
    });

    let extractedWith: "defuddle" | "defuddle_playwright" = "defuddle";

    if (
      extracted.wordCount < MIN_USABLE_WORDS &&
      fetcher.fetchRenderedHtml !== undefined
    ) {
      const renderedHtml = yield* Effect.tryPromise({
        try: () =>
          fetcher.fetchRenderedHtml?.(canonicalUrl) ?? Promise.resolve(""),
        catch: (err) =>
          new IngestionError({
            url: canonicalUrl,
            stage: "fallback",
            message:
              err instanceof Error ? err.message : "Rendered fallback failed",
          }),
      });
      if (renderedHtml.trim().length > 0) {
        const fallbackResult = yield* Effect.tryPromise({
          try: () => runDefuddle(renderedHtml, canonicalUrl),
          catch: (err) =>
            new IngestionError({
              url: canonicalUrl,
              stage: "fallback",
              message:
                err instanceof Error
                  ? err.message
                  : "Fallback extraction failed",
            }),
        });
        if (fallbackResult.wordCount > extracted.wordCount) {
          extracted = fallbackResult;
          extractedWith = "defuddle_playwright";
        }
      }
    }

    const contentHash = createHash("sha256")
      .update(extracted.markdown, "utf8")
      .digest("hex");

    return {
      canonicalUrl,
      title: extracted.title,
      author: extracted.author,
      markdown: extracted.markdown,
      sanitizedHtml: extracted.sanitizedHtml,
      wordCount: extracted.wordCount,
      contentHash,
      extractedWith,
      imageUrls: extractMarkdownImageUrls(extracted.markdown),
    };
  });
}
